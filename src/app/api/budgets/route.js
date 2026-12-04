import { createBudgetAdminApi } from "@/lib/budget/budgetAdminApi.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const handle = createBudgetAdminApi();
export { handle as GET, handle as POST };
