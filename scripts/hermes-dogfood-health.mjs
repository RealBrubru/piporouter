try {
  const response = await fetch("http://127.0.0.1:" + process.env.DOGFOOD_PORT + "/v1/chat/completions", {
    method:"POST", headers:{"Content-Type":"application/json"}, body:"{}", signal:AbortSignal.timeout(2500),
  });
  const code = (await response.json()).error?.code;
  process.exitCode = (response.status === 401 && code === "protected_bearer_required") ||
    (response.status === 503 && code === "dogfood_provisioning_required") ? 0 : 1;
} catch {
  process.exitCode = 1;
}
