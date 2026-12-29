import { request } from "node:http";

try {
  const target = process.env.DOGFOOD_RELAY === "1" ? { socketPath: "/state/ingress.sock" }
    : { host: "127.0.0.1", port: Number(process.env.DOGFOOD_PORT) };
  const result = await new Promise((resolve, reject) => {
    const req = request({ ...target, path: "/v1/chat/completions", method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": 2 }, signal: AbortSignal.timeout(2500) }, res => {
      let body = "";
      res.setEncoding("utf8").on("data", chunk => { body += chunk; });
      res.on("error", reject).on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end("{}");
  });
  const code = JSON.parse(result.body).error?.code;
  process.exitCode = (result.status === 401 && code === "protected_bearer_required") ||
    (result.status === 503 && code === "dogfood_provisioning_required") ? 0 : 1;
} catch {
  process.exitCode = 1;
}
