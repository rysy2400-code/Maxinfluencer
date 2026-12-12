import { emailAddress, gmail, header, plainBody } from "./client.js";
import { REPLY_HANDOFF_MAILBOX } from "../email/influencer-thread-mail.js";

const closing = /^(?:best(?: regards| wishes)?|kind regards|warm regards|regards|sincerely|thanks(?: again)?|thank you|cheers|many thanks|谢谢|敬上|祝好)[,，。!！]?$/iu;
const placeholder = /^[\s*_]*[\[({<]\s*(?:your(?: full)? name|creator(?:'s)? name|name|signature|your signature|你的(?:姓名|名字|署名)|姓名|署名)\s*[\])}>][\s*_]*$/iu;
const name = /^(?=.{1,64}$)[\p{L}\p{M}][\p{L}\p{M} .’'·＆&-]*$/u;
const quoted = /^\s*(?:>|On .+wrote:|From:|发件人[:：]|[-_]{4,})/im;

export function signedName(body) {
  const text = String(body || "").split(quoted, 1)[0];
  const lines = text.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 2; i >= Math.max(0, lines.length - 3); i--) {
    if (!closing.test(lines[i])) continue;
    const signature = lines.slice(i + 1);
    if (signature.every((line) => name.test(line) && line.split(/\s+/).length <= 5 && !closing.test(line) && !placeholder.test(line))) {
      return signature.join("\n");
    }
  }
  return "";
}

function ownerSignature(messages, owner) {
  return [...messages].sort((a, b) => Number(b.internalDate || 0) - Number(a.internalDate || 0))
    .find((mail) => mail.labelIds?.includes("SENT") &&
      emailAddress(header(mail, "from")) === owner &&
      emailAddress(header(mail, "to")) !== REPLY_HANDOFF_MAILBOX &&
      signedName(plainBody(mail.payload)));
}

export async function creatorSignature(token, owner, messages = [], fallback = undefined) {
  const inThread = ownerSignature(messages, owner);
  if (inThread) return signedName(plainBody(inThread.payload));
  if (fallback !== undefined) return fallback;
  try {
    const recent = await gmail(token, "messages", { q: "in:sent -to:" + REPLY_HANDOFF_MAILBOX + " newer_than:90d", maxResults: 5 });
    const candidates = await Promise.allSettled((recent.messages || []).map(({ id }) =>
      gmail(token, "messages/" + encodeURIComponent(id), { format: "full" })));
    const found = ownerSignature(candidates.filter((candidate) => candidate.status === "fulfilled").map((candidate) => candidate.value), owner);
    return found ? signedName(plainBody(found.payload)) : "";
  } catch {
    return "";
  }
}

export const signatureDraftGuidance = "Write the message without a sign-off or signature; the application adds the creator's actual signature when available. Never output a name or signature placeholder.";

export function withCreatorSignature(body, signature) {
  const lines = String(body || "").trim().split(/\r?\n/).filter((line) => !placeholder.test(line));
  const lastClosing = lines.findLastIndex((line) => closing.test(line.trim()));
  if (lastClosing > 0 && lines.slice(lastClosing + 1).filter((line) => line.trim()).length <= 2) {
    lines.splice(lastClosing);
  }
  const text = lines.join("\n").trim();
  // Keep the stored signature identical to the sign-off the owner reviews.
  return text && signature ? text.slice(0, Math.max(0, 11900 - signature.length)).trimEnd() +
    (/\p{Script=Han}/u.test(text) ? "\n\n祝好，\n" : "\n\nBest,\n") + signature : text;
}
