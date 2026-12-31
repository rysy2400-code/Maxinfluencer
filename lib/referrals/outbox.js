import { randomUUID } from "node:crypto";
import { queryTikTok as db } from "../db/mysql-tiktok.js";
import {
  getOutboundAccountByEmail,
  sendMail,
} from "../email/enterprise-mail-client.js";
import { REPLY_HANDOFF_MAILBOX as bin } from "../email/influencer-thread-mail.js";
import { cleanId, address, enabled } from "./program.js";

export async function queue(
  q,
  tid,
  key,
  to,
  body,
  { subject = "Creator referral", parent, cc, files } = {},
) {
  const id =
    (key.startsWith("reward:") ? "<creator-reward-" : "<ref-") +
    randomUUID() +
    "@binfluencer.xyz>";
  const headers = { "Auto-Submitted": "auto-replied" };
  if (parent && /^[^<>\s]+@[^<>\s]+$/.test(cleanId(parent)))
    headers["In-Reply-To"] = headers.References = "<" + cleanId(parent) + ">";
  const mail = {
    subject: subject.replace(/[\r\n]/g, " ").slice(0, 500),
    text: body + "\n\nBin\nBinfluencer",
    headers,
  };
  if (files?.length) mail.files = files;
  if (cc && address(cc)) mail.cc = address(cc);
  if (!address(to)) throw new Error("Invalid referral recipient");
  await q(
    "INSERT INTO bin_referral_outbox (dedup,thread_id,message_id,recipient,mail) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE dedup=dedup",
    [key, tid, id, to, JSON.stringify(mail)],
  );
  return id;
}

export async function flush(
  send = sendMail,
  account = getOutboundAccountByEmail,
) {
  if (!enabled()) return;
  const rows = await db(
    "SELECT * FROM bin_referral_outbox WHERE status='queued' AND (dedup LIKE 'event:%' OR dedup LIKE 'alias:%' OR dedup LIKE 'reward:%' OR dedup LIKE 'order:%') ORDER BY created_at LIMIT 50",
  );
  if (!rows.length) return;
  const fromAccount = await account(bin);
  if (!fromAccount) throw new Error("Missing Bin mailbox");
  for (const row of rows) {
    if (row.dedup.startsWith("reward:")) {
      const [creator] = await db(
        `SELECT i.contact_status,i.handover_mode FROM bin_referral_thread t
         JOIN tiktok_influencer i ON i.influencer_id=t.creator_id
         WHERE t.id=? AND i.influencer_email=?`,
        [row.thread_id, row.recipient],
      );
      if (
        !creator ||
        creator.contact_status === "do_not_contact" ||
        creator.handover_mode === "assist"
      ) {
        await db(
          "UPDATE bin_referral_outbox SET status='review' WHERE dedup=? AND status='queued'",
          [row.dedup],
        );
        continue;
      }
    }
    const lock = await db(
      "UPDATE bin_referral_outbox SET status='sending' WHERE dedup=? AND status='queued'",
      [row.dedup],
    );
    if (!lock.affectedRows) continue;
    // An ambiguous SMTP result must be reconciled against Sent before retry.
    try {
      const { files = [], ...mail } = row.mail;
      const attachments = [];
      for (const file of files) {
        const [stored] = await db(
          "SELECT filename,content_type,content FROM bin_email_file WHERE id=? AND thread_id=?",
          [file.id, row.thread_id],
        );
        if (!stored) throw Error("Missing email file");
        attachments.push({
          filename: stored.filename,
          contentType: stored.content_type,
          content: stored.content,
        });
      }
      await send({
        ...mail,
        attachments,
        fromAccount,
        to: row.recipient,
        messageId: row.message_id,
      });
      await db("UPDATE bin_referral_outbox SET status='sent' WHERE dedup=?", [
        row.dedup,
      ]);
    } catch (err) {
      await db(
        "UPDATE bin_referral_outbox SET status='uncertain' WHERE dedup=?",
        [row.dedup],
      );
      throw err;
    }
  }
}
