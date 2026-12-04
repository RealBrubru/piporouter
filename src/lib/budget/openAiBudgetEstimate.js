import { decimalBudgetRate } from "./budget.js";
import { estimateOpenAiGuardSubmission } from "../quota/openAiGuardEstimate.js";

export function estimateOpenAiBudgetUsage(body, profile, tariff, at) {
  const estimate = estimateOpenAiGuardSubmission(body, profile, at);
  if (!estimate) return { reason: "budget_manager_estimate_unavailable" };
  const usage = { input: estimate.inputTokensEstimate, output: estimate.outputTokensEstimate,
    cachedInput: "0", cacheWrite: "0", reasoning: "0" };
  for (const categories of [["input", "cachedInput", "cacheWrite"], ["output", "reasoning"]]) {
    const rates = categories.map(category => decimalBudgetRate(tariff.rates?.[category]));
    if (rates.some(rate => rate === null)) return { reason: "budget_manager_price_unknown" };
    const largest = rates.reduce((index, rate, current) => rate > rates[index] ? current : index, 0);
    if (largest !== 0) usage[categories[largest]] = usage[categories[0]];
  }
  return { usage };
}
