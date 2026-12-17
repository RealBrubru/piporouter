import { randomUUID } from "node:crypto";
import { assertQuotaEnforcementStorage, createQuotaEnforcementRepository } from "../db/repos/quotaEnforcementRepo.js";
import { createAttemptRegistryRepository } from "../db/repos/attemptRegistryRepo.js";
import { assertQuotaCredentialAvailable } from "../db/repos/quotaCredentialIdentity.js";
import { claimGuardPilotOwner } from "./guardPilotFiles.js";
import { readOpenAiGuardBinding } from "./openAiGuardBinding.js";
import { createOpenAiGuardNativePilot } from "./openAiGuardNativePilot.js";
import { QUOTA_GUARD_RISK_VERSION } from "./quotaGuard.js";
import { GUARD_ADMISSION_KIND, GUARD_NATIVE_EPOCH, GUARD_NATIVE_LIVE_EPOCH, guardAdmissionHasUnresolved, guardCoverageKey,
  readGuardCoverageInventory, readGuardProtectedCoverage } from "./quotaGuardCoverage.js";

const DAY = 86_400_000;
const planningOwners = new WeakMap();

// Read current admission from the owning process. Detached or stopped
// owners cannot supply planning coverage.
export function readGuardPlanningOwner(controller, scope) {
  return planningOwners.get(controller)?.(scope) ?? null;
}

const unavailable = reason => Response.json({ error: { code: reason } }, { status: 503 });

/** Only the isolated listener calls this controller. No fallback handler is accepted. */
export function createGuardAdmissionController({ db, connectionId, model, profile, now = Date.now, timeoutMs, loopbackOrigin, singleSubmission = false }) {
  assertQuotaEnforcementStorage(db);
  const file = db.all("PRAGMA database_list").find(row => row.name === "main")?.file;
  const releaseOwner = claimGuardPilotOwner(file);
  const ownerId = randomUUID();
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

  async function stage(windowStart) {
    if (closing || switching) throw new Error("admission_transition_in_progress");
    switching = true;
    try {
      pause();
      await Promise.allSettled(pending);
      if (closing) throw new Error("admission_transition_in_progress");
      retire(retired);
      retired = undefined;
      const at = now();
      if (!Number.isSafeInteger(windowStart) || windowStart % DAY || at >= windowStart || windowStart - at > DAY) {
        throw new Error("admission_requires_next_utc_window");
      }
      assertQuotaEnforcementStorage(db);
      db.exec("BEGIN IMMEDIATE");
      try {
        const identity = readOpenAiGuardBinding(db, { connectionId, model, at, requireIssuance: true });
        if (identity.status !== "confirmed") throw new Error("admission_binding_unverified");
        const scope = { organizationId: identity.binding.organizationId, groupId: identity.groupId, unit: "tokens" };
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
        const currentInventory = readGuardCoverageInventory(db, scope.organizationId, at);
        const inventory = readGuardCoverageInventory(db, scope.organizationId, windowStart);
        if (inventory?.rows.length !== 1 || inventory.rows[0].id !== connectionId ||
            currentInventory?.revision !== inventory.revision) throw new Error("admission_inventory_incompatible");
        assertQuotaCredentialAvailable(db, connectionId, at);
        const window = { start: windowStart, end: windowStart + DAY };
        const epochId = randomUUID();
        if (identity.validUntil !== null && identity.validUntil <= windowStart) {
          throw new Error("admission_binding_expires_before_window");
        }
        if (guardAdmissionHasUnresolved(db, { scope, window, at, epochId }) ||
            db.get(`SELECT 1 FROM quotaEnforcementDecisions WHERE organizationId=?
              AND state NOT IN ('released','denied','measured') LIMIT 1`, [scope.organizationId])) {
          throw new Error("admission_previous_commitments_unresolved");
        }
        registry.openEpoch({ id: epochId, instanceId: ownerId, route: "chat_completions", operation: "chat", transport: "http",
          instrumentationVersion: loopbackOrigin === undefined ? GUARD_NATIVE_LIVE_EPOCH : GUARD_NATIVE_EPOCH,
          barrierCertified: true, openedAt: at });
        db.run("INSERT INTO kv(scope,key,value) VALUES ('quotaGuardAdmission',?,?)",
          [guardCoverageKey(scope, window.start), JSON.stringify({ kind: GUARD_ADMISSION_KIND, evidenceId: randomUUID(),
            epochId, ownerId, sealedAt: at, inventoryRevision: inventory.revision, policyRevision: policy.revision })]);
        const handle = createOpenAiGuardNativePilot({ db, connectionId, model, profile, now, timeoutMs, loopbackOrigin,
          instanceId: ownerId, epochId, requireIssuance: true });
        if (now() >= windowStart) throw new Error("admission_requires_next_utc_window");
        db.exec("COMMIT");
        admission = { scope, window, epochId, handle };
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
    if (selection && selection.epochId !== current.epochId) return unavailable("guard_admission_invalidated");
    try {
      const valid = db.transaction(() => {
        assertQuotaCredentialAvailable(db, connectionId, at);
        const identity = readOpenAiGuardBinding(db, { connectionId, model, at, requireIssuance: true });
        const livePolicy = db.get("SELECT revision,acceptance,basePolicyDigest FROM quotaGuardPolicies WHERE organizationId=? AND groupId=?",
          [current.scope.organizationId, current.scope.groupId]);
        const coverage = readGuardProtectedCoverage(db, { ...current, at, ownerId });
        return identity.status === "confirmed" && coverage.complete && livePolicy?.acceptance &&
          livePolicy.revision === current.scope.policyRevision &&
          livePolicy.basePolicyDigest === policyRepository.getPolicyRevision(current.scope);
      });
      if (!valid) {
        pause();
        return unavailable("guard_admission_invalidated");
      }
    } catch {
      pause();
      return unavailable("guard_admission_unavailable");
    }
    const operation = current.handle(request, selection && (body =>
      admission === current && !switching && !closing && selection.isCurrent(body)));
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

  const controller = { stage, handle, close };
  planningOwners.set(controller, selection => {
    if (selection.db !== db || selection.connectionId !== connectionId || selection.model !== model ||
        !admission || (singleSubmission && pending.size) ||
        selection.at < admission.window.start || selection.at >= admission.window.end) return null;
    return { ownerId, epochId: admission.epochId };
  });
  return controller;
}
