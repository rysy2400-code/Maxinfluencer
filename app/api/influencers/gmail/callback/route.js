import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server.js";
import { config, enabled, getToken, gmail, hasScopes, gmailAccess, gmailAccountAllowed, seal, unseal } from "../../../../../lib/gmail/client.js";
import { db, withMailboxLock } from "../../../../../lib/gmail/store.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function result(text, status) {
  const response = new NextResponse(text, { status, headers: { "Cache-Control": "no-store" } });
  response.cookies.set("bin_gmail_oauth", "", { path: "/api/influencers/gmail/callback", maxAge: 0, secure: true });
  return response;
}

export async function GET(request) {
  if (!enabled()) return result("Gmail connection is unavailable.", 404);
  const params = new URL(request.url).searchParams;
  const code = params.get("code");
  const state = params.get("state");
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
    if (!invite || !gmailAccountAllowed(invite.influencer_id, invite.email, access)) return result("This link expired. Reply to Bin to request a new one.", 410);
    return await withMailboxLock(invite.influencer_id, async (database) => {
      const [owners] = await database.execute("SELECT DISTINCT influencer_id FROM tiktok_influencer WHERE influencer_email=? LIMIT 2", [invite.email]);
      const ownerId = String(invite.influencer_id);
      if (!owners.some((owner) => String(owner.influencer_id) === ownerId) || (owners.length !== 1 && ownerId !== access.legacyId)) {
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
      return result("Gmail connected. Return to your email thread with Bin to manage drafts and approvals.", 200);
    });
  } catch {
    return result("Unable to connect Gmail. Open the link from Bin and retry.", 503);
  }
}
