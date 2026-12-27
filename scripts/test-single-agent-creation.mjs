import assert from "node:assert/strict";
import { CampaignCreationAgent } from "../lib/agents/campaign-creation-agent.js";
import {
  resolveCreationMarkets,
  resolveCreationPlatforms,
} from "../lib/campaign/creation-markets.js";
import { buildCreationDraft } from "../lib/campaign/creation-draft.js";
import { enforceProfileRules } from "../lib/tools/influencer-functions/analyze-influencer-match.js";
import { buildCampaignWorkNotesSummary } from "../lib/campaign/format-work-notes-summary.js";
import { tiktokPool } from "../lib/db/mysql-tiktok.js";
import { createCampaign } from "../lib/db/campaign-dao.js";

const base = {
  productLink: "https://example.org/",
  productName: "Test",
  brandName: "Example",
  markets:
    "美国、巴西、阿根廷、秘鲁、智利、哥伦比亚、委内瑞拉、厄瓜多尔、玻利维亚、巴拉圭、乌拉圭、圭亚那",
  platform: "tk、ytb",
  budget: 100000,
  commission: 0,
  publishTimeRange: "审核后随时发布",
  deliverables: "1条专属视频",
  followerRange: "5k+",
  platformRequirements: {
    tiktok: { minViews: 5000 },
    youtube: { minViews: 3000 },
  },
  matchingMode: "strict",
  accountCategories: [
    { name: "游戏开发者", description: "游戏开发内容" },
    { name: "游戏主播" },
  ],
  exclusions: ["搬运号"],
  quoteLimit: { maxFlatFeeUsd: 500, ecpmUsd: 10 },
};
const codes = "US BR AR PE CL CO VE EC BO PY UY GY".split(" ");
assert.deepEqual(resolveCreationMarkets(base.markets).countries, codes);
assert.deepEqual(resolveCreationPlatforms("tk和ytb、ig、twitter"), [
  "TikTok",
  "YouTube",
  "Instagram",
  "X",
]);
assert.deepEqual(
  resolveCreationMarkets(["英语区", "日本"], ["美国"]).countries,
  ["GB", "CA", "AU", "NZ", "IE", "JP"],
);
assert.deepEqual(resolveCreationMarkets("东亚").countries, [
  "JP",
  "KR",
  "KP",
  "MN",
  "HK",
  "MO",
  "TW",
]);
assert.equal(resolveCreationMarkets("葡萄牙语区").countries.length, 9);
const eu = resolveCreationMarkets("欧洲", "德国").countries;
assert(eu.includes("GB") && eu.includes("FR") && !eu.includes("DE"));
assert(!resolveCreationMarkets("全球").countries.includes("CN"));
for (const invalid of [
  { platform: ["TikTok", "bad"] },
  { markets: ["US", "未知国家"] },
  { markets: "CN" },
  { budget: 0 },
  { commission: 101 },
  { commission: null },
  { deliverables: "" },
  { quoteLimit: { ecpmUsd: -1 } },
  { platformRequirements: { x: { minViews: 5 } } },
]) {
  assert(!buildCreationDraft({ ...base, ...invalid }).preview);
}
const data = buildCreationDraft(base).data;
const ip = data.influencerProfile;
const yes = {
  success: true,
  isRecommended: true,
  matchedCategory: "游戏主播",
  excluded: false,
};
assert(enforceProfileRules(yes, ip, "youtube", 3000).isRecommended);
assert(!enforceProfileRules(yes, ip, "tiktok", 3000).isRecommended);
assert(
  !enforceProfileRules({ ...yes, matchedCategory: "其他" }, ip, "youtube", 5000)
    .isRecommended,
);
assert(
  !enforceProfileRules({ ...yes, excluded: true }, ip, "youtube", 5000)
    .isRecommended,
);
assert(
  enforceProfileRules(
    { ...yes, matchedCategory: null },
    { ...ip, matchingMode: "flexible" },
    "youtube",
    5000,
  ).isRecommended,
);
assert.equal(buildCampaignWorkNotesSummary(data).pricingStrategy, null);

const user = (content) => ({ role: "user", content });
const confirm = (reply) => [
  { role: "assistant", content: reply },
  user("确认发布"),
];
let calls = 0;
const patches = [
  { ...base, commission: null, deliverables: null },
  { commission: 0, deliverables: base.deliverables },
  { budget: 7777 },
  {},
  {},
];
const agent = new CampaignCreationAgent({
  search: async () => {
    calls++;
    return [];
  },
  llm: async () => JSON.stringify({ patch: patches.shift() }),
});
const ctx = {
  sessionId: "single-agent-test",
  advertiserAuth: { advertiserUserId: 123 },
};
const first = await agent.process([user("创建 https://example.org/")], ctx);
assert.equal(calls, 1);
assert.match(first.reply, /佣金比例.*\n.*交付结果/);
assert(!first.reply.includes("报价策略"));
assert(!first.context.previewToken);
const second = await agent.process([user("0%，一条专属视频")], first.context);
assert(second.context.previewToken);
assert.match(second.reply, /TikTok ≥ 5000/);
const edited = await agent.process(
  [user("先别确认发布，预算改7777")],
  second.context,
);
assert.notEqual(edited.context.previewToken, second.context.previewToken);
assert(!edited.context.published);
assert.match(edited.reply, /7,777/);
const queries = [];
const connection = tiktokPool.getConnection;
tiktokPool.getConnection = async () => ({
  release() {},
  query: async (q) => {
    queries.push(q);
    return [[]];
  },
});
try {
  for (const [msg, c] of [
    [confirm(second.reply), edited.context],
    [confirm(edited.reply), { ...edited.context, sessionId: "different" }],
    [
      confirm(edited.reply),
      {
        ...edited.context,
        creationDraft: { ...edited.context.creationDraft, budget: 8 },
      },
    ],
    [[user("确认发布")], edited.context],
    [[user("确认")], edited.context],
  ]) {
    assert(!(await agent.process(msg, c)).context.published);
  }
  await assert.rejects(
    createCampaign({
      ...data,
      campaignInfo: { ...data.campaignInfo, countries: ["US", "ZZ"] },
    }),
    /投放平台或国家/,
  );
  assert.equal(queries.length, 0);
  const published = await agent.process(
    confirm(edited.reply),
    JSON.parse(JSON.stringify(edited.context)),
  );
  assert(published.context.published);
  const insert = queries.filter((q) =>
    q.sql.includes("INSERT INTO tiktok_campaign ("),
  );
  assert.equal(insert.length, 1);
  const values = insert[0].values;
  assert.deepEqual(values.slice(2, 6), ["tiktok", "US", 7777, 0]);
  const stored = JSON.parse(values[7]);
  assert.deepEqual(stored.countries, codes);
  assert.deepEqual(stored.platform, ["TikTok", "YouTube"]);
  assert.equal(stored.influencerPricing.mode, "ask_creator_quote");
  assert.deepEqual(JSON.parse(values[8]), ip);
} finally {
  tiktokPool.getConnection = connection;
}
console.log("Single-agent creation checks passed");
