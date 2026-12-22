import { dashboardAuthCookieName, getDashboardAuthSession } from "@/lib/auth/dashboardSession.js";
import { readProtectedOperationsFromDirectory } from "@/lib/budget/protectedOperations.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const reply = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

export async function GET(request) {
  const session = await getDashboardAuthSession(request.cookies.get(dashboardAuthCookieName())?.value);
  if (session?.authenticated !== true) return reply({ code: "authentication_required" }, 401);
  if (session.oidc || session.saml) return reply({ code: "local_admin_required" }, 403);
  const directory = process.env.PIPOROUTER_PROTECTED_READ_DIR;
  if (!directory) return reply({ code: "protected_operations_disabled" }, 404);
  try {
    const result = readProtectedOperationsFromDirectory(directory);
    return result ? reply(result) : reply({ code: "protected_operations_unavailable" }, 503);
  } catch {
    return reply({ code: "protected_operations_unavailable" }, 503);
  }
}
