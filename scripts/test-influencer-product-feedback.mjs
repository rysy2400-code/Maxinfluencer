import assert from "node:assert/strict";
import test from "node:test";
import { feedbackMessage } from "../lib/email/product-feedback.js";

test("quoted feedback does not turn a regular reply into a report", () => {
  assert.equal(feedbackMessage({
    subject: "Re: Bin feedback",
    in_reply_to: "<earlier@example.com>",
    body_text: "Thanks!\n\nOn Thu, Bin wrote:\n> Gmail is broken.",
  }), null);
});

test("feedback input omits contact data, links, credentials, amounts and quoted history", () => {
  const input = feedbackMessage({
    subject: "Bin product feedback",
    body_text: "Gmail failed for person@example.com https://example.com/private. API key: secret123456; USD 1,200.\n> old content",
  });
  assert.match(input.body, /Gmail failed/);
  assert.doesNotMatch(input.body, /person@|https:|secret123|1,200|old content/);
});
