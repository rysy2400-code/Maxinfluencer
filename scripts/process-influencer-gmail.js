import { setTimeout as delay } from "node:timers/promises";
import dotenv from "dotenv";

dotenv.config({ path: ".env.local", quiet: true });
dotenv.config({ path: ".env", quiet: true });

const { config, enabled } = await import("../lib/gmail/client.js");
const watching = process.argv.includes("--watch");

if (!enabled()) {
  if (watching) throw new Error("Gmail worker requires INFLUENCER_GMAIL_ENABLED=1");
} else {
  config();
  const { default: pool } = await import("../lib/db/mysql-tiktok.js");
  const { pollGmailMailboxes } = await import("../lib/gmail/mailbox.js");
  let stopping = false;
  const stop = () => { stopping = true; };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    do {
      await pollGmailMailboxes();
      if (watching && !stopping) await delay(5000);
    } while (watching && !stopping);
  } finally {
    await pool.end();
  }
}
