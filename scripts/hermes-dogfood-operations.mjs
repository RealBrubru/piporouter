import { registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

const { readProtectedOperationsFromDirectory } = await import("../src/lib/budget/protectedOperations.js");
try {
  console.log(JSON.stringify(readProtectedOperationsFromDirectory("/state/protected")));
} catch {
  console.error("Protected operations are unavailable.");
  process.exitCode = 1;
}
