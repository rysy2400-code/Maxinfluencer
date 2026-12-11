import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server.js";
import { authorizationUrl, enabled, hash, seal } from "../../../../../lib/gmail/client.js";
import { db, gmailTrialAccountAllowed } from "../../../../../lib/gmail/store.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request) {
  if (!enabled()) return new Response("Gmail connection is unavailable.", { status: 404 });
  const token = new URL(request.url).searchParams.get("invite") || "";
  if (!/^[\w-]{43}$/.test(token)) return new Response("Invalid invitation.", { status: 400 });
  const digest = hash(token);
  const [invite] = await db(
    "SELECT influencer_id,email FROM influencer_gmail_invites WHERE token_hash=? AND used_at IS NULL AND expires_at>NOW()", [digest]
  );
  if (!invite || !await gmailTrialAccountAllowed(invite.influencer_id, invite.email)) return new Response("This link expired. Reply to Bin to request a new one.", { status: 410 });
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const url = authorizationUrl(invite.email, state, verifier);
  const page = new NextResponse(
    '<!doctype html><html lang="en"><meta charset="utf-8"><title>Connect Gmail to Bin</title>' +
    '<h1>Connect Gmail to Bin</h1><p>Bin uses new mail to identify brand collaboration inquiries. ' +
    'It sends replies from your Gmail after you approve them in your email thread with Bin. ' +
    'Relevant email content is processed by the drafting model to provide this feature. ' +
    'You can disconnect by replying “Disconnect Gmail”.</p><p><a href="' +
    url.replaceAll("&", "&amp;") + '">Continue to Google</a></p></html>',
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } }
  );
  page.cookies.set("bin_gmail_oauth", seal(JSON.stringify({ digest, verifier }), state), {
    httpOnly: true, secure: true, sameSite: "lax", path: "/api/influencers/gmail/callback", maxAge: 600,
  });
  return page;
}
