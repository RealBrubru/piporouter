import { join } from "node:path";
import { readFileSync } from "node:fs";
import { isProtectedGatewayChat, protectedGatewayError, usesProtectedGatewayKey } from "./protectedGatewayKey.js";
import { privateGatewayFile, protectedGatewayFile } from "./protectedGatewayStore.js";

const STATE = Symbol.for("piporouter.protectedGateway");
const state = globalThis[STATE] ??= { startup: null, stopping: false };

async function initialize(dir, mode) {
  if (process.env.NEXT_MANUAL_SIG_HANDLE !== "1") throw new Error("Protected gateway requires managed shutdown");
  const file = protectedGatewayFile(dir);
  const { DATA_FILE } = await import("../db/paths.js");
  const { realpathSync, existsSync } = await import("node:fs");
  if (file === DATA_FILE || (existsSync(DATA_FILE) && realpathSync(DATA_FILE) === file)) {
    throw new Error("Protected gateway requires a separate data store");
  }
  const { getAdapter } = await import("../db/driver.js");
  const conventionalDb = await getAdapter();
  const proof = mode === "unified" ? "budget-proof-key" : mode === "budget_manager" ? "proof-key" : null;
  const budgetProofKey = proof && readFileSync(privateGatewayFile(join(dir, proof)));
  const { openQuotaPilotWriter } = await import("../quota/openAiQuotaPilot.js");
  const { createProtectedGateway } = await import("./protectedGateway.js");
  const db = await openQuotaPilotWriter(file, { manageSignals: false });
  let diagnostics;
  try {
    if (mode === "budget_manager" && process.env.PIPOROUTER_ISOLATED_TOOL_PILOT_DIAGNOSTICS === "1") {
      if (process.env.HOSTNAME !== "127.0.0.1") throw new Error("Tool pilot diagnostics require a loopback listener");
      const { openToolPilotDiagnostics } = await import("../openrouter/toolPilotDiagnostics.js");
      diagnostics = openToolPilotDiagnostics();
    }
    let verifyGeminiProject;
    if (mode === "budget_manager" && process.env.PIPOROUTER_GEMINI_VERIFIED_PILOT === "1") {
      if (process.env.HOSTNAME !== "127.0.0.1") throw new Error("Gemini pilot requires a loopback listener");
      const { createGeminiProjectVerifier } = await import("../gemini/projectVerifier.js");
      const tokenFile = join(dir, "gemini-verifier-token");
      verifyGeminiProject = createGeminiProjectVerifier({ readToken: () => readFileSync(privateGatewayFile(tokenFile), "utf8").trim() });
    }
    const gateway = await createProtectedGateway({
      db, conventionalDb, mode, budgetProofKey, toolDiagnostics: diagnostics?.record, verifyGeminiProject,
      expectedKeyId: mode === "budget_manager" ? "budget-pilot-local" : "pilot-local",
    });
    return {
      handle: gateway.handle,
      async close() { try { await gateway.close(); } finally { try { diagnostics?.close(); } finally { db.close(); } } },
    };
  } catch (error) {
    try { diagnostics?.close(); } finally { db.close(); }
    throw error;
  }
}

export function startProtectedGateway() {
  const dir = process.env.PIPOROUTER_PROTECTED_GATEWAY_DIR;
  if (!dir || state.stopping) return null;
  if (!state.startup) {
    state.startup = initialize(dir, process.env.PIPOROUTER_PROTECTED_GATEWAY_MODE).catch(() => {
      console.error("[Protected Gateway] Initialization failed; protected requests are unavailable.");
      return null;
    });
    const stop = async () => {
      state.stopping = true;
      try {
        const gateway = await state.startup;
        await gateway?.close();
        process.exit(0);
      } catch {
        console.error("[Protected Gateway] Shutdown failed; check the owner marker and ledger offline.");
        process.exit(1);
      }
    };
    if (process.env.NEXT_MANUAL_SIG_HANDLE === "1") {
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    }
  }
  return state.startup;
}

export async function routeProtectedGatewayRequest(request, getGateway = startProtectedGateway) {
  if (!usesProtectedGatewayKey(request)) return null;
  if (!isProtectedGatewayChat(request)) return protectedGatewayError(403, "protected_route_unsupported");
  try {
    const gateway = await getGateway();
    const result = gateway && !state.stopping ? await gateway.handle(request) : null;
    if (result instanceof Response) return result;
  } catch {
    // An opted-in request remains protected even when the runtime fails.
  }
  return protectedGatewayError(503, "protected_gateway_unavailable");
}
