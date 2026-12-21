import { medianViewsFromSnapshot } from "../influencer/avg-views.js";
import {
  getInfluencerById,
  getInfluencerByHandle,
  normalizePlatformSlug,
} from "../db/influencer-dao.js";
import { getExecutionRow } from "../db/campaign-dao.js";
import { avgViewsFromSnapshot } from "../db/campaign-candidates-dao.js";
import {
  SQL_EXECUTION_CREATOR_MATCH,
  paramsExecutionCreatorMatch,
} from "../db/campaign-execution-keys.js";
import { queryTikTok } from "../db/mysql-tiktok.js";
import { sendMail } from "../email/enterprise-mail-client.js";
import { createOutreachCooldown } from "../email/outreach-cooldown.js";
import { resolveInfluencerThreadMailContext } from "../email/influencer-thread-mail.js";
import { logConversationMessage } from "../db/influencer-conversation-dao.js";
import { getInfluencerHandoverMode } from "../db/influencer-handover-dao.js";
import { logDraftOutboundMessage } from "../db/influencer-draft-dao.js";
import { callDeepSeekLLM } from "../utils/llm-client.js";
import { influencerAgentBasePrompt } from "./influencer-agent-prompt.js";
import {
  PRICING_MODE_ASK_CREATOR_QUOTE,
  PRICING_MODE_COMMISSION_ONLY,
  PRICING_MODE_ECPM_WITH_CAP,
  outreachFeeFromSnapshot,
  normalizeInfluencerPricing,
} from "../campaign/influencer-pricing.js";
import {
  DEFAULT_DELIVERABLES_EN,
  formatDeliverablesForOutreach,
} from "../campaign/deliverables.js";
import { parseCampaignPlatforms } from "../influencer/resolve-campaign-platforms.js";
import { shouldAskCountryInOutreach } from "../influencer/country-reply-sync.js";
import {
  resolveCommunicationLanguage,
  languageEnglishName,
} from "../influencer/infer-bio-language.js";
import { languageDisplayName } from "../influencer/country-primary-language.js";
import { normalizeInfluencerCountryToIso } from "../influencer/campaign-country-codes.js";
import { getInfluencerLanguage } from "../influencer/influencer-language-store.js";
import {
  buildReplyLanguageRule,
  buildReplyLanguageTail,
} from "../influencer/reply-language-prompt.js";

/**
 * 从红人信息中提取收件邮箱（规范：只读 tiktok_influencer.influencer_email）
 */
function pickInfluencerEmail(influencer) {
  const e = influencer?.influencerEmail;
  if (typeof e === "string" && e.includes("@")) {
    return e.trim();
  }
  return null;
}

function getPlatformLabel(campaign) {
  const platforms = campaign?.campaignInfo?.platforms;
  if (Array.isArray(platforms) && platforms.length) {
    const uniq = [
      ...new Set(
        platforms
          .map((p) => (p == null ? "" : String(p).trim()))
          .filter(Boolean)
      ),
    ];
    if (!uniq.length) return "social media";
    if (uniq.length === 1) return uniq[0];
    return uniq.join(" / ");
  }
  const fallback = parseCampaignPlatforms(campaign?.campaignInfo?.platform);
  if (fallback.length === 1) return fallback[0];
  if (fallback.length > 1) return fallback.join(" / ");
  return "social media";
}

/** 首封邀约：红人账户平台（YouTube / Instagram / TikTok / X），用于 deliverables 筛选与称呼创作者 */
function resolveInfluencerPlatformLabel(influencer, executionSnapshot) {
  const raw =
    influencer?.platform ??
    executionSnapshot?.platform ??
    executionSnapshot?.Platform ??
    null;
  if (raw != null && String(raw).trim() !== "") {
    const parsed = parseCampaignPlatforms(raw);
    if (parsed.length >= 1) return parsed[0];
  }
  const profileUrl =
    influencer?.profileUrl ||
    executionSnapshot?.profileUrl ||
    executionSnapshot?.profile_url ||
    "";
  const url = String(profileUrl).toLowerCase();
  if (url.includes("instagram.com")) return "Instagram";
  if (url.includes("youtube.com") || url.includes("youtu.be")) return "YouTube";
  if (url.includes("x.com") || url.includes("twitter.com")) return "X";
  return "TikTok";
}

function resolveCampaignCommissionPercent(dbRow, campaignInfo) {
  if (dbRow?.commission != null && dbRow.commission !== "") {
    const n = Number(dbRow.commission);
    if (Number.isFinite(n)) return n;
  }
  if (campaignInfo?.commission != null && campaignInfo.commission !== "") {
    const n = Number(campaignInfo.commission);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/** 红人邮件上下文：剥离 campaign_info.budget，避免 LLM 误当单人报价或泄露整案总预算 */
export function stripBudgetFromCampaignInfo(campaignInfo) {
  if (!campaignInfo || typeof campaignInfo !== "object" || Array.isArray(campaignInfo)) {
    return campaignInfo;
  }
  const { budget: _b, quoteLimit: _limit, ...rest } = campaignInfo;
  return rest;
}

function followerCountFromSnapshot(s) {
  const f = s?.followers;
  if (typeof f === "number" && Number.isFinite(f)) return f;
  if (f && typeof f.count === "number" && Number.isFinite(f.count)) return f.count;
  return null;
}

function buildCreatorFitContext(executionSnapshot) {
  if (!executionSnapshot || typeof executionSnapshot !== "object") return null;
  const ma = executionSnapshot.matchAnalysis;
  const summaryRaw =
    typeof executionSnapshot.analysisSummary === "string"
      ? executionSnapshot.analysisSummary.trim()
      : "";
  const summary = summaryRaw || null;
  const hasMa =
    ma &&
    typeof ma === "object" &&
    !Array.isArray(ma) &&
    Object.keys(ma).length > 0;
  const views = avgViewsFromSnapshot(executionSnapshot);
  const followers = followerCountFromSnapshot(executionSnapshot);
  if (!summary && !hasMa && views == null && followers == null) return null;
  return {
    analysisSummary: summary,
    matchAnalysis: hasMa ? ma : null,
    avgViewsFromSnapshot: views,
    followerCountFromSnapshot: followers,
  };
}

export async function loadConversationHistoryForInfluencer(influencerId, limit = 20) {
  if (!influencerId) return [];
  const n = Math.min(50, Math.max(1, Number(limit) || 20));
  const rows = await queryTikTok(
    `
    SELECT
      influencer_id,
      campaign_id,
      direction,
      channel,
      from_email,
      to_email,
      subject,
      body_text,
      message_id,
      source_type,
      source_event_table,
      source_event_id,
      event_type,
      event_time,
      actor_type,
      actor_id,
      send_mode,
      content_origin,
      trace_id,
      payload,
      sent_at,
      created_at
    FROM tiktok_influencer_conversation_messages
    WHERE influencer_id = ?
    ORDER BY COALESCE(event_time, sent_at, created_at) DESC
    LIMIT ${n}
  `,
    [influencerId]
  );
  return (rows || []).map((r) => ({
    influencerId: r.influencer_id,
    campaignId: r.campaign_id,
    direction: r.direction,
    channel: r.channel,
    fromEmail: r.from_email,
    toEmail: r.to_email,
    subject: r.subject,
    bodyText: r.body_text,
    messageId: r.message_id,
    sourceType: r.source_type,
    sourceEventTable: r.source_event_table,
    sourceEventId: r.source_event_id,
    eventType: r.event_type,
    eventTime: r.event_time,
    actorType: r.actor_type,
    actorId: r.actor_id,
    sendMode: r.send_mode,
    contentOrigin: r.content_origin,
    traceId: r.trace_id,
    payload: parseJsonOrObject(r.payload),
    sentAt: r.sent_at,
    createdAt: r.created_at,
  }));
}

export async function generateOutreachBodyWithLLM({
  campaign,
  influencer,
  conversationHistory,
  executionSnapshot,
  outreachPricing,
  creatorFitContext,
}) {
  const brand =
    campaign?.productInfo?.brand ||
    campaign?.campaignInfo?.brand ||
    "our brand partner";
  const product = campaign?.productInfo?.product || "your product";
  const productLink = (campaign?.productInfo?.productLink || "").trim();
  const platformLabel = getPlatformLabel(campaign);
  const influencerPlatformLabel = resolveInfluencerPlatformLabel(
    influencer,
    executionSnapshot
  );
  // 交付要求的发布平台：campaign 投放平台优先；红人主平台不在投放范围内时，
  // 不能把交付要求写成「只发红人主平台」（例如 campaign 只做 YouTube/Instagram，
  // 红人账号是 TikTok 时，Deliverables 应写 YouTube/Instagram）。
  const campaignPlatformList = parseCampaignPlatforms(
    campaign?.campaignInfo?.platform ?? campaign?.campaignInfo?.platforms
  );
  const influencerPlatformInCampaign =
    !campaignPlatformList.length ||
    campaignPlatformList.includes(influencerPlatformLabel);
  const publishingPlatformLabel = influencerPlatformInCampaign
    ? influencerPlatformLabel
    : campaignPlatformList.join(" / ");

  const cid = campaign?.id || null;
  const campaignInfoSafe = stripBudgetFromCampaignInfo(campaign?.campaignInfo || null);
  if (outreachPricing?.giftedExchange && campaignInfoSafe) {
    campaignInfoSafe.influencerPricing = { mode: PRICING_MODE_COMMISSION_ONLY };
  }
  const askCountry = shouldAskCountryInOutreach({ influencer, executionSnapshot });
  const residenceCountryIso =
    normalizeInfluencerCountryToIso(influencer?.residenceCountry) ||
    normalizeInfluencerCountryToIso(influencer?.residence_country) ||
    normalizeInfluencerCountryToIso(executionSnapshot?.residenceCountry) ||
    normalizeInfluencerCountryToIso(executionSnapshot?.residence_country) ||
    null;
  const accountCountryIso =
    normalizeInfluencerCountryToIso(influencer?.accountCountry) ||
    normalizeInfluencerCountryToIso(influencer?.country) ||
    normalizeInfluencerCountryToIso(executionSnapshot?.accountCountry) ||
    normalizeInfluencerCountryToIso(executionSnapshot?.country) ||
    null;

  // 发信语言：红人最近一次回复语言 > bio 语言（置信度过线）> 英语
  const languageInfo = resolveCommunicationLanguage({
    bioLanguage: influencer?.bioLanguage || null,
    bioLanguageConfidence: influencer?.bioLanguageConfidence ?? null,
  });
  const outboundLanguage = languageInfo.language;
  const outboundLanguageName = languageDisplayName(outboundLanguage);
  const outboundLanguageEn = languageEnglishName(outboundLanguage);

  const productLinkRule =
    productLink !== ""
      ? `- **必需**：正文中必须包含以下完整产品链接（一字不差，方便对方点击）：\n  ${productLink}\n  可将链接自然放在介绍产品或结尾处；禁止省略或用「见官网」代替。`
      : `- 当前未配置 productLink，无需强行编造 URL。`;

  const pricingRules = (() => {
    const q = outreachPricing?.quotedFlatFeeUsd;
    const pct = outreachPricing?.commissionPercent;
    const mode = outreachPricing?.pricingMode;
    const ecpmUsd = outreachPricing?.ecpmUsd;
    const maxFlat = outreachPricing?.maxFlatFeeUsd;
    const isProductExchange =
      mode === PRICING_MODE_COMMISSION_ONLY &&
      pct != null &&
      Number.isFinite(Number(pct)) &&
      Number(pct) === 0;
    const lines = [
      `- **金额纪律（极其重要）**：正文**禁止**提及 campaign 总预算、program budget、overall campaign budget 或任何整案/项目级预算数字。`,
      `- 仅可使用 outreachPricing 中的 quotedFlatFeeUsd（若有）作为**该创作者个人**的 fixed fee；**禁止**自造其他美元数字。`,
      `- 佣金百分比仅使用 outreachPricing.commissionPercent；无则不要捏造百分比。`,
    ];

    if (outreachPricing?.giftedExchange) {
      lines.push(
        `- 直接询问创作者是否愿意接受免费赠送产品换取约定内容的合作。禁止询价、提及固定费或任何美元金额（包括零）。`,
        Number(pct) > 0 ? `- 明确说明除赠品外还有 ${Number(pct)}% 佣金。` : "- 不提佣金或 affiliate。"
      );
    } else if (mode === PRICING_MODE_ASK_CREATOR_QUOTE) {
      lines.push(
        `- **报价策略为 ask_creator_quote（不主动报价，询问红人合作价格）**：正文**禁止**提及 fixed fee、flat fee、upfront payment、commission、affiliate 或任何具体美元金额；**禁止**给出建议价格或价格区间。`
      );
      lines.push(
        `- 表述要求：用发信语言，在介绍产品与交付范围后，自然、礼貌地请创作者提供其合作报价（rate / fee for these deliverables），例如 "Could you share your rate for this collaboration?" 或 "Please let us know your fee based on the deliverables below."；不要主动给出任何建议价格。`
      );
    } else if (mode === PRICING_MODE_COMMISSION_ONLY) {
      if (isProductExchange) {
        lines.push(
          `- **报价策略为纯产品置换（commission_only + 0% commission）**：正文说明以免费赠送产品作为唯一报酬（free product / gifted product in exchange for content），**禁止**提及 commission、affiliate、fixed fee、flat fee、upfront payment 或任何具体美元金额。`
        );
      } else {
        lines.push(
          `- **报价策略为 commission_only**：正文**只**说明佣金结构（commission / affiliate），**禁止**提及 fixed fee、flat fee、upfront payment 等固定费表述。`
        );
      }
      if (
        !isProductExchange &&
        pct != null &&
        Number.isFinite(Number(pct)) &&
        Number(pct) > 0
      ) {
        lines.push(
          `- 表述要求：用发信语言说明 **${Number(pct)}% commission**（或 affiliate program），不要出现具体固定费美元数字。`
        );
      }
    } else {
      lines.push(
        `- **报价策略为 ecpm_with_cap**：固定费由系统按 snapshot 播放量中位数、eCPM=$${ecpmUsd ?? 3} 计算并向下取整到 $10 的倍数，且不超过 $${maxFlat ?? 1000}。`
      );
      lines.push(
        `- 若 quotedFlatFeeUsd 有数值：正文用发信语言说明该固定费与（若有）佣金；**禁止**自造其他美元数字。`
      );
      lines.push(
        `- 若 quotedFlatFeeUsd 为 null（如无播放量数据）：不要编造具体固定费；若 commissionPercent 有值可提佣金；可表示愿在了解内容表现后讨论 fixed compensation。`
      );
      if (q != null && Number.isFinite(Number(q))) {
        const commHint =
          pct != null && Number.isFinite(Number(pct)) && Number(pct) > 0
            ? ` Mention a **$${Number(q).toLocaleString(
                "en-US"
              )} USD** fixed fee (one creator) **plus ${Number(pct)}% commission** where applicable.`
            : ` Mention a **$${Number(q).toLocaleString("en-US")} USD** fixed fee (one creator) only.`;
        lines.push(`- 表述要求：用发信语言表达——${commHint}`);
      }
    }

    return lines.join("\n");
  })();

  const deliverablesEn = formatDeliverablesForOutreach(
    campaign?.campaignInfo?.deliverables
  );
  const deliverablesRules = deliverablesEn
    ? (() => {
        const isDefaultEn = deliverablesEn === DEFAULT_DELIVERABLES_EN;
        const pct = outreachPricing?.commissionPercent;
        const isProductExchange =
          outreachPricing?.pricingMode === PRICING_MODE_COMMISSION_ONLY &&
          pct != null &&
          Number.isFinite(Number(pct)) &&
          Number(pct) === 0;
        const isAskQuote =
          outreachPricing?.pricingMode === PRICING_MODE_ASK_CREATOR_QUOTE;
        return [
          outreachPricing?.giftedExchange
            ? "- 说明赠品对应以下交付要求，并询问对方是否愿意按这些要求合作。"
            : isProductExchange
            ? `- **Deliverables（交付结果）**：正文必须用发信语言自然说明本次赠送产品（gifted product）是针对以下 Deliverables 的回报；**不要**写 fixed fee / commission 或任何金额。`
            : isAskQuote
              ? `- **Deliverables（交付结果）**：正文用发信语言自然列出以下交付要求，并请创作者**根据这些交付要求提供合作报价**；不要写 fixed fee / commission 或任何金额。`
              : `- **Deliverables（交付结果）**：正文必须用发信语言自然说明本次 fixed fee / commission 是针对以下 Deliverables 的报价。`,
          `- **平台优先级（极其重要）**：本封邮件的交付要求以「本次要发布的平台」为准，当前为 **${publishingPlatformLabel}**（campaign 投放平台：${platformLabel}；红人账号平台：${influencerPlatformLabel}${
            influencerPlatformInCampaign
              ? ""
              : "，注意红人主平台不在本次投放范围内，**不要**把交付要求写成只发红人主平台"
          }）。`,
          `- 阅读 **campaignInfo.deliverables** 与 payload.deliverables（通常为同一全文）。若文本按平台分段（如「YouTube：…」「Instagram：…」），**Deliverables 段落只写与 ${publishingPlatformLabel} 匹配的那段**；若无平台分段（通用条目），可对全文使用。`,
          `- 在正文中以 "Deliverables:" 引出，用自然段落或逗号分隔列出（不要 markdown bullet、不要编号列表）。`,
          isDefaultEn
            ? `- 交付内容（默认模板，各平台通用）：${DEFAULT_DELIVERABLES_EN}`
            : `- 交付内容：从上述全文筛选 influencer.platform 对应条目后，译成发信语言自然写出（不得遗漏该段条目，不得加入其他平台条目）。原文参考：${deliverablesEn}`,
          `- **禁止**自行添加未出现在匹配平台交付内容中的项目；**禁止**在 Deliverables 中提及本次发布范围之外的平台。`,
        ].join("\n");
      })()
    : `- 当前未配置 deliverables，无需单独列出 Deliverables 段落。`;

  const fitRules = creatorFitContext
    ? `- **合作动机**：请阅读 creatorFitContext（来自执行表 influencer_snapshot 的分析与匹配说明）。用 1–2 段自然（发信语言）说明**为什么**这位创作者适合该品牌/产品：可引用 analysisSummary、matchAnalysis 中的要点（受众、内容风格、匹配度），避免空泛客套，让红人感到「有被认真看过」；不要逐条抄字段名。`
    : `- 若无 creatorFitContext，用真诚、具体的语气说明你欣赏其内容风格与受众，但仍避免夸张或与事实不符的陈述。`;

  const countryQuestionRule = askCountry
    ? `- **居住国家补全（必需）**：系统尚未记录该红人的居住国家（账号国家已知也要问）。请在邮件结尾附近用**发信语言**自然询问对方目前常驻哪个国家，英文参考表述："Also, could you let us know which country you're currently based in? It helps us coordinate campaign details and shipping if needed."；若发信语言不是英语，请用同一意思的当地自然说法，不要照抄英文。不要把它写成表单，不要影响主体邀约。`
    : `- 系统已记录该红人的居住国家：${residenceCountryIso || "（有记录但无法归一化）"}，不要额外询问对方所在国家。若交付结果文本按地区区分（例如「西葡地区达人」「非西葡地区达人」），请根据该居住国家选择对应条目，不要同时列出多个地区版本。`;

  const languageRule =
    buildReplyLanguageRule({
      language: outboundLanguage,
      languageName: outboundLanguageName,
      languageEn: outboundLanguageEn,
      source: languageInfo.source,
      label: "邮件正文",
    }) + `（纯文本，不要 markdown，不要 JSON。）`;

  const systemPrompt = `
${influencerAgentBasePrompt}

【当前任务：首封邀约邮件】
- 给指定红人写一封「首封」或「本轮机会」的邀约邮件正文，风格自然、像一对一沟通，而不是群发模板。
- 邮件标题（subject）由系统统一为规范化线程标题（首封为 Binfluencer x …，续信为 Re: …），你不要设计或输出标题，只负责正文内容。
${languageRule}
- 下文规则中出现的英文示例句只作**语义参考**，正文一律用上面的发信语言书写（品牌名、产品名、链接、专有名词保留原文）。
- 语气：专业、友好、简洁，不要太推销感。
- 不要逐条罗列 bullet point，保持自然段落。
- conversationHistory 中每条可含 campaignId。若存在多个 campaign，你必须以本轮 campaign（campaign.id = ${cid || "null"}）为主，在正文中自然区分品牌/产品，避免把不同合作混为一谈。
- 适当根据 conversationHistory 判断：
  - 如果之前已经联系过同一个红人，可以简要提到「we talked before / nice to reconnect」之类的过往；
  - 但不要重复上一封几乎一模一样的句子。
- 主体人设一定是 Bin（代表 Binfluencer 与品牌沟通；Bin 是 Binfluencer 创始人开发的 AI talent manager）。
- 公司身份口径：公司/产品名 Binfluencer，唯一官网 https://www.binfluencer.xyz，没有 LinkedIn 主页。正文如需提及公司背景或官网，一律使用该网址；**禁止**编造其他域名、LinkedIn 主页或机构隶属关系。
- 称呼创作者及其内容时，以 **influencer.platform**（${influencerPlatformLabel}）为准（如 your YouTube channel），不要用 campaign.platformLabel 的多平台拼接来描述「这位创作者」的平台身份。

${productLinkRule}

【报价与预算】
${pricingRules}

【交付结果 Deliverables】
${deliverablesRules}

【个性化与诚意】
${fitRules}

【国家信息】
${countryQuestionRule}
`;

  const payload = {
    influencer: {
      id: influencer?.influencerId || influencer?.id || null,
      displayName: influencer?.displayName || null,
      username: influencer?.username || null,
      profileUrl: influencer?.profileUrl || null,
      country: influencer?.country || null,
      region: influencer?.region || null,
      accountCountry: accountCountryIso,
      residenceCountry: residenceCountryIso,
      platform: influencerPlatformLabel,
      countryMissingForOutreach: askCountry,
      outboundLanguage,
      outboundLanguageSource: languageInfo.source,
    },
    campaign: {
      id: campaign?.id || null,
      brand,
      product,
      productLink: productLink || null,
      platformLabel,
      productInfo: campaign?.productInfo || null,
      campaignInfo: campaignInfoSafe,
    },
    outreachPricing: outreachPricing || null,
    deliverables: deliverablesEn || null,
    creatorFitContext: creatorFitContext || null,
    executionSnapshot: executionSnapshot || null,
    conversationHistory,
  };

  const userContent = `
Below is the context for a new outreach email to a creator.

JSON input:
${JSON.stringify(payload, null, 2)}

${buildReplyLanguageTail({ languageEn: outboundLanguageEn, label: "email body" })}
No greeting explanation, no JSON, no extra commentary.
`;

  const raw = await callDeepSeekLLM(
    [{ role: "user", content: userContent }],
    systemPrompt,
    {
      // 邮件正文较短；关闭长推理，并保留足够余量避免 reasoning 耗尽 max_tokens。
      enableThinking: false,
      maxTokens: 24576,
      timeoutMs: 300_000,
    }
  );

  return String(raw || "").trim();
}

function parseJsonOrObject(value) {
  if (value == null) return null;
  if (typeof value === "object") return value;
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * 读取完整 campaign，用于邮件内容生成。
 */
async function getCampaignByIdInternal(campaignId) {
  const rows = await queryTikTok(
    "SELECT * FROM tiktok_campaign WHERE id = ?",
    [campaignId]
  );
  if (!rows || rows.length === 0) return null;
  const r = rows[0];
  const campaignInfo = parseJsonOrObject(r.campaign_info);
  return {
    id: r.id,
    commissionPercent: resolveCampaignCommissionPercent(r, campaignInfo),
    productInfo: parseJsonOrObject(r.product_info),
    campaignInfo,
    influencerProfile: parseJsonOrObject(r.influencer_profile),
    contentScript: parseJsonOrObject(r.content_script),
  };
}

/**
 * 首轮触达：真正的发信逻辑，由 InfluencerAgent 事件 Worker 调用。
 * - 仅用 platformInfluencerId（与 tiktok_influencer.influencer_id 一致）查主档与邮箱
 * - 选择企业发件邮箱
 * - 生成邮件并发送
 * - 在 tiktok_campaign_execution.last_event 中记录结果
 * - 写入对话记忆表（会话键亦为平台 influencer_id）
 *
 * 线程策略（发件人 / 规范化标题 / In-Reply-To）：见 lib/email/influencer-thread-mail.js，
 * 按 influencer_id 全局（跨 campaign）共用一线程。
 *
 * @param {{ campaignId: string, platformInfluencerId: string, tiktokUsername?: string|null, snapshot?: object }} opts
 */
/**
 * 解析首封邀约对应的主档行（canonical identity）。
 *
 * 历史脏数据里，候选/执行行存的是"搜索命中的平台账号 id"，而主档可能只存了同一
 * handle 在另一个平台的 id，于是按 id 查不到。这里按 id → (platform, handle) →
 * handle 三级回退，命中后以主档行的 id 作为最终身份（对话、商务档案都挂在它上面）。
 *
 * @returns {Promise<{influencer: object|null, influencerId: string|null, matchedBy: 'id'|'platform_handle'|'handle'|null}>}
 */
export async function resolveInfluencerForOutreach({
  platformInfluencerId,
  tiktokUsername = null,
  platform = null,
  snapshot = null,
  sourceEventId = null,
}) {
  const pid =
    platformInfluencerId != null ? String(platformInfluencerId).trim() : "";
  if (pid) {
    const byId = await getInfluencerById(pid);
    if (byId) return { influencer: byId, influencerId: pid, matchedBy: "id" };
  }

  const handle = String(tiktokUsername || "")
    .replace(/^@/, "")
    .trim();
  if (!handle) return { influencer: null, influencerId: pid || null, matchedBy: null };

  const platformHint = normalizePlatformSlug(
    platform || snapshot?.platform || snapshot?.platformSlug || null
  );
  const byPlatformHandle = await getInfluencerByHandle({
    platform: platformHint,
    username: handle,
  });
  if (byPlatformHandle) {
    console.warn(
      `[InfluencerAgent] 主档按 id 未命中，回退按 (${platformHint}, @${handle}) 命中：event_id=${sourceEventId || "-"} ${pid || "(no id)"} -> ${byPlatformHandle.influencerId}`
    );
    return {
      influencer: byPlatformHandle,
      influencerId: String(byPlatformHandle.influencerId),
      matchedBy: "platform_handle",
    };
  }

  const byHandle = await getInfluencerByHandle({ username: handle });
  if (byHandle) {
    console.warn(
      `[InfluencerAgent] 主档按 id / (platform,handle) 均未命中，回退按 @${handle} 命中：event_id=${sourceEventId || "-"} ${pid || "(no id)"} -> ${byHandle.influencerId} (${byHandle.platform})`
    );
    return {
      influencer: byHandle,
      influencerId: String(byHandle.influencerId),
      matchedBy: "handle",
    };
  }

  return { influencer: null, influencerId: pid || null, matchedBy: null };
}

export async function sendOutreach({
  campaignId,
  platformInfluencerId,
  tiktokUsername = null,
  platform = null,
  snapshot,
  sourceEventId = null,
}) {
  const initialPid =
    platformInfluencerId != null ? String(platformInfluencerId).trim() : "";
  if (!initialPid) {
    throw new Error(
      "[InfluencerAgent] sendOutreach 缺少 platformInfluencerId（应与 tiktok_influencer.influencer_id 一致）"
    );
  }

  const resolved = await resolveInfluencerForOutreach({
    platformInfluencerId: initialPid,
    tiktokUsername,
    platform,
    snapshot,
    sourceEventId,
  });
  const influencer = resolved.influencer;
  const pid = resolved.influencerId || initialPid;
  if (!influencer) {
    throw new Error(
      `[InfluencerAgent] 主档不存在红人 influencer_id=${pid}（请回填 tiktok_influencer）`
    );
  }
  if (influencer.contactStatus === "do_not_contact") {
    throw new Error(
      `[InfluencerAgent] 红人 influencer_id=${pid} 已要求停止联系`
    );
  }

  // 语言：只取主档 bio 语言作为「首封/无法判断时」的兜底；
  // 后续对话用什么语言由 prompt 看会话历史自己判断，不再依赖历史回复语言。
  try {
    const languageRecord = await getInfluencerLanguage(pid);
    if (languageRecord) {
      if (influencer.bioLanguage == null) {
        influencer.bioLanguage = languageRecord.bioLanguage;
      }
      if (influencer.bioLanguageConfidence == null) {
        influencer.bioLanguageConfidence = languageRecord.bioLanguageConfidence;
      }
    }
  } catch (langErr) {
    console.warn(
      `[InfluencerAgent] 读取红人沟通语言失败（按英语兜底）: ${langErr?.message || langErr}`
    );
  }

  const toEmail = pickInfluencerEmail(influencer);
  if (!toEmail) {
    throw new Error(
      `[InfluencerAgent] 红人 influencer_id=${pid} 缺少可用 influencer_email`
    );
  }

  const campaign = await getCampaignByIdInternal(campaignId);
  if (!campaign) {
    throw new Error(`[InfluencerAgent] 未找到 campaign: ${campaignId}`);
  }

  const handle = tiktokUsername
    ? String(tiktokUsername).replace(/^@/, "").trim()
    : null;
  const execRow = handle
    ? await getExecutionRow(campaignId, handle)
    : (await getExecutionRow(campaignId, pid)) || null;
  if (execRow?.quote_origin === "commerce_profile_estimate") {
    return { skipped: true, reason: "commerce_profile_estimate" };
  }
  const fromDb = parseJsonOrObject(execRow?.influencer_snapshot) || {};
  const fromPayload = snapshot && typeof snapshot === "object" ? snapshot : {};
  const executionSnapshot = { ...fromPayload, ...fromDb };

  const medianViewsForQuote = medianViewsFromSnapshot(executionSnapshot);
  const influencerPricing = normalizeInfluencerPricing(
    campaign.campaignInfo?.influencerPricing
  );
  const quotedFlatFeeUsd = outreachFeeFromSnapshot(executionSnapshot, campaign.campaignInfo);
  const commissionPercent =
    campaign.commissionPercent != null
      ? campaign.commissionPercent
      : campaign.campaignInfo?.commission != null
        ? Number(campaign.campaignInfo.commission)
        : null;
  const giftedExchange = quotedFlatFeeUsd === 0;
  const pricingMode = giftedExchange ? PRICING_MODE_COMMISSION_ONLY : influencerPricing.mode;
  const outreachPricing = {
    pricingMode,
    giftedExchange,
    ecpmUsd: giftedExchange ? null : influencerPricing.ecpmUsd,
    maxFlatFeeUsd: giftedExchange ? null : influencerPricing.maxFlatFeeUsd,
    quotedFlatFeeUsd: giftedExchange ? null : quotedFlatFeeUsd,
    commissionPercent,
    medianViewsUsed: medianViewsForQuote,
    rule: giftedExchange
      ? "Offer a gifted product for content, retaining any positive commission. No cash fee."
      : influencerPricing.mode === PRICING_MODE_ASK_CREATOR_QUOTE
        ? "ask_creator_quote: no flat fee in outreach, request creator's rate"
        : influencerPricing.mode === PRICING_MODE_COMMISSION_ONLY
          ? commissionPercent === 0
            ? "commission_only: pure product exchange (0% commission, no flat fee)"
            : "commission_only: no flat fee in outreach"
          : "ecpm_with_cap: use quotedFlatFeeUsd only; calculated from median views and capped",
  };
  const creatorFitContext = buildCreatorFitContext(executionSnapshot);

  const ctx = await resolveInfluencerThreadMailContext({
    influencerId: pid,
    influencer,
  });
  const fromAccount = ctx.fromAccount;
  const subject = ctx.subjectForSend;

  const fromEmailResolved =
    fromAccount.email ||
    fromAccount.email_address ||
    fromAccount.username ||
    fromAccount.account ||
    null;

  const lastEvent =
    execRow?.lastEvent ?? parseJsonOrObject(execRow?.last_event) ?? {};
  const outreachMeta =
    lastEvent.outreachEmail && typeof lastEvent.outreachEmail === "object"
      ? lastEvent.outreachEmail
      : null;

  /** 曾发信且 last_event 有 Message-ID，但对话表缺失 → 补一行，避免重发 */
  if (outreachMeta?.messageId) {
    const mid = String(outreachMeta.messageId).trim();
    if (mid) {
      const dup = await queryTikTok(
        `SELECT id FROM tiktok_influencer_conversation_messages
         WHERE influencer_id = ? AND message_id = ? LIMIT 1`,
        [pid, mid]
      );
      if (!dup?.length) {
        const backfillBody = [
          "[Timeline recovery] Outreach was sent (see campaign execution last_event) but the conversation row was missing. Original body is not stored in last_event.",
          "",
          `Subject: ${outreachMeta.subject || subject}`,
          `To: ${outreachMeta.to || toEmail}`,
          `Sent (log): ${outreachMeta.sentAt || ""}`,
        ].join("\n");
        await logConversationMessage({
          influencerId: pid,
          campaignId,
          direction: "bin",
          channel: "email",
          fromEmail: fromEmailResolved,
          toEmail: outreachMeta.to || toEmail,
          subject: outreachMeta.subject || subject,
          bodyText: backfillBody,
          messageId: mid,
          sourceType: "seed_outreach",
          sourceEventTable: null,
          sourceEventId: null,
          sentAt: outreachMeta.sentAt
            ? new Date(outreachMeta.sentAt)
            : new Date(),
          payload: { backfillFromExecutionLastEvent: true },
        });
      }
    }
  }

  /** 本 campaign 已有首封种子行 → 不再 LLM/发信（Worker 重试幂等） */
  const seedExisting = await queryTikTok(
    `SELECT id, subject, message_id, to_email
     FROM tiktok_influencer_conversation_messages
     WHERE influencer_id = ? AND campaign_id = ? AND source_type = 'seed_outreach'
     ORDER BY id DESC LIMIT 1`,
    [pid, campaignId]
  );
  if (seedExisting?.length) {
    const r = seedExisting[0];
    return {
      campaignId,
      influencerId: pid,
      toEmail: r.to_email || toEmail,
      fromEmail: fromEmailResolved,
      subject: r.subject || subject,
      messageId: r.message_id || null,
      headers: {
        "X-Maxin-Influencer-Id": pid,
        "X-Maxin-Campaign-Id": campaignId,
      },
      deduplicated: true,
    };
  }

  // LLM 生成正文（无模板回退）：如果调用失败，将直接抛错并由上层事件标记为失败
  const history = await loadConversationHistoryForInfluencer(pid, 20);
  const text = await generateOutreachBodyWithLLM({
    campaign,
    influencer,
    conversationHistory: history,
    executionSnapshot,
    outreachPricing,
    creatorFitContext,
  });

  const headers = {
    "X-Maxin-Influencer-Id": pid,
    "X-Maxin-Campaign-Id": campaignId,
  };
  if (ctx.inReplyTo) {
    headers["In-Reply-To"] = ctx.inReplyTo;
  }
  if (ctx.references) {
    headers["References"] = ctx.references;
  }
  // 冷号发出的邮件（首封）：把红人回信引到长期品牌信箱，并在品牌信箱留一份副本
  if (ctx.replyTo) headers["Reply-To"] = ctx.replyTo;
  if (ctx.cc) headers["Cc"] = ctx.cc;

  const handoverMode = (await getInfluencerHandoverMode(pid)) || "auto";
  if (handoverMode === "assist") {
    const traceId = `first_outreach:${sourceEventId || campaignId}`;
    await logDraftOutboundMessage({
      influencerId: pid,
      campaignId,
      fromEmail: fromEmailResolved,
      toEmail,
      subject,
      bodyText: text,
      sourceType: "seed_outreach",
      sourceEventTable: sourceEventId ? "tiktok_influencer_agent_event" : null,
      sourceEventId,
      triggerType: "first_outreach",
      traceId,
      payload: {
        email: {
          to: toEmail,
          subject,
          inReplyTo: ctx.inReplyTo || null,
        },
        source: {
          eventTable: sourceEventId ? "tiktok_influencer_agent_event" : null,
          eventId: sourceEventId,
          triggerType: "first_outreach",
        },
        outreachPricing: {
          quotedFlatFeeUsd,
          pricingMode,
        },
      },
    });

    try {
      const flatFeeParams = [];
      let flatFeeClause = "";
      if (
        quotedFlatFeeUsd != null &&
        Number.isFinite(Number(quotedFlatFeeUsd)) &&
        influencerPricing.mode === PRICING_MODE_ECPM_WITH_CAP
      ) {
        flatFeeClause = ", flat_fee = ?, currency = COALESCE(currency, 'USD')";
        flatFeeParams.push(Number(quotedFlatFeeUsd));
      }

      await queryTikTok(
        `
        UPDATE tiktok_campaign_execution
        SET last_event = JSON_MERGE_PRESERVE(
              COALESCE(last_event, JSON_OBJECT()),
              JSON_OBJECT(
                'outreachDraft',
                JSON_OBJECT(
                  'draftedAt', ?,
                  'to', ?,
                  'subject', ?,
                  'createdBy', 'InfluencerAgent',
                  'quotedFlatFeeUsd', ?,
                  'pricingMode', ?,
                  'handoverMode', 'assist'
                )
              )
            )${flatFeeClause}
        WHERE campaign_id = ? AND ${SQL_EXECUTION_CREATOR_MATCH}
      `,
        [
          new Date().toISOString(),
          toEmail,
          subject,
          quotedFlatFeeUsd,
          pricingMode,
          ...flatFeeParams,
          campaignId,
          ...paramsExecutionCreatorMatch(tiktokUsername || pid),
        ]
      );
    } catch (err) {
      console.error(
        "[InfluencerAgent] 更新 tiktok_campaign_execution.outreachDraft 失败:",
        err
      );
    }

    return {
      campaignId,
      influencerId: pid,
      toEmail,
      fromEmail: fromEmailResolved,
      subject,
      messageId: null,
      headers,
      drafted: true,
    };
  }

  const result = await sendMail({
    fromAccount,
    to: toEmail,
    subject,
    text,
    headers,
  });
  const sentAt = new Date();
  const outreachCooldown = createOutreachCooldown({ sentAt });

  // 记录到执行表的 last_event，并在有首封报价时写入 flat_fee
  try {
    const flatFeeParams = [];
    let flatFeeClause = "";
    if (
      quotedFlatFeeUsd != null &&
      Number.isFinite(Number(quotedFlatFeeUsd)) &&
      influencerPricing.mode === PRICING_MODE_ECPM_WITH_CAP
    ) {
      flatFeeClause = ", flat_fee = ?, currency = COALESCE(currency, 'USD')";
      flatFeeParams.push(Number(quotedFlatFeeUsd));
    }

    await queryTikTok(
      `
      UPDATE tiktok_campaign_execution
      SET last_event = JSON_MERGE_PRESERVE(
            COALESCE(last_event, JSON_OBJECT()),
            JSON_OBJECT(
              'outreachEmail',
              JSON_OBJECT(
                'sentAt', ?,
                'to', ?,
                'subject', ?,
                'messageId', ?,
                'createdBy', 'InfluencerAgent',
                'quotedFlatFeeUsd', ?,
                'pricingMode', ?,
                'senderNextEligibleAt', ?
              )
            )
          )${flatFeeClause}
      WHERE campaign_id = ? AND ${SQL_EXECUTION_CREATOR_MATCH}
    `,
      [
        new Date().toISOString(),
        toEmail,
        subject,
        result?.messageId || null,
        quotedFlatFeeUsd,
        pricingMode,
        outreachCooldown.nextEligibleAt,
        ...flatFeeParams,
        campaignId,
        ...paramsExecutionCreatorMatch(tiktokUsername || pid),
      ]
    );
  } catch (err) {
    console.error(
      "[InfluencerAgent] 更新 tiktok_campaign_execution.last_event 失败:",
      err
    );
  }

  // 对话表写入失败必须向上抛错，否则事件会标 succeeded 而 UI 无记录；重试时由上文 backfill + dedupe 避免重复发信
  await logConversationMessage({
    influencerId: pid,
    campaignId,
    direction: "bin",
    channel: "email",
    fromEmail: fromEmailResolved,
    toEmail: toEmail,
    subject,
    bodyText: text,
    messageId: result?.messageId || null,
    sourceType: "seed_outreach",
    sourceEventTable: null,
    sourceEventId: null,
    sentAt,
    payload: { outreachCooldown },
  });

  return {
    campaignId,
    influencerId: pid,
    toEmail,
    fromEmail: fromEmailResolved,
    subject,
    messageId: result?.messageId || null,
    headers,
  };
}

/**
 * 首轮触达：由执行心跳 / 种子脚本调用，只负责写入 InfluencerAgent 事件表，
 * 真正发信由 process-influencer-agent-events.js Worker 负责。
 *
 * @param {{ campaignId: string, tiktokUsername: string, platformInfluencerId?: string|null, snapshot?: object }} opts
 */
export async function enqueueFirstOutreach({
  campaignId,
  tiktokUsername,
  platformInfluencerId = null,
  platform = null,
  snapshot,
}) {
  if (!campaignId || !tiktokUsername) {
    console.warn(
      "[InfluencerAgent] enqueueFirstOutreach 缺少 campaignId 或 tiktokUsername，跳过。"
    );
    return;
  }

  const handle = String(tiktokUsername).replace(/^@/, "").trim();
  const platformKey =
    platformInfluencerId != null && String(platformInfluencerId).trim() !== ""
      ? String(platformInfluencerId).trim()
      : null;
  const platformSlug = normalizePlatformSlug(
    platform || snapshot?.platform || snapshot?.platformSlug || null
  );

  await queryTikTok(
    `
    INSERT INTO tiktok_influencer_agent_event (
      influencer_id,
      campaign_id,
      event_type,
      payload,
      status
    ) VALUES (?, ?, 'first_outreach', ?, 'pending')
  `,
    [
      platformKey,
      campaignId,
      JSON.stringify({
        campaignId,
        tiktokUsername: handle,
        platformInfluencerId: platformKey,
        platform: platformSlug,
        snapshot: snapshot || null,
        createdBy: "execution-heartbeat",
        createdAt: new Date().toISOString(),
      }),
    ]
  );
}
