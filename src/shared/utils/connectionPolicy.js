const MAX_CONNECTIONS = 256;

export function validateConnectionPolicy(policy) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy) ||
      Object.keys(policy).some(key => key !== "mode" && key !== "connectionIds") ||
      !["unrestricted", "restricted"].includes(policy.mode) ||
      !Array.isArray(policy.connectionIds) || policy.connectionIds.length > MAX_CONNECTIONS ||
      policy.connectionIds.some(id => typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) ||
      (policy.mode === "unrestricted" && policy.connectionIds.length)) return null;
  return { mode: policy.mode, connectionIds: [...new Set(policy.connectionIds)] };
}

export function readConnectionPolicy(raw) {
  if (raw == null) return { mode: "legacy", connectionIds: [] };
  try {
    const policy = validateConnectionPolicy(JSON.parse(raw));
    if (policy) return policy;
  } catch { /* deny dispatch for malformed stored data */ }
  return { mode: "invalid", connectionIds: [] };
}
