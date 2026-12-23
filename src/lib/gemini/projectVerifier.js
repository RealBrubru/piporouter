import { connect } from "node:http2";
import { normalizeGeminiModel } from "../modelCatalog/geminiCatalog.js";

const KEYS = "https://apikeys.googleapis.com";
const GEMINI_HOST = "generativelanguage.googleapis.com";
const LOOKUP = "/google.api.apikeys.v2.ApiKeys/LookupKey";
const MAX_BYTES = 65536;
const safeSecret = value => typeof value === "string" && /^[A-Za-z0-9_.~+/=-]{8,4096}$/.test(value);
const issue = code => Object.assign(new Error("Gemini project verification unavailable"), { code });

function varint(value) {
  const bytes = [];
  while (value >= 128) {
    bytes.push((value & 127) | 128);
    value >>>= 7;
  }
  return Buffer.from([...bytes, value]);
}

function lookupRequest(key) {
  const value = Buffer.from(key);
  const payload = Buffer.concat([Buffer.from([10]), varint(value.length), value]);
  const header = Buffer.alloc(5);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function lookupResponse(frame) {
  if (frame.length < 5 || frame[0] !== 0 || frame.readUInt32BE(1) !== frame.length - 5) throw issue("gemini_identity_unknown");
  let offset = 5;
  const result = {};
  function readVarint() {
    let value = 0;
    for (let shift = 0; shift <= 14 && offset < frame.length; shift += 7) {
      const octet = frame[offset++];
      value += (octet & 127) << shift;
      if (!(octet & 128)) return value;
    }
    throw issue("gemini_identity_unknown");
  }
  while (offset < frame.length) {
    const field = { 10: "parent", 18: "name" }[readVarint()];
    const length = readVarint();
    if (!field || Object.hasOwn(result, field) || offset + length > frame.length) throw issue("gemini_identity_unknown");
    result[field] = frame.toString("utf8", offset, offset + length);
    offset += length;
  }
  return result;
}

// The official unary LookupKey RPC has a fixed path. Its keyString is in the
// protobuf body, outside URLs, HTTP headers and all application diagnostics.
export async function lookupGeminiKey(key, token, signal, { origin = KEYS } = {}) {
  if (!safeSecret(key) || !safeSecret(token) || (origin !== KEYS && !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin))) {
    throw issue("gemini_identity_unknown");
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(issue("gemini_verification_failed"));
    const session = connect(origin, { rejectUnauthorized: true });
    const fail = () => reject(issue("gemini_verification_failed"));
    const deadline = AbortSignal.timeout(5000);
    const abort = () => { fail(); session.destroy(); };
    const onAbort = signal ? AbortSignal.any([signal, deadline]) : deadline;
    onAbort.addEventListener("abort", abort, { once: true });
    session.on("error", fail);
    session.once("close", () => { onAbort.removeEventListener("abort", abort); fail(); });
    const request = session.request({ ":method": "POST", ":path": LOOKUP, te: "trailers",
      "content-type": "application/grpc", "grpc-timeout": "5S", authorization: "Bearer " + token });
    let valid = false, status, bytes = 0;
    const chunks = [];
    request.on("response", headers => {
      valid = headers[":status"] === 200 && /^application\/grpc(?:\+proto)?$/.test(headers["content-type"] ?? "");
      status = headers["grpc-status"];
    });
    request.on("trailers", headers => { status = headers["grpc-status"]; });
    request.on("error", fail);
    request.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) abort();
      else chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        if (!valid || status !== "0") throw issue(status === "8" ? "gemini_verification_rate_limited" : "gemini_identity_unknown");
        resolve(lookupResponse(Buffer.concat(chunks)));
      } catch (error) { reject(error); }
      finally { session.destroy(); }
    });
    request.end(lookupRequest(key));
  });
}

async function readJson(url, headers, signal, fetcher) {
  const response = await fetcher(url, { method: "GET", redirect: "error", headers,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000) });
  if (response.status !== 200 || !response.body || !/^application\/json\b/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    throw issue(response.status === 429 ? "gemini_verification_rate_limited" : "gemini_verification_failed");
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw issue("gemini_verification_failed");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function createGeminiProjectVerifier({ readToken, fetcher = fetch, lookup = lookupGeminiKey, now = Date.now }) {
  return async function verify({ apiKey, projectNumber, model, signal }) {
    const observedAt = now();
    try {
      const token = await readToken();
      if (!safeSecret(token) || !safeSecret(apiKey) || !/^[1-9]\d{0,19}$/.test(projectNumber) ||
          !/^gemini-[a-z0-9_.-]{1,112}$/.test(model)) return { reason: "gemini_identity_unknown" };
      const parent = "projects/" + projectNumber;
      const identity = await lookup(apiKey, token, signal);
      if (![parent, parent + "/locations/global"].includes(identity?.parent) ||
          !new RegExp("^" + parent + "/locations/global/keys/[A-Za-z0-9_-]{1,128}$").test(identity?.name ?? "")) {
        return { reason: "gemini_project_mismatch" };
      }
      const headers = { authorization: "Bearer " + token, accept: "application/json" };
      const [key, project, listed] = await Promise.all([
        readJson(KEYS + "/v2/" + identity.name, headers, signal, fetcher),
        readJson("https://cloudresourcemanager.googleapis.com/v3/" + parent, headers, signal, fetcher),
        readJson("https://" + GEMINI_HOST + "/v1beta/models/" + model, { "x-goog-api-key": apiKey, accept: "application/json" }, signal, fetcher),
      ]);
      const targets = key?.restrictions?.apiTargets;
      const account = key?.serviceAccountEmail;
      if (key?.name !== identity.name || key.deleteTime || !Array.isArray(targets) || targets.length !== 1 ||
          targets[0]?.service !== GEMINI_HOST ||
          (targets[0].methods != null && (!Array.isArray(targets[0].methods) || targets[0].methods.length !== 0)) ||
          project?.name !== parent || project.state !== "ACTIVE" || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project.projectId ?? "")) {
        return { reason: "gemini_credential_scope_incompatible" };
      }
      if (account != null && account !== "") {
        if (typeof account !== "string" || !/^[a-zA-Z0-9_.+-]{1,100}@[a-zA-Z0-9.-]{1,150}$/.test(account)) {
          return { reason: "gemini_credential_scope_incompatible" };
        }
        const resource = "projects/" + project.projectId + "/serviceAccounts/";
        const serviceAccount = await readJson("https://iam.googleapis.com/v1/" + resource + encodeURIComponent(account),
          headers, signal, fetcher);
        const uid = serviceAccount?.uniqueId;
        // IAM omits the boolean default for active accounts.
        if (serviceAccount?.projectId !== project.projectId || serviceAccount.email !== account ||
            typeof uid !== "string" || !/^[1-9][0-9]{0,31}$/.test(uid) ||
            (serviceAccount.disabled !== undefined && serviceAccount.disabled !== false) ||
            ![resource + account, resource + uid, parent + "/serviceAccounts/" + account,
              parent + "/serviceAccounts/" + uid].includes(serviceAccount.name)) {
          return { reason: "gemini_credential_scope_incompatible" };
        }
      }
      const result = normalizeGeminiModel(listed);
      if (result?.id !== model || !result.methods?.includes("generateContent") || !result.inputTokenLimit || !result.outputTokenLimit) {
        return { reason: "gemini_model_unverified" };
      }
      // Read billing last so the freshest administrative fact is as close to
      // the local dispatch barrier as the provider permits.
      const billing = await readJson("https://cloudbilling.googleapis.com/v1/projects/" + project.projectId + "/billingInfo",
        headers, signal, fetcher);
      if (billing?.projectId !== project.projectId || billing.name !== "projects/" + project.projectId + "/billingInfo" ||
          typeof billing.billingEnabled !== "boolean") return { reason: "gemini_billing_unknown" };
      if (billing.billingEnabled) return { reason: "gemini_billing_enabled" };
      if (billing.billingAccountName !== undefined && billing.billingAccountName !== "") return { reason: "gemini_billing_linked" };
      return { source: "google_cloud_control_plane", projectNumber, model: result, keyType: account ? "authorization" : "standard",
        serviceAccountVerified: Boolean(account), billing: "unlinked_disabled", observedAt, validUntil: observedAt + 20_000, verifiedRemaining: null };
    } catch (error) {
      return { reason: error?.code === "gemini_verification_rate_limited" ? error.code : "gemini_verification_failed" };
    }
  };
}
