import { getDashboardAuthSession } from "../auth/dashboardSession.js";
import { getAdapter } from "../db/driver.js";
import { DATA_FILE } from "../db/paths.js";
import { createNodeSqliteAdapter } from "../db/adapters/nodeSqliteAdapter.js";
import { createQuotaRepository } from "../db/repos/quotaRepo.js";
import { createQuotaEnforcementRepository } from "../db/repos/quotaEnforcementRepo.js";
import { readOpenAiGuardBinding } from "./openAiGuardBinding.js";
import { OPENAI_GUARD_ESTIMATE_METHOD } from "./openAiGuardEstimate.js";
import { guardRiskVersion, QUOTA_GUARD_RISK_VERSION } from "./quotaGuard.js";

const ID = /^[A-Za-z0-9_-]{1,160}$/;
const MAX_BODY_BYTES = 4096;
const NO_STORE = { "Cache-Control": "private, no-store" };
const response = (body, status = 200) => Response.json(body, { status, headers: NO_STORE });
const validId = value => typeof value === "string" && ID.test(value) && !/^sk-/i.test(value);
const hasOnly = (value, names) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).every(key => names.includes(key));

async function withDashboardWriter(fn) {
  const underlying = await getAdapter();
  if (!["better-sqlite3", "node:sqlite"].includes(underlying.driver)) throw new Error("quota_storage_unavailable");
  const db = await createNodeSqliteAdapter(DATA_FILE, { manageSignals: false });
  try {
    db.exec("PRAGMA synchronous=FULL");
    return fn(db);
  } finally {
    db.close();
  }
}

function sameOriginJson(request) {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host") ?? new URL(request.url).host;
  return request.headers.get("x-quota-admin") === "1" &&
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/json" &&
    request.headers.get("sec-fetch-site") !== "cross-site" &&
    (origin === "http://" + host || origin === "https://" + host);
}

async function readPayload(request) {
  const reader = request.body?.getReader();
  if (!reader) throw new TypeError("Missing JSON body");
  const chunks = [];
  let bytes = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new TypeError("Invalid request size");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function readOrganization(db, organizationId, groupId) {
  const org = createQuotaRepository(db).getOrganization(organizationId);
  const group = org?.config.groups.find(item => item.id === groupId);
  return org?.provider === "openai" && org.config.timeZone === "UTC" && org.config.renewalTime === "00:00" &&
    group?.unit === "tokens" ? { org, group } : null;
}

function guardView(db, organizationId, groupId, now) {
  const resource = readOrganization(db, organizationId, groupId);
  if (!resource) return response({ code: "unsupported_quota_scope" }, 404);
  const { org, group } = resource;
  const at = now();
  const repository = createQuotaEnforcementRepository(db, { now, mode: "quota_guard" });
  const saved = db.get(`SELECT revision,basePolicyDigest,settings,acceptance FROM quotaGuardPolicies
    WHERE organizationId=? AND groupId=?`, [organizationId, groupId]);
  const settings = saved ? JSON.parse(saved.settings) : null;
  const acceptance = saved?.acceptance ? JSON.parse(saved.acceptance) : null;
  const currentPolicy = Boolean(saved) && saved.basePolicyDigest === repository.getPolicyRevision({ organizationId, groupId });
  const accepted = Boolean(currentPolicy && acceptance?.accepted === true &&
    acceptance.version === guardRiskVersion(settings) && acceptance.scope?.policyRevision === saved.revision);
  const connections = db.all(`SELECT c.id,c.name,c.isActive,COALESCE(q.mode,'observation') AS mode
    FROM providerConnections c JOIN quotaConnectionBindings b ON b.connectionId=c.id
    LEFT JOIN quotaEnforcementConnections q ON q.connectionId=c.id
    WHERE b.organizationId=? AND b.validFrom<=? AND (b.validTo IS NULL OR b.validTo>?)
    AND c.provider='openai' AND c.authType='apikey' ORDER BY c.id LIMIT 50`, [organizationId, at, at]);
  const model = settings?.estimator?.model;
  const diagnostics = ["better-sqlite3", "node:sqlite"].includes(db.driver)
    ? repository.inspectGuard({ organizationId, groupId }, at)
    : { window: null, ledger: null, capacity: null, coverage: "unknown", blockers: ["quota_storage_unavailable"] };
  const blockers = new Set(diagnostics.blockers);
  blockers.add("isolated_admission_required");
  const publicEstimator = settings?.estimator && {
    model, inputPaddingPercent: settings.estimator.inputPaddingPercent, maxBodyBytes: settings.estimator.maxBodyBytes,
    maxCompletionTokens: settings.estimator.maxCompletionTokens,
  };
  return response({
    nominalLimit: group.limit, safetyMargin: org.config.safetyMargin, models: group.models.slice(0, 100),
    policy: saved ? { state: currentPolicy ? "saved" : "requires_review", revision: saved.revision,
      source: settings.source, localCap: settings.localCap, maxCollectionAgeMs: settings.maxCollectionAgeMs,
      maxObservationTailMs: settings.maxObservationTailMs, maxReportingLagMs: settings.maxReportingLagMs,
      zeroAdditionalChargesRequired: settings.zeroAdditionalChargesRequired, estimator: publicEstimator ?? null } : null,
    risk: { version: guardRiskVersion(settings), accepted, acceptedAt: accepted ? acceptance.acceptedAt : null,
      externalUnknownAccepted: accepted && acceptance.externalUnknownAccepted === true },
    connections: connections.filter(row => validId(row.id)).map(row => ({
      id: row.id, label: typeof row.name === "string" && !/(?:sk-|bearer\s)/i.test(row.name) ? row.name.slice(0, 120) : null,
      active: row.isActive === 1, mode: row.mode,
      credential: model && row.mode === "quota_guard" ? readOpenAiGuardBinding(db, { connectionId: row.id, model, at, requireIssuance: true }).status : "configured",
    })),
    estimatorMethod: OPENAI_GUARD_ESTIMATE_METHOD,
    diagnostics: { ...diagnostics, blockers: [...blockers], admission: "not_available_on_dashboard", dispatch: "not_authorized" },
  });
}

const POLICY_FIELDS = ["action", "expectedRevision", "source", "localCap", "nominalLimit", "safetyMargin", "maxCollectionAgeMs",
  "maxObservationTailMs", "maxReportingLagMs", "estimator", "zeroAdditionalChargesRequired"];

function updateGuard(db, organizationId, groupId, input, now) {
  if (!readOrganization(db, organizationId, groupId)) return response({ code: "unsupported_quota_scope" }, 404);
  const context = { organizationId, groupId };
  const guard = createQuotaEnforcementRepository(db, { now, mode: "quota_guard" });
  if (input?.action === "save_policy" && hasOnly(input, POLICY_FIELDS) && Object.hasOwn(input, "expectedRevision") &&
      input.estimator && typeof input.nominalLimit === "number" && typeof input.safetyMargin === "number") {
    const { action: _action, ...policy } = input;
    guard.setGuardPolicy({ ...context, ...policy });
  // This page shows the first version's terms, so it cannot accept a shared-allowance policy.
  } else if (input?.action === "accept_risk" && input.version === QUOTA_GUARD_RISK_VERSION && hasOnly(input, ["action", "revision", "version", "accepted", "externalUnknownAccepted"])) {
    const { action: _action, ...consent } = input;
    guard.acceptGuardRisk({ ...context, ...consent });
  } else if (input?.action === "revoke_risk" && hasOnly(input, ["action", "revision"])) {
    guard.revokeGuardRisk({ ...context, revision: input.revision });
  } else if (input?.action === "protect_connection" && hasOnly(input, ["action", "connectionId", "mode", "acknowledged"]) &&
      validId(input.connectionId) && ["quota_guard", "quota_only"].includes(input.mode) && input.acknowledged === true) {
    (input.mode === "quota_guard" ? guard : createQuotaEnforcementRepository(db, { now, mode: "quota_only" }))
      .protectConnection(input.connectionId, organizationId, groupId);
  } else {
    return response({ code: "invalid_quota_guard_request" }, 400);
  }
  return response({ saved: true });
}

export function createGuardAdminApi({ resolveSession = getDashboardAuthSession, openRead = getAdapter,
  write = withDashboardWriter, now = Date.now } = {}) {
  return async function handle(request, organizationId, groupId) {
    const session = await resolveSession(request.cookies?.get("auth_token")?.value);
    if (session?.authenticated !== true) return response({ code: "authentication_required" }, 401);
    if (session.oidc || session.saml) return response({ code: "local_admin_required" }, 403);
    if (!validId(organizationId) || !validId(groupId)) return response({ code: "invalid_quota_guard_request" }, 400);
    try {
      if (request.method === "GET") {
        const db = await openRead();
        return (db.readTransaction ?? db.transaction).call(db, () => guardView(db, organizationId, groupId, now));
      }
      if (request.method !== "POST" || !sameOriginJson(request)) return response({ code: "invalid_quota_guard_origin" }, 403);
      const input = await readPayload(request);
      return await write(db => updateGuard(db, organizationId, groupId, input, now));
    } catch (error) {
      const code = error?.code;
      if (["policy_changed", "modality_conflict", "QUOTA_CREDENTIAL_CONFLICT", "unverified_binding",
        "guard_policy_unavailable"].includes(code)) return response({ code }, 409);
      if (error instanceof TypeError || error instanceof SyntaxError ||
          ["invalid_input", "unclassified_scope", "risk_acceptance_required", "unsupported_connection"].includes(code)) {
        return response({ code: "invalid_quota_guard_request" }, 400);
      }
      return response({ code: "quota_guard_unavailable" }, 503);
    }
  };
}
