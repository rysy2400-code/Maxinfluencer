// TikTok 红人数据访问对象（DAO）
// 用于保存和查询 TikTok 红人数据到 tiktok_influencer 表

import { queryTikTok } from "./mysql-tiktok.js";
import { getInfluencerById, upsertInfluencer } from "./influencer-dao.js";

function normalizeEmailFromProfile(value) {
  if (typeof value !== "string" || !value.includes("@")) return null;
  const t = value.trim();
  return t.length > 2 ? t.toLowerCase() : null;
}

/**
 * 爬虫写入 tiktok_influencer 后，将 profile_data.userInfo.email 同步到 tiktok_influencer.influencer_email。
 * 仅同步 influencer_email（contacts 列已移除）。
 */
async function syncTiktokInfluencerGlobalEmail(influencer) {
  const tiktokUserIdRaw =
    influencer.tiktokUserId ||
    influencer.tiktok_user_id ||
    influencer.userId ||
    influencer.profile_data?.userInfo?.userId ||
    influencer.profile_data?.userInfo?.user_id ||
    null;
  const influencerId = tiktokUserIdRaw
    ? String(tiktokUserIdRaw)
    : influencer.influencerId
    ? String(influencer.influencerId)
    : null;
  if (!influencerId) return;

  const fromProfile = normalizeEmailFromProfile(
    influencer.profile_data?.userInfo?.email
  );
  if (!fromProfile) return;

  let existing = null;
  try {
    existing = await getInfluencerById(influencerId);
  } catch (e) {
    console.warn(
      "[TikTokInfluencerDAO] 读取 tiktok_influencer 用于同步 influencer_email 失败:",
      e?.message || e
    );
  }

  const influencerEmail = fromProfile || existing?.influencerEmail || null;
  if (!influencerEmail) return;

  const username =
    (influencer.username || "").replace(/^@/, "") || existing?.username || null;
  const profileUrl = influencer.profileUrl || existing?.profileUrl;
  if (!profileUrl) return;

  try {
    const platformRaw = String(influencer.platform || existing?.platform || "tiktok")
      .trim()
      .toLowerCase();
    const platformSlug = platformRaw.includes("instagram")
      ? "instagram"
      : platformRaw.includes("youtube")
        ? "youtube"
        : platformRaw === "x" || platformRaw.includes("twitter")
          ? "x"
        : "tiktok";
    let sourcePayload = existing?.sourcePayload ?? null;
    if (typeof sourcePayload === "string") {
      try {
        sourcePayload = JSON.parse(sourcePayload);
      } catch {
        sourcePayload = null;
      }
    }
    await upsertInfluencer({
      influencerId,
      platform: platformSlug,
      username,
      displayName:
        influencer.displayName ||
        influencer.username ||
        existing?.displayName ||
        username,
      avatarUrl:
        influencer.avatarUrl != null && influencer.avatarUrl !== ""
          ? influencer.avatarUrl
          : existing?.avatarUrl ?? null,
      profileUrl,
      followerCount:
        typeof influencer.followers?.count === "number"
          ? influencer.followers.count
          : existing?.followerCount ?? null,
      avgViews:
        typeof influencer.views?.avg === "number"
          ? influencer.views.avg
          : existing?.avgViews ?? null,
      influencerEmail,
      source: existing?.source || "web_search",
      sourceRef: username || existing?.sourceRef || null,
      sourcePayload,
      lastFetchedAt: new Date(),
    });
  } catch (e) {
    console.warn(
      "[TikTokInfluencerDAO] 同步 tiktok_influencer.influencer_email 失败:",
      e?.message || e
    );
  }
}

function truncateDbString(value, maxLength) {
  if (value == null) return value;
  const s = String(value);
  if (!Number.isFinite(maxLength) || maxLength <= 0) return s;
  return s.length > maxLength ? s.slice(0, maxLength) : s;
}

function resolveInfluencerPlatform(influencer = {}) {
  const raw = String(influencer.platform || influencer.platformSlug || "")
    .trim()
    .toLowerCase();
  const profileUrl = String(influencer.profileUrl || influencer.profile_url || "")
    .trim()
    .toLowerCase();
  if (profileUrl.includes("instagram")) return "instagram";
  if (profileUrl.includes("youtube") || profileUrl.includes("youtu.be")) return "youtube";
  if (profileUrl.includes("x.com") || profileUrl.includes("twitter.com")) return "x";
  if (raw.includes("instagram")) return "instagram";
  if (raw.includes("youtube") || raw.includes("youtu.be")) return "youtube";
  if (raw === "x" || raw.includes("twitter")) return "x";
  return "tiktok";
}

function buildTikTokInfluencerSavePayload(influencer) {
  if (!influencer.username || !influencer.profileUrl) {
    throw new Error("username 和 profileUrl 是必填字段");
  }

  const platform = resolveInfluencerPlatform(influencer);
  const username = truncateDbString(influencer.username.replace(/^@/, ""), 255);
  const displayName = truncateDbString(
    influencer.displayName || influencer.username,
    255
  );
  const profileUrl = truncateDbString(influencer.profileUrl, 500);
  const avatarUrl = truncateDbString(influencer.avatarUrl || "", 500);
  const bio = influencer.bio || "";
  const verified = influencer.verified || false;
  const country = influencer.country || "";
  const videoPublishCountry =
    influencer.video_publish_country != null &&
    influencer.video_publish_country !== ""
      ? String(influencer.video_publish_country)
      : null;

  const tiktokUserIdRaw =
    influencer.tiktokUserId ||
    influencer.tiktok_user_id ||
    influencer.userId ||
    influencer.profile_data?.userInfo?.userId ||
    influencer.profile_data?.userInfo?.user_id ||
    null;
  const tiktokSecUidRaw =
    influencer.tiktokSecUid ||
    influencer.tiktok_sec_uid ||
    influencer.secUid ||
    influencer.profile_data?.userInfo?.secUid ||
    influencer.profile_data?.userInfo?.sec_uid ||
    null;

  const tiktokUserId = tiktokUserIdRaw ? String(tiktokUserIdRaw) : null;
  const tiktokSecUid = tiktokSecUidRaw ? String(tiktokSecUidRaw) : null;
  const influencerId = tiktokUserId || (influencer.influencerId ? String(influencer.influencerId) : null);

  const followersCount = influencer.followers?.count || 0;
  const followersDisplay = influencer.followers?.display || "0";
  const avgViews = influencer.views?.avg || 0;
  const viewsDisplay = influencer.views?.display || "0";
  const engagementRate = influencer.engagement?.rate || 0;
  const avgLikes = influencer.engagement?.avgLikes || 0;
  const avgComments = influencer.engagement?.avgComments || 0;
  const accountType = influencer.accountType || "";
  const accountTypes =
    influencer.accountTypes && Array.isArray(influencer.accountTypes)
      ? JSON.stringify(influencer.accountTypes)
      : null;
  const cpm = influencer.cpm || null;
  const followingCount = influencer.following || null;
  const postsCount = influencer.postsCount || null;
  const profileData = influencer.profile_data
    ? JSON.stringify(influencer.profile_data)
    : null;
  const influencerEmail = normalizeEmailFromProfile(
    influencer.profile_data?.userInfo?.email || influencer.email || null
  );
  const searchVideoData =
    influencer.search_video_data &&
    Array.isArray(influencer.search_video_data) &&
    influencer.search_video_data.length > 0
      ? JSON.stringify(influencer.search_video_data)
      : null;

  return {
    username,
    values: [
      influencerId,
      tiktokUserId,
      tiktokSecUid,
      platform,
      username,
      displayName,
      profileUrl,
      avatarUrl,
      followersCount,
      followersDisplay,
      avgViews,
      viewsDisplay,
      avgLikes,
      avgComments,
      engagementRate,
      accountType,
      accountTypes,
      bio,
      verified ? 1 : 0,
      cpm,
      country,
      videoPublishCountry,
      videoPublishCountry ? new Date() : null,
      followingCount,
      postsCount,
      influencerEmail,
      profileData,
      searchVideoData,
    ],
  };
}

function buildTikTokInfluencerUpsertSql(rowCount, { updateProfileOnly = false } = {}) {
  const placeholders = Array.from({ length: rowCount }, () =>
    "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())"
  ).join(", ");
  const searchVideoUpdate = updateProfileOnly
    ? "-- search_video_data 不更新，保持原值"
    : "search_video_data = VALUES(search_video_data),";
  return `
    INSERT INTO tiktok_influencer (
      influencer_id, tiktok_user_id, tiktok_sec_uid, platform,
      username, display_name, profile_url, avatar_url,
      followers_count, followers_display,
      avg_views, views_display,
      avg_likes, avg_comments, engagement_rate,
      account_type, account_types, bio, verified,
      cpm, country, video_publish_country, video_publish_country_checked_at,
      following_count, posts_count, influencer_email,
      profile_data, search_video_data, last_crawled_at
    ) VALUES ${placeholders}
    ON DUPLICATE KEY UPDATE
      id = LAST_INSERT_ID(id),
      influencer_id = COALESCE(VALUES(influencer_id), influencer_id),
      tiktok_user_id = COALESCE(VALUES(tiktok_user_id), tiktok_user_id),
      tiktok_sec_uid = COALESCE(VALUES(tiktok_sec_uid), tiktok_sec_uid),
      platform = VALUES(platform),
      display_name = VALUES(display_name),
      profile_url = VALUES(profile_url),
      avatar_url = VALUES(avatar_url),
      followers_count = VALUES(followers_count),
      followers_display = VALUES(followers_display),
      avg_views = VALUES(avg_views),
      views_display = VALUES(views_display),
      avg_likes = VALUES(avg_likes),
      avg_comments = VALUES(avg_comments),
      engagement_rate = VALUES(engagement_rate),
      account_type = VALUES(account_type),
      account_types = VALUES(account_types),
      bio = VALUES(bio),
      verified = VALUES(verified),
      cpm = VALUES(cpm),
      country = VALUES(country),
      video_publish_country = COALESCE(VALUES(video_publish_country), video_publish_country),
      video_publish_country_checked_at = COALESCE(VALUES(video_publish_country_checked_at), video_publish_country_checked_at),
      following_count = VALUES(following_count),
      posts_count = VALUES(posts_count),
      influencer_email = COALESCE(VALUES(influencer_email), influencer_email),
      profile_data = COALESCE(VALUES(profile_data), profile_data),
      ${searchVideoUpdate}
      last_crawled_at = NOW(),
      updated_at = NOW()
  `;
}

/**
 * 保存或更新 TikTok 红人数据
 * @param {Object} influencer - 红人数据对象
 * @param {string} influencer.username - 用户名（必填）
 * @param {string} influencer.displayName - 显示名称
 * @param {string} influencer.profileUrl - 主页链接（必填）
 * @param {string} influencer.avatarUrl - 头像URL
 * @param {Object} influencer.followers - 粉丝数据 {count: number, display: string}
 * @param {Object} influencer.views - 播放数据 {avg: number, display: string}
 * @param {Object} influencer.engagement - 互动数据 {rate: number, avgLikes: number, avgComments: number}
 * @param {string} influencer.bio - 个人简介
 * @param {boolean} influencer.verified - 是否认证
 * @param {string} influencer.country - 国家
 * @param {string} influencer.accountType - 账户类型
 * @param {Array<string>} influencer.accountTypes - 账户类型数组
 * @param {number} influencer.cpm - CPM
 * @param {number} influencer.following - 关注数
 * @param {number} influencer.postsCount - 视频数
 * @param {Object} influencer.profile_data - 完整的红人数据（JSON格式，包含所有提取的信息：videos数组、statistics、interceptedApis等）
 * @param {Array} influencer.search_video_data - 搜索视频数据（JSON格式，基于关键词搜索获取的视频数据，按红人分组）
 * @param {boolean} options.updateProfileOnly - 是否只更新 profile_data（不更新 search_video_data），默认 false
 * @returns {Promise<Object>} - 保存结果 {success: boolean, id: number, message: string}
 */
export async function saveTikTokInfluencer(influencer, options = {}) {
  try {
    // 验证必填字段
    if (!influencer.username || !influencer.profileUrl) {
      throw new Error('username 和 profileUrl 是必填字段');
    }

    // 准备数据
    const platform = resolveInfluencerPlatform(influencer);
    const username = truncateDbString(influencer.username.replace(/^@/, ''), 255); // 移除 @ 符号
    const displayName = truncateDbString(influencer.displayName || influencer.username, 255);
    const profileUrl = truncateDbString(influencer.profileUrl, 500);
    const avatarUrl = truncateDbString(influencer.avatarUrl || '', 500);
    const bio = influencer.bio || '';
    const verified = influencer.verified || false;
    const country = influencer.country || '';
    const videoPublishCountry =
      influencer.video_publish_country != null &&
      influencer.video_publish_country !== ""
        ? String(influencer.video_publish_country)
        : null;

    // TikTok 稳定 ID（用于项目 influencerId）
    const tiktokUserIdRaw =
      influencer.tiktokUserId ||
      influencer.tiktok_user_id ||
      influencer.userId ||
      influencer.profile_data?.userInfo?.userId ||
      influencer.profile_data?.userInfo?.user_id ||
      null;
    const tiktokSecUidRaw =
      influencer.tiktokSecUid ||
      influencer.tiktok_sec_uid ||
      influencer.secUid ||
      influencer.profile_data?.userInfo?.secUid ||
      influencer.profile_data?.userInfo?.sec_uid ||
      null;

    const tiktokUserId = tiktokUserIdRaw ? String(tiktokUserIdRaw) : null;
    const tiktokSecUid = tiktokSecUidRaw ? String(tiktokSecUidRaw) : null;

    // 项目统一 influencerId：TikTok 场景下使用 tiktokUserId
    const influencerId = tiktokUserId || (influencer.influencerId ? String(influencer.influencerId) : null);
    
    // 粉丝数据
    const followersCount = influencer.followers?.count || 0;
    const followersDisplay = influencer.followers?.display || '0';
    
    // 播放数据
    const avgViews = influencer.views?.avg || 0;
    const viewsDisplay = influencer.views?.display || '0';
    
    // 互动数据
    const engagementRate = influencer.engagement?.rate || 0;
    const avgLikes = influencer.engagement?.avgLikes || 0;
    const avgComments = influencer.engagement?.avgComments || 0;
    
    // 账户类型
    const accountType = influencer.accountType || '';
    const accountTypes = influencer.accountTypes && Array.isArray(influencer.accountTypes) 
      ? JSON.stringify(influencer.accountTypes) 
      : null;
    
    // 其他数据
    const cpm = influencer.cpm || null;
    const followingCount = influencer.following || null;
    const postsCount = influencer.postsCount || null;
    
    // 完整数据（JSON格式）
    const profileData = influencer.profile_data ? JSON.stringify(influencer.profile_data) : null;
    const influencerEmail = normalizeEmailFromProfile(
      influencer.profile_data?.userInfo?.email || influencer.email || null
    );
    
    // 搜索视频数据（JSON格式）
    const searchVideoData = influencer.search_video_data && Array.isArray(influencer.search_video_data) && influencer.search_video_data.length > 0
      ? JSON.stringify(influencer.search_video_data)
      : null;

    // 是否只更新 profile_data（不更新 search_video_data）
    const updateProfileOnly = options.updateProfileOnly === true;

    // 构建 SQL（根据 updateProfileOnly 决定是否更新 search_video_data）
    let sql;
    if (updateProfileOnly) {
      // 只更新 profile_data，不更新 search_video_data
      sql = `
        INSERT INTO tiktok_influencer (
          influencer_id, tiktok_user_id, tiktok_sec_uid, platform,
          username, display_name, profile_url, avatar_url,
          followers_count, followers_display,
          avg_views, views_display,
          avg_likes, avg_comments, engagement_rate,
          account_type, account_types, bio, verified,
          cpm, country, video_publish_country, video_publish_country_checked_at,
          following_count, posts_count, influencer_email,
          profile_data, search_video_data, last_crawled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
        ON DUPLICATE KEY UPDATE
          influencer_id = COALESCE(VALUES(influencer_id), influencer_id),
          tiktok_user_id = COALESCE(VALUES(tiktok_user_id), tiktok_user_id),
          tiktok_sec_uid = COALESCE(VALUES(tiktok_sec_uid), tiktok_sec_uid),
          platform = VALUES(platform),
          display_name = VALUES(display_name),
          profile_url = VALUES(profile_url),
          avatar_url = VALUES(avatar_url),
          followers_count = VALUES(followers_count),
          followers_display = VALUES(followers_display),
          avg_views = VALUES(avg_views),
          views_display = VALUES(views_display),
          avg_likes = VALUES(avg_likes),
          avg_comments = VALUES(avg_comments),
          engagement_rate = VALUES(engagement_rate),
          account_type = VALUES(account_type),
          account_types = VALUES(account_types),
          bio = VALUES(bio),
          verified = VALUES(verified),
          cpm = VALUES(cpm),
          country = VALUES(country),
          video_publish_country = COALESCE(VALUES(video_publish_country), video_publish_country),
          video_publish_country_checked_at = COALESCE(VALUES(video_publish_country_checked_at), video_publish_country_checked_at),
          following_count = VALUES(following_count),
          posts_count = VALUES(posts_count),
          influencer_email = COALESCE(VALUES(influencer_email), influencer_email),
          profile_data = COALESCE(VALUES(profile_data), profile_data),
          -- search_video_data 不更新，保持原值
          last_crawled_at = NOW(),
          updated_at = NOW()
      `;
    } else {
      // 更新所有字段（包括 search_video_data）
      sql = `
        INSERT INTO tiktok_influencer (
          influencer_id, tiktok_user_id, tiktok_sec_uid, platform,
          username, display_name, profile_url, avatar_url,
          followers_count, followers_display,
          avg_views, views_display,
          avg_likes, avg_comments, engagement_rate,
          account_type, account_types, bio, verified,
          cpm, country, video_publish_country, video_publish_country_checked_at,
          following_count, posts_count, influencer_email,
          profile_data, search_video_data, last_crawled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
        ON DUPLICATE KEY UPDATE
          influencer_id = COALESCE(VALUES(influencer_id), influencer_id),
          tiktok_user_id = COALESCE(VALUES(tiktok_user_id), tiktok_user_id),
          tiktok_sec_uid = COALESCE(VALUES(tiktok_sec_uid), tiktok_sec_uid),
          platform = VALUES(platform),
          display_name = VALUES(display_name),
          profile_url = VALUES(profile_url),
          avatar_url = VALUES(avatar_url),
          followers_count = VALUES(followers_count),
          followers_display = VALUES(followers_display),
          avg_views = VALUES(avg_views),
          views_display = VALUES(views_display),
          avg_likes = VALUES(avg_likes),
          avg_comments = VALUES(avg_comments),
          engagement_rate = VALUES(engagement_rate),
          account_type = VALUES(account_type),
          account_types = VALUES(account_types),
          bio = VALUES(bio),
          verified = VALUES(verified),
          cpm = VALUES(cpm),
          country = VALUES(country),
          video_publish_country = COALESCE(VALUES(video_publish_country), video_publish_country),
          video_publish_country_checked_at = COALESCE(VALUES(video_publish_country_checked_at), video_publish_country_checked_at),
          following_count = VALUES(following_count),
          posts_count = VALUES(posts_count),
          influencer_email = COALESCE(VALUES(influencer_email), influencer_email),
          profile_data = COALESCE(VALUES(profile_data), profile_data),
          search_video_data = VALUES(search_video_data),
          last_crawled_at = NOW(),
          updated_at = NOW()
      `;
    }

    const params = [
      influencerId,
      tiktokUserId,
      tiktokSecUid,
      platform,
      username,
      displayName,
      profileUrl,
      avatarUrl,
      followersCount,
      followersDisplay,
      avgViews,
      viewsDisplay,
      avgLikes,
      avgComments,
      engagementRate,
      accountType,
      accountTypes,
      bio,
      verified ? 1 : 0,
      cpm,
      country,
      videoPublishCountry,
      videoPublishCountry ? new Date() : null,
      followingCount,
      postsCount,
      influencerEmail,
      profileData,
      searchVideoData
    ];

    const result = await queryTikTok(sql, params, { lockWaitSeconds: 5 });
    
    // 获取插入或更新的 ID。
    // 主档唯一键是 (platform, username)，同 handle 跨平台会有多行，
    // 因此必须按平台限定，否则会取到别的平台那一行的 id。
    const getIdSql = `SELECT id FROM tiktok_influencer WHERE username = ? AND platform = ?`;
    const rows = await queryTikTok(getIdSql, [username, platform]);
    const id = rows[0]?.id || result.insertId;

    console.log(`[TikTokInfluencerDAO] 保存成功: ${username} (ID: ${id})`);

    if (options.skipGlobalEmailSync !== true) {
      await syncTiktokInfluencerGlobalEmail(influencer);
    }

    return {
      success: true,
      id: id,
      message: '保存成功'
    };

  } catch (error) {
    console.error('[TikTokInfluencerDAO] 保存失败:', error);
    return {
      success: false,
      id: null,
      message: error.message
    };
  }
}

/**
 * 批量保存 TikTok 红人数据
 * @param {Array<Object>} influencers - 红人数据数组
 * @returns {Promise<Object>} - 保存结果 {success: number, failed: number, results: Array}
 */
/**
 * 仅更新视频发布国家（及代表视频 locationCreated 写入 search_video_data）
 */
export async function saveVideoPublishCountry({
  username,
  platform = "tiktok",
  videoPublishCountry = null,
  representativeVideoId = null,
  locationSource = null,
} = {}) {
  const u = String(username || "").replace(/^@/, "").trim();
  if (!u) {
    return { success: false, message: "username 必填" };
  }

  const countryValue =
    videoPublishCountry != null && videoPublishCountry !== ""
      ? String(videoPublishCountry)
      : null;
  const platformSlug = String(platform || "tiktok").trim().toLowerCase();

  try {
    const rows = await queryTikTok(
      `SELECT id, search_video_data FROM tiktok_influencer WHERE username = ? AND platform = ? LIMIT 1`,
      [u, platformSlug]
    );

    let searchVideoDataJson = null;
    if (rows?.[0]?.search_video_data && representativeVideoId) {
      try {
        const list = JSON.parse(rows[0].search_video_data);
        if (Array.isArray(list)) {
          let touched = false;
          for (const v of list) {
            const vid = v?.videoId || v?.id;
            if (vid && String(vid) === String(representativeVideoId)) {
              v.locationCreated = countryValue;
              if (locationSource) v.locationCreatedSource = locationSource;
              touched = true;
              break;
            }
          }
          if (!touched && list.length > 0) {
            list[0].locationCreated = countryValue;
            if (locationSource) list[0].locationCreatedSource = locationSource;
          }
          searchVideoDataJson = JSON.stringify(list);
        }
      } catch {
        /* keep null */
      }
    }

    if (searchVideoDataJson) {
      await queryTikTok(
        `
        UPDATE tiktok_influencer
        SET video_publish_country = ?,
            video_publish_country_checked_at = NOW(),
            search_video_data = ?,
            updated_at = NOW()
        WHERE username = ? AND platform = ?
      `,
        [countryValue, searchVideoDataJson, u, platformSlug]
      );
    } else {
      await queryTikTok(
        `
        UPDATE tiktok_influencer
        SET video_publish_country = ?,
            video_publish_country_checked_at = NOW(),
            updated_at = NOW()
        WHERE username = ? AND platform = ?
      `,
        [countryValue, u, platformSlug]
      );
    }

    const id = rows?.[0]?.id || null;
    return { success: true, id, message: "video_publish_country 已更新" };
  } catch (error) {
    console.error("[TikTokInfluencerDAO] saveVideoPublishCountry 失败:", error);
    return { success: false, id: null, message: error.message };
  }
}

export async function saveTikTokInfluencers(influencers, options = {}) {
  if (!Array.isArray(influencers) || influencers.length === 0) {
    return {
      success: 0,
      failed: 0,
      results: []
    };
  }

  const results = [];
  let successCount = 0;
  let failedCount = 0;
  const batchEnabled = options.batch !== false;
  const chunkSize = Math.min(
    Math.max(Number(options.chunkSize || process.env.SEARCH_SAVE_BATCH_SIZE || 25), 1),
    300
  );

  if (batchEnabled) {
    for (let i = 0; i < influencers.length; i += chunkSize) {
      const chunk = influencers.slice(i, i + chunkSize);
      const payloads = [];
      for (const influencer of chunk) {
        try {
          const payload = buildTikTokInfluencerSavePayload(influencer);
          payloads.push({ influencer, payload });
        } catch (error) {
          failedCount++;
          results.push({
            username: influencer?.username,
            success: false,
            id: null,
            message: error.message,
          });
        }
      }

      const outcomes = new Map();
      const upsertOptions = { updateProfileOnly: options.updateProfileOnly === true };
      const saveBatch = async (entries) => {
        if (!entries.length) return;
        try {
          await queryTikTok(
            buildTikTokInfluencerUpsertSql(entries.length, upsertOptions),
            entries.flatMap(({ payload }) => payload.values),
            { lockWaitSeconds: 5 }
          );
          for (const entry of entries) {
            outcomes.set(entry, { success: true, id: null, message: "保存成功" });
          }
        } catch (error) {
          const contention = error.code === "ER_LOCK_WAIT_TIMEOUT" || error.code === "ER_LOCK_DEADLOCK";
          if (contention && entries.length > 1) {
            const middle = Math.ceil(entries.length / 2);
            await saveBatch(entries.slice(0, middle));
            await saveBatch(entries.slice(middle));
            return;
          }
          console.warn(`[TikTokInfluencerDAO] 批量写入失败，回退逐条保存: ${error.message}`);
          for (const entry of entries) {
            outcomes.set(entry, await saveTikTokInfluencer(entry.influencer, {
              ...upsertOptions,
              skipGlobalEmailSync: options.skipGlobalEmailSync !== false,
            }));
          }
        }
      };

      const lockOrder = (entry) => {
        const [id, userId, , platform, username] = entry.payload.values;
        return [platform, username, id, userId].map((value) =>
          String(value ?? "").normalize("NFKC").toLowerCase()
        ).join("\0");
      };
      const identities = new Set();
      const normalizeIdentity = (value) => String(value).normalize("NFKD")
        .replace(/\p{M}/gu, "").toLowerCase().trimEnd();
      const overlaps = payloads.some(({ payload }) => {
        const [id, userId, , platform, username] = payload.values;
        const keys = [
          `handle:${normalizeIdentity(platform)}:${normalizeIdentity(username)}`,
        ];
        if (id != null) keys.push(`id:${normalizeIdentity(id)}`);
        if (userId != null) keys.push(`user:${normalizeIdentity(userId)}`);
        const duplicate = keys.some((key) => identities.has(key));
        keys.forEach((key) => identities.add(key));
        return duplicate;
      });
      if (overlaps) {
        // Preserve the original update order for records that may hit the same row.
        await saveBatch(payloads);
      } else {
        const ordered = payloads.map((entry) => ({ entry, key: lockOrder(entry) }));
        ordered.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
        await saveBatch(ordered.map(({ entry }) => entry));
      }
      for (const entry of payloads) {
        const result = outcomes.get(entry);
        results.push({ username: entry.influencer.username, ...result });
        if (result.success) successCount++;
        else failedCount++;
      }
    }

    console.log(`[TikTokInfluencerDAO] 批量保存完成: 成功 ${successCount}, 失败 ${failedCount}`);

    return {
      success: successCount,
      failed: failedCount,
      results,
    };
  }

  for (const influencer of influencers) {
    const result = await saveTikTokInfluencer(influencer, options);
    results.push({
      username: influencer.username,
      ...result
    });
    
    if (result.success) {
      successCount++;
    } else {
      failedCount++;
    }
  }

  console.log(`[TikTokInfluencerDAO] 批量保存完成: 成功 ${successCount}, 失败 ${failedCount}`);

  return {
    success: successCount,
    failed: failedCount,
    results: results
  };
}

/**
 * 查询 TikTok 红人数据
 * @param {Object} filters - 查询条件
 * @param {string} filters.username - 用户名（精确匹配）
 * @param {string} filters.country - 国家
 * @param {number} filters.minFollowers - 最小粉丝量
 * @param {number} filters.maxFollowers - 最大粉丝量
 * @param {string} filters.accountType - 账户类型
 * @param {number} limit - 返回数量限制
 * @returns {Promise<Array>} - 红人数据数组
 */
export async function queryTikTokInfluencers(filters = {}, limit = 100) {
  try {
    let sql = `SELECT * FROM tiktok_influencer WHERE 1=1`;
    const params = [];

    if (filters.username) {
      sql += ` AND username = ?`;
      params.push(filters.username.replace(/^@/, ''));
    }

    if (filters.platform) {
      sql += ` AND platform = ?`;
      params.push(String(filters.platform).trim().toLowerCase());
    }

    if (filters.country) {
      sql += ` AND country = ?`;
      params.push(filters.country);
    }

    if (filters.minFollowers !== undefined) {
      sql += ` AND followers_count >= ?`;
      params.push(filters.minFollowers);
    }

    if (filters.maxFollowers !== undefined) {
      sql += ` AND followers_count <= ?`;
      params.push(filters.maxFollowers);
    }

    if (filters.accountType) {
      sql += ` AND account_type = ?`;
      params.push(filters.accountType);
    }

    sql += ` ORDER BY followers_count DESC, created_at DESC LIMIT ?`;
    params.push(limit);

    const rows = await queryTikTok(sql, params);

    // 转换数据库行数据为标准化格式
    return rows.map(row => ({
      id: row.id,
      username: `@${row.username}`,
      displayName: row.display_name || row.username,
      profileUrl: row.profile_url,
      avatarUrl: row.avatar_url || '',
      platform: 'TikTok',
      country: row.country || '',
      video_publish_country: row.video_publish_country || null,
      followers: {
        count: row.followers_count || 0,
        display: row.followers_display || '0'
      },
      views: {
        avg: row.avg_views || 0,
        display: row.views_display || '0'
      },
      engagement: {
        rate: parseFloat(row.engagement_rate) || 0,
        avgLikes: row.avg_likes || 0,
        avgComments: row.avg_comments || 0
      },
      accountType: row.account_type || '',
      accountTypes: row.account_types ? JSON.parse(row.account_types) : [],
      bio: row.bio || '',
      verified: row.verified === 1 || row.verified === true,
      cpm: parseFloat(row.cpm) || 0,
      following: row.following_count || null,
      postsCount: row.posts_count || null,
      dbId: row.id,
      lastCrawledAt: row.last_crawled_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));

  } catch (error) {
    console.error('[TikTokInfluencerDAO] 查询失败:', error);
    return [];
  }
}
