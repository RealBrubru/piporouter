import { isKeyPolicyAdmin, keyPolicyAdminRequired } from "@/lib/auth/keyPolicyAdmin.js";
import { validateConnectionPolicy } from "@/shared/utils/connectionPolicy.js";
import { NextResponse } from "next/server";
import { deleteApiKey, getApiKeyById, updateApiKey } from "@/lib/localDb";
import { validateKeyAccessInput } from "@/shared/utils/keyAccess.js";

const hasPolicy = key => !!key?.connectionPolicy && key.connectionPolicy.mode !== "legacy";
const noStore = { "Cache-Control": "private, no-store" };

// GET /api/keys/[id] - Get single key
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const key = await getApiKeyById(id);
    if (!key) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }
    if (hasPolicy(key) && !(await isKeyPolicyAdmin(request))) return keyPolicyAdminRequired();
    return NextResponse.json({ key }, { headers: noStore });
  } catch (error) {
    console.log("Error fetching key:", error);
    return NextResponse.json({ error: "Failed to fetch key" }, { status: 500 });
  }
}

// PUT /api/keys/[id] - Update key
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const { isActive, access } = body;

    const existing = await getApiKeyById(id);
    if (!existing) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }

    const editsPolicy = Object.hasOwn(body, "connectionPolicy");
    if ((editsPolicy || hasPolicy(existing)) && !(await isKeyPolicyAdmin(request))) return keyPolicyAdminRequired();
    const updateData = {};
    if (editsPolicy) {
      updateData.connectionPolicy = validateConnectionPolicy(body.connectionPolicy);
      if (!updateData.connectionPolicy) return NextResponse.json({ error: "Invalid connection policy." }, { status: 400 });
    }
    if (isActive !== undefined) updateData.isActive = isActive;
    if (access !== undefined) {
      const checked = validateKeyAccessInput(access);
      if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
      updateData.access = checked.value;
    }

    const updated = await updateApiKey(id, updateData);

    if (!updated) return NextResponse.json({ error: "Key not found" }, { status: 404 });
    const key = editsPolicy ? { id: updated.id, access: updated.access, connectionPolicy: updated.connectionPolicy } : updated;
    return NextResponse.json({ key }, { headers: noStore });
  } catch (error) {
    console.log("Error updating key:", error);
    return NextResponse.json({ error: "Failed to update key" }, { status: 500 });
  }
}

// DELETE /api/keys/[id] - Delete API key
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;

    const existing = await getApiKeyById(id);
    if (hasPolicy(existing) && !(await isKeyPolicyAdmin(request))) return keyPolicyAdminRequired();
    const deleted = await deleteApiKey(id);
    if (!deleted) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }

    return NextResponse.json({ message: "Key deleted successfully" });
  } catch (error) {
    console.log("Error deleting key:", error);
    return NextResponse.json({ error: "Failed to delete key" }, { status: 500 });
  }
}
