import { getProviderConnections } from "@/lib/localDb";
import { isKeyPolicyAdmin, keyPolicyAdminRequired } from "@/lib/auth/keyPolicyAdmin.js";
import { supportsConnectionPolicy } from "@/sse/services/connectionEligibility.js";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request) {
  if (!(await isKeyPolicyAdmin(request))) return keyPolicyAdminRequired();
  try {
    const connections = await getProviderConnections();
    return Response.json({ connections: connections.map(connection => ({
      id: connection.id,
      name: connection.displayName || connection.name || connection.id,
      provider: connection.provider,
      active: connection.isActive !== false,
      supported: supportsConnectionPolicy(connection),
      unavailable: connection.testStatus === "unavailable",
    })) }, { headers });
  } catch {
    return Response.json({ error: "Connections are unavailable." }, { status: 503, headers });
  }
}
