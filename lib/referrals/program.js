import { PLATFORM_FEE_RATE } from "../billing/platform-fee.js";
import addressparser from "nodemailer/lib/addressparser/index.js";
import { REPLY_HANDOFF_MAILBOX as bin } from "../email/influencer-thread-mail.js";

export const enabled = () => process.env.BIN_REFERRALS_ENABLED === "1";
export const offersEnabled = () => enabled() && PLATFORM_FEE_RATE > 0.05;
export const cleanId = (value) =>
  String(value || "")
    .trim()
    .replace(/^<|>$/g, "");
export function address(value) {
  const s = String(value || "")
    .trim()
    .toLowerCase();
  return s.length <= 254 && /^[a-z0-9_+.'%-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(s)
    ? s
    : "";
}

export function recipients(raw) {
  const lines = String(raw || "")
    .split(/\r?\n\r?\n/)[0]
    .replace(/\r?\n[ \t]+/g, " ")
    .split(/\r?\n/);
  const get = (name) =>
    lines
      .filter((x) => x.toLowerCase().startsWith(name + ":"))
      .flatMap((x) => addressparser(x.slice(name.length + 1)))
      .map((x) => address(x.address))
      .filter(Boolean);
  return { to: get("to"), cc: get("cc") };
}

export function introductionTarget(raw) {
  const { to, cc } = recipients(raw);
  const all = [...new Set([...to, ...cc])];
  return all.length === 2 && all.includes(bin)
    ? all.find((x) => x !== bin && !x.endsWith("@binfluencer.xyz"))
    : null;
}

export const confirm = (text) =>
  /^(?:confirm publish|确认发布)[.!。！]?$/i.test(text.trim());
export function offer(chinese) {
  return chinese
    ? "遇到预算、产品或档期不合适的邀约，或者品牌还需要其他红人时，你愿意把品牌介绍给我吗？首次有效推荐后的12个月内，你可获得该品牌通过我们与其他红人完成的合资格合作费用的5%。你自己的报价和合作仍由你决定。"
    : "Even if you pass on an offer because of the budget, product or timing, you can introduce the brand to me. This also works if a partner needs more creators. For 12 months from your first eligible introduction, you earn 5% of qualifying fees for completed deals we arrange with other creators. Your own deals and rates stay yours. Interested?";
}
export function instructions(chinese, alias) {
  return chinese
    ? "请先问品牌是否还需要其他红人。如果需要，回复并抄送 " +
        bin +
        " 或新建三方邮件，不必转发首封邀约。请去掉私人报价、合同和付款信息。可复制以下介绍：\n\n“我抄送了 Bin，他可以帮你寻找其他合适的红人。如果你通过 Bin 与其他红人合作，我可能获得推荐奖励。”\n\n首次有效引荐的新广告主在12个月内通过我们与其他红人完成并结清的合作费用，你可获得5%。不含你本人的合作、退款、税费、物流、样品和广告费。已有客户及重复推荐不重复计奖。" +
        (alias
          ? "你也可以把专属商务邮箱 " + alias + " 放在主页，适用相同规则。"
          : "")
    : "Ask whether the brand needs other creators. If so, reply and CC " +
        bin +
        " or start a fresh introduction. No original invitation is required. Remove private rates, contracts and payment details. You can copy this:\n\n“I’ve copied Bin to help find additional creators. I may earn a referral fee if you book other creators through Bin.”\n\nYou earn 5% of settled creator fees for eligible deals with other creators completed through us within 12 months of the first valid introduction of a new advertiser. Existing clients, duplicates, your own work, refunds, taxes, shipping, samples and ad spend are excluded." +
        (alias
          ? " You can also list " +
            alias +
            " as your business contact. The same terms apply."
          : "");
}
