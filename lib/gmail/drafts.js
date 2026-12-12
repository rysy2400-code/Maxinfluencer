import { randomBytes } from "node:crypto";
import { emailAddress, header, messageId, plainBody } from "./client.js";
import { REPLY_HANDOFF_MAILBOX } from "../email/influencer-thread-mail.js";
import { db } from "./store.js";

export function threadMessages(thread) {
  return (thread.messages || []).filter((item) => !item.labelIds?.includes("DRAFT"));
}

export function draftReplyTarget(latest, owner, contact = "") {
  const from = emailAddress(header(latest, "from"));
  const sent = latest.labelIds?.includes("SENT");
  const recipient = sent && from === owner ? emailAddress(header(latest, "to")) : from;
  const replyTo = sent ? "" : header(latest, "reply-to");
  const parent = messageId(header(latest, "message-id"));
  const subject = header(latest, "subject").trim();
  if (!parent || !recipient || recipient === owner || recipient === REPLY_HANDOFF_MAILBOX ||
      (sent && from !== owner) || (contact && recipient !== contact) ||
      (replyTo && emailAddress(replyTo) !== recipient) || !subject || /[\r\n]/.test(subject) ||
      latest.labelIds?.some((label) => label === "TRASH" || label === "SPAM")) return null;
  return { recipient, parent, subject: /^re:/i.test(subject) ? subject : "Re: " + subject };
}

export function draftThreadContext(thread) {
  const messages = threadMessages(thread);
  const describe = (item) => ({
    from: header(item, "from"), to: header(item, "to"), subject: header(item, "subject"),
    date: header(item, "date"), body: plainBody(item.payload).slice(0, 2400),
  });
  const recent = messages.slice(-12);
  const early = messages.slice(0, -12).filter((item) =>
    /\b(?:payment|budget|agree|confirm|rights|deliverable|invoice)\b|付款|确认|报价|交付|使用权/i.test(plainBody(item.payload)));
  const selected = new Set([...messages.slice(0, 1), ...early.slice(-5), ...recent]);
  return messages.filter((mail) => selected.has(mail)).map(describe);
}

export async function savePendingDraft({ influencerId, key, threadId, commandId, recipient, subject, body, parent, basis }) {
  const result = await db(`INSERT IGNORE INTO influencer_gmail_replies
    (influencer_id,gmail_message_id,gmail_thread_id,code,status,recipient,subject,body,basis,reply_message_id,command_message_id)
    VALUES (?,?,?,?,'pending',?,?,?,?,?,?)`,
  [influencerId, key, threadId, randomBytes(6).toString("hex"), recipient, subject.slice(0, 512),
    body.slice(0, 12000), basis ? JSON.stringify(basis) : null, parent || null, commandId]);
  return result.affectedRows === 1;
}
