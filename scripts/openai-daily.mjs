// Runs inside a container without network interfaces. Ingress and the single
// OpenAI egress are Unix sockets served by openai-daily/relay.py on the host.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

const DAY = 86_400_000;
// Upstream deadline for one submission. The relay, Hermes, Docker and systemd all allow longer.
const SUBMISSION_TIMEOUT_MS = 90_000;
// No dispatch in the last ten minutes of a window, so an answer cannot cross midnight.
const DRAIN_MARGIN_MS = 600_000;
const state = process.env.DAILY_STATE ?? "/state";
const root = join(state, "protected");
const file = join(root, "db/data.sqlite");
const admissionFile = join(state, "admission.json");
// Written by the host relay from the declared conventional stores.
const inventoryFile = join(state, "conventional-inventory.json");
const reply = (status, code) => Response.json({ error: { code } }, { status });
const readJson = path => JSON.parse(readFileSync(path, "utf8"));

async function status(settings) {
  let inventory = null;
  try { inventory = readJson(inventoryFile); } catch { /* The relay is not running. */ }
  const output = { model: settings.model, control: "estimated local cap; not the official OpenAI balance and not a no-charge guarantee",
    identity: { checkedWithProvider: "key accepted for the organization and project, at provisioning",
      declaredByOwner: ["key ID from the issuance response", "data sharing eligibility and tier", "list of conventional stores"] },
    conventionalInventory: inventory?.complete === true && Date.now() - inventory.observedAt < 60_000
      ? "current, " + inventory.stores + " store(s)" : "unavailable" };
  if (!existsSync(file)) return console.log(JSON.stringify({ ...output, state: "provisioning_required" }, null, 2));
  const { DatabaseSync } = await import("node:sqlite");
  const reader = new DatabaseSync(file, { readOnly: true });
  const all = (sql, ...params) => reader.prepare(sql).all(...params);
  try {
    const now = Date.now();
    const today = now - now % DAY;
    const admission = existsSync(admissionFile) ? readJson(admissionFile) : null;
    const policy = JSON.parse(all("SELECT settings FROM quotaGuardPolicies LIMIT 1")[0]?.settings ?? "null");
    const rows = all(`SELECT state, submission, measured FROM quotaEnforcementDecisions
      WHERE windowStart=? AND state NOT IN ('denied','released')`, today);
    const sum = (kind, value) => String(rows.filter(row => row.state === kind).reduce((total, row) => total + BigInt(value(row)), 0n));
    const open = admission?.state === "sealed" && now >= admission.windowStart && now < admission.windowEnd;
    console.log(JSON.stringify({ ...output,
      admission: open ? "open" : admission?.state === "sealed" ? "closed until " + new Date(admission.windowStart > now
        ? admission.windowStart : admission.windowEnd).toISOString() : "closed: " + (admission?.reason ?? "not started"),
      window: admission?.windowStart ? new Date(admission.windowStart).toISOString().slice(0, 10) : null,
      localCapTokens: policy?.localCap ?? null,
      today: { measuredTokens: sum("measured", row => row.measured),
        unresolvedEstimatedTokens: sum("dispatch_possible", row => JSON.parse(row.submission).estimate.tokens),
        submissions: rows.length },
      unresolvedAllTime: all("SELECT COUNT(*) AS count FROM quotaEnforcementDecisions WHERE state='dispatch_possible'")[0].count,
      openEpochs: all("SELECT COUNT(*) AS count FROM inferenceCoverageEpochs WHERE closedAt IS NULL")[0].count,
    }, null, 2));
  } finally {
    reader.close();
  }
}

async function main() {
  const settings = readJson(join(state, "settings.json"));
  const command = process.argv[2] ?? "serve";
  if (command === "status") return status(settings);
  if (command !== "serve") throw new Error("configuration");
  const { createGuardPilotListener } = await import("../src/lib/quota/guardPilotListener.js");
  const { protectedGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const { createProtectedGateway } = await import("../src/lib/routing/protectedGateway.js");

  // The container resolves api.openai.com to loopback. TLS stays end to end.
  const egress = createServer(socket => {
    const upstream = connect(join(state, "egress.sock"));
    for (const end of [socket, upstream]) end.on("error", () => { socket.destroy(); upstream.destroy(); });
    socket.pipe(upstream).pipe(socket);
  });
  await new Promise((resolve, reject) => egress.once("error", reject).listen(443, "127.0.0.1", resolve));

  let db, gateway, closed = "openai_daily_provisioning_required", stopping = false;
  let admission = { state: "closed", reason: closed };
  if (existsSync(file)) {
    try {
      db = await openQuotaPilotWriter(protectedGatewayFile(root), { manageSignals: false });
      const fleet = JSON.parse(db.get("SELECT value FROM kv WHERE scope='quotaGuardPilot' AND key='routerFleet'").value);
      if (fleet.connectionIds.length !== 1 || fleet.profile.model !== settings.model.replace(/^openai\//, "") ||
          fleet.profile.maxCompletionTokens !== settings.maxCompletionTokens) throw new Error("settings_do_not_match_provisioning");
      const windowStart = (Math.floor(Date.now() / DAY) + 1) * DAY;
      if (!fleet.credentialInventory) throw new Error("provisioning_outdated");
      gateway = await createProtectedGateway({ db, conventionalCredentialInventory: () => readJson(inventoryFile),
        mode: "quota_guard", expectedKeyId: "pilot-local", timeoutMs: SUBMISSION_TIMEOUT_MS, drainMarginMs: DRAIN_MARGIN_MS });
      admission = { state: "sealed", windowStart, windowEnd: windowStart + DAY };
      closed = null;
    } catch (error) {
      await gateway?.close();
      db?.close();
      db = gateway = undefined;
      closed = "openai_daily_admission_closed";
      const reason = /^[a-z_]{1,80}$/.test(error?.message) ? error.message
        : /unrecovered owner/.test(error?.message) ? "unrecovered_owner_epoch" : "startup_failed";
      admission = { state: "closed", reason };
      console.warn("Admission is closed: " + reason);
    }
  }
  writeFileSync(admissionFile, JSON.stringify(admission), { mode: 0o600 });

  const listener = createGuardPilotListener({ handle(request) {
    if (stopping) return reply(503, "openai_daily_stopped");
    return gateway ? gateway.handle(request) : reply(503, closed);
  } }, { maxBodyBytes: settings.bodyBytes });
  const socket = join(state, "ingress.sock");
  rmSync(socket, { force: true });
  await new Promise((resolve, reject) => listener.once("error", reject).listen(socket, resolve));
  console.log("OpenAI daily gateway ready. " + (gateway ? "Window opens " + new Date(admission.windowStart).toISOString() : "Admission closed."));
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, async () => {
    if (stopping) return;
    stopping = true;
    // Ingress closes first. Submissions already accepted finish and are accounted.
    const drained = new Promise(resolve => listener.close(resolve));
    listener.closeIdleConnections();
    writeFileSync(admissionFile, JSON.stringify({ state: "closed", reason: "stopped" }), { mode: 0o600 });
    try {
      await gateway?.close();
      // Give finished answers time to reach their client.
      await Promise.race([drained, new Promise(resolve => setTimeout(resolve, 5_000))]);
    } catch {
      // The epoch stays open, so the next start keeps admission closed.
      process.exitCode = 1;
      console.warn("Shutdown needs offline inspection.");
    } finally {
      db?.close();
      egress.close();
      listener.closeAllConnections();
      process.exit(process.exitCode ?? 0);
    }
  });
}

main().catch(() => {
  console.error("OpenAI daily startup failed.");
  process.exitCode = 1;
});
