import pool, { queryTikTok as db } from "../db/mysql-tiktok.js";
import { queue } from "./outbox.js";

// Execution fees are proposals until reconciled with an actual settlement.
// Include subsequent campaigns by purchaser, regardless of their entry channel.
export async function discoverRewards() {
  // A second contact at a known company may be verified after the introduction.
  // Match a single activated account only. This never creates company membership.
  await db(`UPDATE bin_referral_contact o JOIN tiktok_advertiser_user u ON u.username=o.contact_email
    LEFT JOIN tiktok_advertiser_user other ON other.username=u.username AND other.id<>u.id
    SET o.advertiser_user_id=u.id,o.advertiser_id=u.advertiser_id
    WHERE o.advertiser_user_id IS NULL AND u.created_at>=o.starts_at AND u.is_active=1
    AND u.is_admin=0 AND other.id IS NULL`);
  const result =
    await db(`INSERT INTO bin_referral_reward(execution_id,campaign_id,advertiser_id,creator_id,currency,fee,reward)
 SELECT e.id,c.id,o.advertiser_id,o.creator_id,e.currency,e.flat_fee,ROUND(e.flat_fee*o.rate_bps/10000,2)
 FROM bin_referral_contact o JOIN tiktok_advertiser_user u ON u.id=o.advertiser_user_id AND u.advertiser_id=o.advertiser_id
 JOIN tiktok_campaign_sessions s ON s.advertiser_user_id=u.id
 JOIN tiktok_campaign c ON c.session_id=s.id
 JOIN tiktok_campaign_execution e ON e.campaign_id=c.id
 JOIN tiktok_influencer i ON i.influencer_id=e.influencer_id
 WHERE c.deleted_at IS NULL AND e.stage='published' AND e.flat_fee>0 AND e.currency IS NOT NULL
 AND e.created_at>=o.starts_at AND e.created_at<o.ends_at
 AND e.influencer_id<>o.creator_id AND LOWER(i.influencer_email)<>LOWER(o.creator_email)
 ON DUPLICATE KEY UPDATE execution_id=bin_referral_reward.execution_id`);
  // One private progress notice per campaign. No names, prices or draft fees.
  const progress =
    await db(`SELECT DISTINCT o.thread_id,o.creator_email,r.campaign_id
    FROM bin_referral_reward r JOIN tiktok_campaign c ON c.id=r.campaign_id
    JOIN tiktok_campaign_sessions s ON s.id=c.session_id
    JOIN bin_referral_contact o ON o.advertiser_user_id=s.advertiser_user_id
      AND o.creator_id=r.creator_id AND o.advertiser_id=r.advertiser_id
    WHERE r.status='review' AND c.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM bin_referral_outbox b WHERE b.dedup=CONCAT('reward:progress:',o.thread_id,':',r.campaign_id))`);
  for (const item of progress) {
    await queue(
      db,
      item.thread_id,
      "reward:progress:" + item.thread_id + ":" + item.campaign_id,
      item.creator_email,
      "A creator has published content on a campaign from your referral. We will confirm eligible fees and your 5% reward after acceptance and settlement. Referral reference: " +
        item.thread_id +
        ".",
    );
  }
  return result;
}

// Operator imports a verified net fee or records an external payout. No bank transfers here.
export async function reconcile(id, action, reference, amount, completedAt) {
  if (
    !/^[A-Za-z0-9_.:-]{3,128}$/.test(reference || "") ||
    !["settle", "paid", "reverse"].includes(action)
  )
    throw new Error("Invalid action or reference");
  const c = await pool.getConnection();
  const q = async (sql, args) => (await c.query(sql, args))[0];
  try {
    await c.beginTransaction();
    const [r] = await q(
      `SELECT r.*,o.thread_id,o.creator_email,o.rate_bps,e.stage,e.last_event,e.influencer_id,
    i.influencer_email, (?>=o.starts_at AND ?<o.ends_at AND ?<=NOW()) in_term
    FROM bin_referral_reward r JOIN tiktok_campaign c ON c.id=r.campaign_id
    JOIN tiktok_campaign_sessions s ON s.id=c.session_id
    JOIN bin_referral_contact o ON o.advertiser_user_id=s.advertiser_user_id
      AND o.advertiser_id=r.advertiser_id AND o.creator_id=r.creator_id
    JOIN tiktok_campaign_execution e ON e.id=r.execution_id AND e.campaign_id=c.id JOIN tiktok_influencer i ON i.influencer_id=e.influencer_id
    WHERE r.execution_id=? FOR UPDATE`,
      [completedAt || null, completedAt || null, completedAt || null, id],
    );
    if (!r) throw new Error("Unknown reward");
    const expected = { settle: "review", paid: "approved" };
    if (
      action !== "reverse" &&
      (r.status !== expected[action] ||
        r.stage !== "published" ||
        r.last_event?.paymentDisputed ||
        r.influencer_id === r.creator_id ||
        r.influencer_email?.toLowerCase() === r.creator_email.toLowerCase())
    )
      throw new Error("Ineligible reward");
    if (action !== "reverse") {
      // Refunds are positive adjustment rows. Recheck actual net billings at both boundaries.
      const [balance] = await q(
        `SELECT -SUM(influencer_amount) net,-SUM(platform_fee_amount) margin
    FROM tiktok_advertiser_balance_ledger WHERE advertiser_id=? AND campaign_id=? AND influencer_id=? AND currency=?
    AND type IN ('quote_approve','adjustment')`,
        [r.advertiser_id, r.campaign_id, r.influencer_id, r.currency],
      );
      const fee = Number(action === "settle" ? amount : r.fee);
      if (!(
        Number(balance.net) >= fee &&
        Number(balance.margin) > Math.round((fee * r.rate_bps) / 100) / 100
      ))
        throw new Error("Insufficient net charge or margin");
    }
    if (action === "settle") {
      if (
        !r.in_term ||
        !/^\d{1,12}(\.\d{1,2})?$/.test(String(amount)) ||
        !(Number(amount) > 0 && Number(amount) <= Number(r.fee))
      )
        throw new Error("Check date and verified net fee");
      await q(
        `UPDATE bin_referral_reward SET fee=?,reward=ROUND(CAST(? AS DECIMAL(14,2))*?/10000,2),status='approved',settlement_ref=?,completed_at=? WHERE execution_id=?`,
        [amount, amount, r.rate_bps, reference, completedAt, id],
      );
    } else if (action === "paid") {
      await q(
        "UPDATE bin_referral_reward SET payout_ref=?,status='paid' WHERE execution_id=?",
        [reference, id],
      );
    } else {
      if (r.status === "reversed") throw new Error("Already reversed");
      await q(
        "UPDATE bin_referral_reward SET reversal_ref=?,status='reversed' WHERE execution_id=?",
        [reference, id],
      );
    }
    const [result] = await q(
      "SELECT * FROM bin_referral_reward WHERE execution_id=?",
      [id],
    );
    if (action !== "reverse" || r.status !== "review")
      await queue(
        q,
        r.thread_id,
        "reward:" + id + ":" + action,
        r.creator_email,
        "Eligible settled creator fees: " +
          result.currency +
          " " +
          result.fee +
          ". Your platform-funded 5% referral reward of " +
          result.currency +
          " " +
          result.reward +
          " has been " +
          result.status +
          ". Reference: " +
          id +
          ".",
      );
    await c.commit();
    return result;
  } catch (e) {
    await c.rollback();
    throw e;
  } finally {
    c.release();
  }
}
