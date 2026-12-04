import { constants, existsSync, lstatSync, openSync, closeSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";

const ISOLATED = ".quota-guard-isolated";
const OWNER = ".quota-guard-owner";

export function guardPilotIsolated(databaseFile) {
  return existsSync(resolve(dirname(databaseFile), ISOLATED));
}

export function markGuardPilotDirectory(databaseFile) {
  if (existsSync(databaseFile)) throw new Error("guard_database_must_be_new");
  closeSync(openSync(resolve(dirname(databaseFile), ISOLATED), "wx", 0o600));
}

/** A crashed owner leaves the file behind. Only proven offline maintenance may remove it. */
export function claimGuardPilotOwner(databaseFile) {
  const directory = dirname(realpathSync(databaseFile));
  if (!guardPilotIsolated(resolve(directory, "data.sqlite"))) throw new Error("guard_database_not_isolated");
  const info = lstatSync(databaseFile);
  if (!info.isFile() || info.nlink !== 1) throw new Error("guard_database_not_private");
  const lock = resolve(directory, OWNER);
  const fd = openSync(lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    closeSync(fd);
    unlinkSync(lock);
  };
}
