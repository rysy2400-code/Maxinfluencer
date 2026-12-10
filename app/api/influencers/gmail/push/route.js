import { createRemoteJWKSet, jwtVerify } from "jose";
import { emailAddress, enabled } from "../../../../../lib/gmail/client.js";
import { db } from "../../../../../lib/gmail/store.js";

export const runtime = "nodejs";

const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

export async function POST(request) {
  const audience = process.env.INFLUENCER_GMAIL_PUSH_AUDIENCE;
  const serviceAccount = process.env.INFLUENCER_GMAIL_PUSH_SERVICE_ACCOUNT;
  const subscription = process.env.INFLUENCER_GMAIL_PUSH_SUBSCRIPTION;
  if (!enabled() || !audience || !serviceAccount || !subscription) return new Response(null, { status: 404 });

  try {
    const bearer = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    const { payload } = await jwtVerify(bearer || "", googleKeys, {
      issuer: ["https://accounts.google.com", "accounts.google.com"], audience, algorithms: ["RS256"],
    });
    if (payload.email !== serviceAccount || payload.email_verified !== true) return new Response(null, { status: 403 });
  } catch {
    return new Response(null, { status: 401 });
  }

  let email;
  try {
    const delivery = await request.json();
    if (delivery.subscription !== subscription) return new Response(null, { status: 403 });
    const data = JSON.parse(Buffer.from(delivery.message.data, "base64").toString("utf8"));
    email = emailAddress(data.emailAddress);
    if (!email || !/^\d+$/.test(String(data.historyId))) return new Response(null, { status: 400 });
  } catch {
    return new Response(null, { status: 400 });
  }
  // A push is only a wake-up signal. The worker advances the durable Gmail history cursor.
  const changed = await db("UPDATE influencer_gmail_connections SET last_poll_at=NULL WHERE email=? AND refresh_token IS NOT NULL", [email]);
  if (changed.affectedRows) console.log("[Bin Gmail push] Mailbox wake-up accepted");
  return new Response(null, { status: 204 });
}
