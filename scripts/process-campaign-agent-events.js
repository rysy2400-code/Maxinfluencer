import { reviewIncomingQuote } from "../lib/execution/quote-budget-reply.js";
import { setTimeout as delay } from "node:timers/promises";
/**
 * Worker：消费 tiktok_advertiser_agent_event，作为 CampaignExecutionAgent 统一更新 campaign / execution 表。
 *
 * 职责（MVP）：
 * - 处理 InfluencerAgent 发来的「execution_update_suggested」类事件
 *   - 根据 payload 中的 campaignId / influencerId / newStage / flatFeeUSD / videoLink / shippingInfo
 *     更新 tiktok_campaign_execution 对应行，并在 last_event 中记录来源。
 *
 * 使用方式（示例）：
 *   node scripts/process-campaign-agent-events.js
 */

import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import { queryTikTok, tiktokPool } from "../lib/db/mysql-tiktok.js";
import {
  SQL_EXECUTION_CREATOR_MATCH,
  paramsExecutionCreatorMatch,
} from "../lib/db/campaign-execution-keys.js";
import { appendBinMessageToSession, getCampaignSessionById } from "../lib/db/campaign-session-dao.js";
import { logConversationMessage } from "../lib/db/influencer-conversation-dao.js";
import {
  buildCampaignUpdateMessageId,
  buildTraceIdFromInboundMessageId,
} from "../lib/utils/timeline-ids.js";
import { conversationSamples, generateSpecialRequestReply } from "../lib/execution/creator-communication-reply.js";
import { resolveInfluencerAgentUpdate } from "../lib/execution/stage-transition.js";
import {
  normalizeCommissionPercent,
  resolveExecutionAgreedTerms,
} from "../lib/execution/agreed-terms.js";
import { influencerEntryDelta } from "../lib/execution/influencer-entry-seq.js";
import { normalizeDeliverables } from "../lib/execution/deliverables-resolution.js";
import {
  commonOptionAmount,
  mergeQuoteOptions,
  normalizeQuoteOptions,
  quoteOptionSignature,
  resolveDefaultSelectedQuoteOptionId,
  resolveQuoteOptionsFromRow,
} from "../lib/execution/quote-options.js";
import {
  isCompleteShippingInfo,
  normalizeShippingInfo,
} from "../lib/execution/shipping-info.js";
import {
  upsertPublishedVideosFromUpdate,
} from "../lib/execution/published-videos.js";
import { listInboundAttachmentsByEmailEventId } from "../lib/db/influencer-inbound-attachments-dao.js";
import { buildInboundAttachmentMarkers } from "../lib/influencer/inbound-attachment-urls.js";
import {
  formatExecInfluencerMention,
  isPlatformCreatorId,
  resolveTiktokUsernameForExecution,
} from "../lib/execution/exec-influencer-mention.js";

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

/** 业务时间解析：合法 ISO 则规范化输出，否则用当前时间 */
function validIsoOrNow(value) {
  if (typeof value === "string" && value.trim()) {
    const t = new Date(value).getTime();
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return new Date().toISOString();
}

/** 寄样地址核心字段指纹：只比较地址本身，忽略 source / lastConfirmedAt 等元信息 */
function shippingCoreKey(raw) {
  const info = normalizeShippingInfo(raw) || {};
  return ["fullName", "country", "state", "city", "addressLine", "postalCode", "phone"]
    .map((key) => String(info[key] || "").trim().toLowerCase())
    .join("|");
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(projectRoot, ".env") });
dotenv.config({ path: path.join(projectRoot, ".env.local") });

/** 邮件 Agent 建议写入的合法 stage（不含已废弃的 failed / sample_sent） */
const ALLOWED_EXECUTION_STAGES = new Set([
  "pending_quote",
  "quote_submitted",
  "pending_shipping_address",
  "pending_sample",
  "pending_script",
  "script_review",
  "video_review",
  "pending_video",
  "published",
  "quote_rejected",
]);

function normalizeCurrencyCode(v, fallback = "USD") {
  const s = String(v || "")
    .trim()
    .toUpperCase()
    .slice(0, 8);
  return s || fallback;
}

function parseQuoteNegotiationColumn(raw) {
  const o = parseJsonOrObject(raw);
  if (Array.isArray(o)) return o.filter((x) => x && typeof x === "object");
  return [];
}

/** campaign 侧条款上下文：佣金兜底与首封邀约口径都要用 */
async function fetchCampaignTermsContext(campaignId) {
  if (!campaignId) return null;
  try {
    const rows = await queryTikTok(
      "SELECT campaign_info, commission FROM tiktok_campaign WHERE id = ? LIMIT 1",
      [campaignId]
    );
    const row = rows?.[0];
    if (!row) return null;
    return {
      commission: row.commission,
      campaignInfo: parseJsonOrObject(row.campaign_info),
    };
  } catch {
    return null;
  }
}

/**
 * 「本次更新之后」的执行级条款：用于判断能否进入待审核价格。
 * 固定费取本次上报值，其次取已谈定的最新红人报价；佣金取本次上报值，其次取执行行，最后回落 campaign 配置。
 */
function buildAgreedTermsAfterUpdate({
  campaign,
  currentRow,
  flatFee,
  commissionPercent,
  quoteOptions = null,
  selectedQuoteOptionId = null,
}) {
  const existingNegotiation = parseQuoteNegotiationColumn(currentRow?.quote_negotiation);
  const optionNegotiation = Array.isArray(quoteOptions)
    ? quoteOptions.map((option) => ({
        role: "influencer",
        type: "option",
        optionId: option.optionId,
        quoteRoundId: option.quoteRoundId,
        optionLabel: option.optionLabel,
        amount: option.amountUsd,
        currency: option.currency,
        ...(option.commissionPercent != null
          ? { commissionPercent: option.commissionPercent }
          : {}),
        ...(option.deliverables ? { deliverables: option.deliverables } : {}),
        at: option.at,
      }))
    : [];
  const nextNegotiation =
    flatFee != null && Number.isFinite(Number(flatFee))
      ? [
          ...existingNegotiation,
          ...optionNegotiation,
          {
            role: "influencer",
            amount: Number(flatFee),
            currency: normalizeCurrencyCode(currentRow?.currency, "USD"),
          },
        ]
      : [...existingNegotiation, ...optionNegotiation];
  const currentLastEvent =
    parseJsonOrObject(currentRow?.last_event) || currentRow?.lastEvent || {};
  return resolveExecutionAgreedTerms(campaign, {
    ...(currentRow || {}),
    flat_fee: flatFee != null ? flatFee : currentRow?.flat_fee,
    quote_negotiation: nextNegotiation,
    commission_percent:
      commissionPercent != null ? commissionPercent : currentRow?.commission_percent,
    last_event: {
      ...currentLastEvent,
      ...(Array.isArray(quoteOptions) ? { quoteOptions } : {}),
      ...(selectedQuoteOptionId
        ? { selectedQuoteOptionId }
        : {}),
    },
  });
}

/** Campaign 主投放平台：用于挑选 publishedVideos 的主链接（查不到返回 null） */
async function resolveCampaignMainPlatform(campaignId) {
  if (!campaignId) return null;
  try {
    const rows = await queryTikTok(
      "SELECT platform FROM tiktok_campaign WHERE id = ? LIMIT 1",
      [campaignId]
    );
    const p = rows?.[0]?.platform;
    return p ? String(p) : null;
  } catch {
    return null;
  }
}

async function fetchPendingCampaignAgentEvents(limit = 20) {
  const n = Math.min(50, Math.max(1, Number(limit) || 20));
  const rows = await queryTikTok(
    `
    SELECT *
    FROM tiktok_advertiser_agent_event
    WHERE status = 'pending'
    ORDER BY created_at ASC
    LIMIT ${n}
  `,
    []
  );
  return rows || [];
}

async function markCampaignAgentEventStatus(id, status, errorMessage = null) {
  await queryTikTok(
    `
    UPDATE tiktok_advertiser_agent_event
    SET status = ?, error_message = ?, updated_at = NOW()
    WHERE id = ?
  `,
    [status, errorMessage, id]
  );
}

function isRetryableExecutionWrite(error) {
  return ["ER_LOCK_WAIT_TIMEOUT", "ER_LOCK_DEADLOCK", "EXECUTION_CHANGED"].includes(error?.code) ||
    error?.errno === 1205 || error?.errno === 1213;
}

async function applyExecutionUpdateWithRetry(eventRow, payload) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await applyExecutionUpdateSuggested(eventRow, payload);
    } catch (error) {
      if (attempt >= 4 || !isRetryableExecutionWrite(error)) throw error;
      await delay(attempt * 250 + Math.floor(Math.random() * 250));
    }
  }
}

function jsonSnapshot(value) {
  if (value == null || typeof value === "string") return value ?? null;
  return JSON.stringify(value);
}

async function writeExecutionRow(sql, params) {
  const connection = await tiktokPool.getConnection();
  let previousTimeout;
  try {
    const [[settings]] = await connection.query(
      "SELECT @@SESSION.innodb_lock_wait_timeout AS lockWait"
    );
    previousTimeout = Number(settings.lockWait);
    await connection.query("SET SESSION innodb_lock_wait_timeout = 5");
    const [result] = await connection.execute(sql, params);
    return result;
  } finally {
    try {
      if (previousTimeout != null) {
        await connection.query("SET SESSION innodb_lock_wait_timeout = ?", [previousTimeout]);
      }
      connection.release();
    } catch {
      connection.destroy();
    }
  }
}

async function applyExecutionUpdateSuggested(eventRow, payload) {
  const campaignId = payload.campaignId || eventRow.campaign_id;
  const influencerId = payload.influencerId || eventRow.influencer_id;
  const requestedStage = payload.newStage;

  if (!campaignId || !influencerId || !requestedStage) {
    throw new Error(
      "execution_update_suggested 缺少必要字段：campaignId / influencerId / newStage"
    );
  }

  if (!ALLOWED_EXECUTION_STAGES.has(requestedStage)) {
    throw new Error(
      `无效的 newStage「${requestedStage}」。允许值：${[...ALLOWED_EXECUTION_STAGES].join(
        ", "
      )}。注意：quote_rejected 仅表示「红人已报价后，品牌方拒绝该报价」；不要使用已废弃的 failed。`
    );
  }

  let flatFee =
    typeof payload.flatFeeUSD === "number"
      ? payload.flatFeeUSD
      : payload.flatFeeUSD && !Number.isNaN(Number(payload.flatFeeUSD))
      ? Number(payload.flatFeeUSD)
      : null;
  // 佣金（百分比）：与固定费同等级的执行级条款，0 表示「明确谈定为零」
  let commissionPercent = normalizeCommissionPercent(payload.commissionPercent);

  let videoLink =
    typeof payload.videoLink === "string" && payload.videoLink.trim()
      ? payload.videoLink.trim()
      : null;

  let draftLink =
    typeof payload.draftLink === "string" && payload.draftLink.trim()
      ? payload.draftLink.trim()
      : null;

  let shippingInfo =
    payload.shippingInfo && typeof payload.shippingInfo === "object"
      ? normalizeShippingInfo(payload.shippingInfo)
      : null;

  const emailEvent = payload.emailEvent || {};

  const execRows = await queryTikTok(
    `
    SELECT id, stage, flat_fee, currency, commission_percent, quote_negotiation, quote_origin, last_event, shipping_info, influencer_snapshot
    FROM tiktok_campaign_execution
    WHERE campaign_id = ? AND ${SQL_EXECUTION_CREATOR_MATCH}
    LIMIT 2
  `,
    [campaignId, ...paramsExecutionCreatorMatch(influencerId)]
  );
  if (!execRows || !execRows[0]) {
    throw new Error(`未找到执行行：${campaignId} / ${influencerId}`);
  }
  if (execRows.length > 1) {
    throw new Error(`匹配到多条执行行：${campaignId} / ${influencerId}`);
  }
  const cur = execRows[0];
  // Merging model output can modify the decoded JSON objects in memory.
  const expected = {
    lastEvent: jsonSnapshot(cur.last_event),
    quoteNegotiation: jsonSnapshot(cur.quote_negotiation),
    shippingInfo: jsonSnapshot(cur.shipping_info),
  };
  const currentStage = cur.stage || "pending_quote";
  const currentLastEvent = parseJsonOrObject(cur.last_event) || {};
  if (String(currentLastEvent.campaignAgentDecision?.sourceEventId) === String(eventRow.id)) {
    return;
  }
  const campaignTermsContext = await fetchCampaignTermsContext(campaignId);
  const limit = campaignTermsContext?.campaignInfo?.quoteLimit;
  const prior = currentLastEvent.budgetReview;
  const creatorPrice = limit && !currentLastEvent.quoteApprovedAt &&
    payload.quoteRole !== "advertiser" && !payload.fromAdvertiser &&
    ["pending_quote", "quote_submitted"].includes(currentStage);
  const freshFee = flatFee;
  const replacePrice = creatorPrice && freshFee != null &&
    (payload.budgetReview?.status === "accepted" || !payload.quoteOptions?.length);
  const incomingQuoteOptions = normalizeQuoteOptions(replacePrice ? [{
    ...payload.quoteOptions?.find(o => Number(o.amountUsd ?? o.flatFeeUSD) === freshFee),
    amountUsd: freshFee, currency: payload.currency || "USD",
    commissionPercent: commissionPercent ?? cur.commission_percent,
    deliverables: payload.deliverables ?? prior?.deliverables ?? payload.quoteOptions?.[0]?.deliverables,
  }] : payload.quoteOptions, {
    sourceEventId: emailEvent.id || payload.sourceEventId || null,
    sourceMessageId:
      emailEvent.messageId || payload.sourceMessageId || null,
    quoteRoundId:
      payload.quoteRoundId ||
      `QR-${emailEvent.id || payload.sourceEventId || eventRow.id}`,
  });
  const existingQuoteOptions = resolveQuoteOptionsFromRow(cur);
  const hasExplicitQuoteOptionsState =
    Array.isArray(currentLastEvent.quoteOptions) &&
    currentLastEvent.quoteOptions.length > 0;
  const mergedQuoteOptions = incomingQuoteOptions.length
    ? mergeQuoteOptions(existingQuoteOptions, incomingQuoteOptions, {
        replace:
          replacePrice || payload.replaceQuoteOptions === true ||
          !hasExplicitQuoteOptionsState,
      })
    : existingQuoteOptions;
  let selectedQuoteOptionId =
    currentLastEvent.selectedQuoteOptionId || null;
  if (creatorPrice && incomingQuoteOptions.length) {
    const matches = incomingQuoteOptions.filter(o => o.amountUsd === freshFee);
    const chosen = matches.length === 1 ? matches[0]
      : incomingQuoteOptions.length === 1 ? incomingQuoteOptions[0] : null;
    // mergeQuoteOptions can reuse an earlier identical option under its original ID.
    selectedQuoteOptionId = chosen ? mergedQuoteOptions.find(o =>
      o === chosen || quoteOptionSignature(o) === quoteOptionSignature(chosen))?.optionId : null;
  }
  const selectedQuoteOption = mergedQuoteOptions.find(
    (option) => option.optionId === selectedQuoteOptionId
  );
  if (!selectedQuoteOption) selectedQuoteOptionId = null;
  const defaultSelectedQuoteOptionId =
    resolveDefaultSelectedQuoteOptionId(mergedQuoteOptions);
  selectedQuoteOptionId =
    selectedQuoteOptionId || defaultSelectedQuoteOptionId || null;
  const commonQuoteOption = commonOptionAmount(mergedQuoteOptions);
  const selectedForPricing =
    mergedQuoteOptions.find(
      (option) => option.optionId === selectedQuoteOptionId
    ) || null;
  if (mergedQuoteOptions.length) {
    flatFee =
      selectedForPricing?.amountUsd ??
      commonQuoteOption?.amountUsd ??
      flatFee;
    commissionPercent =
      selectedForPricing?.commissionPercent ??
      commonQuoteOption?.commissionPercent ??
      commissionPercent;
  }

  const agreedTerms = buildAgreedTermsAfterUpdate({
    campaign: campaignTermsContext,
    currentRow: cur,
    flatFee,
    commissionPercent,
    quoteOptions: mergedQuoteOptions,
    selectedQuoteOptionId,
  });

  const resolved = resolveInfluencerAgentUpdate({
    currentStage,
    requestedStage,
    lastEventRaw: cur.last_event,
    payload,
    agreedTerms,
  });

  let { effectiveStage, skippedStageReason, draftLinkOnly } = resolved;

  if (skippedStageReason && !draftLinkOnly) {
    console.warn(
      `[ProcessCampaignAgentEvents] stage 变更被拦截 (${campaignId}/${influencerId}): ${currentStage} → ${requestedStage}. ${skippedStageReason}`
    );
    if (resolved.allowDeliverableTimelineUpdate) {
      console.log(
        `[ProcessCampaignAgentEvents] 交付记录继续写入 (${campaignId}/${influencerId}): stage 保持 ${effectiveStage}`
      );
    }
  } else if (draftLinkOnly) {
    console.log(
      `[ProcessCampaignAgentEvents] pending_sample 提前交稿 (${campaignId}/${influencerId}): 仅保存 draftLink，stage 保持 ${currentStage}`
    );
  }

  let nextCurrency = normalizeCurrencyCode(cur.currency, "USD");
  let nextQuoteOrigin = cur.quote_origin || null;
  let negotiation = parseQuoteNegotiationColumn(cur.quote_negotiation);
  let mergedLastEvent = parseJsonOrObject(cur.last_event) || {};
  if (resolved.allowFlatFeeUpdate && effectiveStage === "quote_submitted") {
    const review = creatorPrice && (freshFee != null || incomingQuoteOptions.length)
      ? reviewIncomingQuote({ limit, snapshot: parseJsonOrObject(cur.influencer_snapshot),
          prior, reported: payload.budgetReview, fee: flatFee, options: incomingQuoteOptions })
      : payload.budgetReview;
    if (review) mergedLastEvent.budgetReview = review;
  }
  const hasIncomingQuoteOptions = incomingQuoteOptions.length > 0;

  if (hasIncomingQuoteOptions && resolved.allowFlatFeeUpdate) {
    const existingSignatures = new Set(
      negotiation.map((entry) => quoteOptionSignature(entry)).filter(Boolean)
    );
    for (const option of incomingQuoteOptions) {
      const signature = quoteOptionSignature(option);
      if (signature && existingSignatures.has(signature)) continue;
      if (signature) existingSignatures.add(signature);
      negotiation = [
        ...negotiation,
        {
          role: "influencer",
          type: "option",
          optionId: option.optionId,
          quoteRoundId: option.quoteRoundId,
          optionLabel: option.optionLabel,
          amount: option.amountUsd,
          currency: option.currency,
          ...(option.commissionPercent != null
            ? { commissionPercent: option.commissionPercent }
            : {}),
          ...(option.deliverables ? { deliverables: option.deliverables } : {}),
          reason: option.reason,
          at: option.at,
          source: "advertiser_agent_event",
          sourceEventId: option.sourceEventId || eventRow.id,
        },
      ];
    }
    mergedLastEvent.quoteOptions = mergedQuoteOptions;
    mergedLastEvent.selectedQuoteOptionId = selectedQuoteOptionId;
    mergedLastEvent.quoteOptionsUpdatedAt = new Date().toISOString();
    nextQuoteOrigin = "creator_quote";
    const pricingOption = selectedForPricing || commonQuoteOption;
    nextCurrency = normalizeCurrencyCode(
      pricingOption?.currency || cur.currency,
      "USD"
    );
  }

  // 红人级「最新交付结果」：与最新报价同源，写进 quote_negotiation 同一条记录。
  // 报价阶段之外的 deliverables 变更不写入（与固定费/佣金同规则，后续变更走合同 R2）。
  const nextDeliverables = resolved.allowFlatFeeUpdate
    ? normalizeDeliverables(
        hasIncomingQuoteOptions
          ? (selectedForPricing || commonQuoteOption)?.deliverables
          : payload.deliverables
      )
    : null;

  if (
    resolved.allowFlatFeeUpdate &&
    !hasIncomingQuoteOptions &&
    flatFee != null &&
    Number.isFinite(Number(flatFee))
  ) {
    const role =
      payload.quoteRole === "advertiser" || payload.fromAdvertiser === true
        ? "advertiser"
        : "influencer";
    if (role === "influencer") nextQuoteOrigin = "creator_quote";
    nextCurrency = normalizeCurrencyCode(payload.currency || cur.currency, nextCurrency);
    negotiation = [
      ...negotiation,
      {
        role,
        amount: Number(flatFee),
        currency: nextCurrency,
        ...(commissionPercent != null ? { commissionPercent } : {}),
        ...(nextDeliverables ? { deliverables: nextDeliverables } : {}),
        reason:
          typeof payload.quoteReason === "string" && payload.quoteReason.trim()
            ? payload.quoteReason.trim()
            : typeof payload.note === "string" && payload.note.trim()
              ? payload.note.trim()
              : null,
        at: validIsoOrNow(payload.quoteAt),
        source: "advertiser_agent_event",
        sourceEventId: eventRow.id,
      },
    ];
  } else if (flatFee != null) {
    flatFee = null;
  }
  // 只更新了交付范围、没有新报价时，单独追加一条不含金额的记录（不影响「最新报价」的解析）
  if (
    resolved.allowFlatFeeUpdate &&
    nextDeliverables &&
    !(flatFee != null && Number.isFinite(Number(flatFee)))
  ) {
    const role =
      payload.quoteRole === "advertiser" || payload.fromAdvertiser === true
        ? "advertiser"
        : "influencer";
    negotiation = [
      ...negotiation,
      {
        role,
        ...(nextDeliverables ? { deliverables: nextDeliverables } : {}),
        reason:
          typeof payload.note === "string" && payload.note.trim()
            ? payload.note.trim()
            : null,
        at: validIsoOrNow(payload.quoteAt),
        source: "advertiser_agent_event",
        sourceEventId: eventRow.id,
      },
    ];
  }
  // 佣金与固定费同规则：只在报价阶段可写
  if (!resolved.allowFlatFeeUpdate) {
    commissionPercent = null;
  }

  if (!resolved.allowShippingInfoUpdate) {
    shippingInfo = null;
  }
  if (
    currentStage === "pending_shipping_address" &&
    requestedStage === "pending_sample" &&
    !isCompleteShippingInfo(shippingInfo)
  ) {
    shippingInfo = null;
    effectiveStage = currentStage;
    skippedStageReason = "寄样信息不完整，继续等待红人补充/确认。";
  }

  if (resolved.allowDraftLinkUpdate) {
    if (!draftLink && videoLink) {
      draftLink = videoLink;
      videoLink = null;
    }
    if (draftLink) {
      const savedAt = new Date().toISOString();
      mergedLastEvent = resolved.draftLinkOnly
        ? {
            ...mergedLastEvent,
            draftLink,
            draftLinkSavedAt: savedAt,
          }
        : {
            ...mergedLastEvent,
            draftLink,
            draftSubmittedAt: savedAt,
          };
    }
  } else {
    draftLink = null;
  }

  if (!resolved.allowVideoLinkUpdate) {
    videoLink = null;
  }

  // —— 结构化交付时间线（脚本 / 视频草稿 / 发布链接），存 last_event.deliverablesTimeline ——
  const savedAtIso = new Date().toISOString();

  // —— 寄样条目：红人提供/确认完整寄样地址，存 last_event.shippingTimeline ——
  // 只用于未读判定（「待寄送样品」tab 徽标）；卡片不显示数字，故不计入 infl_card_seq。
  // 地址未变化（重复确认同一地址）时不再追加，避免刷出假未读。
  let shippingTimeline = Array.isArray(mergedLastEvent.shippingTimeline)
    ? mergedLastEvent.shippingTimeline
    : [];
  if (!Array.isArray(shippingTimeline)) shippingTimeline = [];
  if (
    shippingInfo &&
    shippingCoreKey(parseJsonOrObject(cur.shipping_info)) !== shippingCoreKey(shippingInfo)
  ) {
    shippingTimeline = [
      ...shippingTimeline,
      {
        kind: "shipping",
        role: "influencer",
        type: "provided",
        at: savedAtIso,
        source: "influencer_email",
        emailEventId: emailEvent.id || null,
      },
    ];
    mergedLastEvent.shippingTimeline = shippingTimeline;
  }

  let deliverablesTimeline = Array.isArray(mergedLastEvent.deliverablesTimeline)
    ? mergedLastEvent.deliverablesTimeline
    : [];
  if (!Array.isArray(deliverablesTimeline)) deliverablesTimeline = [];

  if (
    (resolved.allowDraftLinkUpdate && draftLink) ||
    resolved.allowDeliverableTimelineUpdate
  ) {
    const hasScriptApproved = Boolean(
      mergedLastEvent.scriptApprovedAt ||
        deliverablesTimeline.some(
          (e) => e?.kind === "script" && e?.type === "approved"
        )
    );
    let kind = payload.deliverable?.kind;
    if (kind !== "script" && kind !== "video_draft") {
      kind = hasScriptApproved ? "video_draft" : "script";
    }
    const emailEventId = Number(emailEvent?.id) || null;
    const alreadyRecorded = Boolean(
      emailEventId &&
        deliverablesTimeline.some(
          (entry) =>
            Number(entry?.emailEventId) === emailEventId &&
            entry?.role === "influencer" &&
            entry?.type === "submitted" &&
            entry?.kind === kind
        )
    );
    if (alreadyRecorded) {
      console.log(
        `[ProcessCampaignAgentEvents] 交付记录已存在，跳过重复追加 (${campaignId}/${influencerId}): emailEventId=${emailEventId}, kind=${kind}`
      );
    } else {
      const effectiveLink = draftLink || payload.deliverable?.link || null;
      const eventAttachments = await listInboundAttachmentsByEmailEventId(
        emailEvent.id
      ).catch(() => []);
      const wantedFilename = payload.deliverable?.attachmentFilename;
      let attachmentMeta = null;
      if (wantedFilename && eventAttachments.length) {
        attachmentMeta =
          eventAttachments.find((a) => a.filename === wantedFilename) || null;
      } else if (!wantedFilename && eventAttachments.length === 1) {
        attachmentMeta = eventAttachments[0];
      }
      deliverablesTimeline = [
        ...deliverablesTimeline,
        {
          kind: kind === "published" ? "video_draft" : kind,
          role: "influencer",
          type: "submitted",
          content: payload.deliverable?.content || null,
          link: effectiveLink,
          emailSummary: payload.deliverable?.emailSummary || null,
          attachment: attachmentMeta
            ? {
                inboundAttachmentId: attachmentMeta.inboundAttachmentId,
                filename: attachmentMeta.filename,
                contentType: attachmentMeta.contentType,
              }
            : null,
          at: savedAtIso,
          source: "influencer_email",
          emailEventId: emailEvent.id || null,
        },
      ];
    }
  }

  // —— 已发布视频（多平台）：合并进 last_event.publishedVideos，并同步旧单值字段 ——
  if (resolved.allowVideoLinkUpdate) {
    const publishedAt = validIsoOrNow(eventRow.created_at);
    const incoming = [];
    if (videoLink) {
      incoming.push({
        platform: null,
        url: videoLink,
        promoCode: payload.promoCode || null,
      });
    }
    if (Array.isArray(payload.publishedLinks)) {
      for (const raw of payload.publishedLinks) {
        incoming.push({
          platform: raw?.platform,
          url: typeof raw === "string" ? raw : raw?.url || raw?.link,
          promoCode: raw?.promoCode || null,
        });
      }
    }

    if (incoming.length) {
      const campaignPlatform = await resolveCampaignMainPlatform(campaignId);
      const upserted = upsertPublishedVideosFromUpdate({
        lastEvent: mergedLastEvent,
        timeline: deliverablesTimeline,
        incoming,
        preferredPlatform: campaignPlatform,
        feeUsd:
          flatFee != null
            ? flatFee
            : cur.flat_fee != null
              ? Number(cur.flat_fee)
              : null,
        publishedAt,
        source: "influencer_email",
        emailEventId: emailEvent.id || null,
        savedAt: savedAtIso,
      });
      const mergedVideos = upserted.publishedVideos;
      const legacyFields = upserted.legacy;
      mergedLastEvent.publishedVideos = mergedVideos;
      videoLink = legacyFields.videoLink;
      mergedLastEvent.videoLink = legacyFields.videoLink;
      if (legacyFields.promoCode) {
        mergedLastEvent.promoCode = legacyFields.promoCode;
      }
      if (legacyFields.views != null) mergedLastEvent.views = legacyFields.views;
      if (legacyFields.likes != null) mergedLastEvent.likes = legacyFields.likes;
      if (legacyFields.comments != null) {
        mergedLastEvent.comments = legacyFields.comments;
      }
      if (legacyFields.cpm != null) mergedLastEvent.cpm = legacyFields.cpm;

      deliverablesTimeline = upserted.deliverablesTimeline;
      if (upserted.appended.length) {
        console.log(
          `[ProcessCampaignAgentEvents] publishedVideos 更新 ${campaignId}/${influencerId}: 新增 ${upserted.appended.length} 条，共 ${mergedVideos.length} 条平台链接。`
        );
      }
    }
  }

  if (deliverablesTimeline.length) {
    mergedLastEvent.deliverablesTimeline = deliverablesTimeline;
  }

  // 离开待报价阶段后，「报价阶段追问次数」不再需要，归零。
  if (effectiveStage !== "pending_quote") {
    mergedLastEvent.quoteFollowUpCount = 0;
  }

  mergedLastEvent = {
    ...mergedLastEvent,
    campaignAgentDecision: {
      updatedAt: new Date().toISOString(),
      campaignId,
      influencerId,
      sourceEventId: eventRow.id,
      sourceEventType: eventRow.event_type,
      emailEvent: emailEvent || {},
      note: payload.note || "",
      requestedStage,
      effectiveStage,
      draftLinkOnly: draftLinkOnly || false,
      skippedStageReason: draftLinkOnly ? null : skippedStageReason || null,
      // 价格未确认被拦在「待报价」：UI 据此提示广告主，而不是把空价格卡片推进待审核
      quoteAdmissionBlocked:
        requestedStage === "quote_submitted" && !agreedTerms.isQuoteReady,
      flatFeeUSD: flatFee,
      commissionPercent: agreedTerms.commissionPercent ?? null,
      quoteOptions: mergedQuoteOptions.length ? mergedQuoteOptions : null,
      selectedQuoteOptionId: selectedQuoteOptionId || null,
      videoLink,
      publishedVideos: mergedLastEvent.publishedVideos || null,
      draftLink,
      shippingInfo: shippingInfo || null,
    },
  };

  // 红人侧沟通条目累计计数：未读提示用它做纯 SQL 判定（含寄样 / 不含寄样各一份）。
  const entryDelta = influencerEntryDelta(
    { quoteNegotiation: cur.quote_negotiation, lastEvent: cur.last_event },
    { quoteNegotiation: negotiation, lastEvent: mergedLastEvent }
  );

  // Write the same execution row used to calculate the stage and quotation.
  const writeResult = await writeExecutionRow(
    `
    UPDATE tiktok_campaign_execution
    SET stage = ?,
        flat_fee = COALESCE(?, flat_fee),
        commission_percent = COALESCE(?, commission_percent),
        currency = ?,
        quote_negotiation = ?,
        quote_origin = ?,
        video_link = COALESCE(?, video_link),
        shipping_info = COALESCE(?, shipping_info),
        infl_event_seq = COALESCE(infl_event_seq, 0) + ?,
        infl_card_seq = COALESCE(infl_card_seq, 0) + ?,
        last_event = ?
    WHERE id = ? AND campaign_id = ?
      AND stage = ? AND flat_fee <=> ? AND commission_percent <=> ?
      AND currency <=> ? AND quote_origin <=> ?
      AND last_event <=> CAST(? AS JSON)
      AND quote_negotiation <=> CAST(? AS JSON)
      AND shipping_info <=> CAST(? AS JSON)
  `,
    [
      effectiveStage,
      flatFee,
      commissionPercent,
      nextCurrency,
      JSON.stringify(negotiation),
      nextQuoteOrigin,
      videoLink,
      shippingInfo ? JSON.stringify(shippingInfo) : null,
      entryDelta.eventDelta,
      entryDelta.cardDelta,
      JSON.stringify(mergedLastEvent),
      cur.id,
      campaignId,
      cur.stage,
      cur.flat_fee,
      cur.commission_percent,
      cur.currency,
      cur.quote_origin,
      expected.lastEvent,
      expected.quoteNegotiation,
      expected.shippingInfo,
    ]
  );
  if (writeResult.affectedRows !== 1) {
    const error = new Error(`执行行已变更：${campaignId} / execution_id=${cur.id}`);
    error.code = "EXECUTION_CHANGED";
    throw error;
  }
}

/**
 * 处理 creator_replied_special_request：红人回复特殊请求。
 * - 更新 tiktok_campaign_execution.last_event 记录结论（不自动改 flat_fee / stage）
 * - resolved / pending_brand 均追加 Bin 消息到广告主 session
 */
async function applyCreatorRepliedSpecialRequest(eventRow, payload) {
  const campaignId = payload.campaignId || eventRow.campaign_id;
  const influencerId = payload.influencerId || eventRow.influencer_id;
  const specialRequestId = payload.specialRequestId || null;
  const specialRequestStatus = payload.specialRequestStatus || "pending_brand";
  const creatorMessage = payload.creatorMessage || "";
  const note = payload.note || "";

  if (!campaignId || !influencerId) {
    throw new Error(
      "creator_replied_special_request 缺少 campaignId 或 influencerId"
    );
  }

  // Email orders publish sanitized feedback through the order outbox only.
  // A prepayment negotiation cannot issue a creator contract amendment.
  const [orderCampaign] = await queryTikTok(
    "SELECT campaign_info FROM tiktok_campaign WHERE id=? LIMIT 1", [campaignId]
  );
  if (orderCampaign?.campaign_info?.emailOrder) {
    const [paid] = await queryTikTok(
      `SELECT id FROM tiktok_campaign_execution WHERE campaign_id=? AND ${SQL_EXECUTION_CREATOR_MATCH}
       AND JSON_EXTRACT(last_event,'$.quoteApprovedAt') IS NOT NULL LIMIT 1`,
      [campaignId, ...paramsExecutionCreatorMatch(influencerId)]
    );
    if (!paid) return;
  }

  const summary = {
    type: "special_request_resolved",
    specialRequestId,
    specialRequestStatus,
    creatorMessage,
    note,
    resolvedAt: new Date().toISOString(),
    sourceEventId: eventRow.id,
  };

  await queryTikTok(
    `
    UPDATE tiktok_campaign_execution
    SET last_event = JSON_MERGE_PRESERVE(
          COALESCE(last_event, JSON_OBJECT()),
          JSON_OBJECT(
            'specialRequestResolved',
            ?
          )
        )
    WHERE campaign_id = ? AND ${SQL_EXECUTION_CREATOR_MATCH}
  `,
    [JSON.stringify(summary), campaignId, ...paramsExecutionCreatorMatch(influencerId)]
  );

  // 条款类特殊请求闭合（双方就条款文字达成一致）→ 写入合同约定并自动生成/发送新版合同
  const contractUpdate =
    payload.contractUpdate && typeof payload.contractUpdate === "object"
      ? { ...payload.contractUpdate }
      : null;
  if (contractUpdate && specialRequestStatus === "resolved") {
    try {
      const { applyContractUpdate } = await import("../lib/contract/apply-contract-update.js");
      const applied = await applyContractUpdate({
        campaignId,
        influencerHandle: payload.tiktokUsername || influencerId,
        platformInfluencerId: influencerId,
        contractUpdate: {
          ...contractUpdate,
          sourceSpecialRequestId:
            contractUpdate.sourceSpecialRequestId || specialRequestId || null,
        },
      });
      console.log(
        "[ProcessCampaignAgentEvents] contractUpdate applied:",
        JSON.stringify(applied)
      );
    } catch (err) {
      console.error(
        "[ProcessCampaignAgentEvents] 应用 contractUpdate 失败（不影响特殊请求状态）:",
        err?.message || err
      );
    }
  }

  // 同步广告主聊天：红人同意或需品牌决策时均通知（不自动改 flat_fee）
  if (specialRequestStatus === "resolved" || specialRequestStatus === "pending_brand") {
    try {
      const rows = await queryTikTok(
        "SELECT session_id FROM tiktok_campaign WHERE id = ? LIMIT 1",
        [campaignId]
      );
      const sessionId = rows?.[0]?.session_id || null;
      if (sessionId) {
        let tiktokUsername =
          typeof payload.tiktokUsername === "string"
            ? payload.tiktokUsername.trim().replace(/^@/, "")
            : "";
        if (!tiktokUsername || isPlatformCreatorId(tiktokUsername)) {
          tiktokUsername =
            (await resolveTiktokUsernameForExecution(campaignId, influencerId)) ||
            (await resolveTiktokUsernameForExecution(campaignId, tiktokUsername)) ||
            "";
        }
        const handleHint = tiktokUsername
          ? formatExecInfluencerMention(tiktokUsername)
          : null;
        const sourceEmailEventId =
          payload.sourceEventId != null ? Number(payload.sourceEventId) : null;
        const [inboundAttachments, session] = await Promise.all([
          sourceEmailEventId && Number.isSafeInteger(sourceEmailEventId)
            ? listInboundAttachmentsByEmailEventId(sourceEmailEventId) : [],
          getCampaignSessionById(sessionId).catch(() => null),
        ]);
        const attachmentMarkers =
          buildInboundAttachmentMarkers(inboundAttachments);
        const content = await generateSpecialRequestReply({
          creator: handleHint,
          samples: conversationSamples(session?.messages),
          creatorMessage,
          note,
          status: specialRequestStatus,
          clarificationType: payload.clarificationType,
        }) + attachmentMarkers;
        const result = await appendBinMessageToSession(sessionId, content);
        if (!result.success) {
          console.warn(
            "[ProcessCampaignAgentEvents] 追加 Bin 消息到 session 失败:",
            result.message
          );
        }
      }
    } catch (err) {
      console.error(
        "[ProcessCampaignAgentEvents] 通知品牌方（追加 session 消息）失败:",
        err?.message || err
      );
    }
  }
}

async function logCampaignUpdateTimelineEvent({
  influencerId,
  campaignId,
  advertiserAgentEventId,
  advertiserEventType,
  sourceInboundMessageId,
  status,
  errorMessage,
  payloadSummary,
}) {
  if (!influencerId) return;
  const traceId = sourceInboundMessageId
    ? buildTraceIdFromInboundMessageId(sourceInboundMessageId)
    : `trace:adv_event:${advertiserAgentEventId}`;

  await logConversationMessage({
    influencerId,
    campaignId: campaignId || null,
    direction: "bin",
    channel: "email",
    fromEmail: null,
    toEmail: null,
    subject: null,
    bodyText: `[campaign_update] ${advertiserEventType} ${status}${
      errorMessage ? `: ${errorMessage}` : ""
    }`,
    messageId: buildCampaignUpdateMessageId(advertiserAgentEventId),
    sourceType: "advertiser_agent_event",
    sourceEventTable: "tiktok_advertiser_agent_event",
    sourceEventId: advertiserAgentEventId,
    sentAt: new Date(),
    eventType: "campaign_update",
    eventTime: new Date(),
    actorType: "system",
    traceId,
    payload: {
      kind: "campaign_update",
      status,
      error: errorMessage ? { message: errorMessage } : null,
      advertiserAgentEvent: {
        id: advertiserAgentEventId,
        eventType: advertiserEventType,
      },
      campaignId: campaignId || null,
      influencerId,
      sourceInboundMessageId: sourceInboundMessageId || null,
      summary: payloadSummary || null,
    },
  });
}

async function processCampaignAgentEvent(eventRow) {
  const claim = await queryTikTok(
    "UPDATE tiktok_advertiser_agent_event SET status = 'processing', error_message = NULL WHERE id = ? AND status = 'pending'",
    [eventRow.id]
  );
  if (!claim.affectedRows) return;

  const payload = parseJsonOrObject(eventRow.payload) || {};
  const type = eventRow.event_type || payload.type || "generic";

  // 当前版本只处理 InfluencerAgent 发来的「execution_update_suggested」类事件
  if (type === "execution_update_suggested") {
    try {
      await applyExecutionUpdateWithRetry(eventRow, payload);
      await markCampaignAgentEventStatus(eventRow.id, "succeeded", null);
      await logCampaignUpdateTimelineEvent({
        influencerId: payload.influencerId || eventRow.influencer_id,
        campaignId: payload.campaignId || eventRow.campaign_id,
        advertiserAgentEventId: eventRow.id,
        advertiserEventType: type,
        sourceInboundMessageId: payload?.emailEvent?.messageId || payload?.sourceMessageId || null,
        status: "succeeded",
        errorMessage: null,
        payloadSummary: {
          requestedStage: payload.newStage || null,
          flatFeeUSD: payload.flatFeeUSD || null,
          videoLink: payload.videoLink || null,
        },
      });
    } catch (err) {
      const msg = err?.message || String(err);
      await markCampaignAgentEventStatus(eventRow.id, "failed", msg);
      await logCampaignUpdateTimelineEvent({
        influencerId: payload.influencerId || eventRow.influencer_id,
        campaignId: payload.campaignId || eventRow.campaign_id,
        advertiserAgentEventId: eventRow.id,
        advertiserEventType: type,
        sourceInboundMessageId: payload?.emailEvent?.messageId || payload?.sourceMessageId || null,
        status: "failed",
        errorMessage: msg,
        payloadSummary: null,
      });
    }
    return;
  }

  if (type === "creator_replied_special_request") {
    try {
      await applyCreatorRepliedSpecialRequest(eventRow, payload);
      await markCampaignAgentEventStatus(eventRow.id, "succeeded", null);
      await logCampaignUpdateTimelineEvent({
        influencerId: payload.influencerId || eventRow.influencer_id,
        campaignId: payload.campaignId || eventRow.campaign_id,
        advertiserAgentEventId: eventRow.id,
        advertiserEventType: type,
        sourceInboundMessageId: payload?.sourceMessageId || null,
        status: "succeeded",
        errorMessage: null,
        payloadSummary: {
          specialRequestId: payload.specialRequestId || null,
          specialRequestStatus: payload.specialRequestStatus || null,
        },
      });
    } catch (err) {
      const msg = err?.message || String(err);
      await markCampaignAgentEventStatus(eventRow.id, "failed", msg);
      await logCampaignUpdateTimelineEvent({
        influencerId: payload.influencerId || eventRow.influencer_id,
        campaignId: payload.campaignId || eventRow.campaign_id,
        advertiserAgentEventId: eventRow.id,
        advertiserEventType: type,
        sourceInboundMessageId: payload?.sourceMessageId || null,
        status: "failed",
        errorMessage: msg,
        payloadSummary: null,
      });
    }
    return;
  }

  // 其它类型暂时跳过，由后续扩展
  await markCampaignAgentEventStatus(
    eventRow.id,
    "skipped",
    `未识别的 event_type：${type}`
  );
}

async function requeueFailedQuoteEvent(id) {
  const result = await queryTikTok(
    `UPDATE tiktok_advertiser_agent_event AS failed
     JOIN tiktok_campaign_execution AS execution
       ON execution.campaign_id = failed.campaign_id
      AND execution.influencer_id = failed.influencer_id
     LEFT JOIN tiktok_advertiser_agent_event AS newer
       ON newer.campaign_id = failed.campaign_id
      AND newer.influencer_id = failed.influencer_id
      AND newer.id > failed.id
      AND newer.event_type = 'execution_update_suggested'
      AND newer.status IN ('pending', 'processing', 'succeeded')
     SET failed.status = 'pending', failed.error_message = NULL
     WHERE failed.id = ? AND failed.status = 'failed'
       AND failed.event_type = 'execution_update_suggested'
       AND (failed.error_message LIKE '%Lock wait timeout%' OR failed.error_message LIKE '执行行已变更：%')
       AND JSON_UNQUOTE(JSON_EXTRACT(failed.payload, '$.newStage')) = 'quote_submitted'
       AND execution.stage = 'pending_quote'
       AND newer.id IS NULL`,
    [id]
  );
  return result.affectedRows === 1;
}

async function main() {
  const retry = process.argv.find((arg) => arg.startsWith("--retry-quote-lock-event="));
  if (retry) {
    const id = retry.slice("--retry-quote-lock-event=".length);
    if (!/^[1-9]\d*$/.test(id) || !await requeueFailedQuoteEvent(id)) {
      throw new Error("该报价事件无法安全重新入队");
    }
    console.log(`[ProcessCampaignAgentEvents] 已重新入队报价事件 ${id}`);
    return;
  }
  const events = await fetchPendingCampaignAgentEvents(20);
  if (!events.length) {
    console.log("[ProcessCampaignAgentEvents] 当前没有 pending 事件。");
    return;
  }

  console.log(
    `[ProcessCampaignAgentEvents] 准备处理 ${events.length} 条 pending 事件。`
  );

  for (const ev of events) {
    try {
      await processCampaignAgentEvent(ev);
    } catch (err) {
      console.error(
        "[ProcessCampaignAgentEvents] 处理事件时出现未捕获错误:",
        err
      );
      await markCampaignAgentEventStatus(
        ev.id,
        "failed",
        `未捕获错误: ${err?.message || String(err)}`
      );
    }
  }
}

main()
  .then(() => {
    console.log("[ProcessCampaignAgentEvents] 本次处理完成。");
    process.exit(0);
  })
  .catch((err) => {
    console.error("[ProcessCampaignAgentEvents] 运行出错:", err);
    process.exit(1);
  });
