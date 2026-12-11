import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server.js";
import { config, enabled, getToken, gmail, hasScopes, gmailAccess, gmailPreviewBinding, seal, unseal } from "../../../../../lib/gmail/client.js";
import { db, gmailTrialAccountAllowed, withMailboxLock } from "../../../../../lib/gmail/store.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const callbackPath = "/api/influencers/gmail/callback";
const receiptCookie = "bin_gmail_connected";

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function result(text, status, gmailUrl = "https://mail.google.com/mail/") {
  const connected = status === 200;
  const title = connected ? "Gmail connected" : "Gmail connection incomplete";
  const document = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Binfluencer AI</title>
<style>
  *{box-sizing:border-box}body{margin:0;padding:48px 20px;min-height:100svh;display:grid;place-content:center;background:#f4f5fa;color:#182033;font:16px/1.55 system-ui,sans-serif}
  main{width:min(100%,440px);padding:36px;border-radius:24px;background:#fff;border:1px solid #e3e6f0;box-shadow:0 18px 60px #192c5810}
  header{font-weight:650;color:#39405a;margin-bottom:28px}.status{display:grid;place-items:center;width:48px;height:48px;border-radius:14px;background:${connected ? "#e3f6ed" : "#fff2da"};color:${connected ? "#156449" : "#824b10"};font-size:24px;font-weight:700}
  h1{font-size:clamp(26px,6vw,34px);line-height:1.15;letter-spacing:-.035em;margin:16px 0 10px}
  p{margin:0 0 24px;color:#4e5871}a{display:inline-block;background:#35308a;color:white;text-decoration:none;font-weight:650;padding:11px 17px;border-radius:10px}a:hover{background:#252074}a:focus-visible{outline:3px solid #746aff;outline-offset:3px}
</style>
<main><header>Binfluencer AI</header><div class="status" aria-hidden="true">${connected ? "✓" : "!"}</div>
<h1>${title}</h1><p>${escapeHtml(text)}</p>
<a href="${escapeHtml(gmailUrl)}">${connected ? "Back to my Bin thread" : "Open Gmail"}</a></main></html>`;
  const response = new NextResponse(document, {
    status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
  response.cookies.set("bin_gmail_oauth", "", { path: callbackPath, maxAge: 0, secure: true });
  return response;
}

function connected(invite) {
  const response = NextResponse.redirect(new URL(callbackPath, config().base), 303);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  response.cookies.set("bin_gmail_oauth", "", { path: callbackPath, maxAge: 0, secure: true });
  const receipt = seal(JSON.stringify({
    email: invite.email, messageId: invite.bin_parent, expires: Date.now() + 120000,
  }), receiptCookie);
  response.cookies.set(receiptCookie, receipt, {
    path: callbackPath, httpOnly: true, sameSite: "lax", secure: true, maxAge: 120,
  });
  return response;
}

function connectionReceipt(request) {
  const receipt = request.cookies.get(receiptCookie)?.value;
  if (!receipt) return null;
  try {
    const { email, messageId, expires } = JSON.parse(unseal(receipt, receiptCookie));
    if (expires > Date.now() && typeof email === "string" && typeof messageId === "string") {
      const url = new URL("https://mail.google.com/mail/u/");
      url.searchParams.set("authuser", email);
      url.hash = "search/" + encodeURIComponent("in:anywhere rfc822msgid:" + messageId.replace(/^<|>$/g, ""));
      return result("Return to your conversation with Bin to manage drafts and approvals.", 200, url.href);
    }
  } catch {
    return null;
  }
  return null;
}

export async function GET(request) {
  if (!enabled()) return result("Gmail connection is unavailable.", 404);
  const params = new URL(request.url).searchParams;
  const code = params.get("code");
  const state = params.get("state");
  if (!params.size) return connectionReceipt(request) || result("Open the connection link from Bin to get started.", 400);
  let claims;
  try {
    if (!code || !state) return result("Gmail permission was not granted. Return to your Bin thread to try again.", 400);
    claims = JSON.parse(unseal(request.cookies.get("bin_gmail_oauth")?.value || "", state));
  } catch {
    return result("This session expired. Open the connection link from Bin again.", 400);
  }
  try {
    const [invite] = await db(
      "SELECT * FROM influencer_gmail_invites WHERE token_hash=? AND used_at IS NULL AND expires_at>NOW()", [claims.digest]
    );
    const access = gmailAccess();
    if (!invite || !await gmailTrialAccountAllowed(invite.influencer_id, invite.email, access)) return result("This link expired. Reply to Bin to request a new one.", 410);
    return await withMailboxLock(invite.influencer_id, async (database) => {
      const [owners] = await database.execute("SELECT DISTINCT influencer_id FROM tiktok_influencer WHERE influencer_email=? LIMIT 2", [invite.email]);
      const ownerId = String(invite.influencer_id);
      if (!gmailPreviewBinding(ownerId, invite.email, access) &&
          (!owners.some((owner) => String(owner.influencer_id) === ownerId) || (owners.length !== 1 && ownerId !== access.legacyId))) {
        return result("This account cannot be linked. Reply to Bin for assistance.", 409);
      }
      const token = await getToken({ grant_type: "authorization_code", code, code_verifier: claims.verifier,
        redirect_uri: config().redirect_uri });
      if (!token.refresh_token || !hasScopes(token)) return result("Allow both Gmail permissions to finish connecting.", 400);
      const connectedAt = Date.now();
      const profile = await gmail(token.access_token, "profile");
      if (profile.emailAddress?.toLowerCase() !== invite.email) {
        return result("Choose the Gmail account you used to email Bin.", 403);
      }
      const [previous] = await db("SELECT email, refresh_token FROM influencer_gmail_connections WHERE influencer_id=?", [invite.influencer_id]);
      const [owner] = await db("SELECT influencer_id FROM influencer_gmail_connections WHERE email=?", [invite.email]);
      if ((owner && owner.influencer_id !== invite.influencer_id) || (previous && previous.email !== invite.email)) {
        return result("This account cannot be linked. Reply to Bin for assistance.", 409);
      }
      const generation = randomBytes(12).toString("hex");
      const refreshToken = seal(token.refresh_token, invite.influencer_id + ":" + invite.email);
      await database.beginTransaction();
      try {
        const [claimed] = await database.execute(
          "UPDATE influencer_gmail_invites SET used_at=NOW() WHERE token_hash=? AND used_at IS NULL AND expires_at>NOW()",
          [claims.digest]
        );
        if (!claimed.affectedRows) {
          await database.rollback();
          return result("This link has already been used.", 410);
        }
        if (previous) {
          await database.execute("UPDATE influencer_gmail_replies SET status='stale' WHERE influencer_id=? AND status IN ('pending','approved')", [invite.influencer_id]);
          await database.execute(`UPDATE influencer_gmail_connections SET refresh_token=?,
            history_id=IFNULL(history_id,?), connected_at_ms=IFNULL(connected_at_ms,?), bin_subject=?,bin_parent=?,
            auto_brief=0,rule_code=NULL,rule_event=NULL,account_notice='connected',consent_generation=?,
            last_poll_at=NULL,watch_renew_at_ms=NULL WHERE influencer_id=?`,
          [refreshToken, profile.historyId, connectedAt, invite.bin_subject, invite.bin_parent, generation, invite.influencer_id]);
        } else {
          await database.execute(`INSERT INTO influencer_gmail_connections
            (influencer_id,email,refresh_token,history_id,connected_at_ms,bin_subject,bin_parent,account_notice,consent_generation)
            VALUES (?,?,?,?,?,?,?,'connected',?)`,
          [invite.influencer_id, invite.email, refreshToken, profile.historyId, connectedAt, invite.bin_subject, invite.bin_parent, generation]);
        }
        await database.commit();
      } catch (error) {
        await database.rollback();
        throw error;
      }
      return connected(invite);
    });
  } catch {
    return result("Unable to connect Gmail. Open the link from Bin and retry.", 503);
  }
}
