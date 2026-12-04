import { afterEach, expect, it, vi } from "vitest";
import { mergeWithDefaults } from "@/lib/db/repos/settingsRepo.js";
import { enableTunnel, getTunnelStatus } from "@/lib/tunnel/cloudflare/manager.js";
import { POST } from "@/app/api/tunnel/enable/route.js";
import { PATCH } from "@/app/api/settings/route.js";

vi.mock("@/shared/services/initializeApp", () => ({ configureTunnelMonitoring: vi.fn() }));
vi.mock("@/lib/tunnel/cloudflare/cloudflared.js", () => ({
  spawnQuickTunnel: vi.fn(),
  killCloudflared: vi.fn(),
  isCloudflaredRunning: vi.fn(),
  setUnexpectedExitHandler: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({ getSettings: vi.fn(), updateSettings: vi.fn() }));

import { getSettings, updateSettings } from "@/lib/localDb";
import { spawnQuickTunnel, killCloudflared, isCloudflaredRunning } from "@/lib/tunnel/cloudflare/cloudflared.js";

afterEach(() => vi.unstubAllGlobals());

it("ignores a stored Cloudflare tunnel while preserving Tailscale settings", () => {
  const saved = {
    tunnelEnabled: true,
    tunnelUrl: "https://retired.invalid",
    tailscaleEnabled: true,
    tailscaleUrl: "https://active.invalid",
    tunnelDashboardAccess: true,
  };
  expect(mergeWithDefaults(saved)).toMatchObject({
    ...saved,
    tunnelEnabled: false,
    tunnelUrl: "",
  });
  expect(saved.tunnelEnabled).toBe(true);
});

it("blocks Cloudflare activation and reports a disabled tunnel without process or network effects", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const response = await POST();
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "Cloudflare Tunnel is unavailable." });
  await expect(enableTunnel()).rejects.toThrow("Cloudflare Tunnel is unavailable.");
  expect(await getTunnelStatus()).toMatchObject({
    enabled: false, settingsEnabled: false, tunnelUrl: "", publicUrl: "", running: false,
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(getSettings).not.toHaveBeenCalled();
  expect(spawnQuickTunnel).not.toHaveBeenCalled();
  expect(isCloudflaredRunning).not.toHaveBeenCalled();
  expect(killCloudflared).not.toHaveBeenCalled();
});

it.each([{ tunnelEnabled: true }, { tunnelUrl: "https://retired.invalid" }])(
  "rejects attempts to configure the inherited tunnel through Settings",
  async (body) => {
    const response = await PATCH(new Request("http://gateway.invalid/api/settings", {
      method: "PATCH",
      body: JSON.stringify(body),
    }));
    expect(response.status).toBe(503);
    expect(updateSettings).not.toHaveBeenCalled();
  },
);
