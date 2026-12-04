import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => ({
  providerConnections: vi.fn(),
  settings: vi.fn(),
  lookupKey: vi.fn(),
  dispatch: vi.fn(),
  resolveProxy: vi.fn(),
  updateConnection: vi.fn(),
}));

vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: fx.lookupKey }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [{ name: "Bundle" }] }));
vi.mock("@/lib/localDb", () => ({
  getSettings: fx.settings,
  getProviderConnections: fx.providerConnections,
  updateProviderConnection: fx.updateConnection,
  getProviderNodes: async () => [],
  getProviderConnectionById: async () => null,
  getProxyPools: async () => [],
  validateApiKey: async () => true,
  getModelAliases: async () => ({ shortcut: "openai/model-a", forbidden: "openai/model-b", codexAlias: "codex/gpt-5" }),
  getComboByName: async name => name === "Bundle" ? { name, models: ["openai/model-a"] } : null,
  getCombos: async () => [{ name: "Bundle", models: ["openai/model-a"] }],
  getCustomModels: async () => [{ id: "model-a", providerAlias: "openai", type: "llm" }],
}));
vi.mock("@/lib/network/connectionProxy.js", () => ({ resolveConnectionProxyConfig: fx.resolveProxy }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credential) => credential,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: fx.dispatch }));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  handleAntigravityQuotaError: vi.fn(), clearAntigravityStrikes: vi.fn(),
  getAntigravityQuotaCache: () => null, getAntigravityModelQuota: () => null,
}));

import { handleChat } from "@/sse/handlers/chat.js";
import { blockUnsupportedConnectionRoute } from "@/sse/services/connectionEligibility.js";
import { GET as models } from "@/app/api/v1/models/route.js";

const fixtureKey = "eligibility-fixture";
const connection = (id, extra = {}) => ({
  id, provider: "openai", authType: "apikey", name: id, apiKey: "upstream-fixture",
  isActive: true, providerSpecificData: {}, ...extra,
});
const protectedKey = (connectionIds, allow = null) => ({
  id: "local-key",
  name: "fixture",
  isActive: true,
  connectionPolicy: { mode: "restricted", connectionIds },
  access: { restricted: allow !== null, allow: allow ?? [] },
});
const chat = (model = "openai/model-a", { path = "/v1/chat/completions", body = {}, headers = {} } = {}) =>
  handleChat(new Request("http://router.invalid" + path, {
    method: "POST", headers: { Authorization: "Bearer " + fixtureKey, ...headers },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "fixture" }], ...body }),
  }));
const dispatchedIds = () => fx.dispatch.mock.calls.map(([args]) => args.connectionId);
const success = () => ({ success: true, response: Response.json({ ok: true }) });
const failure = () => ({ success: false, status: 429, error: "fixture limit", response: new Response(null, { status: 429 }) });

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Network must stay unused"); }));
  fx.settings.mockResolvedValue({requireApiKey:false,headroomEnabled:true,pxpipeEnabled:true});
  fx.lookupKey.mockResolvedValue(protectedKey(["a"]));
  fx.providerConnections.mockResolvedValue([connection("b"), connection("a")]);
  fx.resolveProxy.mockResolvedValue({});
  fx.dispatch.mockImplementation(success);
});
afterEach(() => vi.unstubAllGlobals());

describe("protected chat dispatch", () => {
  it("selects only an authorized connection before priority and disables auxiliary compression", async () => {
    expect((await chat()).status).toBe(200);
    expect(dispatchedIds()).toEqual(["a"]);
    expect(fx.dispatch.mock.calls[0][0]).toMatchObject({ headroomEnabled: false, pxpipeEnabled: false });
    expect(fx.resolveProxy).toHaveBeenCalledTimes(1);
  });

  it("falls back only among authorized accounts and ignores cooldowns of excluded accounts", async () => {
    fx.lookupKey.mockResolvedValue(protectedKey(["a", "c"]));
    fx.providerConnections.mockResolvedValue([connection("a"), connection("b"), connection("c")]);
    fx.dispatch.mockImplementationOnce(failure);
    expect((await chat()).status).toBe(200);
    expect(dispatchedIds()).toEqual(["a","c"]);
    expect(fx.updateConnection.mock.calls.map(([id]) => id)).toEqual(["a"]);
  });

  it("holds a policy snapshot through fallback; the next request resolves the updated policy", async () => {
    fx.lookupKey.mockResolvedValue(protectedKey(["a", "c"]));
    fx.providerConnections.mockResolvedValue([connection("a"), connection("b"), connection("c")]);
    fx.dispatch.mockImplementationOnce(() => {
      fx.lookupKey.mockResolvedValue(protectedKey(["b"]));
      return failure();
    });
    expect((await chat()).status).toBe(200);
    expect(dispatchedIds()).toEqual(["a","c"]);
    expect((await chat()).status).toBe(200);
    expect(dispatchedIds()).toEqual(["a","c","b"]);
  });

  it.each([
    ["empty", [], [connection("b")]],
    ["removed or new", ["removed"], [connection("a"), connection("new")]],
    ["disabled", ["a"], [connection("a", {isActive:false}), connection("b")]],
  ])("denies an %s allowlist without dispatch or proxy selection", async (_label, allow, connections) => {
    fx.lookupKey.mockResolvedValue(protectedKey(allow));
    fx.providerConnections.mockResolvedValue(connections);
    expect((await chat()).status).toBe(403);
    expect(dispatchedIds()).toEqual([]);
    expect(fx.resolveProxy).not.toHaveBeenCalled();
  });

  it("does not fallback to an unauthorized connection after provider failure", async () => {
    fx.dispatch.mockImplementation(failure);
    expect((await chat()).status).toBe(429);
    expect(dispatchedIds()).toEqual(["a"]);
  });

  it("preserves anonymous local mode only when Require API Key is disabled", async () => {
    const headers = { Authorization: "" };
    fx.settings.mockResolvedValue({requireApiKey:true});
    expect((await chat(undefined,{headers})).status).toBe(401);
    expect(dispatchedIds()).toEqual([]);
    fx.settings.mockResolvedValue({requireApiKey:false});
    expect((await chat(undefined,{headers})).status).toBe(200);
    expect(dispatchedIds()).toEqual(["b"]);
    expect((await chat()).status).toBe(200);
    expect(dispatchedIds()).toEqual(["b","a"]);
  });

  it("enforces the presented restricted key even with an alternative authentication header", async () => {
    const headers = { "x-9r-cli-token": "alternative-auth-fixture" };
    expect((await chat(undefined,{headers})).status).toBe(200);
    expect(dispatchedIds()).toEqual(["a"]);
    const response = await blockUnsupportedConnectionRoute(new Request("http://router.invalid/v1/responses", {
      headers: {...headers, "x-api-key": fixtureKey},
    }));
    expect(response.status).toBe(403);
    expect(dispatchedIds()).toEqual(["a"]);
  });

  it("preserves the behavior of a legacy key", async () => {
    const { connectionPolicy, ...legacy } = protectedKey([]);
    fx.lookupKey.mockResolvedValue(legacy);
    expect((await chat()).status).toBe(200);
    expect(dispatchedIds()).toEqual(["b"]);
  });

  it("intersects model permissions with the policy after resolving aliases", async () => {
    fx.lookupKey.mockResolvedValue(protectedKey(["a"], ["openai/model-a"]));
    expect((await chat("shortcut")).status).toBe(200);
    expect((await chat("forbidden")).status).toBe(403);
    expect(dispatchedIds()).toEqual(["a"]);
  });

  it.each(["Bundle","codexAlias"])("blocks unsupported model or combo %s before lookup", async model => {
    fx.lookupKey.mockResolvedValue(protectedKey(["a"], [model]));
    expect((await chat(model)).status).toBe(403);
    expect(dispatchedIds()).toEqual([]);
    expect(fx.providerConnections).not.toHaveBeenCalled();
  });

  it("blocks non-native chat and rejects policy read errors without dispatch", async () => {
    expect((await chat(undefined,{path:"/v1/messages"})).status).toBe(403);
    expect((await chat(undefined,{body:{messages:[{role:"user",content:[{type:"image_url",image_url:{url:"https://fixture.invalid/image"}}]}]}})).status).toBe(403);
    expect((await chat(undefined,{body:{modalities:["text","audio"]}})).status).toBe(403);
    fx.lookupKey.mockRejectedValue(new Error("storage failed"));
    expect((await chat()).status).toBe(503);
    expect(fx.providerConnections).not.toHaveBeenCalled();
    expect(dispatchedIds()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("authenticates the same restricted identity with lower-case bearer and rejects paused keys", async () => {
    const headers = { Authorization: "bearer " + fixtureKey };
    expect((await chat(undefined,{headers})).status).toBe(200);
    expect(dispatchedIds()).toEqual(["a"]);
    fx.lookupKey.mockResolvedValue({ ...protectedKey(["a"]), isActive: false });
    expect((await chat(undefined,{headers})).status).toBe(401);
    expect(dispatchedIds()).toEqual(["a"]);
  });

  it("fails closed for invalid persisted policies and ignores client policy headers", async () => {
    fx.lookupKey.mockResolvedValue({ ...protectedKey([]), connectionPolicy:{mode:"invalid"} });
    expect((await chat(undefined, { headers: { "x-connection-policy": "unrestricted" } })).status).toBe(403);
    expect(dispatchedIds()).toEqual([]);
  });
});

describe("ingress and model discovery", () => {
  it.each(["/v1/responses","/api/v1/embeddings","/v1beta/models/foo","/codex/responses","/systemone","/v1/models/image","/api/providers/fixture/test","/api/keys"])(
    "denies %s before the handler or any provider call", async path => {
      const req = new Request("http://router.invalid"+path, { headers: { "x-goog-api-key": fixtureKey } });
      expect((await blockUnsupportedConnectionRoute(req)).status).toBe(403);
      expect(fx.providerConnections).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("allows supported rewrites and filters static models without dynamic calls", async () => {
    const request = new Request("http://router.invalid/v1/v1/models?key="+fixtureKey);
    expect(await blockUnsupportedConnectionRoute(request)).toBeNull();
    fx.providerConnections.mockResolvedValue([
      connection("other", {provider:"openai-compatible-chat-fixture",providerSpecificData:{baseUrl:"https://fixture.invalid/v1"}}),
      connection("a"),
    ]);
    fx.lookupKey.mockResolvedValue(protectedKey(["a"], ["openai/model-a"]));
    const result=await models(request);
    expect(result.status).toBe(200);
    const list=(await result.json()).data;
    expect(list.map(row => row.id)).toContain("openai/model-a");
    expect(list.every(row => row.owned_by !== "combo")).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    fx.lookupKey.mockResolvedValue(protectedKey(["removed"]));
    expect((await (await models(request)).json()).data).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });
});
