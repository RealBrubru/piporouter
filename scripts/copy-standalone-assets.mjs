import { cpSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

export function copyStandaloneAssets({ projectRoot = process.cwd(), distDir = process.env.NEXT_DIST_DIR || ".next" } = {}) {
  if (process.env.NEXT_TRACING_ROOT_MODE === "workspace") {
    console.log("[standalone-assets] Skipping workspace-traced CLI build; CLI packaging handles assets");
    return;
  }

  const buildDir = resolve(projectRoot, distDir);
  const standaloneDir = resolve(buildDir, "standalone");

  if (!existsSync(standaloneDir)) {
    console.log(`[standalone-assets] No standalone build found at ${standaloneDir}`);
    return;
  }

  const staticSource = resolve(buildDir, "static");
  const staticDestination = resolve(standaloneDir, distDir, "static");
  if (existsSync(staticSource)) {
    cpSync(staticSource, staticDestination, { recursive: true, force: true });
    console.log(`[standalone-assets] Copied static assets to ${staticDestination}`);
  }

  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES.md", "licenses"]) {
    const source = resolve(projectRoot, name);
    if (existsSync(source)) cpSync(source, resolve(standaloneDir, name), { recursive: true, force: true });
  }

  const publicSource = resolve(projectRoot, "public");
  const publicDestination = resolve(standaloneDir, "public");
  if (existsSync(publicSource)) {
    cpSync(publicSource, publicDestination, { recursive: true, force: true });
    console.log(`[standalone-assets] Copied public assets to ${publicDestination}`);
  }

  // Package the experimental offline provisioning and recovery commands in
  // both distributions. They run only when an operator invokes them.
  for (const name of ["src/lib", "src/shared", "src/sse", "src/i18n",
    "scripts/quota-guard-pilot.mjs", "scripts/budget-manager-pilot.mjs", "scripts/multi-provider-live-trial.mjs", "scripts/protected-gateway-recovery.mjs"]) {
    cpSync(resolve(projectRoot, name), resolve(standaloneDir, name), { recursive: true, force: true });
  }

  // Next bundles uuid, while the raw protected CLI key repository imports it.
  cpSync(resolve(projectRoot, "node_modules/uuid"), resolve(standaloneDir, "node_modules/uuid"), { recursive: true, force: true });

  // Without it beside server.js the standalone build serves requests unsanitized.
  const serverWrapperSource = resolve(projectRoot, "custom-server.js");
  const serverWrapperDestination = resolve(standaloneDir, "custom-server.js");
  if (existsSync(serverWrapperSource)) {
    cpSync(serverWrapperSource, serverWrapperDestination, { force: true });
    console.log(`[standalone-assets] Copied custom-server.js to ${serverWrapperDestination}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(dirname(fileURLToPath(import.meta.url)), "copy-standalone-assets.mjs")) {
  copyStandaloneAssets();
}
