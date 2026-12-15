import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

// Run against a disposable local MySQL database named maxin_lock_test.
assert.equal(process.env.TIKTOK_DB_HOST, "127.0.0.1");
assert.equal(process.env.TIKTOK_DB_NAME, "maxin_lock_test");
assert.ok(process.env.TIKTOK_DB_PORT);
assert.ok(process.env.TIKTOK_DB_USER);

const { tiktokPool, queryTikTok } = await import("../lib/db/mysql-tiktok.js");
const { saveTikTokInfluencers } = await import("../lib/db/tiktok-influencer-dao.js");
const table = `CREATE TABLE tiktok_influencer (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  influencer_id VARCHAR(128), tiktok_user_id VARCHAR(128), tiktok_sec_uid VARCHAR(255),
  platform VARCHAR(32) NOT NULL, username VARCHAR(255) NOT NULL,
  display_name VARCHAR(255), profile_url VARCHAR(500), avatar_url VARCHAR(500),
  followers_count BIGINT, followers_display VARCHAR(64), avg_views BIGINT, views_display VARCHAR(64),
  avg_likes BIGINT, avg_comments BIGINT, engagement_rate DECIMAL(12,6),
  account_type VARCHAR(255), account_types JSON, bio TEXT, verified TINYINT,
  cpm DECIMAL(12,4), country VARCHAR(64), video_publish_country VARCHAR(64),
  video_publish_country_checked_at DATETIME, following_count BIGINT, posts_count BIGINT,
  influencer_email VARCHAR(255), profile_data JSON, search_video_data JSON,
  last_crawled_at DATETIME, updated_at DATETIME,
  UNIQUE KEY uk_platform_username (platform, username),
  UNIQUE KEY uk_influencer_id (influencer_id),
  UNIQUE KEY uk_tiktok_user_id (tiktok_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

const profile = (username) => ({
  username,
  platform: "instagram",
  profileUrl: `https://www.instagram.com/${username}/`,
});
const session = "SELECT CONNECTION_ID() AS id, @@SESSION.innodb_lock_wait_timeout AS timeout";
let blocker;
let created = false;
try {
  const [original] = await queryTikTok(session);
  assert.ok(original.timeout > 5, "Test requires a server lock timeout above 5 seconds");
  const [scoped] = await queryTikTok(session, [], { lockWaitSeconds: 5 });
  const [restored] = await queryTikTok(session);
  assert.equal(scoped.id, original.id);
  assert.equal(scoped.timeout, 5);
  assert.deepEqual(restored, original);

  // Refuse to run if this table already exists.
  await queryTikTok(table);
  created = true;
  const locked = profile("lock_fixture_alpha");
  const free = profile("lock_fixture_beta");
  assert.equal((await saveTikTokInfluencers([locked])).success, 1);

  blocker = await tiktokPool.getConnection();
  const [writer] = await queryTikTok(session);
  assert.notEqual(blocker.threadId, writer.id);
  await blocker.beginTransaction();
  const [held] = await blocker.query(
    "SELECT id FROM tiktok_influencer WHERE platform = ? AND username = ? FOR UPDATE",
    ["instagram", locked.username],
  );
  assert.equal(held.length, 1);

  const started = performance.now();
  const actual = await saveTikTokInfluencers([locked, free]);
  const seconds = (performance.now() - started) / 1000;
  assert.equal(actual.failed, 1);
  assert.equal(actual.success, 1);
  assert.deepEqual(actual.results.map(({ username, success }) => [username, success]), [
    [locked.username, false],
    [free.username, true],
  ]);
  assert.ok(seconds >= 4.5 && seconds < 35, `Unexpected lock contention duration: ${seconds}s`);
  const [persisted] = await queryTikTok(
    "SELECT username FROM tiktok_influencer WHERE platform = ? AND username = ?",
    ["instagram", free.username],
  );
  assert.equal(persisted?.username, free.username);
  assert.deepEqual(await queryTikTok(session), [writer]);

  await blocker.rollback();
  assert.equal((await saveTikTokInfluencers([locked])).success, 1);
  console.log(`PASS: real InnoDB row lock, unlocked row persisted, retry succeeded, session restored (${seconds.toFixed(1)}s)`);
} finally {
  if (blocker) {
    try { await blocker.rollback(); } finally { blocker.release(); }
  }
  try {
    if (created) await queryTikTok("DROP TABLE tiktok_influencer");
  } finally {
    await tiktokPool.end();
  }
}
