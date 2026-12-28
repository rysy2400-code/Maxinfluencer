import { confirmationFor, matchesConfirmation, quoteBudget, selectedBudget, manualReview } from "../../../../../lib/execution/manual-quote.js";
import { NextResponse } from "next/server";
import {
  getCampaignCoreById,
  getExecutionRow,
  updateExecutionStage,
} from "../../../../../lib/db/campaign-dao.js";
import { enqueueAdvertiserExecutionFollowup } from "../../../../../lib/execution/enqueue-advertiser-followup.js";
import { getAuthenticatedAdvertiserUser } from "../../../../../lib/auth/advertiser-auth-http.js";
import { assertUserCanAccessCampaign } from "../../../../../lib/auth/campaign-access.js";
import { executeApproveQuote } from "../../../../../lib/execution/approve-quote.js";
import { precheckQuoteApproveCharge } from "../../../../../lib/billing/approve-quote-charge.js";
import {
  mergePublishedVideos,
  buildLegacyPublishedFields,
} from "../../../../../lib/execution/published-videos.js";
import { loadExecutionStageCounts } from "../../../../../lib/db/execution-counts-cache.js";
import { resolveQuoteOptionsFromRow } from "../../../../../lib/execution/quote-options.js";

/**
 * 卡片操作成功后不再让前端整列重取，这里把权威的各 Tab 计数一并返回，
 * 前端据此刷新 Tab 数字（失败不影响主流程，前端有本地乐观计数兜底）。
 * 只算 stage 计数、不扫候选表 JSON：后者在候选量大时可能要几十秒。
 */
async function loadCountsForResponse(campaignId) {
  try {
    const counts = await loadExecutionStageCounts(campaignId);
    return { totalByStage: counts?.totalByStage || null };
  } catch (error) {
    console.warn(
      "[Campaign Execution API] 读取执行计数失败（不影响主流程）:",
      error?.message || error
    );
    return { totalByStage: null };
  }
}

/**
 * 归一化广告主 Portal 传入的已发布视频：支持 publishedLinks/videos 数组，
 * 并兼容旧的单值 videoLink + promoCode。
 */
function normalizePortalPublishedLinks(payload = {}, fallback = {}) {
  const out = [];
  const list = Array.isArray(payload.publishedLinks)
    ? payload.publishedLinks
    : Array.isArray(payload.videos)
      ? payload.videos
      : [];
  for (const item of list) {
    const url =
      typeof item === "string"
        ? item
        : item?.url || item?.videoLink || item?.link || "";
    if (!url) continue;
    const hasMetrics =
      item && typeof item === "object" &&
      (item.views != null || item.likes != null || item.comments != null);
    out.push({
      platform: item && typeof item === "object" ? item.platform : null,
      url,
      promoCode:
        item && typeof item === "object" ? item.promoCode || null : null,
      publishedAt: fallback.publishedAt || null,
      source: fallback.source || "advertiser_portal",
      metrics: hasMetrics
        ? {
            views: item.views ?? null,
            likes: item.likes ?? null,
            comments: item.comments ?? null,
            source: "advertiser_portal",
            updatedAt: fallback.publishedAt || null,
          }
        : null,
    });
  }
  if (fallback.videoLink) {
    out.push({
      url: fallback.videoLink,
      promoCode: fallback.promoCode || null,
      publishedAt: fallback.publishedAt || null,
      source: fallback.source || "advertiser_portal",
    });
  }
  return out;
}

/**
 * PATCH /api/campaigns/[id]/execution
 * 更新红人执行阶段（同意价格、寄样、通过草稿等）
 * Body: { influencerId, action, payload? }
 * action: selectQuoteOption | precheckApproveQuote | submitQuote | reopenQuote | approveQuote | rejectQuote | confirmShip | approveDraft | rejectDraft | publishVideo | updatePublished | updateShipping | updateDraft
 */
export async function PATCH(req, { params }) {
  try {
    const auth = await getAuthenticatedAdvertiserUser(req);
    if (!auth) {
      return NextResponse.json(
        { success: false, error: "请先登录" },
        { status: 401 }
      );
    }

    const { id: campaignId } = params;
    if (!campaignId) {
      return NextResponse.json(
        { success: false, error: "缺少 campaign ID" },
        { status: 400 }
      );
    }

    const access = await assertUserCanAccessCampaign(campaignId, auth);
    if (!access.ok) {
      return NextResponse.json(
        {
          success: false,
          error:
            access.status === 403
              ? "无权操作该 Campaign"
              : access.status === 404
                ? "Campaign 不存在"
                : "无权操作",
        },
        { status: access.status }
      );
    }

    const body = await req.json().catch(() => ({}));
    const { influencerId, action, payload = {} } = body;
    if (!influencerId || !action) {
      return NextResponse.json(
        { success: false, error: "缺少 influencerId 或 action" },
        { status: 400 }
      );
    }

    let stage = null;
    let lastEvent = null;
    let quoteAppend = null;
    let expectedQuoteRow = null;

    switch (action) {
      case "precheckApproveQuote": {
        const precheck = await precheckQuoteApproveCharge({
          portalPreview: true,
          campaignId,
          influencerId,
          advertiserId: auth.advertiserId,
          quoteOptionId: payload.quoteOptionId || null,
        });
        if (!precheck.success) {
          return NextResponse.json(
            {
              success: false,
              error: precheck.message,
              code: precheck.code || null,
              chargeAmount: precheck.chargeAmount ?? null,
              currentBalance: precheck.currentBalance ?? null,
            },
            { status: 400 }
          );
        }
        return NextResponse.json({
          success: true,
          chargeAmount: precheck.chargeAmount,
          currentBalance: precheck.currentBalance,
          balanceAfter: precheck.balanceAfter,
          budgetConfirmation: precheck.budgetConfirmation,
          influencerAmount: precheck.influencerAmount,
          platformFeeAmount: precheck.platformFeeAmount,
        });
      }
      case "selectQuoteOption": {
        const existing = await getExecutionRow(campaignId, influencerId);
        if (!existing) {
          return NextResponse.json(
            { success: false, error: "红人执行记录不存在" },
            { status: 404 }
          );
        }
        if (existing.stage !== "quote_submitted") {
          return NextResponse.json(
            { success: false, error: "当前阶段不可选择报价方案" },
            { status: 409 }
          );
        }
        const optionId = String(payload.quoteOptionId || "").trim();
        const option = resolveQuoteOptionsFromRow(existing).find(
          (item) => item.optionId === optionId
        );
        if (!option) {
          return NextResponse.json(
            { success: false, error: "所选报价方案已失效或不存在，请刷新后重新选择" },
            { status: 409 }
          );
        }
        const selectedAt = new Date().toISOString();
        const campaign = await getCampaignCoreById(campaignId);
        if (!campaign) throw new Error("Campaign 不存在");
        const budgetReview = selectedBudget(campaign, existing, option);
        const saved = await updateExecutionStage(campaignId, influencerId, {
          expectedQuoteRow: existing,
          lastEvent: {
            budgetReview,
            selectedQuoteOptionId: option.optionId,
            selectedQuoteOptionAt: selectedAt,
            selectedQuoteOptionBy: auth.advertiserUserId || null,
          },
        });
        if (!saved) return NextResponse.json({ success: false, error: "报价已更新，请刷新后重选" }, { status: 409 });
        const counts = await loadCountsForResponse(campaignId);
        return NextResponse.json({
          success: true,
          budgetReview,
          totalByStage: counts.totalByStage,
          selectedQuoteOptionId: option.optionId,
          selectedQuoteOption: option,
          selectedQuoteOptionAt: selectedAt,
          message: "报价方案已选择",
        });
      }
      case "submitQuote": {
        const existing = await getExecutionRow(campaignId, influencerId);
        if (!existing) {
          return NextResponse.json(
            { success: false, error: "红人执行记录不存在" },
            { status: 404 }
          );
        }
        if (existing.stage !== "quote_submitted") {
          return NextResponse.json({ success: false, error: "当前阶段不可还价" }, { status: 409 });
        }
        expectedQuoteRow = existing;
        const negotiation = Array.isArray(existing.quote_negotiation)
          ? existing.quote_negotiation
          : (() => {
              try {
                const parsed = JSON.parse(existing.quote_negotiation || "[]");
                return Array.isArray(parsed) ? parsed : [];
              } catch {
                return [];
              }
            })();
        const latestQuote = negotiation[negotiation.length - 1];
        const isRepeat = latestQuote?.role === "advertiser" && latestQuote?.type === "counter";
        if ((isRepeat || payload.expectedQuoteCount != null) &&
            payload.expectedQuoteCount !== negotiation.length) {
          return NextResponse.json(
            { success: false, error: "报价记录已更新，请刷新后重新确认还价" },
            { status: 409 }
          );
        }
        const amount = Number(payload.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          return NextResponse.json(
            { success: false, error: "submitQuote 需要有效正数 amount" },
            { status: 400 }
          );
        }
        const campaign = await getCampaignCoreById(campaignId);
        if (!campaign) throw new Error("Campaign 不存在");
        const currency = String(payload.currency || "USD").trim().toUpperCase();
        const options = resolveQuoteOptionsFromRow(existing);
        const selectedId = existing.lastEvent?.selectedQuoteOptionId;
        const option = options.find(o => o.optionId === selectedId) || (options.length === 1 ? options[0] : null);
        if (options.length > 1 && (!option || option.optionId !== payload.quoteOptionId)) {
          return NextResponse.json({ success: false, error: "请先选择本次还价对应的方案" }, { status: 409 });
        }
        const budget = quoteBudget(campaign, existing, amount);
        const required = confirmationFor(existing, budget, amount, option?.optionId, currency);
        if (required && !matchesConfirmation(required, payload.budgetConfirmation)) {
          return NextResponse.json({ success: false, code: "confirm_counter_budget",
            budgetConfirmation: required, error: "请确认本次还价金额及预算" }, { status: 409 });
        }
        const at = new Date().toISOString();
        const budgetReview = manualReview(campaign, existing, amount, currency, option, at);
        lastEvent = { advertiserCounterQuoteAt: at, ...(budgetReview ? { budgetReview } : {}) };
        const reason =
          typeof payload.reason === "string" ? payload.reason.trim().slice(0, 2000) : "";
        quoteAppend = {
          role: "advertiser",
          amount,
          currency, at, deliverables: option?.deliverables,
          reason: reason || null,
          type: "counter",
          expectedQuoteCount: negotiation.length,
          source: "advertiser_portal",
          updateFlatFee: false,
        };
        payload.currency = currency;
        break;
      }
      case "reopenQuote": {
        const existing = await getExecutionRow(campaignId, influencerId);
        if (!existing || existing.stage !== "quote_rejected") {
          return NextResponse.json(
            { success: false, error: "仅 quote_rejected 状态可撤销拒绝" },
            { status: 400 }
          );
        }
        const reopenReason = String(payload.reopenReason || "").trim();
        if (!reopenReason) {
          return NextResponse.json(
            { success: false, error: "请填写撤销原因 reopenReason" },
            { status: 400 }
          );
        }
        stage = "quote_submitted";
        lastEvent = {
          quoteReopenedAt: new Date().toISOString(),
          reopenReason: reopenReason.slice(0, 2000),
          reopenedBy: payload.reopenedBy || "advertiser",
        };
        quoteAppend = {
          role: "advertiser",
          amount: null,
          currency: existing.currency || "USD",
          reason: reopenReason.slice(0, 2000),
          type: "reopen",
          source: "advertiser_portal",
        };
        break;
      }
      case "updateShipping":
        lastEvent = { shippingAddress: payload.shippingAddress || payload };
        break;
      case "updateDraft":
        lastEvent = { draftLink: payload.draftLink || payload };
        break;
      case "approveQuote": {
        const chargeResult = await executeApproveQuote({
          budgetConfirmation: payload.budgetConfirmation,
          campaignId,
          influencerId,
          advertiserId: auth.advertiserId,
          advertiserUserId: auth.advertiserUserId,
          payload,
        });
        if (!chargeResult.success) {
          return NextResponse.json(
            {
              success: false,
              error: chargeResult.message,
              code: chargeResult.code || null,
            },
            { status: 400 }
          );
        }
        const approveCounts = await loadCountsForResponse(campaignId);
        return NextResponse.json({
          success: true,
          stage: chargeResult.stage,
          chargedAmount: chargeResult.chargedAmount,
          balanceAfter: chargeResult.balanceAfter,
          totalByStage: approveCounts.totalByStage,
          message: chargeResult.alreadyProcessed ? "已同意报价" : "更新成功",
        });
      }
      case "rejectQuote": {
        const rejectReason = String(payload.rejectReason || "").trim();
        if (!rejectReason) {
          return NextResponse.json(
            { success: false, error: "请填写拒绝原因 rejectReason" },
            { status: 400 }
          );
        }
        const row = await getExecutionRow(campaignId, influencerId);
        stage = "quote_rejected";
        lastEvent = {
          quoteRejectedAt: new Date().toISOString(),
          rejectReason: rejectReason.slice(0, 2000),
        };
        quoteAppend = {
          role: "advertiser",
          amount: null,
          currency: row?.currency || "USD",
          reason: rejectReason.slice(0, 2000),
          type: "quote_rejected",
          source: "advertiser_portal",
        };
        break;
      }
      case "confirmShip":
        stage = "pending_script";
        lastEvent = {
          shippingAddress: payload.shippingAddress || payload,
          sampleSentAt: new Date().toISOString(),
        };
        break;
      case "approveDraft": {
        const existing = await getExecutionRow(campaignId, influencerId);
        const prevLastEvent = existing?.lastEvent || {};
        const prevTimeline = Array.isArray(prevLastEvent.deliverablesTimeline)
          ? prevLastEvent.deliverablesTimeline
          : [];
        const lastSubmitted = [...prevTimeline]
          .reverse()
          .find((e) => e?.role === "influencer" && e?.type === "submitted");
        const hasScriptApproved = Boolean(
          prevLastEvent.scriptApprovedAt ||
            prevTimeline.some(
              (e) => e?.kind === "script" && e?.type === "approved"
            )
        );
        const hasDraftApproved = Boolean(
          prevLastEvent.draftApprovedAt ||
            prevTimeline.some(
              (e) => e?.kind === "video_draft" && e?.type === "approved"
            )
        );
        const kind =
          payload.kind === "script" || payload.kind === "video_draft"
            ? payload.kind
            : lastSubmitted?.kind === "script"
            ? "script"
            : hasScriptApproved
            ? "video_draft"
            : lastSubmitted?.kind || "video_draft";
        // 幂等保护：同一种交付物已通过时直接返回，避免重复点击产生重复时间线/跟进事件
        if (
          (kind === "script" && hasScriptApproved) ||
          (kind === "video_draft" && hasDraftApproved)
        ) {
          return NextResponse.json({
            success: true,
            stage: kind === "script" ? "pending_video" : "published",
            message: "已通过，无需重复操作",
          });
        }
        const now = new Date().toISOString();
        const draftLink =
          payload.draftLink || prevLastEvent.draftLink || null;
        const approvedEntry = {
          kind,
          role: "advertiser",
          type: "approved",
          link: draftLink,
          at: now,
          source: "advertiser_portal",
        };
        if (kind === "script") {
          // 脚本通过：进入 pending_video（等待红人提交视频草稿）
          stage = "pending_video";
          lastEvent = {
            scriptApprovedAt: now,
            scriptApprovedLink: draftLink,
            draftLink,
            deliverablesTimeline: [...prevTimeline, approvedEntry],
          };
        } else {
          stage = "published";
          lastEvent = {
            draftApprovedAt: now,
            draftLink,
            deliverablesTimeline: [...prevTimeline, approvedEntry],
          };
        }
        break;
      }
      case "rejectDraft": {
        const feedback = String(
          payload.feedback || payload.draftFeedback || ""
        ).trim();
        if (!feedback) {
          return NextResponse.json(
            { success: false, error: "请填写修改建议 feedback" },
            { status: 400 }
          );
        }
        const existing = await getExecutionRow(campaignId, influencerId);
        const prevHistory = existing?.lastEvent?.revisionHistory || [];
        const prevTimeline = Array.isArray(
          existing?.lastEvent?.deliverablesTimeline
        )
          ? existing.lastEvent.deliverablesTimeline
          : [];
        const draftLink = payload.draftLink || existing?.lastEvent?.draftLink;
        const lastSubmitted = [...prevTimeline]
          .reverse()
          .find((e) => e?.role === "influencer" && e?.type === "submitted");
        const kind =
          payload.kind === "script"
            ? "script"
            : payload.kind === "video_draft"
            ? "video_draft"
            : lastSubmitted?.kind || "video_draft";
        stage = kind === "script" ? "script_review" : "video_review";
        const now = new Date().toISOString();
        lastEvent = {
          draftFeedback: feedback.slice(0, 2000),
          draftLink,
          draftRejectedAt: now,
          revisionHistory: [
            ...prevHistory,
            {
              draftLink,
              feedback: feedback.slice(0, 2000),
              rejectedAt: now,
            },
          ],
          deliverablesTimeline: [
            ...prevTimeline,
            {
              kind,
              role: "advertiser",
              type: "feedback",
              content: feedback.slice(0, 2000),
              link: draftLink || null,
              at: now,
              source: "advertiser_portal",
            },
          ],
        };
        break;
      }
      case "publishVideo":
        stage = "published";
        {
          const existing = await getExecutionRow(campaignId, influencerId);
          const prevVideos = Array.isArray(existing?.lastEvent?.publishedVideos)
            ? existing.lastEvent.publishedVideos
            : [];
          const incoming = normalizePortalPublishedLinks(payload, {
            videoLink: payload.videoLink,
            promoCode: payload.promoCode,
            publishedAt: new Date().toISOString(),
            source: "advertiser_portal",
          });
          const mergedVideos = mergePublishedVideos(prevVideos, incoming);
          const legacy = buildLegacyPublishedFields(mergedVideos, {
            feeUsd: Number(existing?.flat_fee) || null,
          });
          lastEvent = {
            publishedVideos: mergedVideos,
            videoLink: legacy.videoLink,
            promoCode: legacy.promoCode,
            views: payload.views ?? legacy.views,
            likes: payload.likes ?? legacy.likes,
            comments: payload.comments ?? legacy.comments,
            publishedAt: new Date().toISOString(),
          };
        }
        break;
      case "updatePublished": {
        const existing = await getExecutionRow(campaignId, influencerId);
        const prevVideos = Array.isArray(existing?.lastEvent?.publishedVideos)
          ? existing.lastEvent.publishedVideos
          : [];
        const incoming = normalizePortalPublishedLinks(payload, {
          videoLink: payload.videoLink,
          promoCode: payload.promoCode,
          publishedAt: new Date().toISOString(),
          source: "advertiser_portal",
        });
        const mergedVideos = incoming.length
          ? mergePublishedVideos(prevVideos, incoming)
          : prevVideos;
        const legacy = buildLegacyPublishedFields(mergedVideos, {
          feeUsd: Number(existing?.flat_fee) || null,
        });
        lastEvent = {
          ...(mergedVideos.length ? { publishedVideos: mergedVideos } : {}),
          ...(payload.videoLink != null && { videoLink: legacy.videoLink }),
          ...(payload.promoCode != null && { promoCode: legacy.promoCode }),
          ...(payload.views != null && { views: payload.views }),
          ...(payload.likes != null && { likes: payload.likes }),
          ...(payload.comments != null && { comments: payload.comments }),
        };
        break;
      }
      default:
        return NextResponse.json(
          { success: false, error: `未知 action: ${action}` },
          { status: 400 }
        );
    }

    const updateResult = await updateExecutionStage(campaignId, influencerId, {
      stage,
      lastEvent,
      quoteAppend,
      expectedQuoteRow,
    });

    if (action === "submitQuote" && !updateResult?.quoteEntry) {
      return NextResponse.json(
        { success: false, error: "报价记录已更新，请刷新后重新确认还价" },
        { status: 409 }
      );
    }

    // 与跟进队列写入并行取权威计数，避免给卡片操作增加额外等待
    const countsPromise = loadCountsForResponse(campaignId);

    try {
      const executionRow = await getExecutionRow(campaignId, influencerId);
      const silentSystemQuoteRejection =
        action === "rejectQuote" &&
        executionRow?.quote_origin === "commerce_profile_estimate";
      if (!silentSystemQuoteRejection) {
        const campaign = await getCampaignCoreById(campaignId);
        await enqueueAdvertiserExecutionFollowup({
          campaignId,
          influencerId,
          action,
          campaign,
          executionRow,
          payload,
        });
      }
    } catch (enqueueErr) {
      console.warn(
        "[Campaign Execution API] 写入 Influencer Agent 跟进队列失败（不影响 stage 更新）:",
        enqueueErr?.message || enqueueErr
      );
    }

    const counts = await countsPromise;
    return NextResponse.json({
      success: true,
      stage,
      budgetReview: lastEvent?.budgetReview,
      quoteEntry: updateResult?.quoteEntry || null,
      flatFeeUsd: updateResult?.flatFeeUsd ?? null,
      currency: updateResult?.currency || null,
      totalByStage: counts.totalByStage,
      message: "更新成功",
    });
  } catch (error) {
    console.error("[Campaign Execution API] 更新执行阶段失败:", error);
    return NextResponse.json(
      { success: false, error: error.message || "更新失败" },
      { status: 500 }
    );
  }
}
