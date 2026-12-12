import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";
import addressParser from "nodemailer/lib/addressparser/index.js";
import { load } from "cheerio";
import MailComposer from "nodemailer/lib/mail-composer/index.js";

const scopes = ["gmail.readonly", "gmail.send"].map((scope) => "https://www.googleapis.com/auth/" + scope);
const googleApi = "https://gmail.googleapis.com/gmail/v1/users/me";
const tokenUrl = "https://oauth2.googleapis.com/token";

export function enabled() {
  return process.env.INFLUENCER_GMAIL_ENABLED === "1";
}

export function preview() {
  const email = process.env.INFLUENCER_GMAIL_PREVIEW_EMAIL;
  if (!email) return null;
  const influencerId = process.env.INFLUENCER_GMAIL_PREVIEW_INFLUENCER;
  const subject = process.env.INFLUENCER_GMAIL_PREVIEW_SUBJECT;
  if (!influencerId) throw new Error("Gmail preview configuration is incomplete");
  return { email: email.toLowerCase(), influencerId, subject };
}

export function gmailAccess(env = process.env) {
  const rawIds = String(env.INFLUENCER_GMAIL_PREVIEW_IDS || "").trim();
  const ids = [...new Set(rawIds.split(",").map((id) => id.trim()).filter(Boolean))];
  const legacyEmail = String(env.INFLUENCER_GMAIL_PREVIEW_EMAIL || "").trim().toLowerCase();
  const legacyId = String(env.INFLUENCER_GMAIL_PREVIEW_INFLUENCER || "").trim();
  if (rawIds && !ids.length) throw new Error("Configure at least one Gmail preview account");
  if (legacyEmail && !legacyId) throw new Error("Gmail preview account is incomplete");
  const configPairs = JSON.parse(env.INFLUENCER_GMAIL_PREVIEW_ACCOUNTS || "{}");
  if (!configPairs || typeof configPairs !== "object" || Array.isArray(configPairs)) throw new Error("Invalid Gmail preview accounts");
  const accounts = new Map();
  const owners = new Map();
  for (const [id, value] of Object.entries(configPairs)) {
    const email = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!id.trim() || !email || emailAddress(email) !== email || owners.has(email) ||
        (legacyEmail && ((id === legacyId && email !== legacyEmail) || (email === legacyEmail && id !== legacyId)))) {
      throw new Error("Invalid or duplicate Gmail preview account");
    }
    accounts.set(id, email);
    owners.set(email, id);
  }
  if (env.INFLUENCER_GMAIL_PUBLIC === "1") {
    if (rawIds || accounts.size || legacyEmail || legacyId) throw new Error("Remove preview settings before enabling public Gmail access");
    return { ids: null, legacyEmail: "", legacyId: "", accounts, owners };
  }
  if (legacyEmail) owners.set(legacyEmail, legacyId);
  return { ids: [...new Set([...ids, ...accounts.keys(), ...(legacyEmail ? [legacyId] : [])])], legacyEmail, legacyId, accounts, owners };
}

export function gmailPreviewBinding(influencerId, email, access = gmailAccess()) {
  const bound = access.accounts.get(String(influencerId));
  return Boolean(bound && bound === String(email).toLowerCase());
}

export function gmailAccountAllowed(influencerId, email, access = gmailAccess()) {
  if (!influencerId || !email) return false;
  const id = String(influencerId);
  const normalized = String(email).toLowerCase();
  const boundOwner = access.owners.get(normalized);
  return (access.ids === null || access.ids.includes(id)) &&
    (!boundOwner || boundOwner === id) &&
    (!access.accounts.has(id) || gmailPreviewBinding(id, normalized, access)) &&
    (id !== access.legacyId || normalized === access.legacyEmail);
}

export function config() {
  const { INFLUENCER_GMAIL_CLIENT_ID: client_id, INFLUENCER_GMAIL_CLIENT_SECRET: client_secret,
    INFLUENCER_GMAIL_ORIGIN: origin, INFLUENCER_GMAIL_KEY: secret,
    INFLUENCER_GMAIL_MODEL_URL: modelUrl, INFLUENCER_GMAIL_MODEL_KEY: modelKey,
    INFLUENCER_GMAIL_MODEL: model } = process.env;
  const key = Buffer.from(secret || "", "base64");
  if (!client_id || !client_secret || !origin || key.length !== 32 || !modelUrl || !modelKey || !model ||
      new URL(origin).protocol !== "https:" || new URL(modelUrl).protocol !== "https:") {
    throw new Error("Gmail integration configuration is incomplete");
  }
  const base = new URL(origin).origin;
  return { client_id, client_secret, base, key, modelUrl, modelKey, model,
    redirect_uri: base + "/api/influencers/gmail/callback" };
}

export function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function seal(value, binding) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", config().key, iv);
  cipher.setAAD(Buffer.from(binding));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

export function unseal(value, binding) {
  const data = Buffer.from(value, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", config().key, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(binding));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}

async function request(url, options, service) {
  const response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(25000) });
  if (!response.ok) {
    const error = new Error(service + " returned HTTP " + response.status);
    error.status = response.status;
    if (service === "Google OAuth") {
      const payload = await response.json().catch(() => ({}));
      error.invalidGrant = payload.error === "invalid_grant";
    }
    throw error;
  }
  return response.json();
}

export function authorizationUrl(email, state, verifier) {
  const { client_id, redirect_uri } = config();
  const params = new URLSearchParams({ client_id, redirect_uri, state, login_hint: email,
    response_type: "code", scope: scopes.join(" "), access_type: "offline", prompt: "consent",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url") });
  return "https://accounts.google.com/o/oauth2/v2/auth?" + params;
}

export async function getToken(params) {
  const { client_id, client_secret } = config();
  return request(tokenUrl, { method: "POST", body: new URLSearchParams({ client_id, client_secret, ...params }) }, "Google OAuth");
}

export function hasScopes(token) {
  return scopes.every((scope) => token.scope?.split(" ").includes(scope));
}

export async function revoke(refreshToken) {
  const result = await fetch("https://oauth2.googleapis.com/revoke", {
    method: "POST", body: new URLSearchParams({ token: refreshToken }), signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  if (!result.ok && result.status !== 400) throw new Error("Gmail revocation was unavailable");
}

export function gmail(token, resource, params = {}, body) {
  return request(googleApi + "/" + resource + "?" + new URLSearchParams(params), {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, ...(body && { "Content-Type": "application/json" }) },
    ...(body && { body: JSON.stringify(body) }),
  }, "Gmail");
}

export function header(message, name) {
  return message.payload?.headers?.find((entry) => entry.name.toLowerCase() === name.toLowerCase())?.value || "";
}

export function emailAddress(value) {
  const [first, ...rest] = addressParser(String(value || ""), { flatten: true });
  return !rest.length && /^[\w.!#$%&'*+/=?^`{|}~-]+@[\w.-]+\.[a-z]{2,}$/i.test(first?.address || "")
    ? first.address.toLowerCase() : "";
}

export function messageId(value) {
  const id = String(value || "").trim().replace(/^<|>$/g, "");
  return /^[a-z0-9_.$+%=-]+@[a-z0-9_.-]+$/i.test(id) && id.length < 250 ? "<" + id + ">" : "";
}

function textPart(part, mimeType) {
  if (part?.filename || /attachment/i.test(header({ payload: part }, "Content-Disposition"))) return "";
  if (part?.mimeType === mimeType && part.body?.data) {
    return Buffer.from(part.body.data.slice(0, 32000), "base64url").toString("utf8");
  }
  if (!part?.mimeType?.startsWith("multipart/")) return "";
  return (part.parts || []).map((child) => textPart(child, mimeType)).find(Boolean) || "";
}

export function plainBody(part) {
  const text = textPart(part, "text/plain");
  if (text) return text;
  const html = textPart(part, "text/html");
  if (!html) return "";
  const $ = load(html);
  $("head, script, style, blockquote, .gmail_quote").remove();
  $("br").replaceWith("\n");
  $("p, div, li").append("\n");
  return $("body").text().trim();
}

export async function sendGmailReply(token, connection, draft, outboundId) {
  const raw = await new MailComposer({
    from: connection.email, to: draft.recipient, subject: draft.subject, text: draft.body,
    messageId: outboundId, inReplyTo: draft.reply_message_id, references: draft.reply_message_id,
  }).compile().build();
  return gmail(token, "messages/send", {}, { raw: raw.toString("base64url"), ...(draft.gmail_thread_id && { threadId: draft.gmail_thread_id }) });
}

export async function modelText(system, data, { tokenAttempts = [1800, 4096] } = {}) {
  const { modelUrl, modelKey, model } = config();
  const messages = [{ role: "system", content: system }, { role: "user", content: JSON.stringify(data) }];
  const reasoning = model.toLowerCase() === "glm-5.3-flash"
    ? { reasoning: { enabled: true } }
    : { thinking: { type: "disabled" }, chat_template_kwargs: { enable_thinking: false } };
  for (const maxTokens of tokenAttempts) {
    const result = await request(modelUrl, {
      method: "POST",
      headers: { Authorization: "Bearer " + modelKey, "Content-Type": "application/json" },
      body: JSON.stringify({ model, temperature: 0, max_tokens: maxTokens, ...reasoning, messages }),
    }, "Gmail drafting model");
    const choice = result.choices?.[0];
    const content = choice?.message?.content;
    if (choice?.finish_reason !== "length" && typeof content === "string" && content.trim()) return content.trim();
    if (choice?.finish_reason === "content_filter") break;
  }
  throw Object.assign(new Error("Gmail drafting model returned no text"), { code: "EMPTY_MODEL_RESPONSE" });
}

export async function modelJson(system, data, options) {
  const text = await modelText(system, data, options);
  return JSON.parse(text.replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/g, ""));
}
