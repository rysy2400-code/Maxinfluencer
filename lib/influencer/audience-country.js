import { normalizeInfluencerCountryToIso as iso, resolveAllowedCountriesFromCampaign } from "./campaign-country-codes.js";

import { normalizePlatformSlug } from "./resolve-campaign-platforms.js";
import { LABEL_TO_ISO, ISO_TO_ZH_LABEL } from "./iso-country-registry.js";

const names = new Map();
for (const [label, code] of Object.entries(LABEL_TO_ISO)) {
  if (!names.has(code)) names.set(code, new Set([ISO_TO_ZH_LABEL[code]]));
  if (label.length > 2) names.get(code).add(label.toLowerCase());
}

function mentionsCountry(text, code) {
  if (new RegExp("\\b" + code + "\\b").test(text)) return true;
  const lower = text.toLowerCase();
  return [...(names.get(code) || [])].some(name => {
    if (!name) return false;
    if (/[^a-z ]/.test(name)) return lower.includes(name);
    return new RegExp("\\b" + name + "\\b").test(lower);
  });
}

export function countryReview(item, campaign) {
  const targets = resolveAllowedCountriesFromCampaign(campaign);
  if (!targets.length) return "unrestricted";
  // Legacy snapshots used videoPublishCountry as a residence fallback.
  const registered = iso(item.accountCountry) || iso(item.account_country) ||
    (!("accountCountry" in item || "account_country" in item) && (iso(item.videoPublishCountry) || iso(item.video_publish_country)));
  const residence = iso(item.residenceCountry) || iso(item.residence_country);
  const audience = Array.isArray(item.audienceInfo?.countries) ? item.audienceInfo.countries.map(row => iso(row?.country)).filter(Boolean) : [];
  if ([registered, residence, ...audience].some(code => targets.includes(code))) return "matched";
  return registered && residence && audience.length && !item.audienceInfo?.refused &&
    !item.audienceInfo?.incomplete ? "mismatch" : "missing";
}

// A shared email identity may represent several accounts. Only propagate a
// distribution when the evidence resolves to one account across campaigns.
export function audienceExecutions(executions, delta) {
  const platform = normalizePlatformSlug(delta.audiencePlatform);
  const handle = value => String(value || "").trim().replace(/^@/, "").toLowerCase();
  const requested = handle(delta.audienceHandle);
  const platformOf = ex => normalizePlatformSlug(ex.creatorPlatform || ex.influencerSnapshot?.platform);
  const candidates = executions.filter(ex =>
    (!delta.audiencePlatform || (platform && platformOf(ex) === platform)) &&
    (!requested || handle(ex.tiktokUsername) === requested));
  const accounts = new Set(candidates.map(ex => [platformOf(ex), handle(ex.tiktokUsername)].join(":")));
  return accounts.size === 1 ? candidates : [];
}

export function audienceUpdate(delta, event, attachments = []) {
  const image = attachments.find(a => a.attachmentId && String(a.attachmentId) === String(delta.audienceScreenshotId)
    && a.contentType?.startsWith("image/"));
  const source = image ? image.extractedKind === "image_ocr_text" ? image.extractedText : "" : event.body_text;
  const countries = new Map();
  for (const row of Array.isArray(delta.audienceCountries) ? delta.audienceCountries : []) {
    const country = /^[A-Z]{2}$/.test(row?.country) && iso(row.country);
    const evidence = row?.evidence?.trim?.();
    if (!country || !evidence || !source?.includes(evidence) || !mentionsCountry(evidence, country) || (delta.audienceScreenshotId && !image)) continue;
    const p = row.percent;
    const percent = Number.isFinite(p) && p >= 0 && p <= 100 &&
      [...evidence.matchAll(/(\d+(?:[.,]\d+)?)\s*[%％]/g)].some(m => Number(m[1].replace(",", ".")) === p) ? p : null;
    countries.set(country, { country, percent, evidence: evidence.slice(0, 500) });
  }
  const refused = delta.countryRefused === true;
  if (!image && !countries.size && !refused) return null;
  return {
    ...(countries.size ? { countries: [...countries.values()], source: image ? "screenshot_extracted" : "self_reported",
      platform: typeof delta.audiencePlatform === "string" ? delta.audiencePlatform.slice(0, 50) : null,
      sourceEventId: String(event.id) } : {}),
    ...(image ? { screenshotId: String(image.attachmentId), extractionStatus: countries.size ? "extracted" : "unreadable" } : {}),
    refused, incomplete: Boolean(image && !countries.size) || delta.audienceIncomplete === true,
    updatedAt: new Date().toISOString(), eventId: String(event.id),
  };
}
