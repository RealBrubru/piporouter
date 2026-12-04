import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const base = process.argv[2];
assert.equal(new URL(base).hostname, "127.0.0.1");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, colorScheme: "light" });
  await context.route("**/*", route => new URL(route.request().url()).origin === new URL(base).origin ? route.continue() : route.abort());
  const privateResponse = await context.request.get(base + "/api/budgets", {
    headers: { authorization: "Bearer fixture-inference-key" },
  });
  assert.equal(privateResponse.status(), 401);
  const login = await context.request.post(base + "/api/auth/login", { data: { password: "fixture-dashboard" } });
  assert.equal(login.status(), 200);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const pagePath = base + "/dashboard/budgets";
  let responsePath;
  const main = page.locator("main");
  const field = name => main.locator(`[name="${name}"]`);
  const button = name => main.getByRole("button", { name, exact: true });
  const view = async () => {
    const result = await context.request.get(responsePath);
    assert.equal(result.status(), 200);
    assert.match(result.headers()["cache-control"], /private, no-store/);
    return result.json();
  };
  const waitMutation = async (name, predicate) => {
    const changed = page.waitForResponse(async result => result.url() === responsePath &&
      result.request().method() === "GET" && result.ok() && predicate(await result.json()));
    await button(name).click();
    await changed;
  };

  assert.equal((await page.goto(pagePath)).status(), 200);
  await page.locator('a[href="/dashboard/budgets"]:visible').waitFor();
  await page.locator('a[href="/dashboard/quota-manager"]:visible').waitFor();
  await field("name").fill("Synthetic accounting");
  assert.equal(await field("scopeId").count(), 0);
  await field("monthlyAmount").fill("60.000000001");
  await field("mode").selectOption("adaptive_daily");
  await button("Select Monday through Friday").click();
  assert.deepEqual(await field("weekday").evaluateAll(inputs => inputs.filter(item => item.checked).map(item => Number(item.value))), [1, 2, 3, 4, 5]);
  await button("Select all days").click();
  assert.equal(await field("weekday").evaluateAll(inputs => inputs.filter(item => item.checked).length), 7);
  await field("weekday").nth(0).uncheck();
  const saved = page.waitForResponse(result => result.url() === base + "/api/budgets" &&
    result.request().method() === "POST" && result.ok());
  await button("Save budget").click();
  const { scopeId } = await (await saved).json();
  assert.match(scopeId, /^[a-f0-9-]{36}$/);
  responsePath = base + "/api/budgets?scopeId=" + scopeId;
  await main.getByText("Next adaptive allocation (projection)", { exact: true }).first().waitFor();
  const adaptive = await view();
  assert.equal(adaptive.policy.monthlyLimit, "60000000001");
  const displayed = label => main.locator("dl").first().locator("dt").filter({ hasText: label }).locator("+dd");
  const details = main.locator("details").filter({ has: page.getByText("Technical details and exact amounts", { exact: true }) });
  assert.equal(await displayed("Monthly budget (USD)").innerText(), "$60.00");
  await details.locator("summary").click();
  assert.equal(await details.locator("code").innerText(), scopeId);
  assert.equal(await details.locator("dt").filter({ hasText: "Monthly budget (USD)" }).locator("+dd").innerText(), "$60.000000001");
  assert.equal(adaptive.policy.eligibleWeekdays.includes(0), false);
  assert.equal(adaptive.diagnostics.providerCreditBalance, null);
  assert.equal(adaptive.diagnostics.providerReportedCharge, null);
  assert.equal(adaptive.diagnostics.opening, null);
  assert.match(await main.locator("dt").filter({ hasText: "Provider credit balance" }).locator("+dd").innerText(), /Unknown/);

  await field("mode").selectOption("fixed_daily");
  await field("dailyAmount").fill("0.000000001");
  await waitMutation("Save budget", data => data.policy.mode === "fixed_daily");
  assert.equal((await view()).policy.dailyLimit, "1");
  await main.getByText("< $0.01", { exact: true }).first().waitFor();
  assert.equal(await displayed("Daily allocation").innerText(), "< $0.01");
  assert.equal(await details.locator("dt").filter({ hasText: "Daily allocation" }).locator("+dd").innerText(), "$0.000000001");
  await field("mode").selectOption("monthly_only");
  await waitMutation("Save budget", data => data.policy.mode === "monthly_only");
  assert.equal((await view()).diagnostics.daily, null);

  await field("tariffModel").fill("fixture-model");
  await field("revision").fill("fixture-rate-1");
  for (const name of ["input", "cachedInput", "cacheWrite", "output", "reasoning"]) await field(name).fill("0.100000001");
  await waitMutation("Save tariff", data => data.tariffs.some(tariff => tariff.revision === "fixture-rate-1"));
  await field("connection").selectOption("fixture-connection");
  await field("assignmentModel").selectOption("fixture-model");
  await waitMutation("Save assignment", data => data.assignments.length === 1);
  await main.getByText("I accept the risk of charges beyond the estimated budget.", { exact: true }).click();
  await waitMutation("Accept estimated spending", data => data.assignments[0].accepted);
  await waitMutation("Revoke risk acceptance", data => !data.assignments[0].accepted && data.assignments[0].acceptedAt == null);
  await field("revision").fill("fixture-rate-2");
  await field("input").fill("0.200000002");
  await waitMutation("Save tariff", data => data.tariffs.some(tariff => tariff.revision === "fixture-rate-2"));
  const revised = await view();
  assert.equal(revised.assignments[0].reason, "budget_manager_tariff_changed");
  assert.equal(revised.transport, "simulated_only");
  assert.doesNotMatch(JSON.stringify(revised), /fixture-do-not-disclose|credentialMac|fingerprint/);

  await page.waitForFunction(() => !document.documentElement.classList.contains("dark"));
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await main.evaluate(element => element.scrollWidth <= element.clientWidth), true);
  await main.getByText("Protected Budget Manager transport is simulated only.", { exact: true }).waitFor();
  await main.getByText("Conventional routing is not protected by these budgets.", { exact: true }).waitFor();

  await context.addCookies([{ name: "locale", value: "pt-BR", url: base }]);
  await page.reload();
  await main.getByText("O transporte protegido do Budget Manager funciona apenas em simulação.", { exact: true }).waitFor();
  await main.getByText("Estes orçamentos não protegem o roteamento convencional.", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log("Chromium verified budget setup, revisions, consent, unknowns, local admin, both themes, mobile and Portuguese.");
} finally {
  await browser.close();
}
