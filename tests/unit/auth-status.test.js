import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  json: vi.fn((body, init) => ({
    status: init?.status || 200,
    body,
  })),
  cookies: vi.fn(),
  getSettings: vi.fn(),
  isOidcConfigured: vi.fn(),
  getDashboardAuthSession: vi.fn(),
  setDashboardAuthCookie: vi.fn(),
  isLocalRequest: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: { json: mocks.json },
}));

vi.mock("next/headers", () => ({
  cookies: mocks.cookies,
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
}));

vi.mock("@/lib/auth/oidc", () => ({
  isOidcConfigured: mocks.isOidcConfigured,
}));

vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: mocks.getDashboardAuthSession,
  setDashboardAuthCookie: mocks.setDashboardAuthCookie,
}));

vi.mock("@/dashboardGuard", () => ({ isLocalRequest: mocks.isLocalRequest }));
vi.mock("@/lib/auth/loginLimiter", () => ({
  checkLock: () => ({ locked: false }),
  recordFail: vi.fn(() => ({ remainingBeforeLock: 4 })),
  recordSuccess: vi.fn(),
  getClientIp: () => "fixture",
}));

const { GET } = await import("../../src/app/api/auth/status/route.js");
const { POST: login } = await import("../../src/app/api/auth/login/route.js");

afterEach(() => vi.unstubAllEnvs());


describe("GET /api/auth/status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSettings.mockResolvedValue({ requireLogin: true, authMode: "password" });
    mocks.cookies.mockResolvedValue({ get: vi.fn(() => ({ value: "session-token" })) });
    mocks.isOidcConfigured.mockReturnValue(false);
  });

  it("reports an authenticated session when the auth cookie is valid", async () => {
    mocks.getDashboardAuthSession.mockResolvedValue({ authenticated: true });

    const response = await GET();

    expect(response.body.authenticated).toBe(true);
    expect(mocks.getDashboardAuthSession).toHaveBeenCalledWith("session-token");
  });

  it("reports unauthenticated when the auth cookie is invalid", async () => {
    mocks.getDashboardAuthSession.mockResolvedValue(null);

    const response = await GET();

    expect(response.body.authenticated).toBe(false);
  });

  it.each([
    [undefined, undefined, true],
    ["123456", undefined, true],
    ["custom-fixture-password", undefined, false],
    [undefined, "fixture-hash", false],
  ])("distinguishes default authentication from a configured password", async (initial, stored, expected) => {
    vi.stubEnv("INITIAL_PASSWORD", initial);
    mocks.getSettings.mockResolvedValue({ password: stored });
    const response = await GET();
    expect(response.body).toMatchObject({ hasPassword: !!stored, usesDefaultPassword: expected });
    expect(response.body).not.toHaveProperty("password");
    expect(response.body).not.toHaveProperty("initialPassword");
  });

  it("fails closed when status dependencies throw", async () => {
    mocks.getSettings.mockRejectedValue(new Error("database unavailable"));

    const response = await GET();

    expect(response.body.authenticated).toBe(false);
    expect(response.body.requireLogin).toBe(true);
    expect(response.body.usesDefaultPassword).toBe(false);
  });
});


describe("POST /api/auth/login with an initial password", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSettings.mockResolvedValue({});
    mocks.cookies.mockResolvedValue({});
    mocks.isLocalRequest.mockReturnValue(false);
  });

  const request = password => new Request("http://fixture.invalid/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ password }),
  });

  it.each([undefined, "123456"])("keeps the built-in password local with INITIAL_PASSWORD=%s", async (initial) => {
    vi.stubEnv("INITIAL_PASSWORD", initial);
    const remote = await login(request("123456"));
    expect(remote).toMatchObject({ status: 403, body: { mustChangePassword: true } });
    expect(mocks.setDashboardAuthCookie).not.toHaveBeenCalled();
    mocks.isLocalRequest.mockReturnValue(true);
    expect(await login(request("123456"))).toMatchObject({ status: 200, body: { success: true } });
  });

  it("accepts a configured initial password without issuing a session for the default", async () => {
    vi.stubEnv("INITIAL_PASSWORD", "custom-fixture-password");
    expect((await login(request("123456"))).status).toBe(401);
    expect(mocks.setDashboardAuthCookie).not.toHaveBeenCalled();
    expect(await login(request("custom-fixture-password"))).toMatchObject({
      status: 200, body: { success: true, mustChangePassword: false },
    });
  });
});
