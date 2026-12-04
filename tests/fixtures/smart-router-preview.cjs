const { DatabaseSync } = require("node:sqlite");
const { createHash, createHmac } = require("node:crypto");
const operation = process.argv[2];
if (!["init", "refresh", "fingerprint"].includes(operation)) throw new Error("Invalid fixture operation");
const db = new DatabaseSync("/app/data/db/data.sqlite", { readOnly: operation === "fingerprint" });
db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000;");
const run = (query, ...params) => db.prepare(query).run(...params);
const get = (query, ...params) => db.prepare(query).get(...params);
const model = "fixture-smart-model";
const id = i => `a7000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const clock = Date.now();
const refresh = operation === "refresh";
const names = [
  "Atlas · Budget", "Harbor · Budget", "Mesa · Cooldown", "Park · Observation",
  "Orchard · Adaptive", "Cove · Unknown", "Grove · Unavailable", "Ridge · Quota Only", "Brook · Quota Guard",
  "Vale · Expired",
];
const credentials = i => "fixture-router-credential-" + i;
const mark = "synthetic-smart-router-fixtures-v2";
const hasFixtures = () => get("SELECT value FROM kv WHERE scope='smartRouterPreview' AND key='fixtureSet'")?.value === JSON.stringify(mark);
function checkIntegrity() {
  if (get("PRAGMA integrity_check").integrity_check !== "ok" || get("PRAGMA foreign_key_check")) throw new Error("Fixture integrity check failed");
}
if (operation === "fingerprint") {
  if (!hasFixtures()) throw new Error("Synthetic preview marker missing");
  checkIntegrity();
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
  const hash = createHash("sha256");
  for (const { name } of tables) {
    const condition = name === "kv" ? "WHERE NOT (scope='smartRouter' AND key='preferences')" : "";
    const rows = db.prepare('SELECT * FROM "' + name.replaceAll('"','""') + '" ' + condition + " ORDER BY rowid").all();
    hash.update(JSON.stringify([name, rows]));
  }
  console.log(hash.digest("hex"));
  db.close();
  process.exit(0);
}
db.exec("BEGIN IMMEDIATE");
try {
  if (!refresh) {
    run("INSERT INTO kv(scope,key,value) VALUES('smartRouterPreview','fixtureSet',?)", JSON.stringify(mark));
    for (let i=1; i<=names.length; i++) {
      const then = new Date(clock-20 * 60_000).toISOString();
      run(`INSERT INTO providerConnections(id,provider,authType,isActive,name,data,createdAt,updatedAt)
        VALUES(?,'openai','apikey',1,?,?,?,?)`, id(i), names[i-1],
        JSON.stringify({ apiKey: credentials(i) }), then, then);
    }
    for (const [i,name,ids] of [[101,"Smart Router demo",names.map((_,n)=>id(n+1))],
      [102,"Observation example",[id(4)]],[103,"No connections example",[]]]) {
      run(`INSERT INTO apiKeys(id,key,name,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy)
        VALUES(?,?,?,1,?,1,?,?)`, id(i), "fixture-router-api-" + i, name, new Date(clock).toISOString(),
        JSON.stringify(["openai/"+model]), JSON.stringify({ mode:"restricted", connectionIds:ids }));
    }
    if (process.env.JWT_SECRET !== "fixture-budget-dashboard-secret") throw new Error("Synthetic preview session required");
    const proof = createHmac("sha256", process.env.JWT_SECRET).update("piporouter:budget-simulation-binding:v1").digest();
    for (const [i,rate,padding] of [[1,"2",100],[2,"1",100],[3,"3",150],[5,"1",100]]) {
      const scopeId = "smart-example-" + i;
      const policy = { scopeId, name:names[i-1], revision:"p1", currency:"USD", mode:i===5 ? "adaptive_daily" : "fixed_daily",
        monthlyLimit:"10000000000", ...(i===5?{}:{dailyLimit:"2000000000"}), timeZone:"UTC", eligibleWeekdays:[0,1,2,3,4,5,6],
        zeroAdditionalChargesRequired:false };
      const tariff = { provider:"openai", model, revision:"t1", currency:"USD", priceKind:"standard",
        rates:{ input:rate, cachedInput:rate, cacheWrite:rate, output:rate, reasoning:rate } };
      const assignment = { revision:id(800+i), scopeId, policyRevision:"p1", tariffRevision:"t1",
        credentialMac:createHmac("sha256",proof).update(credentials(i)).digest("hex"),
        profile:{ model, inputPaddingPercent:padding, maxBodyBytes:4096, maxCompletionTokens:256 },
        acceptanceVersion:"estimated-spend-v1", acceptedAt:clock };
      run("INSERT INTO budgetPolicies(scopeId,revision,savedAt,configuration) VALUES(?,?,?,?)",scopeId,"p1",clock,JSON.stringify(policy));
      run("INSERT INTO budgetTariffs(scopeId,provider,model,revision,savedAt,tariff) VALUES(?,'openai',?,?,?,?)",
        scopeId,model,"t1",clock,JSON.stringify(tariff));
      run("INSERT INTO kv(scope,key,value) VALUES('budgetSimulationBindings',?,?)",id(i)+"/"+model,JSON.stringify(assignment));
    }
    run("INSERT INTO quotaEnforcementConnections(connectionId,mode) VALUES(?,'quota_only'),(?,'quota_guard')",id(8),id(9));
  } else if (!hasFixtures()) {
    throw new Error("Synthetic preview marker missing");
  }

  run("UPDATE providerConnections SET data=json_set(data,?,?) WHERE id=?", "$.modelLock_"+model, new Date(clock+86_400_000).toISOString(),id(3));
  for (const i of [1,2,3,4,5,7,8,9,10]) {
    const at = clock - (i === 10 ? 6 * 60_000 : 10);
    const failed = i === 7;
    const outcome = failed ? "provider_error" : "completed";
    const requestId=id(200+i), epochId=id(300+i), attemptId=id(400+i);
    run("DELETE FROM inferenceAttempts WHERE id=?",attemptId);
    run("DELETE FROM inferenceRequests WHERE id=?",requestId);
    run("DELETE FROM inferenceCoverageEpochs WHERE id=?",epochId);
    run("INSERT INTO inferenceRequests(id,route,requestedModel,receivedAt) VALUES(?,'chat_completions',?,?)",requestId,"openai/"+model,at);
    run(`INSERT INTO inferenceCoverageEpochs(id,instanceId,instrumentationVersion,route,operation,transport,openedAt,barrierCertified)
      VALUES(?,?,'openai-direct-v3','chat_completions','chat','http',?,0)`,epochId,id(550+i),at);
    run(`INSERT INTO inferenceAttempts(id,requestId,epochId,provider,connectionId,purpose,dispatchAt,state,outcome,version)
      VALUES(?,?,?,'openai',?,'primary',?,'closed',?,4)`,attemptId,requestId,epochId,id(i),at,outcome);
    for (const [j,kind,state,details] of [[1,"prepare","prepared",{}],[2,"dispatch","dispatch_possible",{ sentModel:model,binding:{ status:"unknown" } }],
      [3,"acknowledge","response_observed",{ httpStatus:failed ? 429 : 200,source:"transport",providerAccepted:"unknown" }],[4,"finish","closed",{ outcome }]]) {
      run(`INSERT INTO inferenceAttemptEvents(attemptId,eventId,version,kind,state,occurredAt,knownAt,recordedAt,details)
        VALUES(?,?,?,?,?,?,?,?,?)`,attemptId,id(600+i*5+j),j,kind,state,at,at,at,JSON.stringify(details));
    }
  }
  db.exec("COMMIT");
  checkIntegrity();
  console.log("Synthetic availability observations refreshed at " + new Date(clock).toISOString());
} catch (error) {
  if (db.isTransaction) db.exec("ROLLBACK");
  throw error;
} finally { db.close(); }
