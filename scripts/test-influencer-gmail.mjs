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
