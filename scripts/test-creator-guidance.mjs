import assert from "node:assert/strict";
import { creatorReferralContext, currentReferralPrompt } from "../lib/referrals/creator-guidance.js";
import { applyBusinessProfileMailStep } from "./process-influencer-email-events.js";

process.env.BIN_REFERRALS_ENABLED = "1";
const event = {
  body_text: "Interested",
  from_email: "creator@example.org",
  raw_headers: "To: Bin <bin@binfluencer.xyz>",
};
const offer = "referral_offer";
const guide = "referral_instructions";
const first = "referral_first_try";
const sent = step => ({ step, deliveryStatus: "succeeded" });
const stages = [sent(offer), sent(guide)];
const guidance = currentReferralPrompt({ referral: creatorReferralContext(event, [sent(offer)]) });
assert.match(guidance, /回复品牌联系人，抄送 bin@binfluencer\.xyz/);
assert.doesNotMatch(guidance, /自己可能获得奖励|你可能获得推荐奖励/);
const body = "Sobre tu campaña aún no hay noticias. Si quieren más creadores, ponme en copia a bin@binfluencer.xyz.";
async function reply(step, steps, options = {}) {
  const decision = { outboundEmails: [{ body, businessProfileMailStep: step, ...options.email }] };
  await applyBusinessProfileMailStep({
    decision, event: { ...event, ...options.event }, influencerId: "c1", steps,
    referralEligible: true, alreadyIntroduced: options.alreadyIntroduced,
    markdown: "## Platform Profiles\n- Instagram: @lee\n## Minimum Rates (USD)\n| Instagram | Reel | USD | 200 |",
  });
  return decision.outboundEmails;
}
assert.equal(creatorReferralContext(event, stages).audience, "bin_only");
assert.equal(creatorReferralContext({}, stages).audience, "unknown");
assert.equal((await reply(guide, [sent(offer)]))[0].body, body);
assert.deepEqual(await reply(guide, [{ step: offer, deliveryStatus: "drafted" }]), []);
assert.deepEqual(await reply(first, [sent(offer)]), []);
assert.deepEqual(await reply(first, stages, {alreadyIntroduced:true}), []);
assert.equal((await reply(first, stages, {event:{body_text:"I understand now."}})).length, 1);
assert.deepEqual(await reply(first, [...stages, sent(first)]), []);
assert.deepEqual(await reply(guide, stages, {event:{raw_headers:"To: brand@example.com\r\nCc: bin@binfluencer.xyz"}}), []);
assert.deepEqual(await reply(guide, stages, {email:{to:"other@example.org"}}), []);
const full = "Thanks for the details. Would you introduce a new brand? You earn 5% of eligible settled fees for other creators for 12 months.";
const opt = {event:{body_text:"My standard rate is $200 per reel."},email:{body:full,fallbackBody:"Thanks for the details."}};
assert.equal((await reply(offer, [], opt))[0].body, full);
assert.equal((await reply(offer, stages, opt))[0].body, opt.email.fallbackBody);
assert.equal((await reply(offer, [], {...opt, email:{...opt.email,body:full.replace("5%", "15%")}}))[0].body, opt.email.fallbackBody);
const join = {referralAgreement:"join",referralEvidence:"I want to join the referral program"};
const intent = {body_text:join.referralEvidence};
assert.equal((await reply(guide,[sent(offer)],{email:join,event:intent})).length,1);
assert.equal((await reply(guide,[sent(offer)],{email:join,event:{body_text:"Please clarify the terms."}})).length,0);
assert.equal((await reply(guide,[sent(offer)],{email:join,event:{...intent,raw_headers:"To: brand@example.org\r\nCc: bin@binfluencer.xyz"}})).length,0);
assert.equal((await reply(guide,[sent(offer)],{email:{...join,to:"other@example.org"},event:intent})).length,0);
assert.match(guidance,/同一负责人只认首次有效引荐/);
assert.match(guidance,/可不签字回传/);
process.env.BIN_REFERRALS_ENABLED = "0";
assert.deepEqual(await reply(guide, stages), []);
console.log("Creator guidance checks passed");
