const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");

const [mode, root, destination] = process.argv.slice(2);
const entries = dir => fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : [];
const hash = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const relative = file => path.relative(root, file);

function packages(dir) {
  return entries(dir).flatMap(entry => {
    if (!entry.isDirectory() || entry.name.startsWith(".")) return [];
    const location = path.join(dir, entry.name);
    if (entry.name.startsWith("@")) return packages(location);
    const manifest = path.join(location, "package.json");
    if (!fs.existsSync(manifest)) return [];
    const { name, version, license } = JSON.parse(fs.readFileSync(manifest, "utf8"));
    const notices = entries(location).filter(file => file.isFile() &&
      /^(?:licen[cs]e|notice|copying|copyright|ofl)(?:[._-]|$)/i.test(file.name));
    const files = notices.map(file => {
      const source = path.join(location, file.name);
      if (destination) {
        const target = path.join(destination, "npm", relative(source));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(source, target);
      }
      return { name: file.name, sha256: hash(source) };
    });
    return [{ name, version, declaredLicense: license ?? null, location: relative(location), notices: files },
      ...packages(path.join(location, "node_modules"))];
  });
}

function assets(dir, include) {
  return entries(dir).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return assets(file, include);
    if (!entry.isFile() || !include(file)) return [];
    return [{ path: relative(file), sha256: hash(file) }];
  });
}

function write(value) { return JSON.stringify(value, null, 2) + "\n"; }

if (mode === "notices") {
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(path.join(destination, "build-npm.json"), write(packages(root)));
} else if (mode === "runtime") {
  const system = execFileSync("dpkg-query", ["-W", "-f=${Package}\t${Version}\t${source:Package}\t${source:Version}\n"],
    { encoding: "utf8" }).trim().split("\n").map(line => {
    const [name, version, source, sourceVersion] = line.split("\t");
    const copyright = `/usr/share/doc/${name}/copyright`;
    return { name, version, source, sourceVersion, copyrightSha256: fs.existsSync(copyright) ? hash(copyright) : null };
  });
  const native = file => /\.(?:node|wasm|so(?:\.\d+)*)$/.test(file);
  console.log(write({
    node: process.version, arch: process.arch, platform: process.platform, system,
    nodeLicenseSha256: fs.existsSync("/usr/local/LICENSE") ? hash("/usr/local/LICENSE") : null,
    npm: packages(path.join(root, "node_modules")),
    nativeArtifacts: ["node_modules", ".next"].flatMap(dir => assets(path.join(root, dir), native)),
    publicAssets: assets(path.join(root, "public"), () => true),
    bundledFonts: assets(path.join(root, ".next/static"), file => /\.woff2?$/.test(file)),
    sourceNotices: ["LICENSE", "THIRD_PARTY_NOTICES.md"].map(name => ({ path: name, sha256: hash(path.join(root, name)) }))
      .concat(assets(path.join(root, "licenses"), () => true)),
  }).trimEnd());
} else {
  throw new Error("Choose notices or runtime.");
}
