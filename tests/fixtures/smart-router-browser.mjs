import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";

const base = process.argv[2];
const screenshots = process.argv[3];
const fixtureTool = process.argv[4];
const container = process.argv[5];
const fixture = operation => execFileSync("bash", [fixtureTool, container, operation], { encoding: "utf8" }).trim();
const origin = new URL(base).origin;
assert.equal(new URL(base).hostname, "127.0.0.1");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE,
  args: ["--disable-background-networking", "--disable-sync", "--no-first-run"] });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1050 }, colorScheme: "light",
    serviceWorkers: "block" });
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const api = base + "/api/smart-router";
  const headers = { origin, "x-smart-router-admin": "1" };
  assert.equal((await context.request.get(api)).status(), 401);
  assert.equal((await context.request.post(base + "/api/auth/login", { data: { password: "fixture-dashboard" } })).status(), 200);
  assert.equal((await context.request.post(api, { headers: { ...headers, origin: "https://other.invalid" }, data: { action: "simulate" } })).status(), 403);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const main = page.locator("main");
  const button = name => main.getByRole("button", { name });
  const waitText = phrase => main.getByText(phrase, { exact: true }).first().waitFor();
  const id = value => page.locator("#router-" + value);
  const selectLabel = (selector, label) => id(selector).selectOption({ label });
  const connection = (n) => `a7000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  async function submit(buttonName, action) {
    const awaited = page.waitForResponse(r => r.url() === api && r.request().method() === "POST" &&
      r.request().postDataJSON()?.action === action);
    await button(buttonName).click();
    const response = await awaited;
    assert.equal(response.status(), 200, JSON.stringify(await response.json()));
    return response.json();
  }

  async function save() {
    const before = fixture("fingerprint");
    const result = await submit("Save preferences", "save_preferences");
    assert.equal(fixture("fingerprint"), before);
    return result;
  }
  async function simulate(buttonName = "Simulate") {
    fixture("refresh");
    const before = fixture("fingerprint");
    const result = await submit(buttonName, "simulate");
    assert.equal(fixture("fingerprint"), before);
    assert.equal(result.plan.dispatch, "not_authorized");
    return result;
  }

  assert.equal((await page.goto(base + "/dashboard/smart-router")).status(), 200);
  const nav = await page.locator("nav a").evaluateAll(links => links.map(link => link.getAttribute("href")));
  assert.equal(nav[nav.indexOf("/dashboard/budgets") + 1], "/dashboard/smart-router");
  await waitText("Administrative simulation only");
  assert.equal(await id("strategy").inputValue(), "priority_order");
  assert.equal(await main.getByRole("checkbox", { name: "Consider possible monetary charges" }).isChecked(), false);

  for (const label of ["Harbor · Budget", "Atlas · Budget"]) {
    await selectLabel("connection", label);
    await button("Add to priority").click();
  }
  await button("Move up").last().click();
  for (const mode of ["Budget Manager", "Quota Guard", "Observation"]) await main.getByRole("checkbox", { name: mode, exact: true }).check();
  await main.getByRole("checkbox", { name: "Consider possible monetary charges" }).check();
  const saved = await save();
  assert.deepEqual(saved.preferences.priorityOrder, [connection(1), connection(2)]);
  await page.reload();
  await waitText("Atlas · Budget");
  await selectLabel("key", "Smart Router demo");
  await id("model").fill("openai/fixture-smart-model");
  await id("text").fill("A short synthetic message.");
  await id("output").fill("16");
  let result = await simulate();
  assert.deepEqual(result.plan.order, [1,2,4].map(connection));
  assert.equal(result.plan.dispatch, "not_authorized");
  await waitText("Proposed order");
  await waitText("Simulated path");
  await waitText("The accounting day has not been opened.");
  await waitText("No recent direct response is recorded.");
  await waitText("Connection marked unavailable.");
  await waitText("Observed unavailable");
  await waitText("Evidence expired");
  await waitText("No direct evidence");
  await waitText("Last direct response");
  await waitText("Priorities order eligible connections. Key permissions still control access.");
  assert.equal(result.plan.considered.find(row => row.connectionId === connection(10)).evidence.availability, "stale");
  assert.ok(result.plan.considered.find(row => row.connectionId === connection(10)).evidence.availabilityObservedAt);
  assert.equal(result.plan.considered.find(row => row.connectionId === connection(6)).evidence.availabilityObservedAt, null);
  await waitText("Requires revalidation");
  await waitText("Operational path unavailable");
  assert.equal(result.plan.considered.find(row => row.connectionId === connection(6)).evidence.availability, "unknown");
  assert.equal(result.plan.considered.find(row => row.connectionId === connection(7)).evidence.availability, "unavailable");
  assert.doesNotMatch(JSON.stringify(result), /fixture-router-credential|fixture-router-api|synthetic message|credentialMac|comparisonKey/);

  await button("Move up").last().click();
  await save();
  assert.deepEqual((await simulate()).plan.order, [2,1,4].map(connection));
  await button("Move up").last().click();
  await save();

  await id("strategy").selectOption("quota_first");
  await save();
  result = await simulate();
  assert.deepEqual(result.plan.order, [1,2,4].map(connection));
  await id("strategy").selectOption("lowest_estimated_cost");
  await save();
  result = await simulate();
  assert.deepEqual(result.plan.order, [2,1].map(connection));
  const costA = BigInt(result.plan.considered[0].evidence.comparableAmountNanoUsd);
  const costB = BigInt(result.plan.considered[1].evidence.comparableAmountNanoUsd);
  assert.ok(costA > costB && costB > 0n);
  assert.ok(result.plan.considered.find(row => row.connectionId === connection(3)).reasons.includes("connection_in_cooldown"));
  await waitText("Estimated cost");
  assert.match(await main.innerText(), /USD\s+0\.000[1-9]/);
  await page.waitForFunction(() => !document.documentElement.classList.contains("dark"));
  assert.equal(await main.evaluate(element => element.scrollWidth <= element.clientWidth), true);
  await page.screenshot({ path: screenshots + "/smart-router-light.png", fullPage: true });

  await selectLabel("key", "Observation example");
  result = await simulate();
  assert.equal(result.plan.state, "no_comparable_estimates");
  await waitText("No comparable cost estimates.");
  await selectLabel("key", "No connections example");
  assert.equal((await simulate()).plan.state, "no_eligible_candidate");
  await waitText("No eligible connections.");

  await selectLabel("key", "Smart Router demo");
  await main.getByRole("checkbox", { name: "Require zero additional charges" }).check();
  await waitText("Zero additional charges takes precedence over monetary permission. Only Quota Only can qualify.");
  await save();
  result = await simulate();
  assert.equal(result.plan.state, "no_eligible_candidate");
  await main.getByRole("checkbox", { name: "Require zero additional charges" }).uncheck();
  await save();
  await simulate();

  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
  await page.setViewportSize({ width: 375, height: 844 });
  assert.equal(await main.evaluate(element => element.scrollWidth <= element.clientWidth), true);
  await context.addCookies([{ name: "locale", value: "pt-BR", url: base }]);
  await page.reload();
  await waitText("Somente simulação administrativa");
  await waitText("Preferências de roteamento");
  await selectLabel("key", "Smart Router demo");
  await id("model").fill("openai/fixture-smart-model");
  await id("text").fill("Texto de exemplo sintético.");
  assert.equal((await simulate("Simular")).plan.state, "planned");
  await waitText("Ordem proposta");
  await main.getByText("Envio não autorizado").first().waitFor();
  await waitText("Caminho simulado");
  assert.equal(await main.evaluate(element => element.scrollWidth <= element.clientWidth), true);
  await page.screenshot({ path: screenshots + "/smart-router-dark-mobile.png", fullPage: true });
  assert.deepEqual(errors, []);
  console.log("Chromium validated three strategies, priority persistence, local authentication, USD precision, diagnostics, light and dark themes, mobile layout, English and Portuguese.");
} finally { await browser.close(); }
