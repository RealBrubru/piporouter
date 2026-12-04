import { afterEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/version/route.js";
import { POST } from "@/app/api/version/update/route.js";

afterEach(() => vi.unstubAllGlobals());

it("reports the local version and rejects upgrade requests without upstream calls", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const version = await GET().json();
  expect(version).toMatchObject({ currentVersion: "0.1.0-preview.1", latestVersion: null, hasUpdate: false, updateAvailable: false });
  expect(version.message).toBe("Automatic updates are unavailable.");

  const update = POST();
  expect(update.status).toBe(503);
  expect(await update.json()).toEqual({ success: false, message: version.message });
  expect(fetch).not.toHaveBeenCalled();
});
