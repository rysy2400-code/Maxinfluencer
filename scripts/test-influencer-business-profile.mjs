import assert from "node:assert/strict";
import {
  BUSINESS_PROFILE_TEMPLATE,
  hasCoreBusinessProfile,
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

const complete = BUSINESS_PROFILE_TEMPLATE
  .replace("TikTok: Unknown", "TikTok: @creator")
  .replace(
    "## Preferred Categories\n\n- Unknown",
    "| TikTok | Short video | 1 | 400 | USD 400 | Organic only | 2026-12-01 |\n\n## Preferred Categories\n\n- Technology"
  )
  .replace("## Excluded Categories\n\n- Unknown", "## Excluded Categories\n\n- None confirmed")
  .replace("Typical turnaround: Unknown", "Typical turnaround: 5–7 working days after the brief");
assert.equal(hasCoreBusinessProfile(BUSINESS_PROFILE_TEMPLATE), false);
assert.equal(hasCoreBusinessProfile(complete), true);
assert.equal(hasCoreBusinessProfile(complete.replace("None confirmed", "Case by case")), true);
assert.equal(hasCoreBusinessProfile(complete.replace("None confirmed", "Unknown")), false);
assert.equal(hasCoreBusinessProfile(complete.replace("Typical turnaround: 5–7 working days after the brief", "Available in December")), false);
assert.equal(hasCoreBusinessProfile(complete.replace("| 400 |", "| 0 |")), false);

console.log("Influencer business profile tests passed.");
