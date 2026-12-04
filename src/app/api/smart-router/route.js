import { createSmartRouterAdminApi } from "@/lib/routing/smartRouterAdminApi.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const handle = createSmartRouterAdminApi();
export { handle as GET, handle as POST };
