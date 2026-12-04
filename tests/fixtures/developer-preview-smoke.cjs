const assert = require("node:assert/strict");
const { statSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");

const base = "http://127.0.0.1:20128";
const mode = process.argv[2];
const fixtureName = "Developer Preview persistence fixture";
assert(["create", "check"].includes(mode));

async function request(path, status, init) {
  const response = await fetch(base + path, { redirect: "manual", ...init });
  assert.equal(response.status, status, path);
  return response;
}

function post(value, headers) {
  return { method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(value) };
}

async function main() {
  await request("/api/health", 200);
  await request("/api/auth/login", 401, post({ password: "fixture-invalid-password" }));
  const login = await request("/api/auth/login", 200, post({ password: process.env.INITIAL_PASSWORD }));
  const cookie = login.headers.getSetCookie().find(value => value.startsWith("auth_token="))?.split(";")[0];
  assert(cookie);
  const headers = { cookie };

  for (const route of ["/api/settings", "/api/keys", "/api/budgets", "/api/smart-router", "/api/cost-savings"]) {
    await request(route, 401);
    await request(route, 200, { headers });
  }
  const settings = await (await request("/api/settings", 200, { headers })).json();
  for (const key of ["requireLogin", "requireApiKey"]) assert.equal(settings[key], true, key);
  for (const key of ["cloudEnabled", "tunnelEnabled", "tailscaleEnabled", "enableObservability"]) {
    assert.equal(settings[key], false, key);
  }

  for (const name of ["endpoint", "providers", "usage", "quota-manager", "budgets", "smart-router", "cost-savings"]) {
    await request("/dashboard/" + name, 200, { headers });
  }
  await request("/api/version/update", 503, { method: "POST", headers });
  await request("/api/tunnel/enable", 503, { method: "POST", headers });
  for (const provider of ["gemini", "gemini-cli", "antigravity", "iflow"]) {
    await request("/api/oauth/" + provider + "/authorize", 503, { headers });
  }

  const chat = { model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "Synthetic authorization fixture." }] };
  await request("/v1/chat/completions", 401, post(chat));
  await request("/v1/chat/completions", 401, post(chat, { authorization: "Bearer invalid" }));
  if (mode === "create") await request("/api/keys", 201, post({ name: fixtureName }, headers));
  const { keys } = await (await request("/api/keys", 200, { headers })).json();
  assert.equal(keys.filter(row => row.name === fixtureName).length, 1);

  const file = "/app/data/db/data.sqlite";
  assert.equal(statSync("/app/data").mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal(db.prepare("SELECT value FROM _meta WHERE key='schemaVersion'").get().value, "6");
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("SELECT count(*) AS count FROM providerConnections").get().count, 0);
  assert.equal(db.prepare("SELECT count(*) AS count FROM inferenceAttempts").get().count, 0);
  db.close();
  console.log(`Developer Preview ${mode}: health, authentication, seven modules, disabled integrations, and SQLite schema 006 passed.`);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
