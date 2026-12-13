import test from "node:test";
import assert from "node:assert/strict";
import { seedKnownPlatformProfiles } from "../lib/influencer/business-profile-platform-identity.js";
import {
  BUSINESS_PROFILE_TEMPLATE,
  getBusinessProfileCoverage,
  isBusinessMailboxProfileReady,
  isExplicitDoNotContact,
  isWithinBusinessProfileWindow,
  roundSystemSuggestedPrice,
} from "../lib/influencer/business-profile.js";

assert.equal(roundSystemSuggestedPrice(499, 1), 650);
assert.equal(roundSystemSuggestedPrice(500, 1), 650);
assert.equal(roundSystemSuggestedPrice(501, 1), 660);
assert.equal(roundSystemSuggestedPrice(500, 2), 1300);
assert.equal(roundSystemSuggestedPrice(null, 1), null);

const now = new Date("2026-07-28T00:00:00.000Z");
assert.equal(isWithinBusinessProfileWindow("2026-06-28T00:00:00.000Z", now), true);
assert.equal(isWithinBusinessProfileWindow("2026-01-29T00:00:00.000Z", now), true);
assert.equal(isWithinBusinessProfileWindow("2026-01-28T23:59:59.000Z", now), false);
assert.equal(isExplicitDoNotContact("Please remove this address from your outreach list."), true);
assert.equal(isExplicitDoNotContact("We cannot do this campaign, but keep us in mind."), false);

const quotedProfile = BUSINESS_PROFILE_TEMPLATE.replace(
  "## Public Rates",
  "| YouTube | 60–90s integration | 1 | 400 | USD 400 | Organic only | 2026-12-01 |\n\n## Public Rates"
);
const account = { platform: "youtube", username: "creator" };
const ready = seedKnownPlatformProfiles(quotedProfile, [account]);
assert.equal(isBusinessMailboxProfileReady(BUSINESS_PROFILE_TEMPLATE), false);
assert.equal(isBusinessMailboxProfileReady(quotedProfile), false);
assert.equal(isBusinessMailboxProfileReady(ready), true);
assert.equal(isBusinessMailboxProfileReady(seedKnownPlatformProfiles(quotedProfile, [
  { platform: "youtube", influencerId: "UCxCQZWhC14bY2_2sBjCdczw" },
])), true);
assert.equal(isBusinessMailboxProfileReady(ready.replace("| 400 |", "| 0 |")), false);
assert.equal(isBusinessMailboxProfileReady(ready.replace("| YouTube |", "| Unknown |")), false);
assert.equal(isBusinessMailboxProfileReady(ready.replace("| 60–90s integration |", "| Unknown |")), false);
assert.equal(isBusinessMailboxProfileReady(ready.replace("YouTube: @creator", "YouTube: Not active")), false);

console.log("Influencer business profile tests passed.");

const covered = getBusinessProfileCoverage(ready
  .replace("## Excluded Categories\n\n- Unknown", "## Excluded Categories\n\n- None confirmed")
  .replace("Typical turnaround: Unknown", "Typical turnaround: 10 days"), "CA");
assert.equal(covered.platform, true);
assert.equal(covered.rate, true);
assert.equal(covered.excludedCategories, true);
assert.equal(covered.turnaround, true);
assert.equal(covered.bookingWindow, false);
assert.equal(covered.residenceCountry, true);

const { buildInfluencerEmailSystemPrompt, trialOfferContainsLink } = await import("./process-influencer-email-events.js");
assert.equal(trialOfferContainsLink("Would you like to try?\nhttps://www.binfluencer.xyz"), false);
assert.equal(trialOfferContainsLink("Visit https://www.binfluencer.xyz/api/influencers/gmail/connect"), true);
assert.equal(trialOfferContainsLink("I'll send an authorization link"), true);

const externalOnlyPrompt = buildInfluencerEmailSystemPrompt(false);
assert.doesNotMatch(externalOnlyPrompt, /视频上线后 2 周内付款/);
assert.match(buildInfluencerEmailSystemPrompt(true), /视频上线后 2 周内付款/);
assert.equal(externalOnlyPrompt.match(/【本轮能力选择】/g)?.length, 1);

const { ensureGmailTrialOffer } = await import("../lib/gmail/trial-offer.js");
const { gmailTrialQuestionsReply, guardTrialConsent, trialDeclineReply } = await import("../lib/gmail/trial-interest.js");
const offerContext = { eligible: true, markdown: ready, email: "creator@gmail.com" };
const decision = { outboundLanguage: "en", profileDelta: { questions: ["optional extras"] },
  outboundEmails: [{ body: "Your quote is with the brand.\n\nBest,\nBin" }] };
ensureGmailTrialOffer(decision, offerContext);
assert.equal(decision.outboundEmails.length, 1);
assert.equal(decision.outboundEmails[0].businessProfileMailStep, "gmail_trial_offer");
assert.match(decision.outboundEmails[0].body, /Would you like.*Gmail/);
assert.doesNotMatch(decision.outboundEmails[0].body, /https?:|authorization link/);
const combined = decision.outboundEmails[0].body;
ensureGmailTrialOffer(decision, offerContext);
assert.equal(decision.outboundEmails[0].body, combined);
for (const context of [
  {...offerContext, eligible: false}, {...offerContext, email: "creator@freenet.de"},
  {...offerContext, markdown: BUSINESS_PROFILE_TEMPLATE},
]) {
  const pending = { outboundEmails: [{ body: "Thanks for the quote." }] };
  ensureGmailTrialOffer(pending, context);
  assert.equal(pending.outboundEmails[0].businessProfileMailStep, undefined);
}
const stillAsking = { outboundEmails: [{ body: "Could you share your starting rates?", businessProfileMailStep: "profile_questions" }] };
ensureGmailTrialOffer(stillAsking, offerContext);
assert.equal(stillAsking.outboundEmails[0].businessProfileMailStep, "profile_questions");
const mislabeled = { outboundEmails: [{ body: "Your quote is with the brand. I will keep you posted.", businessProfileMailStep: "profile_questions" }] };
ensureGmailTrialOffer(mislabeled, offerContext);
assert.equal(mislabeled.outboundEmails[0].businessProfileMailStep, "gmail_trial_offer");
const onlyTrial = { outboundEmails: [], outboundLanguage: "de" };
ensureGmailTrialOffer(onlyTrial, offerContext);
assert.equal(onlyTrial.outboundEmails[0].gmailTrialOnly, true);
assert.match(onlyTrial.outboundEmails[0].body, /Möchtest du/);
assert.equal(guardTrialConsent({state:"accepted"},"Sounds great, thank you!",false).state,"clarify");
assert.equal(guardTrialConsent({state:"other"},"Sounds great, thank you!",true).state,"accepted");
assert.equal(guardTrialConsent({state:"accepted"},"I'd like to try the Gmail pilot.",false).state,"accepted");
assert.equal(guardTrialConsent({state:"accepted"},"I accept the brand’s offer.",false),null);
assert.equal(guardTrialConsent({state:"question"},"Can access be limited to sponsorship emails?",false).state,"question");
assert.match(trialDeclineReply("I don't need inbox management.",false),/If you’d like/);
assert.equal(trialDeclineReply("I don't need inbox management; I have a team.",false,"I have a team"),"Understood.");
assert.equal(trialDeclineReply("No thanks",true),"Understood.");


test("Gmail trial questions describe terms, access and approval without starting OAuth", () => {
  const answer = gmailTrialQuestionsReply(false);
  assert.match(answer, /free to use/);
  assert.match(answer, /expect to keep it free long term/);
  assert.match(answer, /does not involve commissions or exclusivity/);
  assert.match(answer, /read and send Gmail messages/);
  assert.match(answer, /cannot limit read access/);
  assert.match(answer, /approve before sending/);
  assert.match(answer, /product team/);
  assert.doesNotMatch(answer, /https?:/);
  assert.match(gmailTrialQuestionsReply(true), /免费使用.*等你确认后再发/);
  for (const question of ["Is this free?", "What Gmail access is required?", "Can I approve every reply?"]) {
    assert.equal(guardTrialConsent({ state: "question", evidence: question }, question, true).state, "question");
  }
});
