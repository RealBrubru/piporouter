import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  connectionRows: vi.fn(),
  keyRows: vi.fn(),
  keyById: vi.fn(),
  createKey: vi.fn(),
  updateKey: vi.fn(),
}));
vi.mock("@/lib/auth/dashboardSession.js", () => ({ getDashboardAuthSession: mocks.session }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.connectionRows, getApiKeys: mocks.keyRows, getApiKeyById: mocks.keyById,
  createApiKey: mocks.createKey, updateApiKey: mocks.updateKey, deleteApiKey: vi.fn(),
}));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "synthetic-machine" }));

import { GET as connections } from "@/app/api/keys/connections/route.js";
import { GET as list, POST as create } from "@/app/api/keys/route.js";
import { PUT as update } from "@/app/api/keys/[id]/route.js";

const empty = { mode: "restricted", connectionIds: [] };
const legacy = { mode: "legacy", connectionIds: [] };
const key = {id:"fixture", key:"local-fixture-credential", access:{restricted:false,allow:[]}, connectionPolicy:empty};
const req = (path, session, method = "GET", body, bearer) => new NextRequest("http://fixture.invalid/api/keys"+path, {
  method, headers: {
    ...(session ? {cookie:"auth_token="+session} : {}),
    ...(bearer ? {authorization:"Bearer inference-fixture"} : {}),
  }, body: body === undefined ? undefined : JSON.stringify(body),
});
const params = {params:Promise.resolve({id:"fixture"})};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.session.mockImplementation(async cookie => ({
    admin:{authenticated:true}, delegated:{authenticated:true,oidc:true},
  })[cookie] ?? null);
  mocks.keyById.mockResolvedValue(key);
  mocks.keyRows.mockResolvedValue([key, {...key,id:"legacy-fixture",connectionPolicy:legacy}]);
  mocks.updateKey.mockImplementation(async (_id, data) => ({...key,...data}));
  mocks.createKey.mockImplementation(async (name, _machine, policy) => ({...key,name,connectionPolicy:policy ?? legacy}));
  mocks.connectionRows.mockResolvedValue([
    {id:"a",provider:"openai",name:"Example",authType:"apikey",apiKey:"provider-fixture-credential",isActive:true,
      providerSpecificData:{refreshToken:"provider-refresh-fixture"}},
  ]);
});

it("requires an administrative session for connection metadata, creation and editing", async () => {
  for (const [cookie,bearer] of [[undefined,false],[undefined,true],["delegated",false]]) {
    expect((await connections(req("/connections",cookie,"GET",undefined,bearer))).status).toBe(403);
    expect((await create(req("",cookie,"POST",{name:"Example",connectionPolicy:empty},bearer))).status).toBe(403);
    expect((await update(req("/fixture",cookie,"PUT",{connectionPolicy:empty},bearer),params)).status).toBe(403);
  }
  expect(mocks.connectionRows).not.toHaveBeenCalled();
  expect(mocks.createKey).not.toHaveBeenCalled();
  expect(mocks.updateKey).not.toHaveBeenCalled();
});

it("projects provider metadata and policy updates without credential values", async () => {
  const response=await connections(req("/connections","admin"));
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({connections:[
    {id:"a",provider:"openai",name:"Example",active:true,supported:true,unavailable:false},
  ]});
  const reply=await update(req("/fixture","admin","PUT",{connectionPolicy:{mode:"restricted",connectionIds:["a","a"]}}),params);
  expect(await reply.json()).toEqual({key:{id:key.id,access:key.access,connectionPolicy:{mode:"restricted",connectionIds:["a"]}}});
  expect(mocks.updateKey).toHaveBeenCalledWith(key.id,{connectionPolicy:{mode:"restricted",connectionIds:["a"]}});
});

it("rejects malformed policies and supports explicit empty and legacy creations", async () => {
  expect((await create(req("","admin","POST",{name:"Example",connectionPolicy:{mode:"restricted",connectionIds:"a"}}))).status).toBe(400);
  expect((await update(req("/fixture","admin","PUT",{connectionPolicy:null}),params)).status).toBe(400);
  expect(mocks.updateKey).not.toHaveBeenCalled();
  expect((await create(req("","admin","POST",{name:"Example",connectionPolicy:empty}))).status).toBe(201);
  expect(mocks.createKey).toHaveBeenCalledWith("Example","synthetic-machine",empty);
  expect((await create(req("",undefined,"POST",{name:"Legacy"}))).status).toBe(201);
  expect(mocks.createKey).toHaveBeenCalledWith("Legacy","synthetic-machine",null);
});

it("preserves legacy list access but does not return policy-bearing keys without an administrator", async () => {
  expect((await (await list(req("",undefined))).json()).keys.map(k=>k.id)).toEqual(["legacy-fixture"]);
  expect((await (await list(req("","admin"))).json()).keys.map(k=>k.id)).toEqual(["fixture","legacy-fixture"]);
});
