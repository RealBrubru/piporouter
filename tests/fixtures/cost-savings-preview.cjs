// Synthetic fixture loader for a disposable preview clone with the Smart Router preview marker.
const { DatabaseSync } = require("node:sqlite");
const { randomUUID, createHash } = require("node:crypto");
const operation = process.argv[2];
if (!["seed", "fingerprint"].includes(operation)) throw new Error("Invalid fixture operation");
const db = new DatabaseSync("/app/data/db/data.sqlite", { readOnly: operation === "fingerprint" });
const run = (sql, ...values) => db.prepare(sql).run(...values);
const get = (sql, ...values) => db.prepare(sql).get(...values);
const marker = get("SELECT value FROM kv WHERE scope='smartRouterPreview' AND key='fixtureSet'")?.value;
if (marker !== '"synthetic-smart-router-fixtures-v2"') throw new Error("A disposable synthetic preview clone is required");
db.exec("PRAGMA foreign_keys=ON");
if (operation === "fingerprint") {
  if (get("PRAGMA integrity_check").integrity_check !== "ok" || get("PRAGMA foreign_key_check")) throw new Error("Fixture integrity check failed");
  const hash = createHash("sha256");
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
  for (const { name } of tables) {
    if (!/^\w+$/.test(name)) throw new Error("Unexpected table name");
    hash.update(JSON.stringify([name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
  }
  console.log(hash.digest("hex"));
  db.close();
  process.exit(0);
}

const DAY = 86_400_000;
const organizationId = "preview-costs";
const connectionId = "preview-costs-connection";
const model = "gpt-4o-mini";
const iso = value => new Date(value).toISOString();
const day = value => Date.parse(`${value}T00:00:00Z`);
const scope = source => JSON.stringify(["1d", source === "costs" ? ["line_item"] : ["api_key_id", "model", "project_id", "service_tier"], {}]);
const charge = value => [{ line_item: "fixture reported item", amount: { currency: "usd", value } }];

function putOrganization(id) {
  run(`INSERT INTO quotaOrganizations(id,provider,externalId,credentialRef,enabled,config)
    VALUES(?,'openai',?,'ref:preview-cost-key',1,?)`, id, "fixture-" + id, JSON.stringify({
    groups: [{ id: "preview-group", unit: "tokens", limit: 100000, models: [model] }],
    oidcReaders: [], timeZone: "UTC", renewalTime: "00:00", usageStaleAfterMs: 600000, costsStaleAfterMs: 600000,
  }));
}

function putBucket(source, start, rows, { partial = false, revision = 1 } = {}) {
  const from = start / 1000;
  const end = (start + DAY) / 1000;
  const window = { start: from, end: partial ? end - 3600 : end };
  const collectionId = randomUUID();
  const collectedAt = start + DAY + revision * 300_000;
  const key = [organizationId, source, scope(source)];
  run(`INSERT INTO quotaBuckets(organizationId,source,scope,bucketStart,bucketEnd,collectionId,collectedAt,data) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(organizationId,source,scope,bucketStart) DO UPDATE SET
    data=excluded.data, collectionId=excluded.collectionId,collectedAt=excluded.collectedAt`,
  ...key, from, end, collectionId, collectedAt, JSON.stringify({ version: 1, window, rows, dataAsOf: null }));
  run(`INSERT INTO quotaCollectionState(organizationId,source,scope,lastAttempt,lastSuccess) VALUES(?,?,?,?,?)
    ON CONFLICT(organizationId,source,scope) DO UPDATE SET lastAttempt=excluded.lastAttempt,lastSuccess=excluded.lastSuccess`,
  ...key, JSON.stringify({ window, startedAt: collectedAt, finishedAt: collectedAt, outcome: "success" }),
  JSON.stringify({ collectionId, window, collectedAt, dataAsOf: null }));
}

function putAttempt(start, sentModel, multiplier) {
  const requestId = randomUUID(), epochId = randomUUID(), attemptId = randomUUID();
  const at = start + 60000;
  run("INSERT INTO inferenceRequests(id,route,requestedModel,receivedAt) VALUES(?,'chat_completions',?,?)", requestId, sentModel, at);
  run(`INSERT INTO inferenceCoverageEpochs(id,instanceId,instrumentationVersion,route,operation,transport,openedAt,closedAt,barrierCertified)
    VALUES(?,?,'openai-direct-v3','chat_completions','chat','http',?,?,0)`, epochId, randomUUID(), at, at + 10);
  run(`INSERT INTO inferenceAttempts(id,requestId,epochId,provider,connectionId,purpose,organizationId,dispatchAt,state,outcome,version)
    VALUES(?,?,?,'openai',?,'primary',?,?,'closed','completed',5)`, attemptId, requestId, epochId, connectionId, organizationId, at + 1);
  const binding = { status: "configured", organizationId, validFrom: day("2026-11-26") };
  const counts = { quality: "measured", source: "provider", completeness: "complete", inputTokens: String(100 * multiplier),
    outputTokens: String(20 * multiplier), cachedInputTokens: String(40 * multiplier), reasoningTokens: String(5 * multiplier) };
  const events = [
    ["prepare", "prepared", null, {}], ["dispatch", "dispatch_possible", null, { sentModel, binding }],
    ["acknowledge", "response_observed", null, { source: "transport", providerAccepted: "unknown", httpStatus: 200 }],
    ["usage", "response_observed", null, counts], ["finish", "closed", "completed", { outcome: "completed" }],
  ];
  for (const [index, [kind, state, outcome, details]] of events.entries()) {
    run(`INSERT INTO inferenceAttemptEvents(attemptId,eventId,version,kind,state,outcome,occurredAt,knownAt,recordedAt,details)
      VALUES(?,?,?,?,?,?,?,?,?,?)`, attemptId, randomUUID(), index + 1, kind, state, outcome, at + index, at + index, at + index, JSON.stringify(details));
  }
}

db.exec("BEGIN IMMEDIATE");
try {
  putOrganization(organizationId);
  putOrganization("preview-empty");
  const first = day("2026-11-26");
  run(`INSERT INTO providerConnections(id,provider,authType,isActive,name,data,createdAt,updatedAt)
    VALUES(?,'openai','apikey',0,'Fixture cost connection',?,?,?)`,
  connectionId, JSON.stringify({ apiKey: "synthetic-cost-preview-credential" }), iso(first), iso(first));
  run("INSERT INTO quotaConnectionBindings(organizationId,connectionId,apiKeyId,validFrom) VALUES(?,?,?,?)",
    organizationId, connectionId, "fixture-api-1", first);
  for (const [index, amount] of ["0.0000042", "0", null, "-0.000003"].entries()) {
    const start = first + index * DAY;
    putAttempt(start, index === 2 ? "fixture-unpriced-model" : model, 100);
    putBucket("usage", start, [
      { model, project_id: "fixture-project", api_key_id: "fixture-api-1", service_tier: "incentivized-tier",
        incentive: "incentivized", input_tokens: 10000, output_tokens: 2000, num_model_requests: 1 },
      { model, project_id: "fixture-project", api_key_id: "fixture-external", service_tier: "default",
        incentive: "other", input_tokens: 18000, output_tokens: 6000, num_model_requests: 3 },
    ], { partial: index === 3 });
    if (index === 0) putBucket("costs", start, charge("0.0100"));
    if (amount !== null) putBucket("costs", start, charge(amount), { partial: index === 3, revision: 2 });
  }
  db.exec("COMMIT");
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
} finally { db.close(); }
