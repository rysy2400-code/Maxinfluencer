import assert from "node:assert/strict";
import test from "node:test";
import { requestReadOnlyCampaignEmail } from "../lib/chat/read-only-email-request.js";

const message = { role: "user", content: "@creator 这位红人辛苦看看邮件中有无ad code 我验收需要ad code" };

test("recovers from a browser Load failed error and an upstream restart", async () => {
  const payloads = [];
  const waits = [];
  const result = await requestReadOnlyCampaignEmail("fixture-session", message, {
    fetchRequest: async (url, request) => {
      assert.equal(url, "/api/chat");
      payloads.push(JSON.parse(request.body));
      if (payloads.length === 1) throw new TypeError("Load failed");
      if (payloads.length === 2) return new Response("Bad Gateway", { status: 502 });
      return Response.json({ reply: "红人发过投流码。" });
    },
    wait: async (ms) => waits.push(ms),
  });
  assert.equal(result.reply, "红人发过投流码。");
  assert.deepEqual(waits, [600, 1400]);
  assert.match(payloads[0].turnId, /^[a-f0-9-]{36}$/i);
  assert.deepEqual(payloads, Array.from({ length: 3 }, () => ({
    sessionId: "fixture-session", messages: [message], readOnlyCampaignEmail: true, turnId: payloads[0].turnId,
  })));
});

test("does not retry authorization failures", async () => {
  let calls = 0;
  await assert.rejects(requestReadOnlyCampaignEmail("fixture-session", message, {
    fetchRequest: async () => {
      calls += 1;
      return Response.json({ error: "无权访问该会话" }, { status: 403 });
    },
  }), /无权访问/);
  assert.equal(calls, 1);
});

test("reports a persistent connection failure in Chinese", async () => {
  await assert.rejects(requestReadOnlyCampaignEmail("fixture-session", message, {
    fetchRequest: async () => { throw new TypeError("Load failed"); },
    wait: async () => {},
  }), /邮件查询连接中断/);
});

test("distinguishes a query service failure from a browser connection failure", async () => {
  await assert.rejects(requestReadOnlyCampaignEmail("fixture-session", message, {
    fetchRequest: async () => Response.json({ error: "邮件查询暂时不可用，请稍后重试。" }, { status: 503 }),
    wait: async () => {},
  }), /邮件查询暂时不可用/);
});
