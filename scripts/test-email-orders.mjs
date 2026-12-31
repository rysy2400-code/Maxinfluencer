import { CampaignExecutionAgent } from "../lib/agents/campaign-execution-agent.js";
import { validateActions } from "../lib/execution/client-turn.js";
import assert from "node:assert/strict";
import { readDecisions } from "../lib/referrals/documents.js";
import XLSX from "xlsx";
import { PDFDocument } from "pdf-lib";
import pool, { queryTikTok as db } from "../lib/db/mysql-tiktok.js";
import {
  transaction,
  pollOrders,
  processClientTurn,
  recordReceipt,
} from "../lib/referrals/orders.js";
import { handleReferral } from "../lib/referrals/mail.js";
import {
  approveQuoteWithCharge,
  precheckQuoteApproveCharge,
} from "../lib/billing/approve-quote-charge.js";
import { flush } from "../lib/referrals/outbox.js";
assert.equal(process.env.TIKTOK_DB_NAME, "ref_test");
assert.equal(process.env.TIKTOK_DB_HOST, "127.0.0.1");
try {
  const seen = [];
  const text = "Book C001\nOn Friday someone wrote:\nReject C002";
  const creators = [
    { code: "C001", handle: "one" },
    { code: "C002", handle: "two" },
  ];
  const planned = await new CampaignExecutionAgent().planClientTurn({
    text,
    creators,
    history: Array.from({ length: 25 }, (_, n) => String(n)),
    readOlder: async () => ["older"],
    model: async ([msg]) => {
      const input = JSON.parse(msg.content);
      assert.equal(input.text, "Book C001");
      seen.push(input.history.length);
      return JSON.stringify({
        older: seen.length === 1,
        actions: [
          { code: "C001", kind: "book", evidence: "Book C001" },
          { code: "C002", kind: "reject", evidence: "Reject C002" },
        ],
      });
    },
  });
  assert.deepEqual(seen, [20, 21]);
  assert.deepEqual(
    validateActions(planned, creators, text).map((x) => x.code),
    ["C001"],
  );
  const [{ campaign_id: id }] = await db(
    "select * from bin_email_order where thread_id=1",
  );
  await db("ALTER TABLE tiktok_influencer ADD shipping_info JSON");
  await db(
    "CREATE TABLE tiktok_influencer_conversation_messages(id INT,body_text TEXT,message_id TEXT,campaign_id TEXT,influencer_id TEXT,event_time DATETIME,sent_at DATETIME,created_at DATETIME)",
  );
  await db(
    "CREATE TABLE tiktok_influencer_agent_event(id BIGINT PRIMARY KEY AUTO_INCREMENT,influencer_id varchar(128),campaign_id varchar(36),event_type varchar(80),payload JSON,status varchar(40))",
  );
  await db("UPDATE tiktok_campaign SET status='running' WHERE id=?", [id]);
  for (let n = 1; n <= 12; n++)
    await db(
      "insert into tiktok_campaign_execution(campaign_id,tiktok_username,influencer_id,stage,flat_fee,quote_origin,quote_negotiation,influencer_snapshot) values(?,?,?,'quote_submitted',1000,'creator_quote',?,?)",
      [
        id,
        "person" + n,
        "c" + (n + 1),
        JSON.stringify([
          {
            role: "influencer",
            amount: 1000,
            currency: "USD",
            deliverables:
              n === 2
                ? { videoCount: 2, platforms: ["YouTube"], usageRightsDays: 30 }
                : "1 Reel",
          },
        ]),
        JSON.stringify({ platform: "YouTube" }),
      ],
    );
  for (const check of [approveQuoteWithCharge, precheckQuoteApproveCharge])
    assert.equal(
      (await check({ campaignId: id, advertiserId: 1, influencerId: "c2" }))
        .code,
      "order_payment_required",
    );
  const sent = [];
  const deliver = () =>
    flush(
      async (m) => sent.push(m),
      async () => ({}),
    );
  await pollOrders();
  await deliver();
  const sheet = XLSX.read(sent.at(-1).attachments[0].content);
  assert.equal(sheet.Sheets["Creator Shortlist"].M2.v, 1250);
  assert.equal(sheet.Sheets["Creator Shortlist"].L2.v, "1 Reel");
  assert.match(
    sheet.Sheets["Creator Shortlist"].L3.v,
    /2 video.*YouTube.*30 days/,
  );
  assert.equal(sheet.Sheets["Creator Shortlist"].A11.v, "C010");
  sheet.Sheets["Creator Shortlist"].Q2 = { t: "s", v: "Book" };
  sheet.Sheets["Creator Shortlist"].M2.v = 1;
  assert.equal(
    readDecisions([
      {
        filename: "reply.xlsx",
        content: XLSX.write(sheet, { type: "buffer", bookType: "xlsx" }),
      },
    ]),
    "C001 Book",
  );
  const turn = (n, body_text, actions = [], more = 0) =>
    transaction((q) =>
      processClientTurn(
        q,
        { id: 1 },
        { body_text, message_id: "<order" + n + "@example.org>", id: n },
        { plan: { actions, more, language: "en" } },
      ),
    );
  const mixed = () =>
    turn(
      100,
      "Book C001 and C002. Offer C003 $500. Reject C004. Send 2 more.",
      [
        ...["C001", "C002"].map((code) => ({
          code,
          kind: "book",
          evidence: "Book C001 and C002",
        })),
        {
          code: "C003",
          kind: "ask",
          targetUSD: 500,
          evidence: "Offer C003 $500",
        },
        { code: "C004", kind: "reject", evidence: "Reject C004" },
      ],
      2,
    );
  await mixed();
  await mixed();
  await deliver();
  assert.equal(sent.length, 2);
  const [{ state }] = await db(
    "SELECT state FROM bin_email_order WHERE thread_id=1",
  );
  assert.equal(state.items[0].line.deliverables, "1 Reel");
  assert.equal(
    state.items[1].line.deliverables,
    sheet.Sheets["Creator Shortlist"].L3.v,
  );
  assert.equal(sent[1].attachments.length, 3, sent[1].text);
  assert.equal(sent[1].cc, undefined);
  for (const f of sent[1].attachments.filter((f) =>
    f.filename.endsWith(".pdf"),
  ))
    assert.ok((await PDFDocument.load(f.content)).getPageCount());
  const events = () => db("select * from tiktok_influencer_agent_event");
  assert.equal((await events()).length, 1);
  assert.match(JSON.stringify((await events())[0].payload), /400.00/);
  await turn(
    101,
    "Confirm AGR-1-C001-V2 USD 1250.00\nConfirm AGR-1-C002-V1 USD 1000.00",
  );
  await deliver();
  assert.ok(!sent.at(-1).attachments?.length);
  await turn(
    103,
    "Confirm AGR-1-C001-V1 USD 1250.00\nConfirm AGR-1-C002-V1 USD 999.00",
  );
  await deliver();
  assert.ok(!sent.at(-1).attachments.length);
  const acceptance = {
    id: 102,
    message_id: "<confirm@example.org>",
    in_reply_to: sent[1].messageId,
    from_email: "brand@example.org",
    to_email: "bin@binfluencer.xyz",
    body_text:
      "Confirm AGR-1-C001-V1 USD 1250.00\nConfirm AGR-1-C002-V1 USD 1250.00",
  };
  await handleReferral(acceptance, { deliver });
  await handleReferral(acceptance, { deliver });
  await deliver();
  assert.equal(sent.at(-1).attachments.length, 1);
  assert.match(sent.at(-1).text, /2500.00/);
  assert.equal((await events()).length, 1);
  const receipt = (amount) =>
    recordReceipt({
      thread: 1,
      invoice: "INV-1-1",
      amount,
      reference: "BANK001",
    });
  await assert.rejects(receipt("2499"));
  await db(
    "UPDATE tiktok_campaign_execution SET stage='quote_rejected' WHERE campaign_id=? AND influencer_id='c3'",
    [id],
  );
  await assert.rejects(receipt("2500"), /Recheck creator terms/);
  assert.equal((await db("SELECT * FROM bin_email_receipt")).length, 0);
  assert.equal((await events()).length, 1);
  await db(
    "UPDATE tiktok_campaign_execution SET stage='quote_submitted' WHERE campaign_id=? AND influencer_id='c3'",
    [id],
  );
  await receipt("2500");
  await assert.rejects(receipt("2500"));
  const charges = await db(
    "select * from tiktok_advertiser_balance_ledger where idempotency_key like 'email:%'",
  );
  assert.equal(charges.length, 2);
  for (const c of charges) {
    assert.equal(Number(c.influencer_amount), -1000);
    assert.equal(Number(c.platform_fee_amount), -250);
  }
  assert.equal((await events()).length, 5);
  const { discoverRewards, reconcile } =
    await import("../lib/referrals/rewards.js");
  await db(
    "UPDATE tiktok_campaign_execution SET stage='published' WHERE campaign_id=? AND influencer_id='c2'",
    [id],
  );
  await discoverRewards();
  const [reward] = await db(
    "SELECT * FROM bin_referral_reward WHERE campaign_id=?",
    [id],
  );
  await reconcile(
    reward.execution_id,
    "settle",
    "NET-001",
    "1000",
    (await db("SELECT DATE_FORMAT(NOW(),'%Y-%m-%d %H:%i:%s') stamp"))[0].stamp,
  );
  assert.equal(
    Number(
      (
        await db(
          "SELECT reward FROM bin_referral_reward WHERE execution_id=?",
          [reward.execution_id],
        )
      )[0].reward,
    ),
    50,
  );
  await db(
    "CREATE TABLE tiktok_advertiser_agent_event(id INT AUTO_INCREMENT PRIMARY KEY,campaign_id VARCHAR(36),event_type VARCHAR(80),payload JSON)",
  );
  await db(
    "INSERT INTO tiktok_advertiser_agent_event(campaign_id,event_type,payload) VALUES(?,'creator_replied_special_request',?)",
    [
      id,
      JSON.stringify({
        specialRequestId: (await events())[0].payload.specialRequestId,
        specialRequestStatus: "resolved",
        creatorMessage: "private@example.org",
      }),
    ],
  );
  await pollOrders();
  await deliver();
  const feedback = sent.find((m) => m.text.includes("has replied"));
  assert.ok(feedback);
  assert.equal(feedback.attachments.length, 0);
  assert.doesNotMatch(feedback.text, /private@example|400.00/);
  console.log("Email orders passed");
} finally {
  await pool.end();
}
