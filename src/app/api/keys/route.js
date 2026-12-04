import { isKeyPolicyAdmin, keyPolicyAdminRequired } from "@/lib/auth/keyPolicyAdmin.js";
import { validateConnectionPolicy } from "@/shared/utils/connectionPolicy.js";
import { NextResponse } from "next/server";
import { getApiKeys, createApiKey } from "@/lib/localDb";
import { getConsistentMachineId } from "@/shared/utils/machineId";

export const dynamic = "force-dynamic";

// GET /api/keys - List API keys
export async function GET(request) {
  try {
    const keys = await getApiKeys();
    const visibleKeys = keys.some(key => key.connectionPolicy?.mode && key.connectionPolicy.mode !== "legacy") && !(await isKeyPolicyAdmin(request))
      ? keys.filter(key => !key.connectionPolicy || key.connectionPolicy.mode === "legacy") : keys;
    return NextResponse.json({ keys: visibleKeys }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.log("Error fetching keys:", error);
    return NextResponse.json({ error: "Failed to fetch keys" }, { status: 500 });
  }
}

// POST /api/keys - Create new API key
export async function POST(request) {
  try {
    const body = await request.json();
    const { name } = body;

    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    let connectionPolicy = null;
    if (Object.hasOwn(body, "connectionPolicy")) {
      if (!(await isKeyPolicyAdmin(request))) return keyPolicyAdminRequired();
      connectionPolicy = validateConnectionPolicy(body.connectionPolicy);
      if (!connectionPolicy) return NextResponse.json({ error: "Invalid connection policy." }, { status: 400 });
    }

    // Always get machineId from server
    const machineId = await getConsistentMachineId();
    const apiKey = await createApiKey(name, machineId, connectionPolicy);

    return NextResponse.json({
      key: apiKey.key,
      name: apiKey.name,
      id: apiKey.id,
      machineId: apiKey.machineId,
      connectionPolicy: apiKey.connectionPolicy,
    }, { status: 201, headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.log("Error creating key:", error);
    return NextResponse.json({ error: "Failed to create key" }, { status: 500 });
  }
}
