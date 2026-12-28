import test from "node:test";
import assert from "node:assert/strict";
import { quoteBudget, selectedBudget, confirmationFor, manualReview, matchesConfirmation } from "../lib/execution/manual-quote.js";
import { applyQuoteBudget, reviewIncomingQuote } from "../lib/execution/quote-budget-reply.js";
const limit = {maxFlatFeeUsd:200};
const campaign = {campaignInfo:{quoteLimit:limit}};
const row = {flat_fee:350,lastEvent:{budgetReview:{status:"closed",overBudget:true,ceiling:200}}};
const option = {amountUsd:350,optionId:"A",commissionPercent:8,deliverables:{videoCount:2}};
test("selecting lower and higher packages reclassifies without sending",()=>{
  assert.equal(selectedBudget(campaign,row,{amountUsd:180}).overBudget,false);
  assert.equal(selectedBudget(campaign,row,option).overBudget,true);
  assert.equal(selectedBudget(campaign,{lastEvent:{}},option).status,"over");
  assert.equal(quoteBudget({campaignInfo:{quoteLimit:{ecpmUsd:3}}},{influencer_snapshot:{views:{median:1000}}},15).ceiling,0);
});
test("counter confirmation covers proposal, selection and history",()=>{
  const expected=confirmationFor(row,quoteBudget(campaign,row,250),250,"A");
  assert.ok(matchesConfirmation(expected,{...expected}));
  for (const x of [{amount:220},{optionId:"B"},{count:1},{currency:"EUR"},{ceiling:210}]) {
    assert.ok(!matchesConfirmation(expected,{...expected,...x}));
  }
  assert.equal(confirmationFor(row,quoteBudget(campaign,row,180),180,"A"),null);
});
function reply(offer,response,amount=null,origin="creator_quote") {
  const prior=manualReview(campaign,row,offer,"USD",option,new Date().toISOString());
  const d={updates:[{campaignId:"C",newStage:"quote_submitted",budgetResponse:response,flatFeeUSD:amount}]};
  applyQuoteBudget(d,[{campaignId:"C",stage:"quote_submitted",quoteOrigin:origin,quoteLimit:limit,lastEvent:{budgetReview:prior}}],{});
  const update=d.updates[0];
  const final=reviewIncomingQuote({limit,prior,reported:update.budgetReview,fee:update.flatFeeUSD});
  return {...update,final};
}
test("manual proposal reopens a closed negotiation without changing other creators' limits",()=>{
  for (const origin of ["creator_quote","commerce_profile_estimate"]) {
    const yes=reply(250,"accept",null,origin);
    assert.equal(yes.flatFeeUSD,250);assert.equal(yes.final.status,"accepted");
    assert.equal(yes.deliverables.videoCount,2);assert.equal(yes.commissionPercent,8);
  }
  assert.equal(reply(250,"counter",240).final.status,"accepted");
  assert.equal(reply(150,"counter",190).final.status,"closed");
  assert.equal(reply(250,"decline").final.status,"closed");
  assert.equal(row.lastEvent.budgetReview.status,"closed");
  assert.equal(limit.maxFlatFeeUsd,200);
});
