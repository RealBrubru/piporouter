import { createOpenRouterResourceClient } from "../src/lib/openrouter/client.js";

async function main() {
  const [command, identity, ...extra] = process.argv.slice(2);
  if (extra.length || !["catalog", "inspect", "generation"].includes(command) ||
      (command === "catalog") !== (identity === undefined)) throw new Error();
  const client = createOpenRouterResourceClient();
  if (command === "catalog") return client.catalog();

  // Credentials arrive only on stdin. The model or generation ID is public metadata.
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8192) throw new Error();
    chunks.push(chunk);
  }
  const { apiKey, creditsKey } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (typeof apiKey !== "string" || !apiKey || apiKey !== apiKey.trim() ||
      (creditsKey !== undefined && (typeof creditsKey !== "string" || !creditsKey || creditsKey !== creditsKey.trim()))) throw new Error();
  return command === "inspect" ? client.inspect({ model: identity, apiKey, creditsKey }) : client.generation(identity, apiKey);
}

main().then(result => console.log(JSON.stringify(result, null, 2))).catch(() => {
  console.error("OpenRouter resource lookup failed. Check the operation, scope and private input.");
  process.exitCode = 1;
});
