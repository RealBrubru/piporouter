import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const [base, screenshots] = process.argv.slice(2);
assert.equal(new URL(base).hostname, "127.0.0.1");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE,
  args: ["--disable-background-networking", "--disable-sync"] });
const pagePath = "/dashboard/cost-savings";
const api = "/api/cost-savings";
const detail = day => api + "?organizationId=preview-costs&day=" + day;
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, colorScheme: "light", serviceWorkers: "block" });
  await context.route("**/*", route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  assert.equal((await context.request.get(base + api, { headers: { authorization: "Bearer fixture-invalid" } })).status(), 401);
  assert.equal((await context.request.post(base + "/api/auth/login", { data: { password: "fixture-dashboard" } })).status(), 200);
  assert.equal((await context.request.get(base + detail(new Date().toISOString().slice(0, 10)))).status(), 400);
  assert.equal((await context.request.post(base + api)).status(), 405);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(base + pagePath);
  const main = page.locator("main");
  const dayField = page.locator("#cost-day");
  const organization = page.locator("#cost-organization");
  const text = phrase => main.getByText(phrase, { exact: true }).first();
  const diagnostic = label => main.locator("details section").filter({
    has: page.getByRole("heading", { name: label, exact: true }),
  });
  const getView = async (id, day) => {
    const query = new URLSearchParams({ organizationId: id, day });
    const response = page.waitForResponse(r => r.url() === base + api + "?" + query && r.status() === 200);
    if (await organization.inputValue() !== id) {
      assert.equal(await dayField.inputValue(), day);
      await organization.selectOption(id);
    } else if (await dayField.inputValue() !== day) await dayField.fill(day);
    else await main.getByRole("button", { name: "Refresh" }).click();
    return (await response).json();
  };
  await text("Daily cost indicators").waitFor();
  assert.equal(await dayField.inputValue(), new Date(Date.now() - 86_400_000).toISOString().slice(0, 10));
  const nav = await page.locator("nav a").evaluateAll(links => links.map(link => link.getAttribute("href")));
  assert.equal(nav[nav.indexOf("/dashboard/smart-router") + 1], pagePath);
  await organization.selectOption("preview-costs");

  let view = await getView("preview-costs", "2026-11-26");
  assert.equal(view.referenceCost.amountNanoUsd, "2550000");
  assert.equal(view.estimatedSavings.amountNanoUsd, null);
  assert.equal(view.reportedCharges.amountNanoUsd, "4200");
  assert.equal(view.providerUsage.totals.totalTokens, "36000");
  assert.equal(view.tokens.measured, "12000");
  assert.equal(view.providerUsage.totals.incentivizedTokens, "12000");
  assert.equal(view.coverage.referencePrices, "complete");
  assert.equal(view.coverage.consumption, "partial");
  await text("$0.0000042").waitFor();
  await text("Known subtotal · partial coverage").waitFor();
  const share = main.getByRole("progressbar", { name: /Classified incentivized share/ });
  await share.waitFor();
  assert.equal(await share.getAttribute("value"), "0.333");
  await text("Current rates from PipoRouter's internal catalog applied to historically measured usage. Prices are not verified in real time.").waitFor();
  await text("Exact amounts and secondary indicators").click();
  await text("Coverage and provenance").click();
  await text("Tariff revisions").waitFor();
  assert.equal(view.counts.measured, 1);
  assert.ok(view.estimatedCost.reasons.includes("no_usage_for_indicator"));
  assert.ok(!view.referenceCost.reasons.includes("no_usage_for_indicator"));
  await text("12,000").waitFor();
  await diagnostic("Estimated Cost").getByText("No estimated usage was recorded for this indicator.", { exact: true }).waitFor();
  await diagnostic("Calculated Cost").getByText("No applicable tariff was found for some records.", { exact: true }).waitFor();
  assert.equal(await diagnostic("API Reference Cost").count(), 0);
  await diagnostic("Reported API charges").waitFor();
  await diagnostic("Estimated Savings").waitFor();
  assert.equal(await text("No qualifying local usage was recorded.").count(), 0);
  assert.equal(await main.evaluate(element => element.scrollWidth <= element.clientWidth), true);
  await page.screenshot({ path: screenshots + "/cost-savings-light.png", fullPage: true });

  view = await getView("preview-costs", "2026-11-27");
  assert.equal(view.reportedCharges.amountNanoUsd, "0");
  assert.equal(view.reportedCharges.explicitZero, true);
  await text("Provider explicitly reported zero for the included lines.").waitFor();

  view = await getView("preview-costs", "2026-11-28");
  assert.equal(view.reportedCharges.amountNanoUsd, null);
  assert.equal(view.referenceCost.amountNanoUsd, null);
  assert.equal(view.tokens.measured, "12000");

  view = await getView("preview-costs", "2026-11-29");
  assert.equal(view.reportedCharges.amountNanoUsd, "-3000");
  assert.equal(view.providerUsage.temporalCoverage, "partial");
  await text("-$0.000003").waitFor();
  view = await getView("preview-empty", "2026-11-29");
  assert.equal(view.tokens.measured, null);
  assert.equal(view.providerUsage.totals, null);
  assert.equal(view.reportedCharges.amountNanoUsd, null);

  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
  await page.setViewportSize({ width: 375, height: 820 });
  await context.addCookies([{ name: "locale", value: "pt-BR", url: base }]);
  await page.reload();
  await text("Indicadores diários de custo").waitFor();
  await organization.selectOption("preview-costs");
  await getView("preview-costs", "2026-11-29");
  await text("Economia estimada").waitFor();
  await main.getByRole("progressbar", { name: /Proporção classificada como incentivizada/ }).waitFor();
  assert.equal(await main.evaluate(element => element.scrollWidth <= element.clientWidth), true);
  await page.screenshot({ path: screenshots + "/cost-savings-dark-mobile.png", fullPage: true });
  await getView("preview-costs", "2026-11-26");
  await text("Cobertura e proveniência").click();
  await diagnostic("Custo estimado").getByText("Nenhum consumo estimado foi registrado para este indicador.", { exact: true }).waitFor();
  await text("Tarifas atuais do catálogo interno do PipoRouter aplicadas ao consumo histórico medido. Os preços não são verificados em tempo real.").waitFor();
  await page.screenshot({ path: screenshots + "/cost-savings-dark-diagnostics.png", fullPage: true });
  assert.deepEqual(errors, []);
  console.log("Chromium verified all fixed-day scenarios, revised costs, admin access, English and Portuguese, desktop and mobile, light and dark.");
} finally { await browser.close(); }
