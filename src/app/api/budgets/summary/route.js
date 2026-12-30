import { callProtectedControl, protectedReply, refuseForeignOrigin, refuseProtectedAdmin } from "@/lib/budget/protectedControl.js";
import { readSavedSummary, summaryDay } from "@/lib/cost/dailySummary.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The last saved summary, or the one of ?day=YYYY-MM-DD. */
export async function GET(request) {
  const refusal = await refuseProtectedAdmin(request);
  if (refusal) return refusal;
  const day = new URL(request.url).searchParams.get("day");
  if (day !== null && summaryDay(day) === null) return protectedReply({ code: "invalid_summary_day" }, 400);
  try {
    return protectedReply(readSavedSummary(process.env.PIPOROUTER_PROTECTED_READ_DIR, day));
  } catch {
    return protectedReply({ code: "daily_summary_unavailable" }, 503);
  }
}

/** Asks the gateway to build and save the summary of one UTC day. The ledgers are only read. */
export async function POST(request) {
  const refusal = await refuseProtectedAdmin(request) ?? refuseForeignOrigin(request);
  if (refusal) return refusal;
  const input = await request.json().catch(() => null);
  if (summaryDay(input?.day) === null) return protectedReply({ code: "invalid_summary_day" }, 400);
  const { status, body } = await callProtectedControl("summary", { day: input.day });
  return protectedReply(body, status);
}
