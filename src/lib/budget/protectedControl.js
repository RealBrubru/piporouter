import { request } from "node:http";
import { dashboardAuthCookieName, getDashboardAuthSession } from "@/lib/auth/dashboardSession.js";

const MAX_BYTES = 1024 * 1024;
export const protectedReply = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

/** The refusal for anyone but a local administrator, or null. */
export async function refuseProtectedAdmin(req) {
  const session = await getDashboardAuthSession(req.cookies.get(dashboardAuthCookieName())?.value);
  if (session?.authenticated !== true) return protectedReply({ code: "authentication_required" }, 401);
  if (session.oidc || session.saml) return protectedReply({ code: "local_admin_required" }, 403);
  return process.env.PIPOROUTER_PROTECTED_READ_DIR ? null : protectedReply({ code: "protected_operations_disabled" }, 404);
}

/** Changes come only from the Dashboard's own pages. The session cookie alone does not prove it. */
export function refuseForeignOrigin(req) {
  const site = req.headers.get("sec-fetch-site"), origin = req.headers.get("origin");
  let sameOrigin = false;
  try {
    const source = new URL(origin), target = new URL(req.url);
    sameOrigin = source.protocol === target.protocol && source.host === req.headers.get("host") && source.origin === origin;
  } catch { /* Refused below. */ }
  const json = /^application\/json(?:;|$)/i.test(req.headers.get("content-type") ?? "");
  return sameOrigin && json && (site === null || site === "same-origin") ? null : protectedReply({ code: "same_origin_required" }, 403);
}

/** Calls one fixed operation of the gateway over its private socket. There is no other destination. */
export function callProtectedControl(operation, body) {
  const socketPath = process.env.PIPOROUTER_PROTECTED_CONTROL_SOCKET;
  if (!socketPath) return Promise.resolve({ status: 404, body: { code: "control_not_configured" } });
  return new Promise(resolve => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const unavailable = () => resolve({ status: 503, body: { code: "gateway_unavailable" } });
    const req = request({ socketPath, path: "/" + operation, method: body === undefined ? "GET" : "POST", timeout: 180_000,
      headers: body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(text) } }, res => {
      const chunks = [];
      let bytes = 0;
      res.on("data", chunk => { bytes += chunk.length; if (bytes > MAX_BYTES) req.destroy(new Error("too large")); else chunks.push(chunk); });
      res.on("error", unavailable);
      res.on("end", () => { try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) }); } catch { unavailable(); } });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", unavailable);
    req.end(text);
  });
}
