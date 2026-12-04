import { getDashboardAuthSession } from "../auth/dashboardSession.js";
import { getAdapterSync } from "../db/driver.js";
import { createQuotaRepository } from "../db/repos/quotaRepo.js";
import { canRead, principalOf } from "../quota/readApi.js";
import { COST_DAY_MS } from "./costSavings.js";
import { createCostSavingsReadService } from "./costSavingsReadService.js";

const localId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value) && !/^sk-/i.test(value);
const reply = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
const dateLabel = value => new Date(value).toISOString().slice(0, 10);

function queryFor(url, at) {
  const params = new URL(url).searchParams;
  const latest = Math.floor(at / COST_DAY_MS) * COST_DAY_MS - COST_DAY_MS;
  if (params.size === 0) return { latestDay: dateLabel(latest) };
  const organizationId = params.get("organizationId");
  const day = params.get("day");
  if (params.size !== 2 || !localId(organizationId) || !/^\d{4}-\d{2}-\d{2}$/.test(day ?? "")) return null;
  const dayStart = Date.parse(day + "T00:00:00Z");
  if (!Number.isSafeInteger(dayStart) || dayStart < 0 || dateLabel(dayStart) !== day) return null;
  if (dayStart > latest) return { error: "closed_utc_day_required" };
  return { organizationId, dayStart };
}

export function createCostSavingsAdminApi({ openDb = getAdapterSync, resolveSession = getDashboardAuthSession, now = Date.now } = {}) {
  return async function read(request) {
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
    try {
      const principal = principalOf(await resolveSession(request.cookies?.get("auth_token")?.value));
      if (!principal) return reply({ error: "authentication_required" }, 401);
      const at = now();
      const query = queryFor(request.url, at);
      if (!query || query.error) return reply({ error: query?.error ?? "invalid_cost_query" }, 400);
      const db = openDb();
      const repository = createQuotaRepository(db);
      return (db.readTransaction ?? db.transaction).call(db, () => {
        if (!query.organizationId) {
          const organizations = repository.listOrganizations()
            .filter(org => org.provider === "openai" && localId(org.id) && canRead(principal, org))
            .map(({ id }) => ({ id }));
          return reply({ organizations, latestDay: query.latestDay });
        }
        const org = repository.getOrganization(query.organizationId);
        if (org?.provider !== "openai" || !canRead(principal, org)) return reply({ error: "organization_not_found" }, 404);
        const view = createCostSavingsReadService(db, { now: () => at }).read(query);
        return view.status === "available" ? reply(view) : reply({ error: "cost_data_unavailable" }, 503);
      });
    } catch {
      return reply({ error: "cost_data_unavailable" }, 503);
    }
  };
}
