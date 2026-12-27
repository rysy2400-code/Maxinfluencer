/**
 * 平台费拆分单元测试（无 DB）
 * node scripts/test-platform-fee.mjs
 */
import {
  calcPlatformFee,
  splitChargeAmounts,
  PLATFORM_FEE_RATE_PLATFORM,
  PLATFORM_FEE_RATE_USER,
  resolvePlatformFeeRate,
} from "../lib/billing/platform-fee.js";
import { INFLUENCER_SOURCE_USER } from "../lib/influencer/influencer-source.js";

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exit(1);
  }
}

assert(PLATFORM_FEE_RATE_PLATFORM === 0.10, "platform rate");
assert(PLATFORM_FEE_RATE_USER === 0.10, "user rate");
for (const source of [undefined, INFLUENCER_SOURCE_USER, "web_search"]) {
  assert(resolvePlatformFeeRate(source) === 0.10, "10% for all sources");
  assert(calcPlatformFee(0, source) === 0, "zero fee");
  assert(calcPlatformFee(null, source) === 0, "missing amount");
  const split = splitChargeAmounts(100, source);
  assert(split.influencerAmount === 100, "creator fee unchanged");
  assert(split.platformFeeAmount === 10, "platform fee");
  assert(split.platformFeeRate === 0.10, "ledger snapshot");
  assert(split.totalDeduct === 110, "total debit");
  assert(splitChargeAmounts(33.33, source).platformFeeAmount === 3.33, "rounding");
}
assert(calcPlatformFee(100, 0.01) === 1, "historical 1% snapshot");
assert(calcPlatformFee(100, 0.05) === 5, "historical 5% snapshot");
console.log("platform fee checks passed");
