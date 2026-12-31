import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import {
  agreementIntent,
  agreementProfile,
  issueAgreement,
} from "../lib/referrals/agreement.js";
import { handleReferral } from "../lib/referrals/mail.js";
import { discoverRewards, reconcile } from "../lib/referrals/rewards.js";
import pool, { queryTikTok as db } from "../lib/db/mysql-tiktok.js";

// Run on the disposable schema seeded by test-creator-referrals.mjs --mysql.
assert.equal(process.env.TIKTOK_DB_HOST, "127.0.0.1");
assert.equal(process.env.TIKTOK_DB_NAME, "ref_test");
const profile = {
  displayName: "Creator 2",
  username: "second",
  platform: "Instagram",
  influencerEmail: "second@example.org",
};
assert.equal(agreementProfile(profile, "other@example.org"), null);
assert.equal(
  agreementIntent(
    { referralAgreement: "join", referralEvidence: "I agree" },
    { body_text: "No\n> I agree" },
  ),
  false,
);
const creator = agreementProfile(profile, profile.influencerEmail);
try {
  const pdf = await issueAgreement(db, "c2", creator, 900);
  assert.equal((await PDFDocument.load(pdf.content)).getPageCount(), 1);
  assert.equal(await issueAgreement(db, "c2", creator, 900), null);
  await db(
    "UPDATE bin_referral_agreement SET status='sent' WHERE creator_id='c2'",
  );
  assert.equal(await issueAgreement(db, "c2", creator, 901), null);
  assert.deepEqual(
    (await issueAgreement(db, "c2", creator, 902, true)).content,
    pdf.content,
  );
  const opts = {
    model: async () => ({ intro: true, wants: true, company: "Example LLC" }),
    deliver: async () => {},
  };
  const intro = (id, target) =>
    handleReferral(
      {
        id,
        to_email: "bin@binfluencer.xyz",
        from_email: profile.influencerEmail,
        influencer_id: "c2",
        message_id: "<" + id + "@example.org>",
        body_text: "Introducing Bin",
        raw_headers: "To: " + target + "\r\nCc: bin@binfluencer.xyz",
      },
      opts,
    );
  await intro(400, "BRAND@example.org");
  assert.equal(
    (
      await db(
        "SELECT creator_id FROM bin_referral_contact WHERE contact_email='brand@example.org'",
      )
    )[0].creator_id,
    "c1",
  );
  await db(
    "INSERT INTO tiktok_advertiser_user(advertiser_id,username,password_hash,is_active) VALUES(1,'existing@example.org','dummy',1)",
  );
  await intro(401, "existing@example.org");
  assert.equal(
    (
      await db(
        "SELECT * FROM bin_referral_contact WHERE contact_email='existing@example.org'",
      )
    ).length,
    0,
  );
  await intro(402, "new@example.org");
  const [r] = await db(
    "SELECT last_message FROM bin_referral_thread WHERE id=402",
  );
  await db("UPDATE bin_referral_outbox SET status='sent' WHERE thread_id=402");
  await db(
    "INSERT INTO tiktok_advertiser_user(advertiser_id,username,password_hash,is_active) VALUES(1,'new@example.org','dummy',1)",
  );
  await handleReferral(
    {
      id: 403,
      to_email: "bin@binfluencer.xyz",
      from_email: "new@example.org",
      body_text: "Yes, Example LLC needs creators",
      in_reply_to: r.last_message,
      message_id: "<403@example.org>",
    },
    {
      ...opts,
      agent: {
        llm: async () => JSON.stringify({ patch: {} }),
        search: async () => [],
      },
    },
  );
  const [row] = await db(
    "SELECT * FROM bin_referral_contact WHERE thread_id=402",
  );
  assert.equal(row.advertiser_id, 1);
  assert.equal(row.creator_id, "c2");
  assert.notEqual(row.advertiser_user_id, 1);
  for (const [id, user] of [
    ["one", 1],
    ["two", row.advertiser_user_id],
    ["three", row.advertiser_user_id],
  ]) {
    await db(
      "INSERT INTO tiktok_campaign_sessions(id,advertiser_user_id) VALUES(?,?)",
      [id, user],
    );
    await db(
      "INSERT INTO tiktok_campaign(id,session_id,platform,region) VALUES(?,?,'Instagram','US')",
      [id, id],
    );
    for (const who of ["c1", "c2"])
      await db(
        "INSERT INTO tiktok_campaign_execution(campaign_id,tiktok_username,influencer_id,stage,flat_fee) VALUES(?,?,?,'published',1000)",
        [id, who, who],
      );
  }
  await discoverRewards();
  await discoverRewards();
  const notices = await db(
    "SELECT mail FROM bin_referral_outbox WHERE dedup LIKE 'reward:progress:%'",
  );
  assert.equal(notices.length, 3);
  assert.ok(notices.every((n) => !n.mail.text.includes("1000")));
  const rows = await db(
    "SELECT * FROM bin_referral_reward ORDER BY execution_id",
  );
  assert.deepEqual(
    rows.map((x) => x.creator_id),
    ["c1", "c2", "c2"],
  );
  assert.ok(rows.every((x) => Number(x.reward) === 50));
  const id = rows[0].execution_id;
  await db(
    "INSERT INTO tiktok_advertiser_balance_ledger(advertiser_id,amount,balance_after,type,campaign_id,influencer_id,influencer_amount,platform_fee_amount,platform_fee_rate,idempotency_key) VALUES(1,-1100,0,'quote_approve','one','c2',-1000,-100,0.10,'test-approve')",
  );
  const [clock] = await db("SELECT DATE_FORMAT(NOW(),'%Y-%m-%d %H:%i:%s') t");
  const settled = await reconcile(id, "settle", "verified-001", 800, clock.t);
  assert.equal(Number(settled.reward), 40);
  assert.equal((await reconcile(id, "paid", "payout-001")).status, "paid");
  await assert.rejects(reconcile(id, "paid", "payout-002"));
  console.log("Contact, PDF and reward checks passed");
} finally {
  await pool.end();
}
