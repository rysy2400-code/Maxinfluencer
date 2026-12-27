import { refundSystemSuggestedQuote } from "../lib/billing/refund-system-quote.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  offer,
  instructions,
  confirm,
  introductionTarget,
} from "../lib/referrals/program.js";
import { CampaignCreationAgent } from "../lib/agents/campaign-creation-agent.js";
import { handleReferral, pollRoute } from "../lib/referrals/mail.js";
import { flush } from "../lib/referrals/outbox.js";
import pool, { queryTikTok as db } from "../lib/db/mysql-tiktok.js";

assert.equal(confirm("Sounds good"), false);
assert.equal(confirm("Confirm publish, but change the budget"), false);
assert.equal(confirm("确认发布！"), true);
assert.match(offer(false), /12 months/);
assert.match(instructions(true), /不必转发首封/);
assert.equal(
  introductionTarget("To: a@foo.test, b@foo.test\nCc: bin@binfluencer.xyz"),
  null,
);
if (process.argv.includes("--mysql")) {
  assert.equal(process.env.TIKTOK_DB_HOST, "127.0.0.1");
  assert.equal(process.env.TIKTOK_DB_NAME, "ref_test");
  assert.equal(
    (await db("SHOW TABLES")).length,
    0,
    "Use a fresh empty ref_test",
  );
  const schema = (path) =>
    readFileSync(new URL("../lib/db/" + path, import.meta.url), "utf8");
  const setup = async (text) => {
    for (const sql of text.replace(/^\s*--.*$/gm, "").split(";"))
      if (sql.trim()) await db(sql);
  };
  try {
    await setup(schema("migrations/add-creator-referrals.sql"));
    await setup(schema("tiktok-advertiser-schema.sql"));
    await setup(
      schema("billing-schema.sql").split(
        "CREATE TABLE IF NOT EXISTS tiktok_advertiser_billing_profile",
      )[0],
    );
    await setup(schema("tiktok-campaign-schema.sql"));
    await setup(
      schema("campaign-execution-schema.sql").split(
        "CREATE TABLE IF NOT EXISTS influencer_special_requests",
      )[0],
    );
    await setup(`CREATE TABLE tiktok_campaign_sessions(id VARCHAR(36) PRIMARY KEY,advertiser_user_id INT,title VARCHAR(255),status VARCHAR(20),messages JSON,context JSON);
 CREATE TABLE tiktok_influencer(influencer_id VARCHAR(128),influencer_email VARCHAR(254),contact_status VARCHAR(40),handover_mode VARCHAR(10));
 INSERT INTO tiktok_influencer VALUES ('c1','creator@example.org','contactable','auto'),('c2','second@example.org','contactable','auto')`);
    await db(
      "INSERT INTO bin_referral_alias VALUES('creator@binfluencer.xyz','c1')",
    );
    const { applyBusinessProfileMailStep } =
      await import("./process-influencer-email-events.js");
    const decision = {
      outboundEmails: [
        { body: "Thanks!", businessProfileMailStep: "referral_instructions" },
      ],
    };
    await applyBusinessProfileMailStep({
      decision,
      event: { body_text: "Interested", from_email: "creator@example.org" },
      influencerId: "c1",
      steps: [{ step: "referral_offer", deliveryStatus: "succeeded" }],
    });
    assert.match(decision.outboundEmails[0].body, /creator@binfluencer.xyz/);
    const sent = [];
    const deliver = () =>
      flush(
        async (mail) => sent.push(mail),
        async () => ({}),
      );
    const brief = {
      brandName: "Demo",
      productName: "Demo Game",
      platform: ["YouTube"],
      markets: ["US"],
      budget: 10000,
      commission: 0,
      publishTimeRange: "After approval",
      deliverables: "1 dedicated video",
    };
    const agent = new CampaignCreationAgent({
      llm: async ([m]) =>
        JSON.stringify({
          patch: JSON.parse(m.content).input.includes("change")
            ? { budget: 5000 }
            : brief,
        }),
      search: async () => [],
    });
    const opts = {
      deliver,
      agent,
      model: async () => ({
        intro: true,
        brand: true,
        wants: true,
        company: "Example LLC",
      }),
    };
    const bin = "bin@binfluencer.xyz",
      brand = "brand@example.org";
    const intro = {
      id: 1,
      message_id: "<test1@example.org>",
      influencer_id: "c1",
      to_email: bin,
      from_email: "creator@example.org",
      body_text: "Introducing Bin",
      raw_headers: "To: Sarah <" + brand + ">\r\nCc: Bin <" + bin + ">",
    };
    assert.equal(
      await pollRoute({ rawHeaders: intro.raw_headers }, bin),
      "introduction",
    );
    await handleReferral(intro, opts);
    assert.equal(sent[0].cc, intro.from_email);
    await handleReferral(intro, opts);
    assert.equal(sent.length, 1);
    let n = 2;
    const reply = (text, parent = sent.at(-1).messageId, from = brand) =>
      handleReferral(
        {
          id: n++,
          body_text: text,
          from_email: from,
          to_email: bin,
          in_reply_to: parent,
          message_id: "<" + randomUUID() + "@example.org>",
        },
        opts,
      );
    await reply("Yes, we need creators https://example.org/demo");
    assert.match(sent.at(-1).text,/Full company name/);
    assert.equal((await db("SELECT * FROM tiktok_advertiser_user")).length,0);
    await reply("Example LLC");
    const old = sent.at(-1).messageId;
    assert.match(sent.at(-1).text, /Confirm publish/);
    assert.match(sent.at(-1).text, /10% platform fee/);
    assert.equal(sent.at(-1).cc, undefined);
    await reply("change budget to 5000");
    const latest = sent.at(-1).messageId;
    assert.match(sent.at(-1).text, /USD 5000/);
    await reply("Confirm publish", old);
    await reply("Confirm publish", latest, "other@example.org");
    assert.equal((await db("SELECT * FROM tiktok_campaign")).length, 0);
    await reply("Confirm publish", latest);
    await reply("Confirm publish", latest);
    const campaigns = await db("SELECT * FROM tiktok_campaign");
    assert.equal(campaigns.length, 1);
    assert.equal(Number(campaigns[0].budget), 5000);
    assert.equal(
      (await db("SELECT username FROM tiktok_advertiser_user"))[0].username,
      brand,
    );
    assert.equal((await db("SELECT * FROM bin_referral_owner")).length, 1);
    const alias = {
      ...intro,
      id: 200,
      from_email: "other@example.org",
      influencer_id: null,
      raw_headers: "To: creator@binfluencer.xyz",
    };
    assert.equal(
      await pollRoute({ rawHeaders: alias.raw_headers }, bin),
      "alias",
    );
    await handleReferral(alias, opts);
    const aliasReply = sent.find((m) => m.to === alias.from_email);
    assert.ok(aliasReply);
    assert.ok(
      sent.some(
        (m) => m.to === intro.from_email && m.text.includes(alias.from_email),
      ),
    );
    await reply(
      "Yes, Example LLC needs creators",
      aliasReply.messageId,
      alias.from_email,
    );
    assert.equal(
      (await db("SELECT state FROM bin_referral_thread WHERE id=200"))[0].state,
      "review",
    );
    assert.equal(
      (await db("SELECT COUNT(*) n FROM tiktok_advertiser_user"))[0].n,
      1,
    );
    for (const rate of [0.01, 0.05, 0.1]) {
      const cid = "old-" + rate;
      const total = 100 + 100 * rate;
      await db(
        "INSERT INTO tiktok_advertiser_balance_ledger(advertiser_id,amount,balance_after,type,campaign_id,influencer_id,influencer_amount,platform_fee_amount,platform_fee_rate,idempotency_key) VALUES(1,?,0,'quote_approve',?,'c2',-100,?,?,?)",
        [
          -total,
          cid,
          -100 * rate,
          rate,
          "quote_approve:" + cid + ":c2:system_profile",
        ],
      );
      const refund = () =>
        refundSystemSuggestedQuote({ campaignId: cid, influencerId: "c2" });
      assert.equal((await refund()).refundedAmount, total);
      assert.equal((await refund()).alreadyProcessed, true);
    }
  } finally {
    await pool.end();
  }
}
console.log("Creator referral checks passed");
