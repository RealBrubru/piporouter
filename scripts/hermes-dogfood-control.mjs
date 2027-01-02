// The Dashboard's only way into the gateway: a private Unix socket with a closed set of operations.
// It reads the state, describes a change, applies one the owner confirmed, and updates the daily summary.
// An incompatible change to these operations needs a new number in scripts/developer-preview/dashboard-control.
// It never returns or accepts a credential, sends an inference, runs a command or edits a ledger entry.
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { applyChange, changedResource, describeChange, provisioned } from "./hermes-dogfood-changes.mjs";
import { readOperationalStatus, readSettings } from "./hermes-dogfood-status.mjs";

const CONFIRMATION_TTL = 5 * 60_000, MAX_CONFIRMATIONS = 128;
const DAY = 86_400_000, MAX_BODY = 4096, MAX_ROWS = 16 * 1024 * 1024;
const refuse = code => { throw new Error(code); };
const reasonOf = text => {
  const until = /^closed until (.+)$/.exec(text ?? "");
  return text === null ? null : { code: until ? "closed_until" : text.replaceAll(" ", "_"), ...(until ? { until: Date.parse(until[1]) } : {}) };
};

/** What the Dashboard shows. Unknown values are null and never zero. */
export async function readResources(state, lanes = {}, at = Date.now()) {
  const settings = readSettings(state), status = await readOperationalStatus(state);
  const policyOf = type => describeChange(state, { type }).catch(() => null);
  const resources = [];
  for (const { resource, model, available, reason } of status.resources) {
    const exists = provisioned(state, resource);
    // The lane knows why it is closed, for example after an exit that needs recovery.
    const lane = exists && lanes[resource]?.reason ? lanes[resource].reason() : null;
    const closed = lane === "admission_previous_commitments_unresolved" ? "unresolved_submission" : lane;
    const common = { resource, model, provisioned: exists, available: exists && available && closed === null,
      reason: !exists ? { code: "provisioning_required" } : reasonOf(closed ?? reason), renewsAt: at - at % DAY + DAY };
    if (!exists) resources.push(common);
    else if (resource === "openrouter") {
      const policy = await policyOf("openrouter_limits");
      resources.push({ ...common, limits: policy?.current ?? null, used: status.budgetUsedNanoUsd, submissions: status.submissions,
        evidenceValidUntil: status.executionEvidence.length ? Math.min(...status.executionEvidence.map(row => row.validUntil)) : null, pending: status.unsettled });
    } else if (resource === "openai") {
      const policy = await policyOf("openai_policy"), { capacity, today, usageReportedAt = null, unresolvedAllTime = null, retainedAllTime = null } = status.openai;
      resources.push({ ...common, policy: policy?.current ?? null, allowance: policy?.allowance ?? null, local: capacity?.localTokens ?? null,
        organization: capacity?.organizationTokens ?? null, today: today ? { submissions: today.submissions, measuredTokens: today.measuredTokens } : null,
        usageReportedAt, pending: unresolvedAllTime, retained: retainedAllTime });
    } else {
      const { limitsUsd = null, calculatedUsd = null, grant = null, submissionsToday = null, unresolvedAllTime = null, retainedAllTime = null } = status.openaiCredits;
      resources.push({ ...common, limitsUsd, calculatedUsd, grant, submissionsToday, pending: unresolvedAllTime, retained: retainedAllTime });
    }
  }
  const usable = resources.filter(item => item.available).map(item => item.resource);
  return { at, resources, automatic: { ...status.automatic, configured: Array.isArray(settings.automatic?.order) ? settings.automatic.order : [],
    next: status.automatic.order?.find(name => usable.includes(name)) ?? null },
    conventionalStoresDeclared: Array.isArray(settings.openai?.conventionalStores) && settings.openai.conventionalStores.length > 0 };
}

/** Collector rows of one UTC day, read by the host relay with the same code as ./manage summary. */
function collectorRows(state, day) {
  return new Promise((resolve, reject) => {
    const socket = connect(join(state, "summary.sock")), chunks = [];
    let bytes = 0;
    const fail = () => { socket.destroy(); reject(new Error("collector_unavailable")); };
    socket.setTimeout(90_000, fail);
    socket.once("error", fail);
    socket.once("connect", () => socket.end(day + "\n"));
    socket.on("data", chunk => { bytes += chunk.length; if (bytes > MAX_ROWS) fail(); else chunks.push(chunk); });
    socket.once("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks))); } catch { fail(); } });
  });
}

export function createControl({ state, lanes, readRows = collectorRows, now = Date.now }) {
  const confirmations = new Map();
  const reopenState = resource => {
    const lane = lanes[resource];
    if (!lane) refuse("restart_required");
    const snapshot = lane.snapshot();
    if (snapshot.reason === null || ["starting", "changing", "stopped", "unrecovered_owner_epoch", "unresolved_submission"].includes(snapshot.reason)) {
      refuse("reopen_unavailable");
    }
    return JSON.stringify(snapshot);
  };
  let changing = false, summarizing = false;
  const operations = {
    resources: () => readResources(state, lanes),
    async preview({ change }) {
      const { unchanged, current, proposed, allowance = null, terms, basis } = await describeChange(state, change);
      const resource = changedResource(change), order = readSettings(state).automatic?.order;
      const laneState = change.type === "reopen" ? reopenState(resource) : null;
      if (change.type === "retain_unresolved" && lanes[resource]?.reason?.() === "unrecovered_owner_epoch") refuse("recovery_required");
      const confirmation = randomBytes(32).toString("hex"), at = now();
      for (const [token, plan] of confirmations) if (plan.expiresAt <= at) confirmations.delete(token);
      if (confirmations.size >= MAX_CONFIRMATIONS) confirmations.delete(confirmations.keys().next().value);
      confirmations.set(confirmation, { change: JSON.stringify(change), basis, laneState, expiresAt: at + CONFIRMATION_TTL });
      return { resource, unchanged, current, proposed, allowance, terms, confirmation,
        // An approval covers the exact policy of each resource, so a change ends it.
        endsAutomaticApproval: !["reopen", "retain_unresolved"].includes(change.type) && resource !== null && Array.isArray(order) && order.includes(resource) };
    },
    async apply({ change, confirmation, accepted }) {
      if (accepted !== true || typeof confirmation !== "string" || !/^[a-f0-9]{64}$/.test(confirmation)) refuse("confirmation_required");
      if (changing) refuse("change_in_progress");
      changing = true;
      try {
        const plan = confirmations.get(confirmation);
        if (!plan || plan.change !== JSON.stringify(change)) refuse("state_changed");
        confirmations.delete(confirmation);
        const fresh = () => { if (now() >= plan.expiresAt) refuse("state_changed"); };
        const { basis } = await describeChange(state, change);
        if (plan.basis !== basis) refuse("state_changed");
        const resource = changedResource(change);
        const run = () => applyChange(state, change, basis, fresh);
        const recheck = () => {
          fresh();
          if (change.type === "reopen" && plan.laneState !== reopenState(resource)) refuse("state_changed");
        };
        fresh();
        if (resource === null) await run();
        else if (!lanes[resource]) refuse("restart_required");
        else await lanes[resource].suspend(run, recheck);
        console.log("Dashboard change applied: " + change.type + ".");
        return { applied: true };
      } finally { changing = false; }
    },
    async summary({ day }) {
      const { buildDailySummary, readLedgers, saveDailySummary, summaryDay } = await import("../src/lib/cost/dailySummary.js");
      const at = Date.now(), dayStart = summaryDay(day);
      if (dayStart === null || dayStart > at) refuse("invalid_summary_day");
      if (summarizing) refuse("change_in_progress");
      if (!provisioned(state, "openrouter")) refuse("resource_not_provisioned");
      summarizing = true;
      try {
        const { dayStart: collectedDay, ...collected } = await readRows(state, day);
        if (collectedDay !== dayStart) refuse("collector_unavailable");
        const now = Date.now();
        saveDailySummary(join(state, "protected"), buildDailySummary({ dayStart, at: now, collected, ledgers: readLedgers(state, dayStart, now) }));
        return { day };
      } finally { summarizing = false; }
    },
  };
  return async (method, path, body) => {
    const name = path.slice(1);
    if (!Object.hasOwn(operations, name) || method !== (name === "resources" ? "GET" : "POST")) return { status: 404, body: { code: "unknown_operation" } };
    try {
      return { status: 200, body: await operations[name](name === "resources" ? undefined : body && typeof body === "object" ? body : {}) };
    } catch (error) {
      const known = /^[a-z][a-z_]{0,79}$/.test(error?.message);
      return { status: !known ? 500 : error.message.startsWith("invalid_") || error.message === "confirmation_required" ? 400 : 409,
        body: { code: known ? error.message : "operation_failed" } };
    }
  };
}

export async function startControl({ state, lanes }) {
  const handle = createControl({ state, lanes });
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
    const send = ({ status, body }) => {
      if (res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      res.end(JSON.stringify(body));
    };
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > MAX_BODY) return send({ status: 413, body: { code: "invalid_change" } });
        chunks.push(chunk);
      }
      let body = null;
      if (bytes) try { body = JSON.parse(Buffer.concat(chunks)); } catch { return send({ status: 400, body: { code: "invalid_change" } }); }
      send(await handle(req.method, req.url, body));
    } catch { send({ status: 500, body: { code: "operation_failed" } }); }
  });
  const folder = join(state, "control"), socket = join(folder, "admin.sock");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  rmSync(socket, { force: true });
  await new Promise((resolve, reject) => server.once("error", reject).listen(socket, resolve));
  chmodSync(socket, 0o600);
  return server;
}
