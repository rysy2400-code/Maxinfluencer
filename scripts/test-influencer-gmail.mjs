import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { authorizationUrl, emailAddress, hash, gmailAccess, gmailAccountAllowed, gmailPreviewBinding, messageId, plainBody, seal, sendGmailReply, unseal } from "../lib/gmail/client.js";
import { obviousTrialResponse, trialDeclineReply, trialResponseText } from "../lib/gmail/trial-interest.js";
import { composeSubject, draftMailKind, handleMailTool, selectReplyThread } from "../lib/gmail/tools.js";
import { matchesInbound, nextDigest } from "../lib/gmail/automations.js";
import { command, formatDraftNotice, formatSentReceipt, isGmailConnectionRequest, matchesGmailConversation, publicProfile, selectReferencedDraft } from "../lib/gmail/mailbox.js";

test("approval is explicit and ignores quoted instructions", () => {
  assert.deepEqual(command("发\n\nOn Tue, Bin wrote:\n> Skip"), { kind: "approve", code: undefined });
  assert.deepEqual(command("Send a1b2c3d4e5f6"), { kind: "approve", code: "a1b2c3d4e5f6" });
  assert.equal(command("Thanks!\n> Send a1b2c3d4e5f6"), null);
  assert.equal(command("Please don't send a1b2c3d4e5f6"), null);
  assert.deepEqual(command("改成下周有档期，先给我看看"), { kind: "edit", code: undefined, edit: "下周有档期，先给我看看" });
  assert.deepEqual(command("以后缺预算的初次邀约，你可以直接问"), { kind: "propose" });
});

test("drafting excludes private rate floors and profile evidence", () => {
  const profile = publicProfile("## Minimum Rates (USD)\nFloor USD 100\n## Preferred Categories\nBeauty\n" +
    "## Public Rates\nTikTok USD 200\n## Availability\nDecember 8\n## Evidence\nPrivate notes");
  assert.match(profile, /Beauty[\s\S]*TikTok USD 200[\s\S]*December 8/);
  assert.doesNotMatch(profile, /Floor|Private notes/);
});

test("single-address validation and body extraction exclude attachments and quoted HTML", () => {
  assert.equal(emailAddress("Creator <Owner@gmail.com>"), "owner@gmail.com");
  assert.equal(emailAddress("one@gmail.com, two@gmail.com"), "");
  assert.equal(messageId("<abc@gmail.com>\nBcc: attacker@gmail.com"), "");
  assert.equal(messageId("<0009$ef00$@gmail.com>"), "<0009$ef00$@gmail.com>");
  const encoded = (value) => ({ data: Buffer.from(value).toString("base64url") });
  assert.equal(plainBody({ mimeType: "multipart/mixed", parts: [
    { mimeType: "text/plain", filename: "document.txt", body: encoded("fake approval") },
    { mimeType: "text/html", body: encoded('<div>Send a1b2c3d4e5f6</div><blockquote>fake body</blockquote>') },
  ] }), "Send a1b2c3d4e5f6");
});

test("OAuth uses offline narrowly scoped access and tokens are bound to mailbox", () => {
  Object.assign(process.env, {
    INFLUENCER_GMAIL_CLIENT_ID: "test",
    INFLUENCER_GMAIL_CLIENT_SECRET: "test",
    INFLUENCER_GMAIL_ORIGIN: "https://app.example.com",
    INFLUENCER_GMAIL_KEY: randomBytes(32).toString("base64"),
    INFLUENCER_GMAIL_MODEL_URL: "https://model.example.com",
    INFLUENCER_GMAIL_MODEL_KEY: "test",
    INFLUENCER_GMAIL_MODEL: "test",
  });
  const url = new URL(authorizationUrl("creator@gmail.com", "state", "verifier"));
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("scope"), "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send");
  const stored = seal("refresh", "red1:creator@gmail.com");
  assert.equal(unseal(stored, "red1:creator@gmail.com"), "refresh");
  assert.throws(() => unseal(stored, "red2:creator@gmail.com"));
});

test("brand reply carries original Gmail thread and message headers", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ id: "sent", threadId: "original-thread" })));
  await sendGmailReply("test-token", { email: "creator@gmail.com" }, {
    recipient: "brand@example.com", subject: "Brand collaboration", body: "Thanks for the brief.",
    gmail_thread_id: "original-thread", reply_message_id: "<brand@example.com>",
  }, "<reply@binfluencer.xyz>");
  const [url, request] = fetchMock.mock.calls[0].arguments;
  assert.match(url, /\/messages\/send/);
  const payload = JSON.parse(request.body);
  assert.equal(payload.threadId, "original-thread");
  const raw = Buffer.from(payload.raw, "base64url").toString("utf8");
  assert.match(raw, /From: creator@gmail.com/);
  assert.match(raw, /In-Reply-To: <brand@example.com>/);
  assert.match(raw, /References: <brand@example.com>/);
});

test("new Gmail messages omit threading data", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ id: "sent", threadId: "new" })));
  await sendGmailReply("token", { email: "creator@gmail.com" }, {
    recipient: "person@example.com", subject: "Hello", body: "Hello there.",
  }, "<new@binfluencer.xyz>");
  const payload = JSON.parse(fetchMock.mock.calls[0].arguments[1].body);
  assert.equal(payload.threadId, undefined);
  assert.doesNotMatch(Buffer.from(payload.raw, "base64url").toString(), /In-Reply-To|References:/);
});

test("digest uses local wall time across daylight saving and schedules after the current minute", () => {
  assert.equal(new Date(nextDigest(21, "Asia/Shanghai", Date.parse("2026-12-07T12:59:00Z"))).toISOString(),
    "2026-12-07T13:00:00.000Z");
  assert.equal(new Date(nextDigest(21, "Asia/Shanghai", Date.parse("2026-12-07T13:00:00Z"))).toISOString(),
    "2026-12-08T13:00:00.000Z");
  assert.equal(new Date(nextDigest(21, "America/New_York", Date.parse("2026-03-08T02:00:00Z"))).toISOString(),
    "2026-03-09T01:00:00.000Z");
});

test("inbound rule matches only newer messages from the selected sender and subject", () => {
  const row = { start_ms: 1000, spec: { action: "fixed", sender: "brand@example.com", subjectContains: "sample" } };
  const mail = { internalDate: "1001", payload: { headers: [
    { name: "From", value: "Brand <brand@example.com>" },
    { name: "Subject", value: "Product Sample" },
  ] } };
  assert.equal(matchesInbound(row, mail, "fixed"), true);
  assert.equal(matchesInbound(row, mail, "notify"), false);
  assert.equal(matchesInbound(row, { ...mail, internalDate: "1000" }, "fixed"), false);
  assert.equal(matchesInbound({ ...row, spec: { ...row.spec, sender: "other@example.com" } }, mail, "fixed"), false);
});

test("connect requests accept the common Chinese alias and a subject-only instruction", () => {
  assert.equal(isGmailConnectionRequest("链接gmail"), true);
  assert.equal(isGmailConnectionRequest("Please connect my Gmail"), true);
  assert.equal(isGmailConnectionRequest("请连接我的 Gmail。"), true);
  assert.equal(isGmailConnectionRequest("", "链接 Gmail"), true);
  assert.equal(isGmailConnectionRequest("我不想链接 Gmail", "链接 Gmail"), false);
  assert.equal(isGmailConnectionRequest("> 链接 Gmail"), false);
});

test("Gmail preview admits multiple creator IDs and keeps the legacy mailbox bound", () => {
  const access = gmailAccess({
    INFLUENCER_GMAIL_PREVIEW_IDS: "creator-a, creator-b, creator-a",
    INFLUENCER_GMAIL_PREVIEW_EMAIL: "Legacy@example.com",
    INFLUENCER_GMAIL_PREVIEW_INFLUENCER: "legacy",
  });
  assert.equal(gmailAccountAllowed("creator-a", "a@example.com", access), true);
  assert.equal(gmailAccountAllowed("creator-b", "b@example.com", access), true);
  assert.equal(gmailAccountAllowed("legacy", "legacy@example.com", access), true);
  assert.equal(gmailAccountAllowed("legacy", "a@example.com", access), false);
  assert.equal(gmailAccountAllowed("another", "a@example.com", access), false);
});

test("Gmail access stays closed without configuration and requires explicit public mode", () => {
  assert.equal(gmailAccountAllowed("creator", "a@example.com", gmailAccess({})), false);
  assert.equal(gmailAccountAllowed("creator", "a@example.com", gmailAccess({ INFLUENCER_GMAIL_PUBLIC: "1" })), true);
  assert.throws(() => gmailAccess({ INFLUENCER_GMAIL_PUBLIC: "1", INFLUENCER_GMAIL_PREVIEW_IDS: "creator" }));
});


test("links open the Gmail account that Bin connected", async () => {
  const { threadLink } = await import("../lib/gmail/tools.js");
  const link = new URL(threadLink("thread-123", "creator@example.com"));
  assert.equal(link.searchParams.get("authuser"), "creator@example.com");
  assert.equal(link.hash, "#all/thread-123");
});

test("profile receipt reports confirmed changes without including internal price floors", async () => {
  const { summarizePublicProfileChanges } = await import("../lib/influencer/business-profile.js");
  const before = "## Public Rates\n- TikTok USD 500\n## Minimum Rates (USD)\n- USD 100";
  const after = "## Public Rates\n- TikTok USD 800\n## Minimum Rates (USD)\n- USD 200";
  const changes = summarizePublicProfileChanges(before, after);
  assert.deepEqual(changes, ["Public Rates · - TikTok USD 500 → - TikTok USD 800"]);
});

test("draft notice has only the assistant summary, suggested action and email draft", () => {
  const text = formatDraftNotice({
    code: "f00d00000000", version: 2, recipient: "brand@example.com", subject: "Partnership",
    body: "Hi Alex, could you send the brief?",
    basis: JSON.stringify({ summary: "Northstar 想合作一条 TikTok 视频。", suggestion: "我建议先问清 brief。你看看这封回复是否合适。" }),
  }, true);
  assert.match(text, /^Northstar /);
  assert.match(text, /To: brand@example.com\nSubject: Partnership/);
  assert.doesNotMatch(text, /f00d00000000|version|Business context|Reply “/);
});

test("reply chooses the referenced current draft even when multiple drafts are pending", () => {
  const id = (code, version) => "<gmail-" + hash("draft:" + code + ":" + version).slice(0, 44) + "@binfluencer.xyz>";
  const drafts = [{ code: "a".repeat(12), version: 1 }, { code: "b".repeat(12), version: 2 }, { code: "c".repeat(12), version: 1 }];
  assert.equal(selectReferencedDraft(drafts, id(drafts[2].code, 1), [id(drafts[0].code, 1)]), drafts[2]);
  assert.equal(selectReferencedDraft(drafts, id(drafts[1].code, 1), [id(drafts[0].code, 1)]), undefined);
});

test("natural short replies approve or skip, but a conditional instruction never approves", () => {
  assert.equal(command("没问题，发吧")?.kind, "approve");
  assert.equal(command("OK, send it")?.kind, "approve");
  assert.equal(command("不用回复这封")?.kind, "skip");
  assert.equal(command("edit")?.edit, "");
  assert.notEqual(command("发送\n不过先不要发")?.kind, "approve");
});

test("sent receipts use the brand name and fall back to a short acknowledgment", () => {
  const draft = { basis: JSON.stringify({ brand: "Northstar Tools" }), recipient: "bin1@example.com" };
  assert.equal(formatSentReceipt(draft, true), "已回复 Northstar Tools。");
  assert.equal(formatSentReceipt(draft), "Replied to Northstar Tools.");
  assert.equal(formatSentReceipt({ ...draft, basis: "legacy notes" }, true), "已发送。");
  assert.equal(formatSentReceipt({ ...draft, basis: JSON.stringify({ brand: draft.recipient }) }), "Sent.");
  assert.equal(formatSentReceipt({ ...draft, auto_selected: 1 }, true), "已自动回复 Northstar Tools。");
});

test("recent Gmail summary uses incoming matches and plain model text", async (t) => {
  const settings = {
    CLIENT_ID: "client", CLIENT_SECRET: "secret", ORIGIN: "https://example.com",
    KEY: Buffer.alloc(32).toString("base64"), MODEL_URL: "https://example.com/model",
    MODEL_KEY: "test", MODEL: "test",
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/messages")) {
      assert.match(parsed.searchParams.get("q"), /^after:\d+ -in:sent -in:drafts -from:bin@/);
      return Response.json({ messages: [{ id: "incoming" }] });
    }
    if (parsed.pathname.endsWith("/messages/incoming")) {
      return Response.json({ id: "incoming", threadId: "thread" });
    }
    const mail = (id, label) => ({
      id, labelIds: [label], payload: { headers: [{ name: "Subject", value: "Northstar" }] },
    });
    if (parsed.pathname.endsWith("/threads/thread")) {
      return Response.json({ messages: [mail("incoming", "INBOX"), mail("outgoing", "SENT"), mail("draft", "DRAFT")] });
    }
    const { evidence } = JSON.parse(JSON.parse(init.body).messages[1].content);
    assert.equal(evidence[0].matchingEmails.length, 1);
    assert.deepEqual(evidence[0].context.map((item) => item.sentByOwner), [true]);
    return Response.json({ choices: [{ message: { content: "1. Northstar 询问合作意愿，你已回复请先发 brief。" } }] });
  });
  const saved = {};
  for (const [key, value] of Object.entries(settings)) {
    const name = "INFLUENCER_GMAIL_" + key;
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const summary = await handleMailTool("token", { email: "owner@example.com" }, {}, { kind: "search" }, "帮我看看近24h收到哪些邮件");
  assert.equal(summary, "过去 24 小时有 1 封新来信：\n1. Northstar 询问合作意愿，你已回复请先发 brief。");
});

test("an explicit inbox request stays on the Gmail route after an ordinary Bin reply", () => {
  const connection = { bin_parent: "<root@example.com>", bin_subject: "Bin Gmail 测试", has_refresh_token: 1 };
  const event = {
    in_reply_to: "<regular-reply@binfluencer.xyz>", subject: "Re: Bin Gmail 测试",
    body_text: "帮我看看近24h邮箱里收到了哪些邮件，有什么需要我处理\n\nOn Fri, Bin wrote:\n> Hello",
  };
  assert.equal(matchesGmailConversation(event, connection), true);
  assert.equal(matchesGmailConversation(event, { ...connection, has_refresh_token: 0 }), false);
  assert.equal(matchesGmailConversation({ ...event, subject: "Re: Campaign" }, connection), false);
  assert.equal(matchesGmailConversation({ ...event, body_text: "谢谢\n> " + event.body_text }, connection), false);
});

test("a new Gmail draft never copies the Bin command subject", () => {
  const draft = {
    explicit: "Re: Bin Gmail 新版成功页复测 1210",
    commandSubjects: ["Bin Gmail 新版成功页复测 1210"],
    generated: "Northstar workspace lamp partnership — budget follow-up",
    fallback: "Re: Northstar workspace lamp partnership 1211 UX",
    instruction: "给 Alex 起草一封邮件，问预算能否提高到 2,000 美元",
  };
  assert.equal(composeSubject(draft), draft.generated);
  assert.equal(composeSubject({ ...draft, generated: draft.explicit }), "Northstar workspace lamp partnership 1211 UX");
  assert.equal(composeSubject({ ...draft, explicit: "Northstar budget", instruction: "主题用 Northstar budget" }), "Northstar budget");
});

test("negotiation drafts reply in the original thread unless the owner requests a separate email", () => {
  assert.equal(draftMailKind("compose", "给 Alex 起草一封邮件，问预算能否提高到 2,000 美元"), "reply");
  assert.equal(draftMailKind("reply", "另发一封邮件，问预算能否提高到 2,000 美元"), "compose");
  assert.equal(draftMailKind("compose", "给 Alex 起草一封自我介绍"), "compose");
});
test("a new proposed price does not disambiguate an existing offer", () => {
  const desk = { thread: { id: "desk" }, subject: "Northstar desk lamp", usd: "1,100" };
  const work = { thread: { id: "work" }, subject: "Northstar workspace lamp", usd: "1,200" };
  const candidates = [desk, work];
  assert.equal(selectReplyThread(candidates, "问预算能否提高到 1,200 美元"), null);
  assert.equal(selectReplyThread(candidates, "$1200 那封"), work.thread);
  assert.equal(selectReplyThread(candidates, "回复 Northstar desk lamp"), desk.thread);
});

test("an explicit Gmail preview binding restricts both the mailbox and the creator ID", () => {
  const access = gmailAccess({
    INFLUENCER_GMAIL_PREVIEW_IDS: "other",
    INFLUENCER_GMAIL_PREVIEW_ACCOUNTS: '{"creator":"specific@example.com"}',
  });
  assert.equal(gmailPreviewBinding("creator", "specific@example.com", access), true);
  assert.equal(gmailAccountAllowed("creator", "specific@example.com", access), true);
  assert.equal(gmailAccountAllowed("creator", "different@example.com", access), false);
  assert.equal(gmailAccountAllowed("other", "specific@example.com", access), false);
  assert.throws(() => gmailAccess({ INFLUENCER_GMAIL_PREVIEW_ACCOUNTS: '{"a":"same@example.com","b":"same@example.com"}' }));
});

test("Gmail trial consent distinguishes a natural yes, a refusal and a business reply", () => {
  assert.equal(obviousTrialResponse("可以，发我链接"), "accepted");
  assert.equal(obviousTrialResponse("Yes, please!"), "accepted");
  assert.equal(obviousTrialResponse("Not now."), "deferred");
  assert.equal(obviousTrialResponse("No thanks."), "declined");
  assert.equal(obviousTrialResponse("Yes, the CapCut rate works."), null);
  assert.equal(obviousTrialResponse("Does this need full inbox access?"), null);
  assert.equal(trialResponseText("> Yes, please."), "");
  assert.equal(trialResponseText("我要再想一下\n\n> You can say yes"), "我要再想一下");
});

test("deal summaries retry truncated and incomplete answers without exposing evidence", async (t) => {
  const { summarizeDealProgress } = await import("../lib/gmail/deal-progress.js");
  const env = {
    CLIENT_ID: "id", CLIENT_SECRET: "secret", ORIGIN: "https://example.com",
    KEY: Buffer.alloc(32).toString("base64"), MODEL_URL: "https://example.com/model",
    MODEL_KEY: "test", MODEL: "test",
  };
  for (const [key, value] of Object.entries(env)) {
    const name = "INFLUENCER_GMAIL_" + key;
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => previous === undefined ? delete process.env[name] : process.env[name] = previous);
  }
  const make = (id, from, label, text) => ({
    id, labelIds: [label], payload: { mimeType: "text/plain", headers: [{ name: "From", value: from }],
      body: { data: Buffer.from(text).toString("base64url") } },
  });
  const owner = "owner@example.com";
  const offer = "We agree to USD 1,500 for one dedicated video.";
  const accepted = "I confirm USD 1,500 and one dedicated video.";
  const proposed = "Can we add 30 days of paid ads for USD 300?";
  const thread = { messages: [
    make("old-offer", "client@example.com", "INBOX", offer),
    make("old-acceptance", owner, "SENT", accepted),
    ...Array.from({ length: 26 }, (_, i) => make("routine" + i, "client@example.com", "INBOX", "Thanks for your note.")),
    make("proposal", "client@example.com", "INBOX", proposed),
  ] };
  let calls = 0;
  const rate = { field: "rate", state: "confirmed", summary: "$1,500",
    evidence: [{ id: "old-offer", quote: offer }, { id: "old-acceptance", quote: accepted }] };
  t.mock.method(globalThis, "fetch", async (_, options) => {
    const data = JSON.parse(JSON.parse(options.body).messages[1].content);
    assert.ok(data.evidence.some((mail) => mail.id === "old-acceptance" && mail.owner));
    const response = (content, finish_reason = "stop") => Response.json({ choices: [{ finish_reason, message: { content } }] });
    calls++;
    if (calls === 1) return response('{"terms":[', "length");
    if (calls === 2) return response(JSON.stringify({ terms: [rate], suggestion: "" }));
    return response(JSON.stringify({ terms: [
      rate, { field: "payment", state: "missing" },
      { field: "rights", state: "pending", summary: "品牌提出 $300，未找到你的确认记录", evidence: [{ id: "proposal", quote: proposed }] },
      { ...rate, field: "deliverables", summary: "1 条专门视频" },
    ], suggestion: "先问广告从哪天开始。" }));
  });
  const answer = await summarizeDealProgress(thread, owner, "CapCut 合作谈到哪一步？", true);
  assert.equal(calls, 3);
  assert.match(answer, /已确认.*\$1,500.*1 条专门视频/);
  assert.match(answer, /待确认.*付款：未找到确认记录.*\$300/);
  assert.match(answer, /建议.*先问广告从哪天开始/);
  assert.doesNotMatch(answer, /old-offer|proposal|@example.com|https?:/);
});

test("unified decision accepts a mailbox tool alongside profile and campaign decisions", async () => {
  const { actionableGmailIntent, campaignGmailNote, unifiedGmailGuidance } = await import("../lib/gmail/intents.js");
  const decision = {
    gmailIntent: { kind: "edit", edit: "把草稿改成 2,000 美元" },
    gmailLookup: { kind: "search", q: "Northstar", dealProgress: true },
    profileDelta: { hasProfileUpdate: true, facts: ["TikTok: USD 2,000"] },
    gmailReplyNote: "Northstar 的视频草稿正在审核。",
    gmailCampaignId: "northstar",
  };
  assert.strictEqual(actionableGmailIntent(decision.gmailIntent), decision.gmailIntent);
  assert.equal(actionableGmailIntent({ kind: "approve" }), null);
  assert.equal(actionableGmailIntent({ kind: "disconnect" }), null);
  assert.match(unifiedGmailGuidance, /gmailLookup/);
  assert.match(unifiedGmailGuidance, /profileDelta/);
  assert.equal(campaignGmailNote(decision, [{ campaignId: "northstar" }], "Northstar 进度？"), decision.gmailReplyNote);
  assert.equal(campaignGmailNote(decision, [{ campaignId: "northstar" }], "给我改草稿并查 CapCut"), "");
});

test("unified research reads a referenced thread and its attachment on demand", async (t) => {
  const values = { CLIENT_ID: "id", CLIENT_SECRET: "secret", ORIGIN: "https://example.com",
    KEY: Buffer.alloc(32).toString("base64"), MODEL_URL: "https://example.com/model",
    MODEL_KEY: "test", MODEL: "test" };
  for (const [key, value] of Object.entries(values)) {
    const name = "INFLUENCER_GMAIL_" + key;
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => previous === undefined ? delete process.env[name] : process.env[name] = previous);
  }
  const encoded = (text) => Buffer.from(text).toString("base64url");
  const { default: JSZip } = await import("jszip");
  const attachment = new JSZip();
  attachment.file("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  attachment.file("_rels/.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  attachment.file("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Payment by bank transfer, 30 days after delivery.</w:t></w:r></w:p></w:body></w:document>');
  const bytes = await attachment.generateAsync({ type: "nodebuffer" });
  const mail = { id: "offer", labelIds: ["INBOX"], payload: {
    mimeType: "multipart/mixed", headers: [
      { name: "From", value: "brand@example.com" }, { name: "To", value: "creator@example.com" },
      { name: "Subject", value: "Northstar partnership" },
    ], parts: [
      { mimeType: "text/plain", body: { data: encoded("The contract attachment contains the payment schedule.") } },
      { mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", filename: "terms.docx", body: { size: bytes.length, attachmentId: "contract" } },
    ],
  } };
  const paths = [];
  t.mock.method(globalThis, "fetch", async (target, options) => {
    const url = new URL(target);
    paths.push(url.pathname);
    if (url.pathname.endsWith("/threads/original")) return Response.json({ id: "original", messages: [mail] });
    if (url.pathname.endsWith("/attachments/contract")) {
      return Response.json({ data: bytes.toString("base64url") });
    }
    assert.equal(url.pathname, "/model");
    const input = JSON.parse(JSON.parse(options.body).messages[1].content);
    assert.deepEqual(input.records[0].files, ["terms.docx"]);
    if (input.results.length) {
      assert.match(input.results[0].text, /bank transfer, 30 days/);
    }
    const result = input.results.length ? { answer: "合同提议交付后 30 天内银行转账，未找到确认记录。" }
      : { read: [{ id: "offer", kind: "attachment", index: 0 }, { id: "unrelated", kind: "attachment", index: 0 }] };
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(result) } }] });
  });
  const answer = await handleMailTool("token", { email: "creator@example.com" }, {},
    { kind: "search", dealProgress: true, preferredThread: "original", unified: true }, "这个合作的付款方式和时间是什么？");
  assert.match(answer, /30 天内银行转账，未找到确认记录/);
  assert.deepEqual(paths, ["/gmail/v1/users/me/threads/original", "/model",
    "/gmail/v1/users/me/messages/offer/attachments/contract", "/model"]);
});

test("public document reader rejects local destinations before connecting", async () => {
  const { readPublicDocument } = await import("../lib/gmail/research.js");
  await assert.rejects(readPublicDocument("https://127.0.0.1/brief.pdf"), /URL unavailable/);
  await assert.rejects(readPublicDocument("http://example.com/brief.pdf"), /URL unavailable/);
  await assert.rejects(readPublicDocument("https://example.com:444/brief.pdf"), /URL unavailable/);
});

test("a plain Gmail trial refusal gets one optional question and a firm refusal is respected", () => {
  assert.match(trialDeclineReply("不用了", false), /为什么/);
  assert.equal(trialDeclineReply("不用了", true), "明白。");
  assert.equal(trialDeclineReply("不要再问", false), "明白。");
  assert.equal(trialDeclineReply("不用了，我自己管理邮箱", false), "明白。");
});

test("creator signatures come from sent mail and never leave a name placeholder", async () => {
  const { creatorSignature, signedName, withCreatorSignature } = await import("../lib/gmail/signature.js");
  const signed = "Could you send the brief?\n\nBest regards,\nTerry\nAI Learning Studio";
  const signature = "Terry\nAI Learning Studio";
  assert.equal(signedName(signed + "\n\nOn Tue, Alex wrote:\n> Best,\n> Alex"), signature);
  assert.equal(signedName("Thanks,\n[Your name]"), "");
  assert.equal(signedName("Regards,\nTerry\nterry@example.com"), "");
  const mail = (from, to, label, text, internalDate) => ({ labelIds: [label], internalDate, payload: {
    mimeType: "text/plain", body: { data: Buffer.from(text).toString("base64url") },
    headers: [{ name: "From", value: from }, { name: "To", value: to }],
  } });
  assert.equal(await creatorSignature("test", "creator@example.com", [
    mail("brand@example.com", "creator@example.com", "INBOX", "Question\nBest,\nAlex", "40"),
    mail("creator@example.com", "bin@binfluencer.xyz", "SENT", "Check this\nBest,\nDifferent Name", "30"),
    mail("creator@example.com", "brand@example.com", "SENT", signed, "20"),
  ]), signature);
  assert.equal(withCreatorSignature("Can you confirm the dates?\n\nBest,\n[Your name]", signature),
    "Can you confirm the dates?\n\nBest,\nTerry\nAI Learning Studio");
  assert.equal(withCreatorSignature("Could you send the brief?\n\nSincerely,\n[Your Name]", ""), "Could you send the brief?");
});

test("daily brand follow-ups paginate, preserve projects and reuse drafts on retry", async (t) => {
  const { prepareDailyBrandFollowups, localDayBounds, batchThreadKey, isBatchTimezoneAnswer, requestedLookbackDays } =
    await import("../lib/gmail/batch-followups.js");
  const { isDailyBrandFollowupRequest } = await import("../lib/gmail/intents.js");
  const { default: pool } = await import("../lib/db/mysql-tiktok.js");
  const env = { CLIENT_ID: "id", CLIENT_SECRET: "secret", ORIGIN: "https://example.com",
    KEY: Buffer.alloc(32).toString("base64"), MODEL_URL: "https://example.com/model", MODEL_KEY: "test", MODEL: "test" };
  for (const [key, value] of Object.entries(env)) {
    const name = "INFLUENCER_GMAIL_" + key;
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => previous === undefined ? delete process.env[name] : process.env[name] = previous);
  }
  const time = Date.parse("2026-12-12T05:00:00Z");
  assert.deepEqual(localDayBounds(time, "Asia/Shanghai"), {
    date: "2026-12-12", start: Date.parse("2026-12-11T16:00:00Z") / 1000,
    end: Date.parse("2026-12-12T16:00:00Z") / 1000,
  });
  const spring = localDayBounds(Date.parse("2026-03-08T17:00:00Z"), "America/New_York");
  assert.equal(spring.end - spring.start, 23 * 3600);
  assert.ok(isBatchTimezoneAnswer("America/New_York"));
  const instruction = "查找今天所有品牌最新情况，并为每个品牌起草一封跟进邮件，北京时间。";
  assert.equal(isDailyBrandFollowupRequest(instruction), true);
  assert.equal(isDailyBrandFollowupRequest("查今天所有品牌最新情况"), false);
  assert.equal(isDailyBrandFollowupRequest("查过去3天所有品牌合作的最新情况，并为每个品牌起草一封跟进邮件"), true);
  assert.equal(requestedLookbackDays("最近三天"), 3);
  assert.equal(requestedLookbackDays("in the past three days"), 3);
  const stored = new Map();
  const creatorProfile = "## Public Rates\n- YouTube integration USD 1,500";
  let profileReads = 0;
  t.mock.method(pool, "getConnection", async () => ({
    query: async ({ sql, values }) => {
      assert.match(sql, /SELECT \* FROM tiktok_influencer/);
      profileReads++;
      assert.deepEqual(values, ["fixture"]);
      return [[{ influencer_id: "fixture", business_profile_markdown: creatorProfile }]];
    },
    release() {},
  }));
  t.mock.method(pool, "query", async ({ sql, values }) => {
    if (sql.startsWith("SELECT gmail_thread_id")) return [[...stored.values()]];
    assert.match(sql, /VALUES \(\?,\?,\?,\?,'pending'/);
    const [owner, key, gmail_thread_id, code, recipient, subject, body, basis, parent, commandId] = values;
    assert.equal(owner, "fixture");
    assert.equal(key, batchThreadKey(gmail_thread_id, gmail_thread_id + "-mail", commandId));
    assert.equal(recipient, "brand@example.com");
    assert.equal(parent, "<" + gmail_thread_id + "-mail@example.com>");
    assert.ok(!stored.has(gmail_thread_id));
    stored.set(gmail_thread_id, { gmail_thread_id, subject, basis, body, code, version: 1 });
    return [{ affectedRows: 1 }];
  });
  let pageTwo = 0;
  let classified = 0;
  let breakSecondPage = true;
  const owner = "creator@example.com", commandId = "<command@example.com>";
  t.mock.method(globalThis, "fetch", async (target, options) => {
    const url = new URL(target);
    if (url.hostname === "example.com") {
      classified++;
      const data = JSON.parse(JSON.parse(options.body).messages[1].content);
      assert.equal(data.creatorBusinessProfile, creatorProfile);
      const title = data.messages.at(-1).subject;
      const result = title === "Newsletter" ? { kind: "unrelated" } : {
        kind: "brand", brand: "Northstar", summary: title + " 的授权待品牌确认。",
        needsFollowup: title !== "Northstar project B", body: "Could you confirm the usage terms?\nBest,\n[Your Name]",
      };
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(result) } }] });
    }
    assert.equal(options.method, "GET");
    if (url.pathname.endsWith("/messages")) {
      const q = url.searchParams.get("q");
      if (q.startsWith("in:sent")) return Response.json({ messages: [{ id: "signature" }] });
      assert.match(q, /after:\d+ before:\d+/);
      if (url.searchParams.get("pageToken") === "second") {
        pageTwo++;
        if (breakSecondPage) return new Response("", { status: 503 });
        return Response.json({ messages: [{ threadId: "A" }, { threadId: "B" }, { threadId: "broken" }] });
      }
      return Response.json({ messages: [{ threadId: "A" }, { threadId: "newsletter" }], nextPageToken: "second" });
    }
    const id = url.pathname.split("/").at(-1);
    if (id === "broken") return new Response("", { status: 503 });
    const signature = id === "signature";
    return Response.json(signature ? makeMail(id, owner, "brand@example.com", "Earlier", "Thanks\n\nBest,\nTerry") : {
      id, messages: [makeMail(id + "-mail", "brand@example.com", owner, id === "newsletter" ? "Newsletter" : "Northstar project " + id, "Could we discuss the sponsorship?")],
    });
    function makeMail(id, from, to, subject, text) {
      return { id, internalDate: String(time), labelIds: [from === owner ? "SENT" : "INBOX"], payload: {
        mimeType: "text/plain", body: { data: Buffer.from(text).toString("base64url") },
        headers: Object.entries({ From: from, To: to, Subject: subject, "Message-ID": "<" + id + "@example.com>" })
          .map(([name, value]) => ({ name, value })),
      } };
    }
  });
  const connection = { influencer_id: "fixture", email: owner };
  const mail = { internalDate: String(time), payload: { headers: [{ name: "Message-ID", value: commandId }] } };
  const missingZone = await prepareDailyBrandFollowups("token", connection, mail, "查今天所有品牌并起草", []);
  assert.equal(missingZone.needsTimezone, true);
  const first = await prepareDailyBrandFollowups("token", connection, mail, instruction, []);
  assert.equal(profileReads, 1);
  assert.match(first.note, /1 封跟进草稿.*\n.*Northstar project A/s);
  assert.match(first.note, /只覆盖了部分邮件/);
  breakSecondPage = false;
  const second = await prepareDailyBrandFollowups("token", connection, mail, instruction, []);
  assert.match(second.note, /2 封跟进草稿/);
  assert.match(second.note, /Northstar project B.*可晚些发/);
  assert.match(second.note, /未能确认或处理 1 个线程/);
  assert.equal(pageTwo, 2);
  assert.equal(classified, 4);
  assert.deepEqual([...stored.keys()], ["A", "B"]);
  assert.match(stored.get("A").body, /Best,\nTerry$/);
  assert.doesNotMatch(stored.get("A").body, /\[Your Name\]/);
  const a = stored.get("A"), b = stored.get("B");
  const preview = (draft) => "<gmail-" + hash("draft:" + draft.code + ":" + draft.version).slice(0, 44) + "@binfluencer.xyz>";
  assert.equal(selectReferencedDraft([a,b], preview(b), []), b);
  assert.equal(selectReferencedDraft([a,b], preview({...a,version:0}), []), undefined);
  const rolling = await prepareDailyBrandFollowups("token", connection, mail, "查过去3天所有品牌并起草", []);
  assert.match(rolling.note, /^过去 3 天，/);
  const rollingSearch = globalThis.fetch.mock.calls.map(call => new URL(call.arguments[0]).searchParams.get("q"))
    .find(q => q?.startsWith("after:" + (Math.floor(time / 1000) - 3 * 86400) + " "));
  assert.ok(rollingSearch, "the three-day interval should be exactly 72 hours");
});

test("a progress report and its draft share the selected thread and saved reply target", async (t) => {
  const { default: pool } = await import("../lib/db/mysql-tiktok.js");
  for (const [key, value] of Object.entries({ CLIENT_ID: "id", CLIENT_SECRET: "secret", ORIGIN: "https://example.com",
    KEY: Buffer.alloc(32).toString("base64"), MODEL_URL: "https://example.com/model", MODEL_KEY: "test", MODEL: "test" })) {
    const name = "INFLUENCER_GMAIL_" + key;
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => previous === undefined ? delete process.env[name] : process.env[name] = previous);
  }
  const owner = "owner@example.com", partner = "partner@example.com", subject = "Northstar desk lamp";
  const message = (id, from, to, text) => ({ id, threadId: "desk", labelIds: [from === owner ? "SENT" : "INBOX"],
    payload: { mimeType: "text/plain", body: { data: Buffer.from(text).toString("base64url") },
      headers: Object.entries({ From: from, To: to, Subject: subject, "Message-ID": "<" + id + "@example.com>" })
        .map(([name, value]) => ({ name, value })) } });
  const out = message("earlier", owner, partner, "Thanks for the proposal.\n\nBest,\nTerry");
  const latest = message("latest", partner, owner, "USD 1,500 for the video. We can confirm the rate, but no payment schedule yet.");
  let searches = 0, threadReads = 0;
  const draftRows = [];
  const creatorProfile = "## Public Rates\n- YouTube integration USD 1,500";
  t.mock.method(pool, "query", async ({sql, values}) => {
    assert.match(sql, /INSERT IGNORE INTO influencer_gmail_replies/);
    draftRows.push(values);
    return [{ affectedRows: 1 }];
  });
  t.mock.method(globalThis, "fetch", async (target, options) => {
    const url = new URL(target);
    if (url.hostname === "example.com") {
      const input = JSON.parse(JSON.parse(options.body).messages[1].content);
      if (input.context) assert.equal(input.creatorBusinessProfile, creatorProfile);
      const result = input.context ? { body: "Could you confirm the payment schedule?" } :
        { answer: "Northstar confirmed USD 1,500. The payment schedule is still open." };
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(result) } }] });
    }
    assert.equal(options.method, "GET");
    if (url.pathname.endsWith("/messages")) {
      searches++;
      return Response.json({ messages: [{ id: "latest", threadId: "desk" }] });
    }
    if (url.pathname.endsWith("/threads/desk")) {
      threadReads++;
      return Response.json({ id: "desk", messages: [out, latest] });
    }
    assert.ok(url.pathname.endsWith("/messages/latest"), url.pathname);
    return Response.json(latest);
  });
  const result = await handleMailTool("token", { influencer_id: "fixture", email: owner }, message("command", owner, "bin@binfluencer.xyz", "Follow up"),
    { kind: "reply", q: "Northstar", includeProgress: true, unified: true }, "Check Northstar's progress and draft a follow-up.",
    { creatorBusinessProfile: creatorProfile });
  assert.equal(result.drafted, true);
  assert.match(result.note, /1,500.*payment schedule is still open/);
  assert.equal(searches, 1);
  assert.equal(threadReads, 1);
  assert.equal(draftRows.length, 1);
  assert.equal(draftRows[0][2], "desk");
  assert.equal(draftRows[0][5], "Re: Northstar desk lamp");
  assert.match(draftRows[0][6], /Could you confirm the payment schedule\?\s*Best,\s*Terry/);
  assert.equal(draftRows[0][8], "<latest@example.com>");
});

test("combined draft previews stay together when short and preserve global numbering when split", async () => {
  const { draftPreviewParts, parseNumberedReview, validateDraftOperations } = await import("../lib/gmail/draft-review.js");
  const drafts = ["Desk lamp", "Office chair", "Monitor arm"].map((subject, index) => ({
    gmail_message_id: "draft" + (index + 1), version: 1, subject, recipient: "bin1@binfluencer.xyz", body: "Test body " + (index + 1),
  }));
  const together = draftPreviewParts(drafts, "共 3 封待审草稿");
  assert.equal(together.length, 1);
  assert.match(together[0].text, /1\. Desk lamp[\s\S]*2\. Office chair[\s\S]*3\. Monitor arm/);
  const split = draftPreviewParts(drafts, "共 3 封待审草稿", 60);
  assert.equal(split.length, 3);
  assert.match(split[2].text, /3\. Monitor arm/);
  const snapshot = drafts.map((draft, index) => ({ number: index + 1, id: draft.gmail_message_id, version: 1, subject: draft.subject }));
  const evidence = ["品牌1的草稿可以直接发送", "品牌2的草稿改问2月档期，再给我审核没问题再发送", "品牌方3的草稿增加对付款日期的提问，改完直接发"];
  const instruction = evidence.join("；");
  const result = validateDraftOperations({ operations: [
    {number: 1, action: "send", evidence: evidence[0]},
    {number: 2, action: "editSend", change: "改问2月档期", evidence: evidence[1]},
    {number: 3, action: "editSend", change: "增加对付款日期的提问", evidence: evidence[2]},
  ]}, instruction, snapshot, [1, 2, 3]);
  assert.deepEqual(result.operations.map(item => item.action), ["send", "editReview", "editSend"]);
  const actual = "1 发吧；2 把时间问题改成询问能否在 2 月 7 日交付，先给我审核；3 增加一句询问付款方式，改完直接发。";
  const mixed = validateDraftOperations(parseNumberedReview(actual), actual, snapshot, [1, 2, 3]);
  assert.deepEqual(mixed.operations.map(item => item.action), ["send", "editReview", "editSend"]);
  assert.equal(mixed.operations[1].change, "把时间问题改成询问能否在 2 月 7 日交付");
  assert.equal(mixed.operations[2].change, "增加一句询问付款方式");
  const request = "3 改成请对方发送付款信息";
  assert.equal(validateDraftOperations(parseNumberedReview(request), request, snapshot, [1, 2, 3]).operations[0].action, "editReview");
  assert.equal(validateDraftOperations({ operations: [
    {number: 2, action: "send", evidence: evidence[0]},
  ]}, instruction, snapshot, [1, 2, 3]).operations[0].action, null);
  assert.deepEqual(validateDraftOperations({ operations: [
    {action: "send", evidence: "发吧"},
  ]}, "发吧", snapshot, [3]).operations.map(item=>item.draft.number), [3]);
  assert.equal(validateDraftOperations({operations:[{number:1,action:"send",evidence:"1先别发送"}]},
    "1先别发送", snapshot, [1,2]).operations[0]?.action, null);
});
