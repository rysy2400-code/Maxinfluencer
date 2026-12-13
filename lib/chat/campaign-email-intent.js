export const campaignEmailTopics = {
  adCode: /投流码|广告码|\b(?:ad[ -]*code|spark ads? code|partnership ads? code)\b/i,
  publishedLink: /发布链接|视频链接|上线链接|帖子链接|\b(?:published (?:video |post )?link|video link|reel link)\b/i,
  draftLink: /草稿链接|视频草稿|\b(?:draft link|video draft)\b/i,
  payment: /付款|支付方式|打款|pay ?pal|\b(?:payment|pay date|payout)\b/i,
  registrationEmail: /注册.{0,8}邮箱|邮箱.{0,8}注册|\b(?:registration e-?mail|registered e-?mail|e-?mail used to register)\b/i,
  registration: /注册|\b(?:registration|registered|sign.?up)\b/i,
  shipping: /寄样|样品|签收|物流|\b(?:sample|shipment|shipping|delivery status)\b/i,
  quote: /报价|费用|价格|预算|稿费|砍价|\b(?:quote|price|rate|fee|pricing|budget|cost|offer)\b/i,
  deliverables: /交付|条视频|几条|内容要求|\b(?:deliverables?|deliver|assets?|how many|content requirements?)\b/i,
  review: /审稿|审核|草稿|脚本|修改意见|\b(?:draft|script|review|revisions?|feedback)\b/i,
  publication: /发布|改期|哪天发|什么时候发|\b(?:publish(?:ing|ed)?|publication|posting|reschedule|go live|post date)\b/i,
};
const unsupported = /其他.{0,12}(?:campaign|合作|项目)|别的.{0,12}(?:合作|项目)|私人|个人邮箱|联系邮箱|收款邮箱|隐私|(?<!邮箱)地址|住址|手机号|收款账号|银行账号|身份证|整封|全量|完整线程|所有.{0,5}邮件|\b(?:address|phone|bank account|passport|other campaigns?|private|full thread|all emails)\b/i;

export function mentionedEmailCreators(text) {
  if (typeof text !== "string") return [];
  const matches = text.matchAll(/(?:^|[^\p{L}\p{N}_.+-])@([A-Za-z0-9_.-]+|[\p{L}\p{N}_.-]+)/gu);
  return [...new Set([...matches].map((match) => match[1].replace(/\.+$/, "").toLowerCase()).filter(Boolean))];
}

export function isCampaignEmailHistoryQuestion(text) {
  if (typeof text !== "string" || !mentionedEmailCreators(text).length) return false;
  const historical = /原话|沟通记录|邮件历史|邮件记录|(?:邮件|来信).{0,20}(?:有无|有没有|是否|发过|发来|查|确认)|(?:有|是否)改过.{0,8}(?:报价|发布时间|交付|脚本)|核对.{0,16}邮件|查.{0,8}历史邮件|(?:当时|之前|最初|最早|后来).{0,22}(?:怎么|如何|多少|哪天|谁|有没有|有.{0,5}改)|\b(?:email history|original wording|what did .{0,50}(?:say|quote|agree|confirm)|(?:initial|original) quote)\b/i;
  return historical.test(text) ||
    (isEmailExistenceQuestion(text) && (campaignEmailTopics.adCode.test(text) || campaignEmailTopics.quote.test(text))) || (campaignEmailTopics.registrationEmail.test(text) &&
    /查|什么|多少|哪个|充值|\b(?:what|which|find|check)\b/i.test(text) &&
    !/帮我(?:注册|充值|发)|请(?:注册|充值|发给)|\b(?:register|top up) for me\b/i.test(text));
}

export function isEmailExistenceQuestion(question) {
  return /有无|有没有|发过|报过|是否.{0,8}(?:发|报|提供|收到)|\b(?:did|has)\b/i.test(question) &&
    !/需要|给我|发我|复制|验收|充值|多少|是什么|具体|原话|原文|\b(?:give|show|copy|need|what)\b/i.test(question);
}

export function requestedEmailTopics(question) {
  if (typeof question !== "string" || !question.trim() || question.length > 500 || unsupported.test(question)) return [];
  const matched = Object.keys(campaignEmailTopics).filter((topic) => campaignEmailTopics[topic].test(question));
  return matched.includes("registrationEmail") ? matched.filter((topic) => topic !== "registration") : matched;
}
