import { randomUUID } from "node:crypto";
import { createAttemptRegistryRepository } from "../db/repos/attemptRegistryRepo.js";
import { createBudgetReservationRepository } from "../db/repos/budgetReservationRepo.js";
import { createQuotaEnforcementRepository } from "../db/repos/quotaEnforcementRepo.js";
import { OPEN_STATES } from "../db/repos/attemptRegistryState.js";
import { claimGuardPilotOwner } from "../quota/guardPilotFiles.js";

/** Offline only, after an administrator has independently verified the previous owner stopped. */
export async function recoverProtectedGateway(db, { now = Date.now } = {}) {
  const file = db.all("PRAGMA database_list").find(row => row.name === "main")?.file;
  const release = claimGuardPilotOwner(file);
  try {
    const owners = db.all(`SELECT DISTINCT e.instanceId FROM inferenceCoverageEpochs e
      WHERE e.barrierCertified=1 AND (e.closedAt IS NULL OR EXISTS (
        SELECT 1 FROM inferenceAttempts a WHERE a.epochId=e.id AND a.state IN (${OPEN_STATES.map(() => "?").join(",")})))`, OPEN_STATES);
    const inactive = new Set(owners.map(row => row.instanceId));
    const evidenceId = randomUUID();
    const registry = createAttemptRegistryRepository(db, {
      now, verifyInactiveInstance: proof => inactive.has(proof.instanceId) && proof.evidenceId === evidenceId &&
        proof.evidenceKind === "exclusive_owner_replaced",
    });
    let recovered = 0;
    for (const { instanceId } of owners) {
      const occurredAt = now();
      const events = await registry.recoverOpen({ instanceId, evidenceId, evidenceKind: "exclusive_owner_replaced",
        occurredAt, knownAt: occurredAt });
      recovered += events.length;
    }
    // Repeatable if an offline run stops between registry recovery and settlement.
    const recoverable = ledger => db.all(`SELECT l.attemptId FROM ${ledger} l
      JOIN inferenceAttempts a ON a.id=l.attemptId JOIN inferenceCoverageEpochs e ON e.id=a.epochId AND e.barrierCertified=1
      WHERE l.state='reserved' AND a.state='not_sent' AND a.dispatchAt IS NULL AND e.ownerExitKnownAt IS NOT NULL`);
    const monetary = createBudgetReservationRepository(db, { now });
    const tokens = createQuotaEnforcementRepository(db, { now, mode: "quota_guard" });
    const budgets = recoverable("budgetCommitments");
    const quotas = recoverable("quotaEnforcementDecisions");
    for (const { attemptId } of budgets) monetary.settle({ attemptId });
    for (const { attemptId } of quotas) tokens.settle({ attemptId });
    return { recovered, releasedBudget: budgets.length, releasedGuard: quotas.length };
  } finally {
    release();
  }
}
