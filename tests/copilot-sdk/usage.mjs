function exactNonnegative(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) return value;
  return null;
}

// A session-local cross-check for verified receipts. No financial settlement.
export function summarizeCopilotUsage({ sessionId, receipts, events, checkpointDelta }) {
  const byId = new Map();
  const conflicts = new Set();
  const receiptIds = new Set(receipts.map(receipt => receipt.apiCallId).filter(Boolean));
  const requestIds = new Set(receipts.map(receipt => receipt.requestId).filter(Boolean));
  let unidentified = receiptIds.size !== receipts.length || requestIds.size !== receipts.length;
  for (const event of events) {
    if (event.type !== "assistant.usage") continue;
    const data = event.data;
    const receiptId = data?.apiCallId;
    if (!receiptIds.has(receiptId) || data.accounting?.sourceSessionId !== sessionId ||
        data.accounting.usageId !== receiptId || data.isByok !== false) {
      unidentified = true;
      continue;
    }
    const usage = {
      requestedModel: data.model ?? null,
      returnedModel: data.responseModel ?? null,
      inputTokens: exactNonnegative(data.inputTokens),
      outputTokens: exactNonnegative(data.outputTokens),
      cacheReadTokens: exactNonnegative(data.cacheReadTokens),
      nanoAiu: data.aiCreditsStatus === "complete" ? exactNonnegative(data.copilotUsage?.totalNanoAiu) : null,
    };
    const previous = byId.get(receiptId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(usage)) conflicts.add(receiptId);
    byId.set(receiptId, usage);
  }
  const submissions = receipts.map(receipt => {
    const usage = conflicts.has(receipt.apiCallId) ? null : byId.get(receipt.apiCallId) ?? null;
    const estimatedNanoAiu = exactNonnegative(receipt.estimatedNanoAiu);
    return {
      requestId: receipt.requestId,
      turnId: receipt.turnId,
      apiCallId: receipt.apiCallId ?? null,
      usage,
      estimatedNanoAiu,
      exceededEstimate: usage?.nanoAiu != null && estimatedNanoAiu != null
        ? BigInt(usage.nanoAiu) > BigInt(estimatedNanoAiu) : null,
    };
  });
  const fullyAttributed = !unidentified && submissions.length > 0 &&
    submissions.every(item => item.usage?.nanoAiu != null);
  const total = fullyAttributed
    ? submissions.reduce((sum, { usage }) => sum + BigInt(usage.nanoAiu), 0n).toString()
    : null;
  const checkpoint = exactNonnegative(checkpointDelta);
  const state = total == null ? "unknown" : checkpoint != null && checkpoint !== total ? "conflicting" : "observed";
  return { submissions, state, totalNanoAiu: state === "observed" ? total : null, checkpointNanoAiu: checkpoint };
}
