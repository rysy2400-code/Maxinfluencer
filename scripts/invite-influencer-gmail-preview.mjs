import { createHash } from "node:crypto";
import { ImapFlow } from "imapflow";
import { fileURLToPath, pathToFileURL } from "node:url";
import dotenv from "dotenv";

dotenv.config({ path: fileURLToPath(new URL("../preview.env", import.meta.url)), override: true, quiet: true });
dotenv.config({ path: ".env", quiet: true });
dotenv.config({ path: ".env.local", quiet: true });
process.env.INFLUENCER_GMAIL_MODEL_URL ||= process.env.DEEPSEEK_API_URL;
process.env.INFLUENCER_GMAIL_MODEL_KEY ||= process.env.DEEPSEEK_API_KEY;
process.env.INFLUENCER_GMAIL_MODEL ||= process.env.DEEPSEEK_MODEL;

const { gmailAccess, gmailAccountAllowed, messageId, preview } = await import("../lib/gmail/client.js");
const { handleBinGmailEvent } = await import("../lib/gmail/mailbox.js");
const { db } = await import("../lib/gmail/store.js");
const { REPLY_HANDOFF_MAILBOX: bin } = await import("../lib/email/influencer-thread-mail.js");
const { default: pool } = await import("../lib/db/mysql-tiktok.js");

const { getOutboundAccountByEmail } = await import("../lib/email/enterprise-mail-client.js");

const test = preview();
const access = gmailAccess();
if (!access.ids?.length) throw new Error("A restricted preview mailbox is required.");
const startedAt = new Date(Date.now() - 5 * 60_000);

function isRequest(body, subject) {
  const first = String(body || "").trim().split(/\r?\n/, 1)[0] || subject;
  return /^(?:请)?(?:帮我管理\s*gmail|(?:连接|链接)(?:我的)?\s*gmail|(?:please )?(?:connect|manage) (?:my )?gmail)[。.!！]?$/i.test(String(first || "").trim());
}

function previewKey(id) {
  return (BigInt("0x" + createHash("sha256").update(id).digest("hex").slice(0, 14)) + 90000000000000000n).toString();
}

async function sendOnce(event) {
  const id = messageId(event.message_id);
  if (!id || !gmailAccountAllowed(event.influencer_id, event.from_email, access)) return false;
  const key = previewKey(id);
  const [sent] = await db("SELECT 1 FROM influencer_gmail_invites WHERE event_id IN (?,?)", [key, event.id || key]);
  if (sent) return false;
  return await handleBinGmailEvent({ ...event, id: key, body_text: "Connect my Gmail" }) === true;
}

function textPart(part) {
  if (!part || part.disposition === "attachment") return null;
  if (part.type === "text/plain") return part.part || "1";
  return (part.childNodes || []).map(textPart).find(Boolean);
}

async function checkImap() {
  if (!test) return false;
  const account = await getOutboundAccountByEmail(bin);
  if (!account?.imap) return false;
  const imap = new ImapFlow({ host: account.imap, port: 993, secure: true, logger: false,
    auth: { user: bin, pass: account.auth_code }, connectionTimeout: 8000, socketTimeout: 12000 });
  imap.on("error", () => {});
  try {
    await imap.connect();
    await imap.mailboxOpen("INBOX", { readOnly: true });
    const uids = await imap.search({ from: test.email, since: startedAt }, { uid: true });
    for (const uid of (uids || []).slice(-12).reverse()) {
      const mail = await imap.fetchOne(uid, { internalDate: true, envelope: true, bodyStructure: true }, { uid: true });
      const envelope = mail?.envelope;
      if (!envelope || Number(new Date(mail.internalDate)) < Number(startedAt) ||
          envelope.from?.[0]?.address?.toLowerCase() !== test.email ||
          !envelope.to?.some((item) => item.address?.toLowerCase() === bin)) continue;
      const id = messageId(envelope.messageId);
      if (!id) continue;
      const [seen] = await db(`SELECT 1 FROM influencer_gmail_invites i LEFT JOIN tiktok_influencer_email_events e ON e.id=i.event_id
        WHERE i.event_id=? OR (e.message_id=? AND e.from_email=? AND e.to_email=?) LIMIT 1`, [previewKey(id), id, test.email, bin]);
      if (seen) continue;
      const part = textPart(mail.bodyStructure);
      const result = part ? await imap.downloadMany(uid, [part], { uid: true, maxBytes: 4096 }) : {};
      if (!isRequest(result[part]?.content?.toString("utf8"), envelope.subject)) continue;
      if (await sendOnce({ influencer_id: test.influencerId, from_email: test.email, to_email: bin, subject: envelope.subject, message_id: id })) return true;
    }
    return false;
  } finally {
    await imap.logout().catch(() => {});
  }
}

let nextImapCheck = 0;

export async function sendPreviewInvitation() {
  const events = await db(`SELECT e.* FROM tiktok_influencer_email_events e
    WHERE e.influencer_id IN (?) AND e.to_email=? AND e.received_at>=?
    AND NOT EXISTS (SELECT 1 FROM influencer_gmail_invites i WHERE i.event_id=e.id)
    ORDER BY e.id DESC LIMIT 30`, [access.ids, bin, startedAt]);
  for (const event of events) {
    if (isRequest(event.body_text, event.subject) && await sendOnce(event)) return true;
  }
  if (Date.now() < nextImapCheck) return false;
  nextImapCheck = Date.now() + 15000;
  return checkImap();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(await sendPreviewInvitation() ? "Preview invitation sent." : "Preview request not found yet.");
  } finally {
    await pool.end();
  }
}
