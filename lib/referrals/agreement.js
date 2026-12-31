import fs from "node:fs/promises";
import { PDFDocument, rgb } from "pdf-lib";
import { DEFAULT_SIGNATURE_PNG } from "../contract/contract-pdf.js";
import { embedInvoiceFont } from "../billing/invoice-font.js";
import { wrapTextLines } from "../billing/invoice-pdf-layout.js";
import { address } from "./program.js";

export const terms = [
  [
    "1. Eligible introductions",
    "Introduce a brand or agency purchaser by email. The first valid introduction of a new contact earns credit. We verify the work email and purchaser identity. Different people at one company qualify separately. Existing contacts, duplicate referrals and alternate addresses for the same person do not qualify.",
  ],
  [
    "2. Commission and term",
    "For 12 months from each first valid introduction, Binfluencer pays you 5% of eligible settled fees for other creators booked through us by that contact, across all brands and repeat campaigns. We fund this reward. Your own deals, refunds, taxes, products, shipping and ad spend are excluded.",
  ],
  [
    "3. Payment",
    "After delivery and client acceptance, we initiate payment to your designated bank account when we pay the participating creator. Bank processing times may vary.",
  ],
  [
    "4. Updates and privacy",
    "We email progress updates and a breakdown of eligible settled fees, your 5% reward and payment status, subject to client and creator confidentiality.",
  ],
  [
    "5. Participation",
    "Participation is voluntary and non-exclusive. No minimum referrals are required. You can confirm by replying to this email. A signature and a returned copy are optional. Valid introductions earn rewards even without a signed agreement.",
  ],
];

export function agreementProfile(row, from) {
  const email = address(from);
  const clean = (s) =>
    String(s || "")
      .replace(/[\r\n\t]+/g, " ")
      .trim();
  const handle = clean(row?.username);
  if (!email || email !== address(row?.influencerEmail) || !handle) return null;
  return {
    email,
    name: clean(row.displayName) || handle,
    account: [clean(row.platform), "@" + handle.replace(/^@/, "")]
      .filter(Boolean)
      .join(" "),
  };
}

export async function agreementPdf({ number, date, name, email, account }) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]);
  page.drawRectangle({
    x: 0,
    y: 0,
    width: 595.28,
    height: 841.89,
    color: rgb(1, 1, 1),
  });
  const font = await embedInvoiceFont(doc);
  const ink = rgb(0.12, 0.14, 0.18),
    muted = rgb(0.4, 0.43, 0.47);
  let y = 787;
  function write(text, size = 11, color = ink) {
    for (const line of wrapTextLines(text, 483, font, size)) {
      if (font.widthOfTextAtSize(line, size) > 484)
        throw Error("Referral profile exceeds page width");
      page.drawText(line, { x: 56, y, font, size, color });
      y -= size * 1.43;
    }
  }
  function rule() {
    page.drawLine({
      start: { x: 56, y },
      end: { x: 539, y },
      color: rgb(0.76, 0.79, 0.83),
      thickness: 0.7,
    });
    y -= 21;
  }
  write("Creator Referral Agreement", 17);
  write(number + "     |     " + date, 10, muted);
  y -= 6;
  rule();
  write("Agency     Binfluencer    ·    https://www.binfluencer.xyz");
  write("Creator    " + name + "    ·    " + account);
  write("Email        " + email);
  for (const [title, text] of terms) {
    y -= 15;
    write(title, 12);
    y -= 2;
    write(text);
  }
  if (y < 155) throw Error("Referral agreement needs layout review");
  y -= 23;
  rule();
  write("Binfluencer");
  page.drawText("Creator (optional)", {
    x: 317,
    y: y + 15.73,
    font,
    size: 10,
    color: ink,
  });
  const signature = await doc.embedPng(
    await fs.readFile(DEFAULT_SIGNATURE_PNG),
  );
  page.drawImage(signature, {
    x: 56,
    y: y - 32,
    ...signature.scaleToFit(115, 39),
  });
  page.drawLine({
    start: { x: 317, y: y - 30 },
    end: { x: 535, y: y - 30 },
    color: muted,
    thickness: 0.6,
  });
  y -= 47;
  write("Bin, Founder", 9, muted);
  return Buffer.from(await doc.save());
}

// Persist the issued PDF so a request for a copy never changes terms or dates.
export async function issueAgreement(
  q,
  creatorId,
  profile,
  eventId,
  resend = false,
) {
  const [previous] = await q(
    "SELECT * FROM bin_referral_agreement WHERE creator_id=?",
    [creatorId],
  );
  if (previous) {
    if (
      previous.email !== profile.email ||
      String(previous.event_id) === String(eventId) ||
      !resend ||
      previous.status !== "sent"
    )
      return null;
    const claim = await q(
      "UPDATE bin_referral_agreement SET status='sending',event_id=? WHERE creator_id=? AND event_id=? AND status='sent'",
      [eventId, creatorId, previous.event_id],
    );
    return claim.affectedRows ? attachment(previous) : null;
  }
  const date = new Date().toISOString().slice(0, 10);
  const number = "REF-" + date.replaceAll("-", "") + "-" + eventId;
  const pdf = await agreementPdf({ ...profile, number, date });
  try {
    await q(
      "INSERT INTO bin_referral_agreement(creator_id,number,email,pdf,event_id,status) VALUES(?,?,?,?,?,'sending')",
      [creatorId, number, profile.email, pdf, eventId],
    );
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") return null;
    throw err;
  }
  return attachment({ number, pdf });
}

export function attachment(row) {
  return {
    filename: row.number + ".pdf",
    contentType: "application/pdf",
    content: row.pdf,
  };
}

export function agreementIntent(email, event) {
  const quote = email.referralEvidence;
  const own = String(event.body_text || "").split(
    /^(?:>|On .+wrote:|From:|-----Original Message|发件人[:：])/im,
  )[0];
  return (
    typeof quote === "string" &&
    quote.trim().length > 1 &&
    own.includes(quote.trim()) &&
    ["join", "request", "accept"].includes(email.referralAgreement)
  );
}
