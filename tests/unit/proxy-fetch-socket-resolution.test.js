import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
let work;
afterEach(() => work && rmSync(work, { recursive: true, force: true }));

// The gateway's layout: its code beside a symlinked node_modules, and a private control socket.
it("can send a request after the process looked at a socket file", () => {
  work = mkdtempSync(join(tmpdir(), "pipo-socket-"));
  const code = join(work, "code");
  mkdirSync(code);
  cpSync(join(root, "open-sse"), join(code, "open-sse"), { recursive: true });
  cpSync(join(root, "src"), join(code, "src"), { recursive: true });
  symlinkSync(realpathSync(join(root, "node_modules")), join(code, "node_modules"));
  writeFileSync(join(code, "check.mjs"), `
    import { lstatSync } from "node:fs";
    import { registerHooks } from "node:module";
    import { createServer } from "node:net";
    registerHooks({ resolve(specifier, context, next) {
      const alias = specifier.startsWith("@/") ? "./src/" + specifier.slice(2) : specifier.startsWith("open-sse/") ? "./" + specifier : null;
      return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
    } });
    const { getDirectDispatcher } = await import("open-sse/utils/proxyFetch.js");
    const { fetchIdentityResponse } = await import("open-sse/utils/openAiResponseEncoding.js");
    await new Promise(done => createServer().listen("control.sock", done).unref());
    lstatSync("control.sock");
    const dispatcher = await getDirectDispatcher();
    lstatSync("control.sock");
    await fetchIdentityResponse(async (url, options) => {
      options.dispatcher.dispatch({ origin: "http://127.0.0.1:9", path: "/", method: "GET" }, { onRequestStart() {}, onResponseError() {} });
      return new Response("");
    }, "http://127.0.0.1:9/", { dispatcher });
    console.log("sent");
    process.exit();
  `);
  const output = execFileSync(process.execPath, ["--no-warnings", "check.mjs"], { cwd: code, encoding: "utf8", timeout: 20_000,
    env: { PATH: process.env.PATH, DATA_DIR: join(work, "data") } });
  expect(output).toContain("sent");
}, 30_000);
