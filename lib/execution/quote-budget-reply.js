import { classifyQuote } from "../campaign/quote-limit.js";

const questions = {
  platform: ["your social profile links", "社交账号链接"],
  rate: ["your minimum rates by format", "不同内容形式的最低报价"],
  preferredCategories: ["your preferred brand categories", "偏好的品牌品类"],
  excludedCategories: ["any categories you avoid", "不接受的品类"],
  turnaround: ["your usual production time", "常规制作周期"],
  bookingWindow: ["your upcoming availability", "近期档期"],

};

function budgetEmail(review, coverage, chinese, info) {
  const body = baseBudgetEmail(review, coverage, chinese);
  if (info?.refused || coverage?.residenceCountry == null) return body;
  const missing = [];
  if (!coverage.residenceCountry) missing.push(chinese ? "常住国家" : "where you’re currently based (country)");
  if (!info?.countries?.length) missing.push(chinese ? "主要受众国家分布" : "your audience’s top countries");
  if (!missing.length) return body;
  const question = chinese ? "方便的话，也请分享一下" + missing.join("和") + "。"
    : "If convenient, could you also share " + missing.join(" and ") + "?";
  return body.replace(/\n\n(?=(Best,\n)?Bin$)/, "\n\n" + question + "\n\n");
}

function baseBudgetEmail({ status, ceiling, exchangeCommission }, coverage, chinese) {
  if (status === "counter" && ceiling === 0) {
    return chinese
      ? `你好，感谢你的报价！我们可以免费赠送产品${exchangeCommission > 0 ? `，并提供 ${exchangeCommission}% 的销售佣金` : ""}。你愿意以产品置换的方式完成原定的内容吗？\n\nBin`
      : `Hi,\n\nThanks for sharing your rate! Would you be open to creating the same content in exchange for a complimentary product${exchangeCommission > 0 ? ` plus a ${exchangeCommission}% commission on sales` : ""}?\n\nBest,\nBin`;
  }
  if (status === "counter") return chinese
    ? `你好，感谢你的报价！品牌方本次合作可接受的最高固定费用是 $${ceiling} USD。你愿意按这个金额和原定交付要求合作吗？\n\nBin`
    : `Hi,\n\nThanks for sharing your rate! The brand’s maximum fee for this collaboration is USD $${ceiling}. Would that work for the same deliverables?\n\nBest,\nBin`;
  if (status === "accepted") return chinese
    ? "谢谢确认！我会把报价提交品牌审核，收到结果后联系你。请先不要开始制作。\n\nBin"
    : "Thanks for confirming! I’ll submit your rate for brand review and get back to you. Please hold off on production for now.\n\nBest,\nBin";
  const missing = Object.keys(questions).filter(key => coverage?.[key] === false)
    .map(key => questions[key][chinese ? 1 : 0]);
  return chinese
    ? "感谢你的回复！很遗憾，本次预算无法满足你的报价，暂时无法推进合作。我会继续为你推荐预算合适的机会。"
      + (missing.length ? `方便补充一下${missing.join("、")}吗？` : "") + "\n\nBin"
    : "Thanks for getting back to me. Unfortunately, the brand’s budget won’t cover your rate, so we can’t proceed this time. I’ll keep you in mind for opportunities that fit your rates."
      + (missing.length ? `\n\nTo help me find a good match, could you share ${missing.join(", ")}?` : "") + "\n\nBest,\nBin";
}

// Only use structured, campaign-specific quotes. Never infer acceptance from a
// number in the quoted email history, or negotiate an uncontacted estimate.
export function applyQuoteBudget(decision, executions, coverage, chinese = false) {
  let replacedReply = false;
  for (const ex of executions) {
    const id = ex.campaignId;
    const prior = ex.lastEvent?.budgetReview;
    const manual = prior?.status === "counter" && prior.manual === true;
    const estimate = !manual && ex.quoteOrigin === "commerce_profile_estimate" && ex.stage === "quote_submitted";
    if (!estimate && ((!ex.quoteLimit && !manual) || !["pending_quote", "quote_submitted"].includes(ex.stage))) continue;
    const matches = row => row?.campaignId === id || (!row?.campaignId && executions.length === 1);
    let update = decision.updates?.find(matches);
    const options = (decision.quoteOptions || []).filter(matches);
    if (estimate || prior?.status === "closed") {
      decision.updates = (decision.updates || []).filter(row => !matches(row));
      decision.quoteOptions = (decision.quoteOptions || []).filter(row => !matches(row));
      if (estimate) decision.outboundEmails = (decision.outboundEmails || []).filter(row => !matches(row));
      continue;
    }
    if (ex.lastEvent?.quoteApprovedAt) continue;
    if (!update && options.length === 1 && !decision.agentEvents?.some(matches)
        && (options[0].flatFeeUSD ?? options[0].amountUsd) != null) {
      update = { campaignId: id, newStage: "quote_submitted" };
      (decision.updates ??= []).push(update);
    }
    if (!update) continue;
    if (prior?.status === "counter" && !["accept", "decline", "counter"].includes(update.budgetResponse)
        && update.flatFeeUSD == null && !options.length) continue;
    const option = options.length > 1
      ? options.find(o => update.flatFeeUSD != null && Number(o.flatFeeUSD ?? o.amountUsd) === Number(update.flatFeeUSD))
      : options[0];
    // Never choose a cheaper format when the campaign deliverable is unresolved.
    if (options.length > 1 && !option && !["accept", "decline"].includes(update.budgetResponse)) continue;
    // flatFeeUSD and amountUsd are normalized even when currency records the source currency.
    const waiting = prior?.status === "counter";
    const accepted = waiting && update.budgetResponse === "accept";
    const refused = waiting && update.budgetResponse === "decline";
    const offered = prior?.offeredAmount ?? prior?.ceiling;
    const foreign = manual && prior.offeredCurrency !== "USD";
    // Do not interpret a foreign amount as USD on a short "yes".
    if (accepted && foreign && update.flatFeeUSD == null && option?.amountUsd == null && option?.flatFeeUSD == null) {
      update.note = "红人接受外币还价，待核对美元金额";
      update.budgetReview = { ...prior, status: "unverified", overBudget: true };
      continue;
    }
    const raw = accepted && !foreign ? offered
      : update.flatFeeUSD ?? option?.flatFeeUSD ?? option?.amountUsd;
    const fee = raw == null || raw === "" ? null : Number(raw);
    if (!refused && (!Number.isFinite(fee) || fee < 0 || (!accepted && update.newStage !== "quote_submitted"))) continue;
    const review = manual && !foreign
      ? { ceiling: offered, campaignCeiling: prior.ceiling, manual: true, status: "counter", overBudget: refused || fee > offered }
      : refused ? { ...prior } : classifyQuote(ex.quoteLimit, ex.influencerSnapshot, fee);
    if (manual && foreign && accepted && review) {
      review.ceiling = fee;
      review.status = "accepted";
    }
    if (accepted && foreign && review) review.overBudget = false;
    if (!review) continue;
    if (waiting && review.status !== "unverified") {
      review.status = refused || review.overBudget ? "closed" : "accepted";
      review.overBudget = review.status === "closed";
    }
    if (review.status === "counter" && prior?.status === "previous") review.status = "previous";
    if (review.status === "counter") review.deliverables = update.deliverables ?? option?.deliverables;
    if (review.status === "counter" && review.ceiling === 0) {
      review.exchangeCommission = Number(ex.campaignCommission ?? ex.campaignInfo?.commission ?? ex.commissionPercent ?? 0);
    }
    if (accepted && manual && prior.offeredCommission != null) update.commissionPercent = Number(prior.offeredCommission);
    if (accepted && offered === 0) {
      update.commissionPercent = prior.exchangeCommission;
    }
    update.type = "execution_update_suggested";
    update.budgetReview = review;
    update.newStage = "quote_submitted";
    update.flatFeeUSD = refused ? null : fee;
    if (!refused && options.length > 1 && !waiting) {
      // Keep every original package in history. Approval rechecks the selected fee.
      update.replaceBudgetOptions = true;
    } else if (!refused) {
      // Replace stale options so an accepted counter never reuses the original price.
      decision.quoteOptions = [...(decision.quoteOptions || []).filter(row => !matches(row)), {
        ...(!accepted && option), campaignId: id, flatFeeUSD: fee, amountUsd: fee, currency: accepted ? "USD" : option?.currency ?? update.currency ?? "USD",
        commissionPercent: update.commissionPercent ?? option?.commissionPercent ?? ex.commissionPercent ?? ex.campaignInfo?.commission,
        deliverables: (manual && accepted ? prior.deliverables : null) ?? update.deliverables ?? option?.deliverables ?? prior?.deliverables ?? ex.lastEvent?.quoteOptions?.[0]?.deliverables,
      }];
      update.replaceBudgetOptions = true;
    } else {
      decision.quoteOptions = (decision.quoteOptions || []).filter(row => !matches(row));
    }
    if (manual && accepted && prior.deliverables) update.deliverables = prior.deliverables;
    if (!["counter", "closed", "accepted"].includes(review.status)) continue;
    update.note = review.status === "counter" && review.ceiling === 0 ? "报价超预算，询问是否接受产品置换"
      : review.status === "accepted" && fee === 0 ? "红人接受产品置换，待品牌审核"
      : review.status === "counter" ? `报价超预算，询问能否接受 $${review.ceiling}`
      : review.status === "closed" ? "红人未接受预算上限，本次合作结束" : manual ? `红人确认合作报价 $${fee}，待品牌审核` : `红人接受预算内报价 $${fee}，待品牌审核`;
    decision.agentEvents = (decision.agentEvents || []).filter(row => !matches(row));
    decision.outboundEmails = (decision.outboundEmails || []).filter(row => !matches(row));
    if (!decision.profileDelta?.doNotContact) {
      decision.outboundEmails.push({ campaignId: id, body: budgetEmail(review, coverage, chinese, ex.influencerSnapshot?.audienceInfo) });
    }
    replacedReply = true;
  }
  if (replacedReply) decision.outboundEmails = decision.outboundEmails.filter(row => row.campaignId);
}

// Final write barrier for every producer, including option-only and legacy events.
// A classification alone is not evidence that a counter email was sent.
export function reviewIncomingQuote({ limit, snapshot, prior, reported, fee, options = [] }) {
  if (reported?.status === "closed" || prior?.status === "closed") return reported?.status === "closed" ? reported : prior;
  const amount = fee ?? (options.length ? Math.min(...options.map(o => o.amountUsd)) : null);
  if (amount == null || !Number.isFinite(amount)) return reported;
  if (prior?.manual && prior.status === "counter" && reported?.status === "accepted" &&
      (prior.offeredCurrency !== "USD" || amount <= prior.offeredAmount)) return reported;
  const check = classifyQuote(limit, snapshot, amount);
  if (!check) return reported;
  if (check.status === "unverified") return { ...check, overBudget: check.overBudget || !!prior?.overBudget };
  const state = reported ?? prior;
  if (check.overBudget) {
    if (state?.overBudget && state.ceiling === check.ceiling) return state;
    return { ...check, status: "over" };
  }
  if (fee == null && options.some(o => o.amountUsd > check.ceiling)) return prior;
  return { ...state, ...check, status: reported?.status === "accepted" || prior?.status === "counter" ? "accepted" : "within" };
}
