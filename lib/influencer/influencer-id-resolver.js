// 平台 influencer_id 归一化：把 handle / 用户名 / display_name 统一成 tiktok_influencer.influencer_id
import { queryTikTok } from "../db/mysql-tiktok.js";

const NORMALIZE_CACHE = new Map();

function normalizeKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^@/, "");
}

/**
 * 输入任意标识（平台 influencer_id / username / display_name / handle），
 * 返回规范平台 influencer_id；找不到返回 null。
 * 带进程内缓存，避免同一批事件反复查库。
 * @param {string|null|undefined} idOrHandle
 * @returns {Promise<string|null>}
 */
export async function normalizeCanonicalInfluencerId(idOrHandle) {
  const key = normalizeKey(idOrHandle);
  if (!key) return null;
  if (NORMALIZE_CACHE.has(key)) return NORMALIZE_CACHE.get(key);

  // 分步走索引短查询（不要写成 OR + LOWER/TRIM 的单条语句）：
  // tiktok_influencer 约 490 万行 / 43GB，OR 里带 LOWER(TRIM(...)) 会让优化器放弃索引、
  // 全表扫描（EXPLAIN type=ALL），实测单次 150s+，超过查询超时，是首触达事件反复失败的根因之一。
  // 拆开后：influencer_id 命中 uk_influencer_id（const）、username 命中 idx_username；
  // username 列排序规则为 utf8mb4_unicode_ci，本身大小写不敏感，无需再套 LOWER()。
  const canonical =
    (await lookupCanonicalByInfluencerId(key)) ||
    (await lookupCanonicalByUsername(key)) ||
    (await lookupCanonicalByDisplayName(key));
  NORMALIZE_CACHE.set(key, canonical);
  return canonical;
}

/** 按平台 influencer_id 精确命中（uk_influencer_id，const，最快）。 */
async function lookupCanonicalByInfluencerId(key) {
  const rows = await queryTikTok(
    `SELECT influencer_id FROM tiktok_influencer WHERE influencer_id = ? LIMIT 1`,
    [key]
  );
  return rows && rows[0] ? rows[0].influencer_id : null;
}

/** 按 username 精确命中（idx_username；列排序规则大小写不敏感）。 */
async function lookupCanonicalByUsername(key) {
  const rows = await queryTikTok(
    `SELECT influencer_id FROM tiktok_influencer WHERE username = ? LIMIT 1`,
    [key]
  );
  return rows && rows[0] ? rows[0].influencer_id : null;
}

/** 最后兜底：按 display_name 精确命中（idx_display_name 前缀索引，仅当前两步都未命中时才执行）。 */
async function lookupCanonicalByDisplayName(key) {
  const rows = await queryTikTok(
    `SELECT influencer_id FROM tiktok_influencer WHERE display_name = ? LIMIT 1`,
    [key]
  );
  return rows && rows[0] ? rows[0].influencer_id : null;
}

export function clearNormalizeCache() {
  NORMALIZE_CACHE.clear();
}
