import { createGuardAdminApi } from "@/lib/quota/guardAdminApi.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const handle = createGuardAdminApi();

async function route(request, { params }) {
  const { orgId, groupId } = await params;
  return handle(request, orgId, groupId);
}

export { route as GET, route as POST };
