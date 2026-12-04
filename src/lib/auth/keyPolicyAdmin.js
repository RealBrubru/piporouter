import { getDashboardAuthSession } from "./dashboardSession.js";

export async function isKeyPolicyAdmin(request) {
  const session = await getDashboardAuthSession(request?.cookies?.get("auth_token")?.value);
  return session?.authenticated === true && session.oidc !== true && session.saml !== true;
}

export const keyPolicyAdminRequired = () => Response.json(
  { error: "An administrative session is required to manage connections." },
  { status: 403, headers: { "Cache-Control": "private, no-store" } },
);
