import { classifyQuote } from "../campaign/quote-limit.js";

function decoded(raw) {
  return typeof raw === "string" ? JSON.parse(raw) : raw;
}

// Keep the campaign limit distinct from what was actually offered in this round.
export function quoteBudget(campaign, row, amount) {
  const limit = campaign?.campaignInfo?.quoteLimit;
  const prior = (row.lastEvent ?? decoded(row.last_event))?.budgetReview;
  const check = classifyQuote(limit, decoded(row.influencer_snapshot) ?? row, amount);
  const ceiling = check?.ceiling ?? limit?.maxFlatFeeUsd ?? prior?.campaignCeiling ?? prior?.ceiling ?? null;
  return {
    ceiling,
    overBudget: ceiling == null ? !!prior?.overBudget : amount > ceiling,
  };
}

export function selectedBudget(campaign, row, option) {
  const prior = row.lastEvent?.budgetReview;
  const budget = quoteBudget(campaign, row, option.amountUsd);
  if (!prior && budget.ceiling == null) return null;
  // Choosing a different package neither sends nor withdraws a counter.
  const status = ["counter", "closed"].includes(prior?.status)
    ? prior.status : budget.overBudget ? "over" : "within";
  return { ...prior, ...budget, status,
    ...(status === "counter" ? { offeredAmount: prior.offeredAmount ?? prior.ceiling } : {}) };
}

export function confirmationFor(row, budget, amount, optionId, currency = "USD") {
  if (!budget.overBudget && (currency === "USD" || budget.ceiling == null)) return null;
  return { amount, currency, ceiling: budget.ceiling, optionId: optionId || null,
    count: decoded(row.quote_negotiation)?.length ?? 0,
    selection: row.lastEvent?.selectedQuoteOptionId ?? null };
}

export function matchesConfirmation(expected, actual) {
  return !!actual && Object.entries(expected).every(([k, value]) => actual[k] === value);
}

export function manualReview(campaign, row, amount, currency, option, at) {
  const prior = row.lastEvent?.budgetReview;
  const quoted = option?.amountUsd ?? row.flat_fee;
  const budget = quoteBudget(campaign, row, quoted);
  if (quoted == null) budget.overBudget = !!prior?.overBudget;
  if (!prior && !campaign.campaignInfo?.quoteLimit) return null;
  return { ...budget, status: "counter", manual: true, offeredAmount: amount,
    offeredCurrency: currency, offeredAt: at, optionId: option?.optionId ?? null,
    deliverables: option?.deliverables ?? prior?.deliverables ?? null,
    offeredCommission: option?.commissionPercent ?? row.commission_percent ?? null };
}
