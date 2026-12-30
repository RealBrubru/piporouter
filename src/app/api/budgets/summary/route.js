import { dashboardAuthCookieName, getDashboardAuthSession } from "@/lib/auth/dashboardSession.js";
import { readSavedSummary, summaryDay } from "@/lib/cost/dailySummary.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const reply = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

/** The last summary saved by ./manage summary, or the one of ?day=YYYY-MM-DD. */
export async function GET(request) {
  const session = await getDashboardAuthSession(request.cookies.get(dashboardAuthCookieName())?.value);
  if (session?.authenticated !== true) return reply({ code: "authentication_required" }, 401);
  if (session.oidc || session.saml) return reply({ code: "local_admin_required" }, 403);
  const directory = process.env.PIPOROUTER_PROTECTED_READ_DIR;
  if (!directory) return reply({ code: "protected_operations_disabled" }, 404);
  const day = new URL(request.url).searchParams.get("day");
  if (day !== null && summaryDay(day) === null) return reply({ code: "invalid_summary_day" }, 400);
  try {
    return reply(readSavedSummary(directory, day));
  } catch {
    return reply({ code: "daily_summary_unavailable" }, 503);
  }
}
