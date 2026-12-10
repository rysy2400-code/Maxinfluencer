import { createServer } from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server.js";
import dotenv from "dotenv";

dotenv.config({ path: fileURLToPath(new URL("../preview.env", import.meta.url)), override: true, quiet: true });
dotenv.config({ path: ".env", quiet: true });
dotenv.config({ path: ".env.local", quiet: true });

process.env.INFLUENCER_GMAIL_MODEL_URL ||= process.env.DEEPSEEK_API_URL;
process.env.INFLUENCER_GMAIL_MODEL_KEY ||= process.env.DEEPSEEK_API_KEY;
process.env.INFLUENCER_GMAIL_MODEL ||= process.env.DEEPSEEK_MODEL;

const { enabled, config, gmailAccess } = await import("../lib/gmail/client.js");
if (!enabled() || !gmailAccess().ids?.length) throw new Error("A restricted preview mailbox is required.");
const { base } = config();
const { GET: connect } = await import("../app/api/influencers/gmail/connect/route.js");
const { POST: push } = await import("../app/api/influencers/gmail/push/route.js");
const { GET: callback } = await import("../app/api/influencers/gmail/callback/route.js");
const { pollGmailMailboxes } = await import("../lib/gmail/mailbox.js");
const { sendPreviewInvitation } = await import("./invite-influencer-gmail-preview.mjs");

const routes = new Map([
  ["GET /api/influencers/gmail/connect", connect],
  ["GET /api/influencers/gmail/callback", callback],
  ["POST /api/influencers/gmail/push", push],
]);
const server = createServer(async (request, reply) => {
  try {
    const url = new URL(request.url, base);
    const route = url.origin === base && routes.get(request.method + " " + url.pathname);
    const response = route
      ? await route(new NextRequest(url, {
        method: request.method, headers: request.headers,
        ...(request.method === "POST" ? { body: Readable.toWeb(request), duplex: "half" } : {}),
      }))
      : new Response("Not found.", { status: 404 });
    reply.statusCode = response.status;
    for (const [name, value] of response.headers) reply.setHeader(name, value);
    if (response.body) Readable.fromWeb(response.body).pipe(reply);
    else reply.end();
  } catch {
    reply.statusCode = 503;
    reply.end("Gmail preview is temporarily unavailable.");
  }
});
server.listen(Number(process.env.INFLUENCER_GMAIL_PREVIEW_PORT || 3114), "127.0.0.1");
server.on("error", () => process.exit(1));
async function poll() {
  try {
    await pollGmailMailboxes();
  } catch (error) {
    console.error("[Gmail preview] Worker error", error.code || error.name);
  } finally {
    setTimeout(poll, 5000);
  }
}
async function waitForPreviewRequest() {
  try {
    if (await sendPreviewInvitation()) {
      console.log("[Gmail preview] Invitation delivered");
    }
  } catch (error) {
    console.error("[Gmail preview] Invitation check failed", error.code || error.name);
  }
  setTimeout(waitForPreviewRequest, 5000);
}
if (process.env.INFLUENCER_GMAIL_WEB_ONLY !== "1") {
  void waitForPreviewRequest();
  await poll();
}
