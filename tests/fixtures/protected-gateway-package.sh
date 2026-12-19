#!/bin/sh
# Execute only with no provider egress and disposable synthetic SQLite.
set -eu
umask 077
work=$(mktemp -d)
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
