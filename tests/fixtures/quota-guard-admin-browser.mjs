import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const [base, output] = process.argv.slice(2);
if (!base || new URL(base).hostname !== "127.0.0.1" || !output) throw new Error("Pass an isolated loopback server and output directory");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1360 }, colorScheme: "light" });
  await context.route("**/*", route => new URL(route.request().url()).origin === new URL(base).origin
    ? route.continue() : route.abort());
  const login = await context.request.post(base + "/api/auth/login", {
    data: { password: process.env.QUOTA_FIXTURE_PASSWORD ?? "fixture-dashboard" },
  });
  assert.equal(login.status(), 200);
  const errorLog = [];
  const page = await context.newPage();
  page.on("pageerror", error => errorLog.push(error.message));
  const panel = page.getByRole("region", { name: "Quota Guard administration" });
  const text = value => panel.getByText(value, { exact: true });
  const click = name => panel.getByRole("button", { name, exact: true }).click();
  const summary = name => panel.locator("summary").getByText(name, { exact: true });
  const load = () => page.goto(base + "/dashboard/quota-manager");
  const open = async name => {
    const item = summary(name);
    if (!(await item.evaluate(element => element.closest("details").open))) await item.click();
  };
  const label = name => panel.getByLabel(name, { exact: true });
  const endpoint = base + "/api/quota/organizations/fixture-org/groups/fixture-group/guard";

  await load();
  await text("Not authorized here").waitFor();
  await open("Guard policy and risk");
  await label("Local daily cap (tokens)").fill("10000");
  await label("Organization safety margin (%)").fill("20");
  await click("Save Guard policy");
  await text("Saved").waitFor();
  await label("I accept the residual risk of additional charges for the saved policy.").check();
  assert.equal(await panel.getByRole("button", { name: "Accept saved risk terms" }).isDisabled(), true);
  await label("I accept that usage outside this gateway is unknown.").check();
  await click("Accept saved risk terms");
  await text("Accepted").waitFor();
  await click("Revoke acceptance");
  await text("Pending").waitFor();
  await label("I accept the residual risk of additional charges for the saved policy.").check();
  await label("I accept that usage outside this gateway is unknown.").check();
  await click("Accept saved risk terms");
  await text("Accepted").waitFor();

  await open("Connection modalities");
  await label("Connection modality").selectOption("quota_guard");
  await label("Remove this connection from legacy routing. Saving a protected modality does not admit traffic.").check();
  await click("Save protected modality");
  await text("Protected connections cannot be downgraded or rotated here.").waitFor();
  await load();
  await text("Accepted").waitFor();
  await text("Not authorized here").waitFor();
  await open("Connection modalities");
  await open("Guard policy and risk");
  assert.equal(await label("Connection modality").inputValue(), "quota_guard");
  assert.equal(await label("Local daily cap (tokens)").inputValue(), "10000");
  assert.equal(await label("Maximum completion tokens").inputValue(), "100");
  const view = await (await context.request.get(endpoint)).json();
  assert.equal(view.diagnostics.capacity, null);
  assert.equal(view.diagnostics.dispatch, "not_authorized");
  assert.equal(view.connections[0].credential, "configured");
  assert.doesNotMatch(JSON.stringify(view), /fixture-provider-secret|fixture-admin-ref|fixture-project-id|fixture-administrative-key/);

  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction(() => !document.documentElement.classList.contains("dark"));
  await panel.screenshot({ path: output + "/quota-guard-claro.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
  await panel.screenshot({ path: output + "/quota-guard-escuro.png" });
  assert.deepEqual(errorLog, []);
  console.log("Chromium · real administrative endpoint, approval and revocation, preserved data, light and dark.");
} finally {
  await browser.close();
}
