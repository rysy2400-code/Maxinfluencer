import { readFile } from "node:fs/promises";
import dotenv from "dotenv";

dotenv.config({ path: ".env.local", quiet: true });
dotenv.config({ path: ".env", quiet: true });
const { default: pool } = await import("../lib/db/mysql-tiktok.js");

try {
  const migration = await readFile(new URL("../lib/db/migrations/add-influencer-gmail.sql", import.meta.url), "utf8");
  for (const statement of migration.split(";").map((sql) => sql.trim()).filter(Boolean)) {
    await pool.query(statement);
  }
  const [[column]] = await pool.query(`SELECT COUNT(*) AS present FROM information_schema.columns
    WHERE table_schema=DATABASE() AND table_name='influencer_gmail_connections' AND column_name='watch_renew_at_ms'`);
  if (!Number(column.present)) {
    await pool.query("ALTER TABLE influencer_gmail_connections ADD COLUMN watch_renew_at_ms BIGINT");
  }
  const [[deliveryColumn]] = await pool.query(`SELECT COUNT(*) AS present FROM information_schema.columns
    WHERE table_schema=DATABASE() AND table_name='influencer_gmail_automation_runs' AND column_name='delivery_status'`);
  if (!Number(deliveryColumn.present)) {
    await pool.query("ALTER TABLE influencer_gmail_automation_runs ADD COLUMN delivery_status VARCHAR(12) NOT NULL DEFAULT 'sent'");
  }
  const [[legacy]] = await pool.query(`SELECT COUNT(*) AS present FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_name='influencer_gmail_watches'`);
  if (Number(legacy.present)) {
    await pool.query(`UPDATE influencer_gmail_connections c JOIN influencer_gmail_watches w
      ON c.influencer_id=w.influencer_id AND c.consent_generation=w.generation
      SET c.watch_renew_at_ms=w.renew_at_ms WHERE c.watch_renew_at_ms IS NULL`);
  }
  console.log("Bin Gmail tables are ready.");
} finally {
  await pool.end();
}
