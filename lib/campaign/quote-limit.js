import { medianViewsFromSnapshot } from "../influencer/avg-views.js";

export function mergeQuoteLimit(previous, input) {
  if (input?.disabled === true) return null;
  const limit = {};
  for (const key of ["ecpmUsd", "maxFlatFeeUsd"]) {
    const value = input?.[key] ?? previous?.[key];
    if (value != null) {
      if (!Number.isFinite(Number(value)) || Number(value) <= 0)
        throw new Error("单位红人可接受最高报价必须是正数");
      limit[key] = Number(value);
    }
  }
  return Object.keys(limit).length ? limit : null;
}

export function formatQuoteLimit(limit) {
  return [
    limit?.ecpmUsd && `eCPM（播放量中位数）不超过 $${limit.ecpmUsd}`,
    limit?.maxFlatFeeUsd && `单人最高 $${limit.maxFlatFeeUsd}`,
  ].filter(Boolean).join("，且") || "无限制";
}

// Zero represents a gifted collaboration. Missing views remain unverified.
export function floorToTenUsd(amount) {
  return Math.floor(amount / 10) * 10;
}

// No median means we cannot promise a CPM-compliant fee, even with a dollar cap.
export function quoteCeiling(limit, snapshot) {
  const views = medianViewsFromSnapshot(snapshot);
  if (limit?.ecpmUsd && !(views > 0)) return null;
  const amount = Math.min(limit?.maxFlatFeeUsd ?? Infinity,
    limit?.ecpmUsd ? views * limit.ecpmUsd / 1000 : Infinity);
  if (limit?.ecpmUsd && Number.isFinite(amount)) return floorToTenUsd(amount);
  return Number.isFinite(amount) ? Math.floor(amount * 100 + 1e-8) / 100 : null;
}

export function classifyQuote(limit, snapshot, amount, estimate = false) {
  if (!limit?.ecpmUsd && !limit?.maxFlatFeeUsd) return null;
  const ceiling = quoteCeiling(limit, snapshot);
  if (ceiling == null) {
    return { status: "unverified", overBudget: amount > (limit.maxFlatFeeUsd ?? Infinity), ceiling };
  }
  const overBudget = amount > ceiling;
  return { ceiling, overBudget, status: estimate ? "estimate" : overBudget ? "counter" : "within" };
}
