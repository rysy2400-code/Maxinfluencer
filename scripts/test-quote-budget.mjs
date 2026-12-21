import { outreachFeeFromSnapshot } from "../lib/campaign/influencer-pricing.js";
import test from "node:test";
import assert from "node:assert/strict";
import { classifyQuote, mergeQuoteLimit, quoteCeiling } from "../lib/campaign/quote-limit.js";
import { applyQuoteBudget } from "../lib/execution/quote-budget-reply.js";
import { partitionPendingPriceItems, sortPendingPriceForExport } from "../lib/execution/pending-price-items.js";
import { normalizeQuoteOptions, mergeQuoteOptions } from "../lib/execution/quote-options.js";
import { resolveQuoteApproveCharge } from "../lib/billing/approve-quote-charge.js";

const limit = { ecpmUsd: 4, maxFlatFeeUsd: 1000 };
const snapshot = { views: { avg: 900000, median: 100000 } };
const ex = { campaignId: "A", stage: "pending_quote", quoteLimit: limit, influencerSnapshot: snapshot, campaignInfo: { commission: 0 } };
function reply(fee, execution = ex, budgetResponse = null) {
  const decision = {
    updates: [{ campaignId: "A", newStage: "quote_submitted", flatFeeUSD: fee, budgetResponse }],
    outboundEmails: [{ campaignId: "A", body: "submitted" }],
  };
  applyQuoteBudget(decision, [execution], { platform: true, rate: true, turnaround: false });
  return decision;
}
const counter = reply(500);
const waiting = { ...ex, stage: "quote_submitted", lastEvent: {
  budgetReview: counter.updates[0].budgetReview, quoteOptions: normalizeQuoteOptions(counter.quoteOptions),
} };

test("independent limits, downward rounding, missing median and no-limit default", () => {
  assert.equal(mergeQuoteLimit(limit, { disabled: true }), null);
  assert.equal(quoteCeiling({ maxFlatFeeUsd: 200 }, {}), 200);
  assert.equal(quoteCeiling({ ecpmUsd: 4 }, { median_views: 100009 }), 400);
  assert.equal(quoteCeiling(limit, { avgViews: 100000 }), null);
  assert.equal(quoteCeiling(limit, { medianViews: 500000 }), 1000);
  assert.equal(classifyQuote(null, snapshot, 500), null);
  assert.throws(() => mergeQuoteLimit(null, { ecpmUsd: -1 }));
});
test("preserves rate at or below the ceiling", () => {
  for (const fee of [350, 400]) {
    const d = reply(fee);
    assert.equal(d.updates[0].budgetReview.overBudget, false);
    assert.equal(d.quoteOptions[0].amountUsd, fee);
    assert.equal(d.outboundEmails[0].body, "submitted");
  }
});
test("counter then yes replaces the original quote for approval", () => {
  assert.equal(counter.outboundEmails.length, 1);
  assert.match(counter.outboundEmails[0].body, /\$400/);
  assert.doesNotMatch(counter.outboundEmails[0].body, /submitted|CPM/);
  const accepted = reply(null, waiting, "accept");
  const update = accepted.updates[0];
  assert.equal(update.flatFeeUSD, 400);
  assert.equal(update.budgetReview.overBudget, false);
  const quoteOptions = mergeQuoteOptions(waiting.lastEvent.quoteOptions,
    normalizeQuoteOptions(accepted.quoteOptions), { replace: update.replaceBudgetOptions });
  assert.equal(quoteOptions.length, 1);
  const charge = resolveQuoteApproveCharge({ campaignInfo: { quoteLimit: limit } }, {
    flat_fee: 500, influencer_snapshot: snapshot, last_event: { quoteOptions, budgetReview: update.budgetReview },
  });
  assert.equal(charge.fixedFeeUsd, 400);
  assert.equal(reply(320, waiting, "counter").updates[0].flatFeeUSD, 320);
});
test("refusal and higher counter both close, ask only missing fields", () => {
  for (const d of [reply(null, waiting, "decline"), reply(450, waiting, "counter")]) {
    assert.equal(d.updates[0].budgetReview.status, "closed");
    assert.equal(d.updates[0].budgetReview.overBudget, true);
    assert.match(d.outboundEmails[0].body, /production time/);
    assert.doesNotMatch(d.outboundEmails[0].body, /minimum rates|profile links|\$400/);
  }
});
test("algorithm estimates split without outreach or changing source", () => {
  const rows = [350, 400, 500].map(fee => ({ ...ex, stage: "quote_submitted",
    source: "algorithm_recommendation", quoteOrigin: "commerce_profile_estimate",
    budgetReview: classifyQuote(limit, snapshot, fee, true) }));
  const { pendingReviewItems, overBudgetItems } = partitionPendingPriceItems(rows);
  assert.equal(pendingReviewItems.length, 2);
  assert.equal(overBudgetItems.length, 1);
  assert.equal(sortPendingPriceForExport(rows).length, 3);
  for (const row of rows) {
    const d = reply(500, row);
    assert.equal(d.outboundEmails.length, 0);
    assert.equal(d.updates.length, 0);
    assert.equal(row.source, "algorithm_recommendation");
  }
  assert.equal(resolveQuoteApproveCharge({ campaignInfo: { quoteLimit: limit } },
    { flat_fee: 500, influencer_snapshot: snapshot }).code, "over_budget");
});

test("proactive offer uses the median and never rounds above the acceptance ceiling", () => {
  const influencerPricing = { mode: "ecpm_with_cap", ecpmUsd: 3, maxFlatFeeUsd: 1000 };
  assert.equal(outreachFeeFromSnapshot(snapshot, { influencerPricing }), 300);
  assert.equal(outreachFeeFromSnapshot({ avgViews: 900000 }, { influencerPricing }), null);
  assert.equal(outreachFeeFromSnapshot({ medianViews: 99000 },
    { influencerPricing, quoteLimit: { ecpmUsd: 3 } }), 290);
});
test("a cheaper unrelated package does not defeat the limit", () => {
  const decision = {
    updates: [{ campaignId: "A", newStage: "quote_submitted", flatFeeUSD: 500 }],
    quoteOptions: [100, 500].map(flatFeeUSD => ({ campaignId: "A", flatFeeUSD })),
  };
  applyQuoteBudget(decision, [ex], {});
  assert.equal(decision.updates[0].budgetReview.overBudget, true);
  assert.match(decision.outboundEmails[0].body, /\$400/);
  assert.equal(decision.quoteOptions.length, 2);
});

import { reviewIncomingQuote } from "../lib/execution/quote-budget-reply.js";
test("normalized option-only rates are checked even with source currency", () => {
  const d = { quoteOptions: [{campaignId:"A", currency:"KRW", amountUsd:500}] };
  applyQuoteBudget(d, [ex], {});
  assert.equal(d.updates[0].budgetReview.overBudget, true);
  assert.equal(d.quoteOptions[0].currency, "KRW");
  assert.equal(d.outboundEmails.length, 1);
});
test("explicit acceptance supersedes stale prices, unrelated replies do nothing", () => {
  const d = {updates:[{campaignId:"A",budgetResponse:"accept",flatFeeUSD:500}],
    quoteOptions:[{amountUsd:500},{amountUsd:600}]};
  applyQuoteBudget(d,[waiting],{});
  assert.deepEqual(d.quoteOptions.map(o=>o.amountUsd),[400]);
  assert.equal(reply(null,waiting).updates[0].budgetReview, undefined);
  assert.equal(reply(500,{...waiting,lastEvent:{budgetReview:{status:"previous"}}}).outboundEmails[0].body,"submitted");
});
test("final writer checks fresh pricing without inventing an outbound counter", () => {
  const check = args => reviewIncomingQuote({limit,snapshot,...args});
  assert.equal(check({fee:500}).status,"over");
  assert.equal(check({options:[{amountUsd:500},{amountUsd:600}]}).overBudget,true);
  assert.equal(check({fee:500, options:[{amountUsd:50}]}).overBudget,true);
  const prior = waiting.lastEvent.budgetReview;
  assert.equal(check({prior,fee:400}).overBudget,false);
  assert.equal(check({prior,fee:400}).status,"accepted");
  assert.equal(check({prior,fee:450}).status,"counter");
  assert.equal(check({prior,fee:400,reported:{status:"closed",overBudget:true}}).overBudget,true);
});

test("eCPM offers and ceilings floor after applying caps", () => {
  const influencerPricing = { mode: "ecpm_with_cap", ecpmUsd: 1, maxFlatFeeUsd: 1000 };
  for (const [medianViews, expected] of [[300, 0], [1300, 0], [4300, 0], [9990, 0],
    [10000, 10], [19990, 10], [111210, 110], [116000, 110]]) {
    assert.equal(outreachFeeFromSnapshot({ medianViews }, { influencerPricing }), expected);
    assert.equal(quoteCeiling({ ecpmUsd: 1 }, { medianViews }), expected);
  }
  assert.equal(outreachFeeFromSnapshot(snapshot, { influencerPricing, quoteLimit: { maxFlatFeeUsd: 18.99 } }), 10);
  assert.equal(outreachFeeFromSnapshot(snapshot, { influencerPricing: { ...influencerPricing, maxFlatFeeUsd: 9 } }), 0);
  assert.equal(quoteCeiling({ ecpmUsd: 4, maxFlatFeeUsd: 116 }, snapshot), 110);
  assert.equal(quoteCeiling({ maxFlatFeeUsd: 116 }, snapshot), 116);
});

test("gifted counter preserves the offered commission through acceptance and approval", () => {
  for (const commission of [0, 10]) {
    const execution = { ...ex, influencerSnapshot: { medianViews: 1075 }, campaignInfo: { commission } };
    const d = reply(80, execution);
    const body = d.outboundEmails[0].body;
    assert.match(body, /complimentary product/);
    assert.doesNotMatch(body, /\$|USD|fixed fee/);
    assert.equal(body.includes("commission"), commission > 0);
    const zh = { updates: [{ campaignId: "A", newStage: "quote_submitted", flatFeeUSD: 80 }] };
    applyQuoteBudget(zh, [execution], {}, true);
    assert.match(zh.outboundEmails[0].body, /免费赠送产品.*产品置换/);
    assert.equal(zh.outboundEmails[0].body.includes("10%"), commission > 0);
    assert.doesNotMatch(zh.outboundEmails[0].body, /USD|\$|固定费/);
    const budgetReview = d.updates[0].budgetReview;
    assert.equal(budgetReview.status, "counter");
    const accepted = reply(null, { ...execution, lastEvent: { budgetReview } }, "accept");
    assert.equal(accepted.updates[0].flatFeeUSD, 0);
    assert.equal(accepted.updates[0].commissionPercent, commission);
    const charge = resolveQuoteApproveCharge({ campaignInfo: { quoteLimit: limit } }, {
      flat_fee: 80, influencer_snapshot: execution.influencerSnapshot,
      last_event: { quoteOptions: normalizeQuoteOptions(accepted.quoteOptions), budgetReview: accepted.updates[0].budgetReview },
    });
    assert.equal(charge.chargeAmount, 0);
    assert.equal(charge.commissionPercent, commission);
  }
});
