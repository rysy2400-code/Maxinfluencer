import { fileURLToPath, pathToFileURL } from "node:url";
import dotenv from "dotenv";

dotenv.config({ path: fileURLToPath(new URL("../preview.env", import.meta.url)), override: true, quiet: true });
dotenv.config({ path: ".env", quiet: true });
dotenv.config({ path: ".env.local", quiet: true });
process.env.INFLUENCER_GMAIL_MODEL_URL ||= process.env.DEEPSEEK_API_URL;
process.env.INFLUENCER_GMAIL_MODEL_KEY ||= process.env.DEEPSEEK_API_KEY;
process.env.INFLUENCER_GMAIL_MODEL ||= process.env.DEEPSEEK_MODEL;

const { preview } = await import("../lib/gmail/client.js");
const { handleBinGmailEvent } = await import("../lib/gmail/mailbox.js");
const { db } = await import("../lib/gmail/store.js");
const { REPLY_HANDOFF_MAILBOX: bin } = await import("../lib/email/influencer-thread-mail.js");
const { default: pool } = await import("../lib/db/mysql-tiktok.js");

const test = preview();
if (!test) throw new Error("A restricted preview mailbox is required.");
const startedAt = new Date(Date.now() - 60_000);

export async function sendPreviewInvitation() {
  const events = await db(`SELECT e.* FROM tiktok_influencer_email_events e
    WHERE e.from_email=? AND e.to_email=? AND e.received_at>=?
    AND NOT EXISTS (SELECT 1 FROM influencer_gmail_invites i WHERE i.event_id=e.id)
    ORDER BY e.id DESC LIMIT 30`, [test.email, bin, startedAt]);
  for (const event of events) {
    const first = String(event.body_text || "").trim().split(/\\r?\\n/, 1)[0] || event.subject;
    if (!/^(?:请)?(?:帮我管理\\s*gmail|(?:连接|链接)(?:我的)?\\s*gmail|(?:please )?(?:connect|manage) (?:my )?gmail)[。.!！]?$/i.test(first.trim())) continue;
    // Keep the preview compatible with the older mailbox handler on the OAuth host.
    if (await handleBinGmailEvent({ ...event, influencer_id: test.influencerId, body_text: "Connect my Gmail" }) === true) return true;
  }
  return false;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(await sendPreviewInvitation() ? "Preview invitation sent." : "Preview request not found yet.");
  } finally {
    await pool.end();
  }
}
