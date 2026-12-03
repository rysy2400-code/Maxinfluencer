import assert from "node:assert/strict";
import { seedKnownPlatformProfiles } from "../lib/influencer/business-profile-platform-identity.js";
import {
  BUSINESS_PROFILE_TEMPLATE,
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
  "## Preferred Categories",
  "| YouTube | 60–90s integration | 1 | 400 | USD 400 | Organic only | 2026-12-01 |\n\n## Preferred Categories"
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
