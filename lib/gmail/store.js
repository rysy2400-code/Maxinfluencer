import { createHmac } from "node:crypto";
import pool from "../db/mysql-tiktok.js";
import { config } from "./client.js";

export async function db(sql, params = []) {
  const [result] = await pool.query({ sql, values: params, timeout: 10000 });
  return result;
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
