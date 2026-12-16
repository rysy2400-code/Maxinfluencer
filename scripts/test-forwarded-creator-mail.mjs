import test from "node:test";
import assert from "node:assert/strict";
import {
  cleanForwardedDraft,
  forwardedCreatorMailBody,
  parseForwardedCreatorMail,
} from "../lib/email/forwarded-creator-mail.js";

const delimiter = "---------- Forwarded message ---------";
const brand = "From: Alex <alex@example.com>\nUSD 1,100 for a TikTok video.";

test("a Gmail forward separates the creator's request from the brand's email", () => {
  const message = `Ask for a budget of USD 2,000.\n\n${delimiter}\n${brand}`;
  assert.deepEqual(parseForwardedCreatorMail("Fwd: Northstar", message), {
    instruction: "Ask for a budget of USD 2,000.",
    correspondence: brand,
  });
  assert.equal(forwardedCreatorMailBody("Fwd: Northstar", message), message);
});

test("forwarding all keeps earlier exchanges as evidence", () => {
  const history = `${brand}\n\n${delimiter}\nFrom: Creator\nCan you confirm the payment date?`;
  const message = `${delimiter}\n${history}`;
  assert.deepEqual(parseForwardedCreatorMail("Fwd: Northstar", message), {
    instruction: "",
    correspondence: history,
  });
});

test("a quoted forward in an ordinary reply does not start another draft", () => {
  const message = `Thanks\nOn Thursday Alex wrote:\n> ${delimiter}\n> ${brand}`;
  assert.equal(parseForwardedCreatorMail("Re: Northstar", message), null);
});

test("UTF-8 forward content fits the inbound TEXT column", () => {
  const message = `${delimiter}\n${"邮件".repeat(20000)}`;
  const body = forwardedCreatorMailBody("转发：Northstar", message);
  assert.ok(Buffer.byteLength(body) < 65535);
  assert.match(body, /\[Forwarded correspondence truncated\]$/);
});

test("unknown signature placeholders are removed and real names are preserved", () => {
  assert.equal(cleanForwardedDraft("Could you confirm the payment date?\n\nBest,\n[Your Name]"),
    "Could you confirm the payment date?");
  assert.equal(cleanForwardedDraft("Could you confirm the payment date?\n\nBest,\nTaylor"),
    "Could you confirm the payment date?\n\nBest,\nTaylor");
});
