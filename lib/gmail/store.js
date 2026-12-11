import { createHmac } from "node:crypto";
import pool from "../db/mysql-tiktok.js";
import { config, gmailAccess, gmailAccountAllowed } from "./client.js";

export async function db(sql, params = []) {
  const [result] = await pool.query({ sql, values: params, timeout: 10000 });
  return result;
}

export function gmailProfilePilotLimit() {
  const limit = Number(process.env.INFLUENCER_GMAIL_PROFILE_PILOT_LIMIT || 0);
  return Number.isInteger(limit) && limit > 0 && limit <= 50 ? limit : 0;
}

export async function gmailTrialAccountAllowed(id, email, access = gmailAccess()) {
  if (gmailAccountAllowed(id, email, access)) return true;
  if (!id || !email || !gmailProfilePilotLimit() || access.ids?.includes(String(id)) || access.owners.has(email)) return false;
  const [row] = await db(`SELECT 1 FROM tiktok_influencer_agent_event WHERE influencer_id=?
    AND event_type='gmail_trial_interest' AND status='succeeded'
    AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.state'))='admitted'
    AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.email'))=? LIMIT 1`, [id,email]);
  return Boolean(row);
}

export async function withMailboxLock(id, action) {
  const name = "gmail:" + createHmac("sha256", config().key).update(id).digest("hex").slice(0, 56);
  const connection = await pool.getConnection();
  try {
    const [[row]] = await connection.query("SELECT GET_LOCK(?, 3) AS acquired", [name]);
    if (row.acquired !== 1) throw new Error("Gmail mailbox is busy");
    try {
      return await action(connection);
    } finally {
      await connection.query("SELECT RELEASE_LOCK(?)", [name]);
    }
  } finally {
    connection.release();
  }
}

export function inviteToken(id) {
  return createHmac("sha256", config().key).update("gmail-invite:" + id).digest("base64url");
}
