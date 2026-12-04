const { createHmac } = require("node:crypto");
const { statSync } = require("node:fs");

const secrets = [
  ["INITIAL_PASSWORD", process.env.INITIAL_PASSWORD, 48],
  ["JWT_SECRET", process.env.JWT_SECRET, 64],
];

for (const [name, value, length] of secrets) {
  if (!value || value.length !== length || !/^[0-9a-f]+$/.test(value) ||
      new Set(value).size < 12 || /^(.{1,16})\1+$/.test(value)) {
    throw new Error(`Set ${name} using the Developer Preview setup procedure.`);
  }
}

if (process.env.JWT_SECRET.includes(process.env.INITIAL_PASSWORD)) {
  throw new Error("Generate the administrator password and JWT secret independently.");
}

const data = statSync("/app/data");
if (data.uid !== process.getuid() || (data.mode & 0o077) !== 0) {
  throw new Error("The Developer Preview requires an app-owned SQLite volume with owner-only permissions.");
}

process.umask(0o077);

// Derive separate, stable values without adding shared defaults to this deployment.
const derive = purpose => createHmac("sha256", process.env.JWT_SECRET)
  .update("piporouter/preview/" + purpose).digest("hex");
process.env.API_KEY_SECRET = derive("local-api-key");
process.env.MACHINE_ID_SALT = derive("machine-id");
