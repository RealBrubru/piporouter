import { afterEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/settings/route.js";
import { DATA_FILE } from "@/lib/db/paths.js";
import { getSettings } from "@/lib/localDb";

vi.mock("@/lib/localDb", () => ({ getSettings: vi.fn(), updateSettings: vi.fn() }));

afterEach(() => vi.unstubAllEnvs());

it("reports the runtime database path and hides password values", async () => {
  vi.stubEnv("INITIAL_PASSWORD", "custom-fixture-password");
  getSettings.mockResolvedValue({ requireLogin: true, password: "" });
  const response = await GET();
  const data = await response.json();
  expect(data).toMatchObject({ databasePath: DATA_FILE, hasPassword: false, usesDefaultPassword: false });
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(data).not.toHaveProperty("password");
  expect(data).not.toHaveProperty("initialPassword");
});

it("omits the absolute database path when dashboard login is disabled", async () => {
  getSettings.mockResolvedValue({ requireLogin: false });
  expect(await (await GET()).json()).toMatchObject({ databasePath: null });
});
