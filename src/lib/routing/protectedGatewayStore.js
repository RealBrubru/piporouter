import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export function privateGatewayFile(file, directory = false) {
  const info = lstatSync(file);
  if (info.uid !== process.getuid() || (info.mode & 0o077) ||
      (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) {
    throw new Error("Protected gateway store is not private");
  }
  return file;
}

export function protectedGatewayFile(dir) {
  if (!isAbsolute(dir)) throw new Error("Protected gateway requires an absolute directory");
  const root = privateGatewayFile(dir, true);
  const file = join(root, "db", "data.sqlite");
  privateGatewayFile(dirname(file), true);
  privateGatewayFile(join(dirname(file), ".quota-guard-isolated"));
  return realpathSync(privateGatewayFile(file));
}

export const gatewayCredentialValues = data => [data.apiKey, data.accessToken]
  .filter(value => typeof value === "string" && value.trim()).map(value => value.trim());

export function gatewayCredentialSet(rows) {
  return new Set(rows.flatMap(row => gatewayCredentialValues(JSON.parse(row.data))));
}

/** Null unless the conventional inventory is current and covers every store required at provisioning. */
export function currentCredentialInventory(inventory, required, at) {
  const { observedAt, fingerprints } = inventory ?? {};
  if (!Number.isSafeInteger(observedAt) || observedAt > at || at >= observedAt + 60_000 ||
      !Array.isArray(fingerprints) || !fingerprints.every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) ||
      (required && (inventory.complete !== true || !Array.isArray(inventory.storeDigests) || !required.storeDigests?.length ||
        !required.storeDigests.every(store => inventory.storeDigests.includes(store))))) {
    return null;
  }
  return { observedAt, hashes: new Set(fingerprints), snapshot: inventory };
}

export const inventoryHasCredential = (inventory, rows) => rows.some(row => gatewayCredentialValues(JSON.parse(row.data))
  .some(value => inventory.hashes.has(createHash("sha256").update(value).digest("hex"))));

// Conventional selectors in a separately bundled worker must see the current
// protected inventory even when the protected runtime failed to initialize.
export function externalGatewayCredentials(db) {
  const dir = process.env.PIPOROUTER_PROTECTED_GATEWAY_DIR;
  if (!dir) return null;
  const file = protectedGatewayFile(dir);
  const current = db.all("PRAGMA database_list").find(row => row.name === "main")?.file;
  if (current && realpathSync(current) === file) return null;
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const protectedDb = new DatabaseSync(file, { readOnly: true });
  try {
    return gatewayCredentialSet(protectedDb.prepare("SELECT data FROM providerConnections").all());
  } finally {
    protectedDb.close();
  }
}
