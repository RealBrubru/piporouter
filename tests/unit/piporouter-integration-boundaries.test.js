import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as getOAuth, POST as postOAuth } from "@/app/api/oauth/[provider]/[action]/route.js";
import { GET as getVoices } from "@/app/api/media-providers/tts/voices/route.js";
import { GET as getApiVoices } from "@/app/api/v1/audio/voices/route.js";
import windsurf from "@/lib/oauth/providers/windsurf.js";
import { AI_PROVIDERS, OAUTH_PROVIDERS } from "@/shared/constants/providers.js";
import { handleTtsCore } from "../../open-sse/handlers/ttsCore.js";
import { getAccessToken, refreshTokenByProvider } from "../../open-sse/services/tokenRefresh.js";
import { refreshAccessToken } from "../../open-sse/services/tokenRefresh/providers.js";

afterEach(() => vi.unstubAllGlobals());

describe("PipoRouter distribution boundaries", () => {
  it.each(["gemini", "gemini-cli", "antigravity", "iflow"])("keeps inherited %s OAuth offline", async provider => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const credentials = { refreshToken: "synthetic-refresh" };
    for (const action of ["authorize", "exchange"]) {
      const request = new NextRequest(`http://localhost/api/oauth/${provider}/${action}`);
      const context = { params: Promise.resolve({ provider, action }) };
      expect((await getOAuth(request, context)).status).toBe(503);
      expect((await postOAuth(request, context)).status).toBe(503);
    }
    expect(await refreshAccessToken(provider, credentials.refreshToken, credentials)).toBeNull();
    expect(await getAccessToken(provider, credentials)).toBeNull();
    expect(await refreshTokenByProvider(provider, credentials)).toBeNull();
    expect(OAUTH_PROVIDERS[provider]).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("retains Gemini API-key configuration", () => {
    expect(AI_PROVIDERS.gemini.authModes).toEqual(["apikey"]);
    expect(AI_PROVIDERS.gemini.embeddingConfig).toMatchObject({ authType: "apikey", authHeader: "key" });
  });

  it("exchanges a Windsurf callback using only its synthetic session token", async () => {
    expect(windsurf.config).not.toHaveProperty("firebaseApiKey");
    const fetch = vi.fn().mockResolvedValue(Response.json({
      apiKey: "synthetic-seat-credential", apiServerUrl: "https://fixture.invalid",
    }));
    vi.stubGlobal("fetch", fetch);
    const result = await windsurf.exchangeToken(windsurf.config,
      "access_token=synthetic-session&state=fixture", null, null, "fixture");
    expect(result.accessToken).toBe("synthetic-seat-credential");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ firebase_id_token: "synthetic-session" });
  });

  it("rejects Edge TTS speech and voice listings without transport", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const req = new Request("http://localhost/voices?provider=edge-tts");
    expect((await getVoices(req)).status).toBe(503);
    const api = await getApiVoices(req);
    expect(api.status).toBe(503);
    expect(api.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await api.json()).toMatchObject({ error: { message: "Edge TTS is unavailable in PipoRouter." } });
    expect(await handleTtsCore({ provider: "edge-tts", model: "fixture", input: "test" }))
      .toMatchObject({ success: false, status: 503, error: "Edge TTS is unavailable in PipoRouter." });
    expect(fetch).not.toHaveBeenCalled();
  });
});
