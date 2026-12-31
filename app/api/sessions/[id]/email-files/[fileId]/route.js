import { getAuthenticatedAdvertiserUser } from "../../../../../../lib/auth/advertiser-auth-http.js";
import { assertUserCanAccessSession } from "../../../../../../lib/auth/session-access.js";
import { queryTikTok } from "../../../../../../lib/db/mysql-tiktok.js";
export async function GET(req, { params }) {
  const user = await getAuthenticatedAdvertiserUser(req);
  if (!user || !(await assertUserCanAccessSession(params.id, user)).ok)
    return new Response(null, { status: 403 });
  const [f] = await queryTikTok(
    "SELECT f.* FROM bin_email_file f JOIN bin_referral_thread t ON t.id=f.thread_id WHERE f.id=? AND t.session_id=?",
    [params.fileId, params.id],
  );
  if (!f) return new Response(null, { status: 404 });
  return new Response(f.content, {
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Type": f.content_type,
      "Content-Disposition":
        'attachment; filename="' +
        f.filename.replace(/[^a-zA-Z0-9_.-]/g, "_") +
        '"',
      "X-Content-Type-Options": "nosniff",
    },
  });
}
