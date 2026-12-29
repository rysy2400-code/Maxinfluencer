import test from "node:test";
import assert from "node:assert/strict";
import { countryReview, audienceUpdate } from "../lib/influencer/audience-country.js";
import { partitionPendingPriceItems, sortPendingPriceForExport } from "../lib/execution/pending-price-items.js";
import { applyQuoteBudget } from "../lib/execution/quote-budget-reply.js";

const campaign = { countries: ["CA", "US", "GB"] };
const review = item => countryReview(item, campaign);
const event = { id: 5, body_text: "My audience: Japan 99%, United States 1%" };
const delta = { audienceCountries: [{ country: "US", percent: 1, evidence: "United States 1%" }] };
const image = { attachmentId: "42", contentType: "image/png", extractedKind: "image_ocr_text", extractedText: event.body_text };
const base = { accountCountry: "AU", residenceCountry: "JP" };

test("each country independently matches, even 1% and no percentage", () => {
  assert.equal(review({ accountCountry: "CA" }), "matched");
  assert.equal(review({ residence_country: "GB" }), "matched");
  const info = audienceUpdate(delta, event);
  assert.equal(info.countries[0].percent, 1);
  assert.equal(info.source, "self_reported");
  assert.equal(review({ ...base, audienceInfo: info }), "matched");
  assert.equal(review({ audienceInfo: { countries: [{ country: "US" }] } }), "matched");
  assert.equal(countryReview({}, {}), "unrestricted");
});

test("incomplete and refused stay pending until an affirmative match", () => {
  const audienceInfo = { countries: [{ country: "FR" }] };
  assert.equal(review(base), "missing");
  assert.equal(review({ ...base, audienceInfo }), "mismatch");
  assert.equal(review({ ...base, audienceInfo: { ...audienceInfo, refused: true } }), "missing");
  assert.equal(review({ accountCountry: null, videoPublishCountry: "JP", residenceCountry: "JP", audienceInfo }), "missing");
  assert.equal(review({ ...base, audienceInfo: audienceUpdate(delta, event) }), "matched");
});

test("OCR-only mail retains reference, rejects ungrounded values", () => {
  const mail = { id: 6, body_text: "" };
  const data = { ...delta, audienceScreenshotId: "42" };
  const info = audienceUpdate(data, mail, [image]);
  assert.equal(info.screenshotId, "42");
  assert.equal(info.source, "screenshot_extracted");
  assert.equal(info.extractionStatus, "extracted");
  assert.equal(audienceUpdate(data, mail, [{ ...image, extractedKind: "image_ocr_error" }]).extractionStatus, "unreadable");
  assert.equal(audienceUpdate(data, mail, []), null);
  assert.equal(audienceUpdate({ audienceCountries: [{ country:"CA", evidence:"Japan 99%" }] }, event), null);
  assert.equal(audienceUpdate({ audienceCountries: [{ country:"JP", evidence:"Japan 99%", percent:50 }] }, event).countries[0].percent, null);
});

test("review groups preserve rejected, budget and export", () => {
  const items = ["matched","missing","mismatch"].map(countryReview => ({ stage:"quote_submitted", countryReview }));
  items.push({ ...items[0], budgetReview:{ overBudget:true } }, { ...items[1], stage:"quote_rejected" });
  const groups = partitionPendingPriceItems(items);
  assert.equal(groups.pendingReviewItems.length, 1);
  assert.equal(groups.countryItems.length, 2);
  assert.equal(new Set(sortPendingPriceForExport(items)).size, 5);
});

test("budget email only asks for missing, non-refused countries", () => {
  for (const refused of [true,false]) {
    const d = { updates:[{ campaignId:"A", newStage:"quote_submitted",flatFeeUSD:500 }] };
    applyQuoteBudget(d,[{ campaignId:"A", stage:"pending_quote",quoteLimit:{maxFlatFeeUsd:100},influencerSnapshot:{ audienceInfo:{refused} } }],{ residenceCountry:true });
    assert.equal(d.outboundEmails[0].body.includes("top countries"), !refused);
    assert.doesNotMatch(d.outboundEmails[0].body,/currently based/);
  }
});

import { audienceExecutions } from "../lib/influencer/audience-country.js";
test("shared email does not mix audiences between platforms or accounts", () => {
  const ig = { creatorPlatform: "instagram", tiktokUsername: "alex" };
  const rows = [ig, { ...ig, creatorPlatform: "youtube" }];
  assert.deepEqual(audienceExecutions(rows, {}), []);
  assert.deepEqual(audienceExecutions(rows, { audiencePlatform: "IG" }), [ig]);
  rows.push({ ...ig, tiktokUsername: "other" });
  assert.deepEqual(audienceExecutions(rows, { audiencePlatform: "IG" }), []);
  assert.deepEqual(audienceExecutions(rows, { audiencePlatform: "IG", audienceHandle:"@alex" }), [ig]);
});

test("real PNG attachment passes through OCR and validates quoted distribution", async () => {
  const { createCanvas } = await import("@napi-rs/canvas");
  const { extractAttachmentText } = await import("../lib/influencer/extract-attachment-text.js");
  const canvas = createCanvas(920, 300);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, 920, 300);
  ctx.fillStyle = "black";
  ctx.font = "48px Arial";
  ctx.fillText("Top Countries", 40, 65);
  ctx.fillText("United States 1%", 40, 150);
  ctx.fillText("Japan 99%", 40, 235);
  const extracted = await extractAttachmentText({ content_type: "image/png", content: canvas.toBuffer("image/png") });
  assert.equal(extracted?.kind, "image_ocr_text", extracted?.text);
  const info = audienceUpdate({ ...delta, audienceScreenshotId: "42" }, { id: 6, body_text: "" },
    [{ ...image, extractedText: extracted.text }]);
  assert.equal(info.countries[0].percent, 1);
  assert.equal(review({ ...base, audienceInfo: info }), "matched");
});
