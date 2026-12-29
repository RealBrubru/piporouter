import { budgetCalendar } from "./budget.js";
import { createBudgetReservationRepository } from "../db/repos/budgetReservationRepo.js";
import { requireValue, textId } from "../db/repos/attemptRegistryState.js";
import { estimateOpenAiBudgetUsage } from "./openAiBudgetEstimate.js";
import { createOpenAiQuotaPilot } from "../quota/openAiQuotaPilot.js";
import { prepareOpenAiSingleSend, prepareProtectedSingleSend } from "../quota/openAiSingleSend.js";

import { createBudgetExecutionBindings, createBudgetSimulationBindings } from "./budgetSimulationBindings.js";

export { createBudgetSimulationBindings } from "./budgetSimulationBindings.js";

const LABEL = /^[a-z0-9][a-z0-9_.:-]{0,159}$/i;
const dayAt = (at, timeZone) => budgetCalendar(at, timeZone)?.day;

/** Reuse the protected lifecycle with a credential-free simulated dispatcher. */
export function createOpenAiBudgetPilot({ db, connectionId, model, proofKey, prepareSimulation, now = Date.now }) {
  requireValue(typeof prepareSimulation === "function", "budget_simulator_required");
  const bindings = createBudgetSimulationBindings(db, { proofKey, now });
  return createBudgetPilot({ db, connectionId, model, now, bindings, prepareTransport: prepareSimulation });
}

/** The isolated execution owner provides the certified epoch and sole transport. */
export function createOpenAiNativeBudgetPilot({ db, connectionId, model, proofKey, instanceId, epochId, timeoutMs,
  loopbackOrigin, now = Date.now, providerAdapter, streamOwner, textProfile }) {
  const bindings = createBudgetExecutionBindings(db, { proofKey, now, provider: providerAdapter?.id });
  return createBudgetPilot({ db, connectionId, model, now, bindings, instanceId, coverageEpochId: epochId, budgetNative: true, providerAdapter, streamOwner, textProfile, streamTimeoutMs: timeoutMs,
    prepareTransport: stream => providerAdapter ? prepareProtectedSingleSend(providerAdapter.url, { timeoutMs, loopbackOrigin, stream, authHeader: providerAdapter.authHeader, fixedHeaders: providerAdapter.fixedHeaders })
      : prepareOpenAiSingleSend({ timeoutMs, loopbackOrigin }) });
}

function createBudgetPilot({ db, connectionId, model, now, bindings, prepareTransport, instanceId, coverageEpochId, budgetNative, providerAdapter, streamOwner, streamTimeoutMs, textProfile }) {
  textId(connectionId, LABEL);
  textId(model, providerAdapter ? /^[a-z0-9_.:/-]{1,149}$/ : LABEL);
  return createOpenAiQuotaPilot({
    db, connectionId, model, now, mode: "budget_manager", prepareTransport, instanceId, coverageEpochId, budgetNative, providerAdapter, streamOwner, streamTimeoutMs, textProfile,
    attestSubmission: ({ body, apiKey, submissionIdentity }) => {
      const at = now();
      const binding = db.transaction(() => bindings.resolve(connectionId, model, at, apiKey));
      if (binding.reason) return binding;
      const estimate = providerAdapter ? providerAdapter.estimate(body, binding, connectionId, at)
        : estimateOpenAiBudgetUsage(body, binding.profile, binding.tariff, at);
      if (estimate.reason) return estimate;
      return { submissionIdentity, bindingRevision: binding.revision, ...(providerAdapter?.id === "anthropic" ? { providerScope: binding.route } : {}), ...(estimate.endpoint ? { endpoint: estimate.endpoint, validUntil: estimate.validUntil } : {}), window: {
        day: dayAt(at, binding.timeZone), timeZone: binding.timeZone,
      }, monetary: { scopeId: binding.scopeId, tariffRevision: binding.tariff.revision, usage: estimate.usage, ...(estimate.endpoint ? { priceEvidence: { endpoint: estimate.endpoint.tag,
        routeRevision: binding.route.revision, observedAt: estimate.observedAt, validUntil: estimate.validUntil } } : {}) } };
    },
    budgetAccounting: ({ proof, isSubmissionCurrent, registry }) => {
      const repository = createBudgetReservationRepository(db, { now, isSubmissionCurrent: (selection, at) => {
        const { attempt, scopeId, tariffRevision, bindingRevision, model: sentModel } = selection;
        if (!isSubmissionCurrent() || bindingRevision !== proof.bindingRevision || attempt.connectionId !== connectionId || sentModel !== model ||
            dayAt(at, proof.window.timeZone) !== proof.window.day) return false;
        const current = bindings.resolve(connectionId, model, at);
        return current.revision === proof.bindingRevision && current.scopeId === scopeId && current.tariff?.revision === tariffRevision;
      } });
      return {
        reserve: ({ attemptId }) => ({ ...repository.reserve({ attemptId, model, bindingRevision: proof.bindingRevision, ...proof.monetary }), window: proof.window }),
        arm: ({ attemptId, eventId }) => {
          const result = repository.arm({ attemptId, eventId });
          return { dispatch: result.barrierRecorded, reason: result.reason, dispatchBefore: Infinity,
            isUsable: at => dayAt(at, proof.window.timeZone) === proof.window.day };
        },
        recordUsage: registry.recordUsage,
        settle: repository.settle,
      };
    },
    attestUsage: ({ attemptId, usageEventId, expectedWindow, financialReceipt }) => {
      const facts = db.get(`SELECT a.dispatchAt, e.occurredAt AS finishedAt FROM inferenceAttempts a
        JOIN inferenceAttemptEvents e ON e.attemptId=a.id AND e.kind='finish' WHERE a.id=? AND (a.outcome='completed' OR ?=1)`, [attemptId, Number(Boolean(providerAdapter && financialReceipt))]);
      if (!facts || facts.finishedAt < facts.dispatchAt ||
          [facts.dispatchAt, facts.finishedAt].some(at => dayAt(at, expectedWindow.timeZone) !== expectedWindow.day)) return null;
      return { day: expectedWindow.day, evidenceId: usageEventId };
    },
  });
}
