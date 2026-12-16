import { parseForwardedCreatorMail } from "../lib/email/forwarded-creator-mail.js";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import dotenv from "dotenv";

// Only the Gmail settings cross the boundary into the existing email event process.
function configure() {
  dotenv.config({ path: ".env.local", quiet: true });
  dotenv.config({ path: ".env", quiet: true });
  const settings = dotenv.parse(readFileSync(new URL("../preview.env", import.meta.url)));
  for (const [key, value] of Object.entries(settings)) {
    if (key.startsWith("INFLUENCER_GMAIL_")) process.env[key] = value;
  }
  process.env.INFLUENCER_GMAIL_MODEL_URL ||= process.env.DEEPSEEK_API_URL;
  process.env.INFLUENCER_GMAIL_MODEL_KEY ||= process.env.DEEPSEEK_API_KEY;
  process.env.INFLUENCER_GMAIL_MODEL ||= process.env.DEEPSEEK_MODEL;
  if (process.env.INFLUENCER_GMAIL_PUBLIC === "1" || !process.env.INFLUENCER_GMAIL_PREVIEW_EMAIL) {
    throw new Error("The Gmail preview worker requires a restricted mailbox");
  }
}

export async function previewGmailTrialOfferAllowed(event, influencerId) {
  if (String(event.to_email || "").toLowerCase() !== "bin@binfluencer.xyz") return false;
  configure();
  const { gmailTrialOfferAllowed } = await import("../lib/gmail/trial-interest.js");
  return gmailTrialOfferAllowed(event, influencerId);
}

export async function routePreviewGmailEvent(event) {
  if (String(event.to_email || "").toLowerCase() !== "bin@binfluencer.xyz") return false;
  configure();
  const { gmailAccess } = await import("../lib/gmail/client.js");
  const { handleBinGmailEvent } = await import("../lib/gmail/mailbox.js");
  const email = String(event.from_email || "").toLowerCase();
  const access = gmailAccess();
  const pinnedId = access.owners.get(email);
  const normalized = pinnedId ? { ...event, influencer_id: pinnedId } : event;
  if (normalized.influencer_id && parseForwardedCreatorMail(normalized.subject, normalized.body_text)) {
    const { processInfluencerEmailEvent } = await import("./process-influencer-email-events.js");
    await processInfluencerEmailEvent(normalized, { alreadyClaimed: true, preparedGmailRoute: false });
    return { finalized: true };
  }
  const { handleGmailTrialResponse } = await import("../lib/gmail/trial-interest.js");
  if (await handleGmailTrialResponse(normalized)) return true;
  const route = await handleBinGmailEvent(normalized, { unified: true });
  if (route === true) return true;
  if (!normalized.influencer_id) return false;
  const { processInfluencerEmailEvent } = await import("./process-influencer-email-events.js");
  await processInfluencerEmailEvent(normalized, { alreadyClaimed: true, preparedGmailRoute: route });
  return { finalized: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  configure();
  process.argv.push("--watch");
  await import("./process-influencer-gmail.js");
}
