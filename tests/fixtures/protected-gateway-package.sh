#!/bin/sh
# Execute only with no provider egress and disposable synthetic SQLite.
set -eu
umask 077
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
test -f scripts/quota-guard-pilot.mjs
test -f scripts/budget-manager-pilot.mjs
test -f scripts/protected-gateway-recovery.mjs
node --no-warnings --input-type=module <<'FIXTURE' > "$work/input.json"
console.log(JSON.stringify({
  model: "gpt-5.4-nano", localApiKey: "pr-protected-" + "a".repeat(64), allowColdStart: true,
  connections: [{providerApiKey:"fixture-only",acceptLiveSpend:true,acceptanceVersion:"estimated-spend-live-v1",
    profile:{inputPaddingPercent:150,maxBodyBytes:2048,maxCompletionTokens:32}}],
  policy:{scopeId:"fixture-budget",mode:"fixed_daily",revision:"p1",currency:"USD",monthlyLimit:"10000000",
    dailyLimit:"1000000",timeZone:"UTC",eligibleWeekdays:[0,1,2,3,4,5,6],zeroAdditionalChargesRequired:false},
  tariff:{revision:"t1",currency:"USD",priceKind:"standard",
    rates:{input:"0.20",cachedInput:"0.02",cacheWrite:"0.20",output:"1.25",reasoning:"1.25"}}
}));
FIXTURE
DATA_DIR="$work/inert" node --no-warnings scripts/budget-manager-pilot.mjs init "$work/protected" < "$work/input.json" > "$work/init.log" 2>&1 || {
  tail -15 "$work/init.log" >&2
  exit 1
}
DATA_DIR="$work/inert" node --no-warnings scripts/protected-gateway-recovery.mjs "$work/protected" --confirmed-owner-stopped
node --no-warnings - "$work/protected/db/data.sqlite" <<'CHECK'
const { DatabaseSync } = require("node:sqlite");
const assert = require("node:assert/strict");
const db = new DatabaseSync(process.argv[2], {readOnly:true});
assert.equal(db.prepare("SELECT count(*) AS n FROM inferenceAttempts").get().n,0);
assert.equal(db.prepare("SELECT count(*) AS n FROM budgetCommitments").get().n,0);
assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
console.log("Packaged protected gateway provisioning and recovery validated offline.");
CHECK

DATA_DIR="$work/inert" node --no-warnings --input-type=module - "$work/protected" <<'LOOPBACK'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
registerHooks({ resolve(specifier, context, next) {
  const source = specifier.startsWith("@/") ? "src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? specifier : null;
  return next(source ? pathToFileURL(join(process.cwd(), source.endsWith(".js") ? source : source + ".js")).href : specifier, context);
} });
const { createProtectedGateway } = await import("./src/lib/routing/protectedGateway.js");
const { openQuotaPilotWriter } = await import("./src/lib/quota/openAiQuotaPilot.js");
const root = process.argv[2];
const db = await openQuotaPilotWriter(join(root, "db/data.sqlite"), { manageSignals: false });
let sent = 0;
const upstream = createServer((req, res) => {
  sent++;
  req.resume();
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ model:"gpt-5.4-nano", choices:[{ message:{ role:"assistant", content:"OK" }, finish_reason:"stop" }],
    usage:{ prompt_tokens:12, completion_tokens:4, total_tokens:16,
      prompt_tokens_details:{ cached_tokens:0 }, completion_tokens_details:{ reasoning_tokens:0 } } }));
});
await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
let gateway;
try {
  gateway = await createProtectedGateway({ db, conventionalDb:{ all:() => [] }, mode:"budget_manager",
    expectedKeyId:"budget-pilot-local", budgetProofKey:readFileSync(join(root, "proof-key")),
    loopbackOrigin:"http://127.0.0.1:" + upstream.address().port });
  const response = await gateway.handle(new Request("http://127.0.0.1/v1/chat/completions", {
    method:"POST", headers:{ authorization:"Bearer pr-protected-" + "a".repeat(64), "content-type":"application/json" },
    body:JSON.stringify({ model:"openai/gpt-5.4-nano", messages:[{ role:"user", content:"fixture" }], max_completion_tokens:32 }),
  }));
  assert.equal(response.status,200,await response.clone().text());
  assert.equal((await response.json()).choices[0].message.content,"OK");
  assert.equal(sent,1);
  assert.equal(db.get("SELECT state FROM budgetCommitments").state,"measured");
  assert.equal(db.get("SELECT COUNT(*) AS count FROM inferenceAttemptEvents WHERE kind='dispatch'").count,1);
  console.log("Packaged protected gateway dispatched and settled one synthetic loopback response.");
} finally {
  await gateway?.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  db.close();
}
LOOPBACK
