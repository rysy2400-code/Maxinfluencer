import assert from "node:assert/strict";
import test from "node:test";
import { decideExecutionSchedulerTurn } from "../lib/agents/campaign-execution-agent.js";
import { CAMPAIGN_EXECUTION_TOOL_SCHEMAS } from "../lib/tools/campaign-execution/campaign-execution-tools.js";
import { normalizeModifyCampaignChanges } from "../lib/campaign/normalize-modify-campaign-changes.js";
import { applyInfluencerPricingChanges, getDefaultInfluencerPricing } from "../lib/campaign/influencer-pricing.js";
import { mergeQuoteLimit } from "../lib/campaign/quote-limit.js";

// Offline contract test: inspect the two prompts and parse their example.
// No model requests, tool execution, or campaign writes.
const toolsDesc = CAMPAIGN_EXECUTION_TOOL_SCHEMAS.map(t => `- ${t.name}: ${t.description}`).join("\n");
const requests = ["单位红人可接受最高报价：最高不超过300", "单位红人可接受最高报价：300美金"];
for (const lastMessage of requests) {
  test(`scheduler exposes the amount-only example for ${lastMessage}`, async () => {
    const { decision } = await decideExecutionSchedulerTurn({
      campaignId: "offline", lastMessage, toolsDesc,
      campaignSnapshotHint: "单位红人报价策略：不主动报价，询问红人合作价格\n单位红人可接受最高报价：无限制",
      recentMessages: "assistant: 已更新单位红人报价策略。\nuser: " + lastMessage,
    }, {
      callLlmStream: async ([{content}], system) => {
        assert.ok(system.includes("params.changes.quoteLimit"));
        const tool = content.split("\n").find(s => s.startsWith("- modify_campaign:"));
        assert.ok(tool.includes("changes.quoteLimit"));
        assert.ok(tool.includes("maxFlatFeeUsd"));
        const lines = content.split("\n");
        const i = lines.findIndex(line => line.includes("「" + lastMessage + "」"));
        assert.ok(i >= 0);
        return lines[i + 1];
      },
    });
    assert.equal(decision.toolName, "modify_campaign");
    assert.equal(decision.params.scope, "whole");
    const {changes, error} = normalizeModifyCampaignChanges(decision.params.changes);
    assert.equal(error, null);
    assert.deepEqual(changes, {quoteLimit:{maxFlatFeeUsd:300}});
    assert.deepEqual(mergeQuoteLimit({ecpmUsd:3}, changes.quoteLimit), {ecpmUsd:3,maxFlatFeeUsd:300});
  });
}
test("legacy first-offer cap cannot set a creator acceptance limit in ask mode", () => {
  const ci = {influencerPricing:getDefaultInfluencerPricing()};
  applyInfluencerPricingChanges(ci, {pricingMaxFlatFeeUsd:300});
  assert.deepEqual(ci.influencerPricing,getDefaultInfluencerPricing());
  assert.equal(ci.quoteLimit,undefined);
});
