// Apply a positive disclosure policy to authored text. Never pass raw mail to BIN.
const WEEKDAY = "(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|星期[一二三四五六日天]|周[一二三四五六日天])";
const DATE = `(?:${WEEKDAY}|20[0-9]{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01]))`;
const AMOUNT = "(?:[0-9]{1,5}|[0-9]{1,2},[0-9]{3})(?:\\.[0-9]{2})?";
const MONEY = `(?:(?:US\\$|\\$|USD |EUR |GBP )${AMOUNT}|${AMOUNT} (?:USD|EUR|GBP))`;
const CONTENT = "(?:(?:[1-9]|[1-9][0-9]) (?:videos?|posts?|shorts?|reels?)|(?:[1-9]|[1-9][0-9])条(?:视频|短视频|帖子))";
const patterns = {
  quote: new RegExp(`^(?:(?:My rate is|My quote is|I charge|We can offer|I can do it for|Our offer is|Budget:) ${MONEY}(?: for ${CONTENT})?|(?:我的报价是|报价[：:]|我们可以提供)\\s*${MONEY})[.。!?？]?$`, "i"),
  deliverables: new RegExp(`^(?:(?:I can (?:deliver|create|produce)|We need|Please deliver|Can you deliver) ${CONTENT}|(?:我可以交付|我们需要|请交付|能否交付)\\s*${CONTENT})[.。!?？]?$`, "i"),
  review: new RegExp(`^(?:(?:Please (?:send|share|revise|update) the (?:script|draft|video)(?: for review| before (?:posting|publishing)| by ${DATE})?|(?:I|We) (?:approve|approved) the (?:script|draft|video)|The (?:script|draft|video) is approved|(?:I will|I'll) (?:send|revise|update) the (?:script|draft|video)(?: by ${DATE})?)|(?:请(?:提交|修改)(?:脚本|草稿|视频)|(?:脚本|草稿|视频)已通过审核))(?:[.。!?？])?$`, "i"),
  publication: new RegExp(`^(?:(?:(?:I will|I'll|I can|Can you|Could you|Please) (?:publish|post) on|(?:The )?(?:publication|publish|posting) date (?:is|has moved to)|(?:Can we|Let's) move (?:the post|publication) to) ${DATE}|(?:我会在|我可以在|请在)${DATE}(?:发布|发视频)|(?:发布时间是|发布改到|发布时间改为)${DATE})[.。!?？]?$`, "i"),
};
const topics = {
  quote: /报价|费用|价格|预算|稿费|砍价|\b(?:quote|price|rate|fee|pricing|budget|cost|offer)\b/i,
  deliverables: /交付|条视频|几条|内容要求|\b(?:deliverables?|deliver|assets?|how many|content requirements?)\b/i,
  review: /审稿|审核|草稿|脚本|修改意见|\b(?:draft|script|review|revisions?|feedback)\b/i,
  publication: /发布|改期|哪天发|什么时候发|\b(?:publish(?:ing|ed)?|publication|posting|reschedule|go live|post date)\b/i,
};
const unsupported = /其他.{0,12}(?:campaign|合作|项目)|别的.{0,12}(?:合作|项目)|私人|隐私|地址|住址|手机号|邮箱|银行|身份证|整封|全量|完整线程|所有.{0,5}邮件|\b(?:address|phone|e-?mail address|bank|passport|other campaigns?|private|full thread|all emails)\b/i;

export function mentionedEmailCreators(text) {
  if (typeof text !== "string") return [];
  const matches = text.matchAll(/(?:^|[^\p{L}\p{N}_.+-])@([A-Za-z0-9_.-]+|[\p{L}\p{N}_.-]+)/gu);
  return [...new Set([...matches].map((match) => match[1].replace(/\.+$/, "").toLowerCase()).filter(Boolean))];
}

export function isCampaignEmailHistoryQuestion(text) {
  if (typeof text !== "string" || !mentionedEmailCreators(text).length) return false;
  const historical = /原话|沟通记录|邮件历史|邮件记录|(?:有|是否)改过.{0,8}(?:报价|发布时间|交付|脚本)|核对.{0,16}邮件|查.{0,8}历史邮件|(?:当时|之前|最初|最早|后来).{0,22}(?:怎么|如何|多少|哪天|谁|有没有|有.{0,5}改)|\b(?:email history|original wording|what did .{0,50}(?:say|quote|agree|confirm)|(?:initial|original) quote)\b/i;
  return historical.test(text);
}

export function requestedEmailTopics(question) {
  if (typeof question !== "string" || !question.trim() || question.length > 500 || unsupported.test(question)) return [];
  return Object.keys(topics).filter((topic) => topics[topic].test(question));
}

function authoredLines(body, campaignId) {
  if (typeof body !== "string" || body.length > 16000) return [];
  const authored = [];
  let section = null;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "--" || /^>|^On .{1,300} wrote:$/i.test(line) ||
      /^-{2,}\s*(?:original|forwarded) message\s*-{2,}$/i.test(line)) break;
    if (!line || /^(?:hi|hello|thanks|thank you|谢谢|你好)[,.!，。！]?$/i.test(line)) continue;
    const heading = /^Campaign: (CAMP-[A-Z0-9-]+)$/.exec(line);
    if (heading) {
      if (section === null && authored.length) return [];
      section = heading[1];
      continue;
    }
    if (section === null || section === campaignId) authored.push(line);
  }
  return authored;
}

export function selectCampaignEmailEvidence(rows, requestedTopics, campaignId) {
  const evidence = [];
  const seen = new Set();
  for (const row of rows) {
    if (!["bin", "influencer"].includes(row.direction)) continue;
    const lines = authoredLines(row.body_text, campaignId);
    const categorized = lines.map((line) => ({
      line,
      topic: Object.keys(patterns).find((topic) => patterns[topic].test(line)),
    }));
    // A free-text line could change the scope or meaning of every other line.
    if (categorized.some(({ topic }) => !topic)) continue;
    if (row.direction === "influencer" && row.parent_is_seed !== 1) {
      const parentLines = authoredLines(row.parent_body_text, campaignId);
      if (!parentLines.length || parentLines.some((line) => !Object.values(patterns).some((pattern) => pattern.test(line)))) continue;
      if (!categorized.every(({ topic }) => parentLines.some((line) => patterns[topic].test(line)))) continue;
    }
    const date = row.at == null ? null : new Date(row.at);
    if (!date || !Number.isFinite(date.getTime())) continue;
    const at = date.toISOString();
    for (const { line, topic } of categorized) {
      if (!requestedTopics.includes(topic)) continue;
      const key = JSON.stringify([row.direction, at, line]);
      if (seen.has(key)) continue;
      seen.add(key);
      evidence.push({ role: row.direction, at, quote: line });
      if (evidence.length >= 12) return evidence;
    }
  }
  return evidence;
}

export function formatCampaignEmailEvidence(evidence) {
  if (!evidence.length) return "在可核对的本次合作邮件里，暂未找到能确认这项细节的原话。";
  const formatTime = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "short",
  });
  return [
    "找到以下本次合作的邮件原文节选（北京时间）。",
    ...evidence.slice().sort((a, b) => a.at.localeCompare(b.at)).map(({ role, at, quote }) =>
      `- ${role === "influencer" ? "红人" : "BIN 团队"} · ${formatTime.format(new Date(at))} · 「${quote}」`),
  ].join("\n");
}
