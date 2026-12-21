/** Compare the authorized generation with the local commitment once. Never write accounting state. */
export async function reconcileOpenRouterGeneration(db, { attemptId, readGeneration }) {
  const attempt = db.get(`SELECT a.connectionId, a.state, a.outcome, b.model, b.state AS settlement,
    b.reserved, b.measured, b.estimateInput FROM inferenceAttempts a JOIN budgetCommitments b ON b.attemptId=a.id
    WHERE a.id=? AND b.provider='openrouter' AND a.dispatchAt IS NOT NULL`, [attemptId]);
  const result = { attemptId, settlement: attempt?.settlement ?? null };
  if (!attempt || !["closed", "uncertain"].includes(attempt.state)) return { ...result, state: "attempt_unavailable" };
  const event = db.get(`SELECT details FROM inferenceAttemptEvents WHERE attemptId=? AND kind IN ('acknowledge','finish')
    AND json_extract(details, '$.providerReceipt.generationId') IS NOT NULL ORDER BY version DESC LIMIT 1`, [attemptId]);
  if (!event) return { ...result, state: "generation_unknown" };
  const receipt = JSON.parse(event.details).providerReceipt;
  const estimate = JSON.parse(attempt.estimateInput);
  const generation = await readGeneration({ generationId: receipt.generationId, connectionId: attempt.connectionId,
    model: attempt.model, bindingRevision: estimate.bindingRevision });
  if (generation?.generationId !== receipt.generationId) return { ...result, state: "generation_mismatch" };
  const localUsage = db.get(`SELECT details FROM inferenceAttemptEvents WHERE attemptId=? AND kind='usage'
    ORDER BY version DESC LIMIT 1`, [attemptId]);
  const usage = localUsage ? JSON.parse(localUsage.details) : null;
  const cost = receipt.attributable && receipt.byok === false ? receipt.reportedCostUsd : null;
  const matches = (left, right) => left == null || right == null ? null : left === right;
  return { ...result, state: "compared", generation, local: { requestedModel: attempt.model, usage,
    receipt, reservedNanoUsd: attempt.reserved, calculatedNanoUsd: attempt.measured },
    comparison: { reportedChargeMatches: matches(cost, generation.reportedCostUsd),
      inputMatches: matches(usage?.inputTokens, generation.nativeUsage?.inputTokens),
      outputMatches: matches(usage?.outputTokens, generation.nativeUsage?.outputTokens) } };
}
