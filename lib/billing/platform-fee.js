/** 新扣款统一按红人合作费的 10% 计费。退款使用原流水快照。 */
export const PLATFORM_FEE_RATE = 0.10;
export const PLATFORM_FEE_RATE_PLATFORM = PLATFORM_FEE_RATE;
export const PLATFORM_FEE_RATE_USER = PLATFORM_FEE_RATE;

export function resolvePlatformFeeRate() {
  return PLATFORM_FEE_RATE;
}

/**
 * @param {unknown} influencerAmount
 * @param {unknown} [sourceOrRate] 红人来源或显式费率
 * @returns {number}
 */
export function calcPlatformFee(influencerAmount, sourceOrRate) {
  const base = influencerAmount == null || influencerAmount === "" ? 0 : Number(influencerAmount);
  const safe = Number.isFinite(base) ? base : 0;
  if (safe <= 0) return 0;
  const rate =
    typeof sourceOrRate === "number" && Number.isFinite(sourceOrRate)
      ? sourceOrRate
      : resolvePlatformFeeRate(sourceOrRate);
  return Math.round(safe * rate * 100) / 100;
}

/**
 * @param {unknown} influencerAmount
 * @param {unknown} [sourceOrRate]
 * @returns {{
 *   influencerAmount: number,
 *   platformFeeAmount: number,
 *   platformFeeRate: number,
 *   totalDeduct: number,
 * }}
 */
export function splitChargeAmounts(influencerAmount, sourceOrRate) {
  const inf =
    influencerAmount == null || influencerAmount === "" ? 0 : Number(influencerAmount);
  const influencer = Number.isFinite(inf) ? Math.round(inf * 10000) / 10000 : 0;
  const platformFeeRate =
    typeof sourceOrRate === "number" && Number.isFinite(sourceOrRate)
      ? sourceOrRate
      : resolvePlatformFeeRate(sourceOrRate);
  const platformFee = calcPlatformFee(influencer, platformFeeRate);
  const totalDeduct = Math.round((influencer + platformFee) * 10000) / 10000;
  return {
    influencerAmount: influencer,
    platformFeeAmount: platformFee,
    platformFeeRate,
    totalDeduct,
  };
}
