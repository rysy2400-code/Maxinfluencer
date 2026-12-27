import {
  resolveCreationMarkets,
  resolveCreationPlatforms,
} from "./creation-markets.js";
import { getDefaultInfluencerPricing } from "./influencer-pricing.js";
import { formatQuoteLimit, mergeQuoteLimit } from "./quote-limit.js";

const text = (v) => (typeof v === "string" ? v.trim() : "");
const validText = (v) =>
  text(v) && !/^(未知|未提供|未设置|待定|null|undefined)$/i.test(text(v));
export function productUrl(v) {
  try {
    const u = new URL(text(v));
    if (/^https?:$/.test(u.protocol) && !u.username && !u.password && !u.port)
      return u.href;
  } catch {}
  return "";
}

export function readDraft(ctx) {
  if (ctx.creationDraft) return ctx.creationDraft;
  const c = ctx.campaignInfo || {};
  const p = ctx.influencerProfile || {};
  return {
    ...ctx.productInfo,
    platform: c.platform,
    markets: c.countries ?? c.region,
    publishTimeRange: c.publishTimeRange,
    budget: c.budget,
    commission: c.commission,
    quoteLimit: c.quoteLimit,
    deliverables: c.deliverables,
    followerRange: p.followerRange,
    viewRange: p.viewRange,
    accountType: p.accountType,
    accountCategories: p.accountCategories,
    exclusions: p.exclusions,
    matchingMode: p.matchingMode,
    platformRequirements: p.platformRequirements,
  };
}

export function patchDraft(previous, patch) {
  const d = { ...previous };
  if ("markets" in patch) delete d.excludeMarkets;
  if ("viewRange" in patch) delete d.platformRequirements;
  if ("accountCategories" in patch) delete d.accountType;
  if ("accountType" in patch) delete d.accountCategories;
  if (
    "productLink" in patch &&
    productUrl(patch.productLink) !== productUrl(d.productLink)
  ) {
    for (const field of [
      "productName",
      "brandName",
      "productType",
      "productImage",
      "needSample",
    ])
      delete d[field];
  }
  for (const k of [
    "productLink",
    "brandName",
    "productName",
    "productType",
    "productImage",
    "needSample",
    "platform",
    "markets",
    "excludeMarkets",
    "publishTimeRange",
    "budget",
    "commission",
    "quoteLimit",
    "deliverables",
    "followerRange",
    "viewRange",
    "accountCategories",
    "accountType",
    "exclusions",
    "matchingMode",
    "platformRequirements",
    "requirements",
  ]) {
    if (Object.hasOwn(patch, k)) d[k] = patch[k];
  }
  return d;
}

export function buildCreationDraft(d) {
  const missing = [];
  const productInfo = {};
  for (const [key, label] of [
    ["productLink", "产品链接"],
    ["brandName", "品牌"],
    ["productName", "产品名称"],
  ]) {
    const value = key === "productLink" ? productUrl(d[key]) : text(d[key]);
    if (!validText(value)) missing.push(label);
    else productInfo[key] = value;
  }
  if (["应用", "游戏", "电商"].includes(d.productType))
    productInfo.productType = d.productType;
  if (typeof d.needSample === "boolean") productInfo.needSample = d.needSample;
  if (productUrl(d.productImage))
    productInfo.productImage = productUrl(d.productImage);
  const platform = resolveCreationPlatforms(d.platform);
  if (!platform.length)
    missing.push("投放平台（TikTok、YouTube、Instagram 或 X）");
  const { countries, region, unknown } = resolveCreationMarkets(
    d.markets,
    d.excludeMarkets,
  );
  if (unknown.length)
    missing.push("请明确以下未支持或未识别的投放地区：" + unknown.join("、"));
  else if (!countries.length) missing.push("投放地区");
  if (!validText(d.publishTimeRange)) missing.push("发布时间段");
  if (
    !Number.isFinite(d.budget) ||
    d.budget <= 0 ||
    d.budget > 99999999.99 ||
    Number(d.budget.toFixed(2)) !== d.budget
  )
    missing.push("总预算（美元）");
  if (
    !Number.isFinite(d.commission) ||
    d.commission < 0 ||
    d.commission > 100 ||
    Number(d.commission.toFixed(2)) !== d.commission
  )
    missing.push("佣金比例（0%–100%）");
  if (!validText(d.deliverables)) missing.push("交付结果（如 1 条专属视频）");
  let quoteLimit = null;
  if (d.quoteLimit != null) {
    try {
      quoteLimit = mergeQuoteLimit(null, d.quoteLimit);
      if (
        !quoteLimit ||
        Object.keys(quoteLimit).some((k) => !Number.isFinite(d.quoteLimit[k]))
      )
        throw new Error();
    } catch {
      missing.push("单位红人可接受最高报价（正数或不限）");
    }
  }
  const campaignInfo = {
    creationVersion: 2,
    platform,
    countries,
    region,
    publishTimeRange: text(d.publishTimeRange),
    budget: d.budget,
    commission: d.commission,
    quoteLimit,
    deliverables: text(d.deliverables),
    influencerPricing: getDefaultInfluencerPricing(),
  };
  const accountCategories = Array.isArray(d.accountCategories)
    ? d.accountCategories.map((c) => ({
        name: text(c?.name),
        description: text(c?.description),
      }))
    : [];
  if (
    accountCategories.some((c) => !c.name) ||
    (d.accountCategories != null && !Array.isArray(d.accountCategories))
  )
    missing.push("红人账号类型");
  const exclusions = Array.isArray(d.exclusions)
    ? d.exclusions.map(text).filter(Boolean)
    : [];
  if (
    d.exclusions != null &&
    (!Array.isArray(d.exclusions) || exclusions.length !== d.exclusions.length)
  )
    missing.push("红人排除条件");
  const matchingMode = d.matchingMode ?? "flexible";
  if (
    !["strict", "flexible"].includes(matchingMode) ||
    (matchingMode === "strict" && !accountCategories.length)
  )
    missing.push("严格筛选时允许的红人类型");
  const platformRequirements = {};
  const views = [];
  if (
    d.platformRequirements != null &&
    (typeof d.platformRequirements !== "object" ||
      Array.isArray(d.platformRequirements))
  )
    missing.push("分平台播放量要求");
  for (const [slug, rule] of Object.entries(
    d.platformRequirements ?? {},
  ).sort()) {
    const name = platform.find((n) => n.toLowerCase() === slug.toLowerCase());
    if (!name || !Number.isSafeInteger(rule?.minViews) || rule.minViews < 0) {
      missing.push("各投放平台的最低播放量");
      break;
    }
    platformRequirements[name.toLowerCase()] = { minViews: rule.minViews };
    views.push(name + " ≥ " + rule.minViews);
  }
  const accountType = [
    accountCategories.length
      ? "以下类型满足任意一类即可："
      : text(d.accountType) || "由 AI 按产品匹配度选择",
    ...accountCategories.map(
      (c, i) =>
        i + 1 + "、" + c.name + (c.description ? "：" + c.description : ""),
    ),
    text(d.requirements) && "其他必要条件：" + text(d.requirements),
    exclusions.length && "排除条件：",
    ...exclusions.map((s, i) => i + 1 + "、" + s),
    matchingMode === "strict"
      ? "仅限上述类型，其他一律不通过。"
      : "允许其他符合产品推广需求的类型，仍须满足所有硬性条件。",
  ]
    .filter(Boolean)
    .join("\n");
  const influencerProfile = {
    followerRange: text(d.followerRange) || "不限",
    viewRange:
      [text(d.viewRange), ...views].filter(Boolean).join("；") || "不限",
    accountType,
    accountCategories,
    exclusions,
    matchingMode,
    platformRequirements,
  };
  const data = { productInfo, campaignInfo, influencerProfile };
  if (missing.length) return { missing, data };
  const preview = [
    "请核对 Campaign 信息",
    "",
    "产品链接：" + productInfo.productLink,
    "品牌：" + productInfo.brandName,
    "产品：" + productInfo.productName,
    "",
    "投放平台：" + platform.join("、"),
    "投放地区：" + region.join("、"),
    "发布时间段：" + campaignInfo.publishTimeRange,
    "总预算：$" +
      d.budget.toLocaleString("en-US", { maximumFractionDigits: 20 }) +
      " USD",
    "佣金：" + d.commission + "%",
    "单位红人可接受最高报价：" + formatQuoteLimit(quoteLimit),
    "交付结果：" + campaignInfo.deliverables,
    "",
    "红人粉丝量要求：" + influencerProfile.followerRange,
    "红人播放量要求：" + influencerProfile.viewRange,
    "红人账号类型要求：",
    accountType,
    ...(typeof d.needSample === "boolean"
      ? ["寄样：" + (d.needSample ? "需要" : "无需")]
      : []),
    "",
    "首封邀约仅询问红人合作价格，不透露报价上限。请回复「确认发布」或直接说明修改内容。",
  ].join("\n");
  return { missing, data, preview };
}
