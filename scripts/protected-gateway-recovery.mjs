import { registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

async function main() {
  const [dir, approved, ...extra] = process.argv.slice(2);
  if (!dir || approved !== "--confirmed-owner-stopped" || extra.length) throw new Error();
  process.umask(0o077);
  const { protectedGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const { recoverProtectedGateway } = await import("../src/lib/routing/protectedGatewayRecovery.js");
  const db = await openQuotaPilotWriter(protectedGatewayFile(dir), { manageSignals: false });
  try { console.log(JSON.stringify(await recoverProtectedGateway(db))); }
  finally { db.close(); }
}
main().catch(() => {
  console.error("Protected gateway recovery failed. Keep ingress closed and check the offline owner and ledger.");
  process.exitCode = 1;
});
