import { APP_CONFIG, UPDATES_UNAVAILABLE_MESSAGE } from "@/shared/constants/config";

export function GET() {
  return Response.json({
    currentVersion: APP_CONFIG.version,
    latestVersion: null,
    hasUpdate: false,
    updateAvailable: false,
    message: UPDATES_UNAVAILABLE_MESSAGE,
  });
}
