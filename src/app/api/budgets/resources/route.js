import { verifyDashboardPassword } from "@/lib/auth/dashboardSession.js";
import { checkLock, getClientIp, recordFail, recordSuccess } from "@/lib/auth/loginLimiter.js";
import { callProtectedControl, protectedReply, refuseForeignOrigin, refuseProtectedAdmin } from "@/lib/budget/protectedControl.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Every protected resource, as the running gateway sees it. */
export async function GET(request) {
  const refusal = await refuseProtectedAdmin(request);
  if (refusal) return refusal;
  const { status, body } = await callProtectedControl("resources");
  return protectedReply(body, status);
}

/** `preview` changes nothing. `apply` needs the reviewed confirmation and the administrator's password. */
export async function POST(request) {
  const refusal = await refuseProtectedAdmin(request) ?? refuseForeignOrigin(request);
  if (refusal) return refusal;
  const input = await request.json().catch(() => null);
  if (!["preview", "apply"].includes(input?.operation)) return protectedReply({ code: "invalid_change" }, 400);
  if (input.operation === "preview") {
    const { status, body } = await callProtectedControl("preview", { change: input.change });
    return protectedReply(body, status);
  }
  const ip = getClientIp(request);
  if (checkLock(ip).locked) return protectedReply({ code: "too_many_attempts" }, 429);
  if (!await verifyDashboardPassword(input.password, { requireConfigured: true })) {
    recordFail(ip);
    return protectedReply({ code: "password_invalid" }, 403);
  }
  recordSuccess(ip);
  const { status, body } = await callProtectedControl("apply", { change: input.change, confirmation: input.confirmation, accepted: input.accepted });
  return protectedReply(body, status);
}
