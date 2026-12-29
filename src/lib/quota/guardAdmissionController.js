import { randomUUID } from "node:crypto";
import { assertQuotaEnforcementStorage, createQuotaEnforcementRepository } from "../db/repos/quotaEnforcementRepo.js";
import { createAttemptRegistryRepository } from "../db/repos/attemptRegistryRepo.js";
import { assertQuotaCredentialAvailable } from "../db/repos/quotaCredentialIdentity.js";
import { claimGuardPilotOwner } from "./guardPilotFiles.js";
import { isDirectOpenAiConnection } from "./openAiProtectedRequest.js";
import { readOpenAiGuardBinding } from "./openAiGuardBinding.js";
import { createOpenAiGuardNativePilot } from "./openAiGuardNativePilot.js";
import { QUOTA_GUARD_RISK_VERSION } from "./quotaGuard.js";
import { GUARD_ADMISSION_KIND, GUARD_NATIVE_EPOCH, GUARD_NATIVE_LIVE_EPOCH, guardAdmissionHasUnresolved, guardCoverageKey,
  readGuardCoverageInventory, readGuardProtectedCoverage, validPriorUsage } from "./quotaGuardCoverage.js";

const DAY = 86_400_000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const planningOwners = new WeakMap();

// Read current admission from the owning process. Detached or stopped
// owners cannot supply planning coverage.
export function readGuardPlanningOwner(controller, scope) {
  return planningOwners.get(controller)?.(scope) ?? null;
}

const unavailable = reason => Response.json({ error: { code: reason } }, { status: 503 });

/** One owner and one epoch for the isolated listener. Each account has its own receipt. */
export function createGuardAdmissionController({ db, connectionId, connectionIds, model, profile,
  now = Date.now, timeoutMs, loopbackOrigin, singleSubmission = false, sharedOwnerId, budget, resealBeforeWindow = false }) {
  const fleet = connectionIds == null ? null : [...connectionIds];
  if (fleet && (connectionId != null || fleet.length < 1 || fleet.length > 8 ||
      fleet.some(id => !UUID.test(id)) || new Set(fleet).size !== fleet.length)) {
    throw new TypeError("Invalid isolated Guard inventory");
  }
  assertQuotaEnforcementStorage(db);
  const file = db.all("PRAGMA database_list").find(row => row.name === "main")?.file;
  const releaseOwner = sharedOwnerId ? () => {} : claimGuardPilotOwner(file);
  const ownerId = sharedOwnerId ?? randomUUID();
  const registry = createAttemptRegistryRepository(db, { now });
  const policyRepository = createQuotaEnforcementRepository(db, { now, mode: "quota_guard" });
  const pending = new Set();
  let admission, retired, switching, closing;

  function retire(current) {
    if (!current) return;
    const epoch = registry.readCoverage(current.epochId);
    if (epoch?.closedAt === null) registry.closeEpoch({ id: current.epochId, occurredAt: Math.max(now(), epoch.openedAt) });
  }

  function pause() {
    if (admission) retired = admission;
    admission = undefined; // close the inlet before awaiting the drain
  }

  function validateCandidate(connectionId, window, epochId, at, organizations, sameDay) {
    const identity = readOpenAiGuardBinding(db, { connectionId, model, at, requireIssuance: true });
    if (identity.status !== "confirmed") throw new Error("admission_binding_unverified");
    const scope = { organizationId: identity.binding.organizationId, groupId: identity.groupId, unit: "tokens" };
    if (organizations.has(scope.organizationId)) throw new Error("admission_shared_organization_unsupported");
    organizations.add(scope.organizationId);
    const policy = db.get("SELECT * FROM quotaGuardPolicies WHERE organizationId=? AND groupId=?",
      [scope.organizationId, scope.groupId]);
    const consent = policy?.acceptance && JSON.parse(policy.acceptance);
    const settings = policy && JSON.parse(policy.settings);
    const acceptedScope = consent?.scope;
    if (consent?.accepted !== true || consent.externalUnknownAccepted !== true || consent.version !== QUOTA_GUARD_RISK_VERSION ||
        !Number.isSafeInteger(consent.acceptedAt) || consent.acceptedAt > at || consent.source !== "local_only" ||
        settings?.source !== "local_only" || settings.zeroAdditionalChargesRequired !== false ||
        acceptedScope?.policyRevision !== policy.revision || acceptedScope.organizationId !== scope.organizationId ||
        acceptedScope.groupId !== scope.groupId || acceptedScope.unit !== scope.unit ||
        policy.basePolicyDigest !== policyRepository.getPolicyRevision(scope)) throw new Error("admission_policy_unavailable");
    if (settings.estimator && Object.keys(settings.estimator).some(key => settings.estimator[key] !== profile[key])) {
      throw new Error("admission_estimator_changed");
    }
    scope.policyRevision = policy.revision;
    assertQuotaCredentialAvailable(db, connectionId, at);
    if (fleet && !isDirectOpenAiConnection(JSON.parse(db.get("SELECT data FROM providerConnections WHERE id=?", [connectionId])?.data ?? "null"))) {
      throw new Error("admission_inventory_incompatible");
    }
    if (identity.validUntil !== null && identity.validUntil <= Math.max(window.start, at)) {
      throw new Error("admission_binding_expires_before_window");
    }
    if (guardAdmissionHasUnresolved(db, { scope, window, at, epochId, sameDay }) ||
        db.get(`SELECT 1 FROM quotaEnforcementDecisions WHERE organizationId=?
          AND state NOT IN ('released','denied','measured') LIMIT 1`, [scope.organizationId])) {
      throw new Error("admission_previous_commitments_unresolved");
    }
    return { id: connectionId, scope };
  }

  /** Seals the next UTC day, or the running one when its reported prior usage is supplied. */
  async function stage(windowStart, priorUsage) {
    if (closing || switching) throw new Error("admission_transition_in_progress");
    switching = true;
    try {
      pause();
      await Promise.allSettled(pending);
      if (closing) throw new Error("admission_transition_in_progress");
      retire(retired);
      retired = undefined;
      const at = now();
      const sameDay = priorUsage !== undefined;
      if (sameDay && (windowStart !== Math.floor(at / DAY) * DAY || !resealBeforeWindow ||
          !validPriorUsage(priorUsage, { start: windowStart, end: windowStart + DAY }, at))) {
        throw new Error("admission_prior_usage_unavailable");
      }
      if (!sameDay && (!Number.isSafeInteger(windowStart) || windowStart % DAY || at >= windowStart || windowStart - at > DAY)) {
        throw new Error("admission_requires_next_utc_window");
      }
      assertQuotaEnforcementStorage(db);
      db.exec("BEGIN IMMEDIATE");
      try {
        const window = { start: windowStart, end: windowStart + DAY };
        const epochId = randomUUID();
        const organizations = new Set();
        const candidates = (fleet ?? [connectionId]).map(id => validateCandidate(id, window, epochId, at, organizations, sameDay));
        registry.openEpoch({ id: epochId, instanceId: ownerId, route: "chat_completions", operation: "chat", transport: "http",
          instrumentationVersion: loopbackOrigin === undefined ? GUARD_NATIVE_LIVE_EPOCH : GUARD_NATIVE_EPOCH,
          barrierCertified: true, openedAt: at });
        const members = new Map();
        for (const candidate of candidates) {
          const { id, scope } = candidate;
          const currentInventory = readGuardCoverageInventory(db, scope.organizationId, at, fleet, budget);
          const inventory = readGuardCoverageInventory(db, scope.organizationId, Math.max(window.start, at), fleet, budget);
          if (inventory?.rows.length !== 1 || inventory.rows[0].id !== id ||
              currentInventory?.revision !== inventory.revision) throw new Error("admission_inventory_incompatible");
          const key = guardCoverageKey(scope, window.start);
          const receipt = { kind: GUARD_ADMISSION_KIND, evidenceId: randomUUID(),
            epochId, ownerId, sealedAt: at, inventoryRevision: inventory.revision, policyRevision: scope.policyRevision,
            ...(fleet ? { connectionIds: fleet } : {}), ...(budget ? { budget } : {}),
            ...(sameDay ? { priorUsage } : {}) };
          const existing = resealBeforeWindow && db.get("SELECT value FROM kv WHERE scope='quotaGuardAdmission' AND key=?", [key]);
          if (existing) {
            // Before the window, the old receipt was never active. Within the same day its
            // owner must have closed cleanly with everything measured, which stays in the
            // ledger. Replacing an uncertain epoch would hide a coverage gap.
            const prior = JSON.parse(existing.value);
            const former = registry.readCoverage(prior.epochId);
            if (!former || former.instanceId !== prior.ownerId || former.barrierCertified !== true || former.closedAt === null ||
                (sameDay ? former.closedAt > at : former.closedAt >= window.start) || former.gapAt !== null || former.ownerExitKnownAt !== null ||
                (!sameDay && db.get("SELECT 1 FROM inferenceAttempts WHERE epochId=? AND dispatchAt IS NOT NULL", [prior.epochId]))) {
              throw new Error("admission_receipt_already_issued");
            }
            if (sameDay && prior.priorUsage) {
              for (const field of ["externalTokens", "credentialTokens", "previousTokens"]) {
                if (BigInt(prior.priorUsage[field]) > BigInt(receipt.priorUsage[field])) {
                  receipt.priorUsage = { ...receipt.priorUsage, [field]: prior.priorUsage[field] };
                }
              }
            }
            db.run("INSERT INTO kv(scope,key,value) VALUES ('quotaGuardAdmissionHistory',?,?)", [prior.evidenceId, existing.value]);
            db.run("UPDATE kv SET value=? WHERE scope='quotaGuardAdmission' AND key=?", [JSON.stringify(receipt), key]);
          } else {
            db.run("INSERT INTO kv(scope,key,value) VALUES ('quotaGuardAdmission',?,?)", [key, JSON.stringify(receipt)]);
          }
          const handle = createOpenAiGuardNativePilot({ db, connectionId: id, model, profile, now, timeoutMs, loopbackOrigin,
            instanceId: ownerId, epochId, requireIssuance: true });
          members.set(id, { scope, handle });
        }
        if (!sameDay && now() >= windowStart) throw new Error("admission_requires_next_utc_window");
        db.exec("COMMIT");
        admission = { window, epochId, members };
        return window;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      switching = false;
    }
  }

  async function handle(request, selection) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
      return Response.json({ error: { code: "guard_pilot_route_unavailable" } }, { status: 404 });
    }
    const current = admission;
    if (singleSubmission && pending.size) return unavailable("guard_pilot_submission_in_progress");
    const at = now();
    if (!current || at < current.window.start) return unavailable("guard_admission_unavailable");
    const selectedId = fleet ? selection?.connectionId : connectionId;
    const selected = current.members.get(selectedId);
    if (!selected || (selection && selection.epochId !== current.epochId)) return unavailable("guard_admission_invalidated");
    try {
      const valid = db.transaction(() => {
        assertQuotaCredentialAvailable(db, selectedId, at);
        const identity = readOpenAiGuardBinding(db, { connectionId: selectedId, model, at, requireIssuance: true });
        const livePolicy = db.get("SELECT revision,acceptance,basePolicyDigest FROM quotaGuardPolicies WHERE organizationId=? AND groupId=?",
          [selected.scope.organizationId, selected.scope.groupId]);
        const coverage = readGuardProtectedCoverage(db, { ...current, scope: selected.scope, at, ownerId });
        return identity.status === "confirmed" && coverage.complete && livePolicy?.acceptance &&
          livePolicy.revision === selected.scope.policyRevision &&
          livePolicy.basePolicyDigest === policyRepository.getPolicyRevision(selected.scope);
      });
      if (!valid) {
        if (!fleet) pause();
        return unavailable("guard_admission_invalidated");
      }
    } catch {
      if (!fleet) pause();
      return unavailable("guard_admission_unavailable");
    }
    const operation = selected.handle(request, selection && (body =>
      admission === current && !switching && !closing && selection.isCurrent(body)), selection?.requestContext);
    pending.add(operation);
    try {
      return await operation;
    } finally {
      if (singleSubmission) {
        try {
          if (db.get("SELECT 1 FROM inferenceAttempts WHERE epochId=? AND dispatchAt IS NOT NULL LIMIT 1", [current.epochId])) pause();
        } catch {
          pause();
        }
      }
      pending.delete(operation);
    }
  }

  function close() {
    if (closing) return closing;
    pause();
    closing = (async () => {
      await Promise.allSettled(pending);
      retire(retired);
      releaseOwner();
    })();
    return closing;
  }

  function hasCurrentEpoch() {
    if (!admission || closing || switching) return false;
    const epoch = registry.readCoverage(admission.epochId);
    return epoch?.closedAt === null && epoch.gapAt === null && epoch.ownerExitKnownAt === null;
  }

  const controller = { stage, handle, close, hasCurrentEpoch };
  planningOwners.set(controller, selection => {
    if (selection.db !== db || selection.model !== model ||
        !admission?.members.has(selection.connectionId) || (singleSubmission && pending.size) ||
        selection.at < admission.window.start || selection.at >= admission.window.end) return null;
    return { ownerId, epochId: admission.epochId };
  });
  return controller;
}
