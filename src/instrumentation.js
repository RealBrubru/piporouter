export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();

    if (process.env.PIPOROUTER_PROTECTED_GATEWAY_DIR) {
      const { startProtectedGateway } = await import("@/lib/routing/protectedGatewayRuntime.js");
      await startProtectedGateway();
    }

    if (process.env.QUOTA_COLLECTOR_ENABLED === "true" || process.env.OPENROUTER_DISCOVERY_ENABLED === "true" ||
        process.env.GEMINI_DISCOVERY_ENABLED === "true" || process.env.COPILOT_BILLING_ENABLED === "true") {
      const { startQuotaCollector } = await import("@/lib/quota/runtime.js");
      void startQuotaCollector();
    }
  }
}
