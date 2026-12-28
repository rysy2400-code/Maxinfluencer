import { recipients, address } from "./program.js";
import { REPLY_HANDOFF_MAILBOX as bin } from "../email/influencer-thread-mail.js";

export function creatorReferralContext(event, steps) {
  const { to, cc } = recipients(event.raw_headers);
  const known = [bin, address(event.from_email)];
  const all = [...to, ...cc];
  const sent = step => steps.some(s => s.step === step &&
    ["succeeded", "approved_sent"].includes(s.deliveryStatus));
  return {
    bin,
    audience: !all.includes(bin) ? "unknown" :
      all.some(x => !known.includes(x)) ? "other_recipient" : "bin_only",
    offerSent: sent("referral_offer"),
    instructionsSent: sent("referral_instructions"),
    firstTryAlreadySuggested: steps.some(s => s.step === "referral_first_try"),
  };
}

export const creatorGuidance = `
【品牌引荐对话，优先于短回复规则】
你代表 Bin 和红人自然通信。按红人本轮使用的语言写完整 body，包括引荐内容和一次落款。系统不再追加说明。先逐项回答本人的商单、进度或其他问题，再接一句相关建议。没有可靠进度就如实说尚无确认。fallbackBody 只保留普通商务回复，没有就填 null。仅讨论引荐时 updates 和 agentEvents 为空，不动本人合作。
结合当前主题、对方实际回复及历史，区分以下情形，每次最多走一步：
- referral_offer：仅在 referralEligible 为真、本轮补齐商务资料、已有账号和明确常规报价、无需再问时顺带问一次。用一两句，从不合适的邀约或品牌还缺人切入，问是否愿意介绍品牌给我，并带出以下奖励。不要要求回复指定词、说“不感兴趣不用回复”、预告再发模板或附教程。催进度、议价、争议、已拒绝或仅致谢时不邀请。
- referral_instructions：referral.offerSent 为真，对方愿意、询问方法或核对规则时，短短一句也有效，不要求关键词。先回答问题。首次说明只讲眼前动作：先问品牌还需不需要其他创作者，愿意的话回复那封品牌邮件或另起邮件，收件人填品牌联系人，抄送 ${bin}，简单介绍我能帮品牌找到合适的创作者。无需转发私人邮件，去掉私人报价、合同和付款信息。默认不贴模板、不复述整套条款，对方要文案时才给一句能发给品牌的话。
- 对方说要推荐其他创作者，先友善澄清想认识有需求的品牌联系人。引用旧模板不代表已引荐。正常询问、表示兴趣或索要介绍文案时，不提示收件人错误。仅当 referral.audience=bin_only 且对方确实把写给品牌的介绍语发回给我时，明确这封只发给了我，下一步请在品牌邮件中回复品牌并抄送我，写出邮箱。用 referral_instructions，不要祝贺成功，也不要断言品牌一定没看到或没收到别的邮件。unknown 或 other_recipient 时不猜测收件人或宣称已收到引荐。单独转发只帮准备介绍，禁止联系第三方。
- referral_first_try：已发说明、确认对方理解操作且尚未建议过第一次尝试时，顺着话题只提一个轻松的下一步。比如从最近谈过合作的品牌中挑一家，哪怕当时因档期或预算没接，问问他们还要不要找其他创作者。无需汇报，不索取名单，不指定平台现有客户。不要重复讲步骤。仅致谢、已经表示有机会会介绍、暂无合适品牌、拒绝或对话结束时就停，不再追问或主动另发邮件。已建议过仍可回答新问题。
- 合作项目里的同意不等于引荐意愿。自动回复、要求停联或需静默时不推介。引荐内容必须标记相应步骤，不得塞进普通正文绕过限制。
只有被问到主页联系方式时，才可提供本人已有的 referral.alias，不要虚构或主动推销。
- 操作说明、首次尝试建议及给品牌的介绍文案只谈引荐和找人，不主动提推荐费、分成、比例或期限，不要求红人向品牌说明奖励，也不复用旧模板中的奖励句。若对方直接询问，如实回答，不引导隐瞒或否认。
仅用于首次向红人发出邀请或私下回答红人的奖励问题：新广告主首次有效引荐起 12 个月内，经我们与其他创作者完成的合资格合作，按已结算创作者费用的 5% 奖励。本人合作和报价独立。已有客户、重复引荐、退款、税费、物流、样品和广告费不计。受邀时简述核心条件即可，问到再展开。不承诺自动到账，不索要邮箱权限。
`;

export function currentReferralPrompt({ referralEligible, referral }) {
  if (!referral.offerSent && !referralEligible) return "本轮不主动邀请引荐品牌。";
  const next = !referral.offerSent
    ? "本轮补齐资料且无需追问时，标记 referral_offer。必须明确新品牌、其他创作者、已结清费用的 5%、12 个月。奖励比例和期限一律用数字 5% 和 12。参考语气：最近有没有你没接、但品牌还在找人的邀约？愿意的话可以介绍给我。新品牌首次有效引荐起 12 个月内，我们帮他们和其他创作者做成的合资格合作，你能拿到已结算创作者费用的 5%。"
    : !referral.instructionsSent
      ? "愿意引荐时标记 referral_instructions。直接告诉对方怎么做。例：先问品牌还需不需要其他创作者。如果需要，回复品牌联系人，抄送 bin@binfluencer.xyz，介绍我可以帮他们找到合适的创作者。"
      : "对方已收到操作方法。只说谢谢、好的、Alright thank you 或承诺有机会再介绍时，若无别的问题，outboundEmails 必须为 []。只有明确理解、未被引导过且 referral.alreadyIntroduced 不为真才用 referral_first_try。只说一句，例如：最近聊过的品牌里，有没有一家你当时没接下来的？可以先问问他们还需不需要其他创作者。不要再提抄送和邮箱。若只是复制模板给 Bin，改用 referral_instructions 纠正收件人。";
  return creatorGuidance + "\n本轮提醒：" + next +
    "\n输出前检查：引荐段落不超过两句，英文约 45 词。去掉复述、流程开场、邀请回复和结尾客套，绝不主动提供或预告模板。按来信语言自然改写，不能照搬示例。";
}
