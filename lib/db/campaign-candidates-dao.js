import tiktokPool, { queryTikTok } from "./mysql-tiktok.js";
import { upsertInfluencer } from "./influencer-dao.js";
import { extractEmailFromBio, isLikelyIgHeaderStatsBio } from "../influencer/extract-email-from-bio.js";
import { ingestKeywordSignalsFromRecommendedInfluencer } from "./campaign-keyword-signals-dao.js";
import { normalizePlatformSlugInput } from "../influencer/parse-profile-url.js";
import {
  loadGlobalContactExclusionMaps,
  isHandleExcluded,
} from "./contact-exclusion-dao.js";

function parseJson(value) {
  if (value == null) return null;
  if (typeof value === "object") return value;
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function normalizeEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (!email || !email.includes("@")) return null;
  return email;
}

function collectIgApiEmailsFromObject(root, depth = 0, out = []) {
  if (depth > 12 || !root || typeof root !== "object") return out;
  if (Array.isArray(root)) {
    for (const item of root) collectIgApiEmailsFromObject(item, depth + 1, out);
    return out;
  }
  for (const [key, value] of Object.entries(root)) {
    if (
      /^(public_email|business_email|contact_email)$/i.test(key) &&
      typeof value === "string"
    ) {
      const mail = normalizeEmail(value);
      if (mail) out.push(mail);
    } else if (typeof value === "object" && value) {
      collectIgApiEmailsFromObject(value, depth + 1, out);
    }
  }
  return out;
}

export function resolveCandidateEmail(inf) {
  const fromLinks = (links) => {
    if (!Array.isArray(links)) return null;
    for (const link of links) {
      const url = String(link?.url || "");
      if (/^mailto:/i.test(url)) {
        const mail = normalizeEmail(url.replace(/^mailto:/i, "").split("?")[0]);
        if (mail) return mail;
      }
      const fromUrl = extractEmailFromBio(url);
      if (fromUrl) return normalizeEmail(fromUrl);
    }
    return null;
  };

  const bioCandidates = [
    inf?.bio,
    inf?.profile_data?.userInfo?.bio,
    inf?.profileData?.userInfo?.bio,
    inf?.profile_data?.rawUser?.biography,
    inf?.profileData?.rawUser?.biography,
  ].filter((b) => typeof b === "string" && b.trim() && !isLikelyIgHeaderStatsBio(b));

  const apiEmails = [
    ...collectIgApiEmailsFromObject(inf?.profile_data),
    ...collectIgApiEmailsFromObject(inf?.profileData),
  ];

  return (
    normalizeEmail(inf?.email) ||
    normalizeEmail(inf?.profile_data?.userInfo?.email) ||
    normalizeEmail(inf?.profileData?.userInfo?.email) ||
    apiEmails.map((e) => normalizeEmail(e)).find(Boolean) ||
    bioCandidates.map((b) => extractEmailFromBio(b)).find(Boolean) ||
    fromLinks(inf?.aboutLinks) ||
    fromLinks(inf?.profile_data?.userInfo?.aboutLinks) ||
    fromLinks(inf?.profileData?.userInfo?.aboutLinks) ||
    null
  );
}

/** TikTok userId 字符串（与 tiktok_influencer.influencer_id 一致） */
export function resolvePlatformInfluencerId(inf = {}) {
  const raw =
    inf.tiktokUserId ??
    inf.tiktok_user_id ??
    inf.userId ??
    inf.channelId ??
    inf.profile_data?.userInfo?.userId ??
    inf.profile_data?.userInfo?.user_id ??
    inf.profile_data?.userInfo?.channelId ??
    null;
  if (raw != null && String(raw).trim() !== "") return String(raw).trim();
  const legacy = inf.influencerId ?? inf.influencer_id ?? inf.id;
  if (legacy != null && /^\d{10,}$/.test(String(legacy).trim())) {
    return String(legacy).trim();
  }
  return null;
}

/** handle，无 @ */
export function resolveTiktokUsername(inf = {}) {
  const u = inf.username ?? inf.handle;
  if (typeof u === "string" && u.replace(/^@/, "").trim()) {
    return u.replace(/^@/, "").trim();
  }
  const legacy = inf.influencerId ?? inf.influencer_id ?? inf.id;
  if (legacy != null && !/^\d{10,}$/.test(String(legacy).trim())) {
    return String(legacy).replace(/^@/, "").trim();
  }
  return null;
}

function followerCountFromSnapshot(s) {
  const f = s?.followers;
  if (typeof f === "number" && Number.isFinite(f)) return f;
  if (f && typeof f.count === "number" && Number.isFinite(f.count)) return f.count;
  return null;
}

import { avgViewsFromSnapshot } from "../influencer/avg-views.js";

export { avgViewsFromSnapshot };

/** campaign 候选池已有 handle（小写、无 @） */
export async function loadCandidateUsernameSet(campaignId) {
  if (!campaignId) return new Set();
  const rows = await queryTikTok(
    `
    SELECT LOWER(tiktok_username) AS u
    FROM tiktok_campaign_influencer_candidates
    WHERE campaign_id = ?
  `,
    [campaignId]
  );
  return new Set(
    (rows || [])
      .map((r) => String(r.u ?? r.U ?? "").trim())
      .filter(Boolean)
  );
}

/**
 * campaign 候选池已有「平台 + handle」键（`platform|handle`，均小写）。
 *
 * 候选表的唯一键是 (campaign_id, platform, tiktok_username)：同一个 handle 在不同
 * 平台是两个候选，所以去重、跳过逻辑必须带平台，不能再只看 username。
 */
export async function loadCandidateHandleKeySet(campaignId) {
  if (!campaignId) return new Set();
  const rows = await queryTikTok(
    `
    SELECT LOWER(COALESCE(platform, '')) AS p, LOWER(tiktok_username) AS u
    FROM tiktok_campaign_influencer_candidates
    WHERE campaign_id = ?
  `,
    [campaignId]
  );
  return new Set(
    (rows || [])
      .map((r) => {
        const p = String(r.p ?? "").trim();
        const u = String(r.u ?? "").trim();
        return p && u ? `${p}|${u}` : "";
      })
      .filter(Boolean)
  );
}

/** 候选表去重键：platform|handle（小写）。 */
export function candidateHandleKey(platform, username) {
  // 平台缺失时与主档/候选表生成列的默认值保持一致（都是 tiktok），
  // 否则去重键会退化成空串，跳过逻辑失效。
  const p = normalizePlatformSlugInput(platform) || "tiktok";
  const u = String(username || "")
    .replace(/^@/, "")
    .trim()
    .toLowerCase();
  return p && u ? `${p}|${u}` : "";
}

/** enrich 前查候选表：该 campaign 是否已有此红人 */
export async function isCandidateInCampaign(campaignId, username, platform = null) {
  if (!campaignId || !username) return false;
  const u = String(username).replace(/^@/, "").trim().toLowerCase();
  if (!u) return false;
  const p = platform ? normalizePlatformSlugInput(platform) : null;
  const rows = await queryTikTok(
    p
      ? `
    SELECT 1 AS ok
    FROM tiktok_campaign_influencer_candidates
    WHERE campaign_id = ? AND LOWER(tiktok_username) = ? AND platform = ?
    LIMIT 1
  `
      : `
    SELECT 1 AS ok
    FROM tiktok_campaign_influencer_candidates
    WHERE campaign_id = ? AND LOWER(tiktok_username) = ?
    LIMIT 1
  `,
    p ? [campaignId, u, p] : [campaignId, u]
  );
  return !!(rows && rows.length > 0);
}

async function loadGlobalInfluencerEmailMap(usernames = []) {
  const normalized = [
    ...new Set(
      (usernames || [])
        .map((u) => String(u || "").replace(/^@/, "").trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
  const out = new Map();
  for (let i = 0; i < normalized.length; i += 100) {
    const chunk = normalized.slice(i, i + 100);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await queryTikTok(
      `
      SELECT LOWER(username) AS username, influencer_email
      FROM TikTok_influencer
      WHERE LOWER(username) IN (${placeholders})
        AND influencer_email IS NOT NULL
        AND influencer_email <> ''
      `,
      chunk
    );
    for (const row of rows || []) {
      const email = normalizeEmail(row.influencer_email);
      if (email) out.set(String(row.username || "").toLowerCase(), email);
    }
  }
  return out;
}

function applyGlobalEmailFallback(inf = {}, username, globalEmailByUsername) {
  if (resolveCandidateEmail(inf)) return inf;
  const key = String(username || inf.username || inf.handle || "")
    .replace(/^@/, "")
    .trim()
    .toLowerCase();
  const globalEmail = normalizeEmail(globalEmailByUsername?.get(key));
  if (!globalEmail) return inf;
  return {
    ...inf,
    email: globalEmail,
    aboutEmailSource: inf.aboutEmailSource || "global_influencer_email",
    aboutEmailSourceDetail:
      inf.aboutEmailSourceDetail || "TikTok_influencer.influencer_email",
  };
}

async function syncGlobalInfluencerFromCandidateRow(campaignId, r) {
  const url = r.snapshot?.profileUrl;
  if (!url || typeof url !== "string" || !url.trim()) return;
  if (!r.platformInfluencerId || String(r.platformInfluencerId).trim() === "") {
    return;
  }
  const uname =
    typeof r.snapshot.username === "string"
      ? r.snapshot.username.replace(/^@/, "").trim() || null
      : null;
  try {
    const platformSlug = String(r.snapshot.platform || "tiktok")
      .trim()
      .toLowerCase()
      .includes("instagram")
      ? "instagram"
      : String(r.snapshot.platform || "tiktok")
          .trim()
          .toLowerCase()
          .includes("youtube")
        ? "youtube"
        : "tiktok";
    await upsertInfluencer({
      influencerId: String(r.platformInfluencerId).trim(),
      platform: platformSlug,
      username: uname || r.tiktokUsername || undefined,
      displayName: r.snapshot.displayName || uname || r.tiktokUsername || undefined,
      profileUrl: url.trim(),
      followerCount: followerCountFromSnapshot(r.snapshot),
      avgViews: avgViewsFromSnapshot(r.snapshot),
      influencerEmail: r.email || null,
      source: "web_search",
      sourceRef: campaignId || null,
      sourcePayload: { origin: "tiktok_campaign_influencer_candidates", campaignId },
      lastFetchedAt: new Date(),
    });
  } catch (e) {
    console.warn(
      "[campaign-candidates-dao] 同步 tiktok_influencer 失败:",
      r.tiktokUsername,
      e?.message || e
    );
  }
}

/**
 * 选取本 campaign 下建议联系且未被消费的候选红人
 * @returns {Promise<Array<{ tiktokUsername: string, platformInfluencerId: string|null, snapshot: object, matchScore: number|null }>>}
 */
export async function pickCandidatesForExecution(campaignId, limit) {
  const limitInt = Math.max(0, Math.min(1000, Number(limit) || 0));
  if (limitInt <= 0) return [];

  const rows = await queryTikTok(
    `
    SELECT
      c.tiktok_username,
      c.influencer_id,
      c.platform,
      c.influencer_snapshot,
      c.match_score,
      c.source
    FROM tiktok_campaign_influencer_candidates c
    WHERE
      c.campaign_id = ?
      AND c.has_email = 1
      AND c.should_contact = 1
      AND c.picked_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM tiktok_campaign_execution e
        WHERE e.campaign_id = c.campaign_id AND e.tiktok_username = c.tiktok_username
      )
      AND c.do_not_contact = 0
    ORDER BY
      (c.source = 'user_upload') DESC,
      COALESCE(c.match_score, 0) DESC,
      COALESCE(c.analyzed_at, c.created_at) DESC
    LIMIT ${limitInt}
  `,
    [campaignId]
  );

  return (rows || []).map((r) => ({
    tiktokUsername: r.tiktok_username,
    platformInfluencerId: r.influencer_id || null,
    platform: normalizePlatformSlugInput(r.platform || null),
    snapshot: parseJson(r.influencer_snapshot) || {},
    matchScore: typeof r.match_score === "number" ? r.match_score : null,
    source: r.source || "web_search",
  }));
}

export async function markCandidatePicked(
  campaignId,
  tiktokUsername,
  pickedAt,
  platform = null
) {
  const p = platform ? normalizePlatformSlugInput(platform) : null;
  await queryTikTok(
    p
      ? `
    UPDATE tiktok_campaign_influencer_candidates
    SET picked_at = ?, updated_at = CURRENT_TIMESTAMP
    WHERE campaign_id = ? AND tiktok_username = ? AND platform = ?
  `
      : `
    UPDATE tiktok_campaign_influencer_candidates
    SET picked_at = ?, updated_at = CURRENT_TIMESTAMP
    WHERE campaign_id = ? AND tiktok_username = ?
  `,
    p ? [pickedAt, campaignId, tiktokUsername, p] : [pickedAt, campaignId, tiktokUsername]
  );
}

/**
 * 重分析后更新候选行（覆盖 match / 摘要 / snapshot / 邮箱等）
 * @param {string} campaignId
 * @param {string} tiktokUsername
 * @param {object} inf enrich+分析合并后的红人对象
 * @param {{ taskId?: number|null, runId?: string|null, searchKeyword?: string|null }} [taskMeta]
 */
export async function updateCandidateAfterReanalysis(
  campaignId,
  tiktokUsername,
  inf = {},
  taskMeta = {}
) {
  if (!campaignId || !tiktokUsername) return { updated: 0 };

  const globalEmailByUsername = await loadGlobalInfluencerEmailMap([tiktokUsername]);
  const infForSnapshot = applyGlobalEmailFallback(
    inf,
    tiktokUsername,
    globalEmailByUsername
  );
  const snapshot = buildNormalizedInfluencerSnapshot(infForSnapshot, taskMeta);
  const matchScore =
    typeof infForSnapshot.recommendationScore === "number"
      ? infForSnapshot.recommendationScore
      : typeof infForSnapshot.score === "number"
        ? infForSnapshot.score
        : null;
  const shouldContact =
    typeof infForSnapshot.isRecommended === "boolean"
      ? infForSnapshot.isRecommended
        ? 1
        : 0
      : 0;
  const email = snapshot.email;
  const hasEmail = email ? 1 : 0;

  const result = await queryTikTok(
    `
    UPDATE tiktok_campaign_influencer_candidates
    SET
      influencer_id = COALESCE(?, influencer_id),
      influencer_snapshot = ?,
      match_score = ?,
      should_contact = ?,
      analysis_summary = ?,
      match_analysis = ?,
      email = ?,
      has_email = ?,
      analyzed_at = NOW(),
      updated_at = CURRENT_TIMESTAMP
    WHERE campaign_id = ? AND LOWER(tiktok_username) = LOWER(?)
  `,
    [
      resolvePlatformInfluencerId(infForSnapshot),
      JSON.stringify(snapshot),
      matchScore,
      shouldContact,
      snapshot.analysisSummary,
      JSON.stringify(snapshot.matchAnalysis),
      email,
      hasEmail,
      campaignId,
      tiktokUsername.replace(/^@/, "").trim(),
    ]
  );

  const updated =
    typeof result?.affectedRows === "number" ? result.affectedRows : 0;
  return { updated };
}

/**
 * 结构化匹配分析（与 match_analysis 列、influencer_snapshot.matchAnalysis 一致）
 * @param {object} inf
 * @param {{ taskId?: number|null, runId?: string|null, searchKeyword?: string|null }} taskMeta
 */
export function buildMatchAnalysisObject(inf = {}, taskMeta = {}) {
  const analysisLong =
    (typeof inf?.analysis === "string" && inf.analysis.trim()) ||
    (typeof inf?.recommendationAnalysis === "string" && inf.recommendationAnalysis.trim()) ||
    "";
  const score =
    typeof inf?.score === "number"
      ? inf.score
      : typeof inf?.recommendationScore === "number"
        ? inf.recommendationScore
        : null;
  return {
    version: 1,
    analyzedAt: new Date().toISOString(),
    taskId: taskMeta.taskId ?? null,
    runId: taskMeta.runId ?? null,
    keyword: taskMeta.searchKeyword ?? null,
    analysis: analysisLong || null,
    score,
    isRecommended: typeof inf?.isRecommended === "boolean" ? inf.isRecommended : null,
  };
}

/** 从可能的来源里取中位播放量（数值） */
function resolveMedianViews(inf = {}) {
  const candidates = [
    inf.medianViews,
    inf.median_views,
    inf.viewsData?.median,
    inf.views?.median,
    inf.profile_data?.statistics?.medianViews,
    inf.profileData?.statistics?.medianViews,
  ];
  for (const v of candidates) {
    const n = Number(v);
    if (v != null && v !== "" && Number.isFinite(n)) return n;
  }
  return null;
}

/** 从可能的来源里取点赞率 / 评论率（0~1 小数） */
function resolveEngagementRate(inf = {}, key) {
  const camel = key === "likeRate" ? "likeRate" : "commentRate";
  const snake = key === "likeRate" ? "like_rate" : "comment_rate";
  const candidates = [
    inf[camel],
    inf[snake],
    inf.engagement?.[camel],
    inf.engagement?.[snake],
    inf.profile_data?.statistics?.[camel],
    inf.profileData?.statistics?.[camel],
  ];
  for (const v of candidates) {
    const n = Number(v);
    if (v != null && v !== "" && Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * 与 upsertCandidatesForCampaign / 写入 tiktok_campaign.recommended_influencers 使用的统一红人快照结构
 * @param {object} inf
 * @param {{ taskId?: number|null, runId?: string|null, searchKeyword?: string|null }} taskMeta
 */
export function buildNormalizedInfluencerSnapshot(inf = {}, taskMeta = {}) {
  const rec = inf.isRecommended;
  const analysisSummary =
    inf.recommendationReason ||
    inf.reason ||
    (typeof rec === "boolean"
      ? rec
        ? "匹配度较高，建议联系"
        : "匹配度一般或较低"
      : "匹配度一般或较低");
  const email = resolveCandidateEmail(inf);
  const matchAnalysis = buildMatchAnalysisObject(inf, taskMeta);
  const gmvRaw = inf.gmv;
  const gmv =
    typeof gmvRaw === "number" && Number.isFinite(gmvRaw) ? gmvRaw : null;
  const gmvDisplayRaw = inf.gmvDisplay ?? inf.gmv_display ?? null;
  const gmvDisplay =
    gmvDisplayRaw != null && String(gmvDisplayRaw).trim()
      ? String(gmvDisplayRaw).trim()
      : null;
  const unitsSoldRaw = inf.unitsSold ?? inf.units_sold ?? null;
  const unitsSold =
    typeof unitsSoldRaw === "number" && Number.isFinite(unitsSoldRaw)
      ? unitsSoldRaw
      : null;
  const unitsSoldDisplayRaw =
    inf.unitsSoldDisplay ?? inf.units_sold_display ?? null;
  const unitsSoldDisplay =
    unitsSoldDisplayRaw != null && String(unitsSoldDisplayRaw).trim()
      ? String(unitsSoldDisplayRaw).trim()
      : null;
  return {
    username: inf.username ?? null,
    displayName: inf.displayName || inf.name || null,
    profileUrl: inf.profileUrl ?? null,
    email,
    platform: inf.platform ?? null,
    followers: inf.followersData ?? inf.followers ?? null,
    views: inf.viewsData ?? inf.views ?? null,
    // 中位播放 + 点赞率/评论率（0~1 小数）：卡片「播放(中位数) / 点赞率 / 评论率」直接读这几个键
    medianViews: resolveMedianViews(inf),
    likeRate: resolveEngagementRate(inf, "likeRate"),
    commentRate: resolveEngagementRate(inf, "commentRate"),
    bio:
      inf.bio ??
      inf.profile_data?.userInfo?.bio ??
      inf.profileData?.userInfo?.bio ??
      null,
    aboutLinks:
      inf.aboutLinks ??
      inf.profile_data?.userInfo?.aboutLinks ??
      inf.profileData?.userInfo?.aboutLinks ??
      null,
    aboutEmailSource:
      inf.aboutEmailSource ??
      inf.profile_data?.userInfo?.aboutEmailSource ??
      inf.profileData?.userInfo?.aboutEmailSource ??
      null,
    verified: inf.verified ?? null,
    engagement: inf.engagement ?? null,
    postsCount: inf.postsCount ?? null,
    // 账号国家：搜索任务执行时从红人主页抓取到的国家（平台证据）
    accountCountry:
      inf.video_publish_country ??
      inf.videoPublishCountry ??
      inf.account_country ??
      inf.accountCountry ??
      null,
    account_country:
      inf.video_publish_country ??
      inf.videoPublishCountry ??
      inf.account_country ??
      inf.accountCountry ??
      null,
    // 居住国家：红人在邮件里本人确认的常住地
    residenceCountry: inf.residence_country ?? inf.residenceCountry ?? null,
    residence_country: inf.residence_country ?? inf.residenceCountry ?? null,
    // 展示/导出用「生效国家」：账号国家优先，居住国家兜底
    videoPublishCountry:
      inf.video_publish_country ??
      inf.videoPublishCountry ??
      inf.account_country ??
      inf.accountCountry ??
      inf.residence_country ??
      inf.residenceCountry ??
      null,
    videoPublishCountrySource:
      inf.video_publish_country_source ?? inf.videoPublishCountrySource ?? null,
    // 红人主页简介语言（卡片展示；发信语言的兜底依据）
    bioLanguage: inf.bioLanguage ?? inf.bio_language ?? null,
    bioLanguageConfidence: inf.bioLanguageConfidence ?? inf.bio_language_confidence ?? null,
    bioLanguageSource: inf.bioLanguageSource ?? inf.bio_language_source ?? null,
    gmv,
    gmvDisplay,
    gmvCurrency: "USD",
    gmvPeriodDays: 30,
    gmvSource: inf.gmvSource ?? null,
    gmvUpdatedAt: inf.gmvUpdatedAt ?? null,
    unitsSold,
    unitsSoldDisplay,
    analysisSummary,
    matchAnalysis,
    writerIp: inf.writerIp ?? taskMeta.workerIp ?? null,
    writerHost: inf.writerHost ?? taskMeta.workerHost ?? null,
    enrichStatus: inf.enrichStatus ?? null,
    enrichError: inf.enrichError ?? inf.enrich_skipped_reason ?? null,
    dataIncomplete:
      typeof inf.dataIncomplete === "boolean" ? inf.dataIncomplete : null,
    excluded: inf.doNotContact === true ? true : null,
    exclusionSource: inf.exclusionSource ?? null,
  };
}

/**
 * 批量插入候选红人（INSERT IGNORE：同一 campaign+tiktok_username 已存在则整行不写入、不覆盖）
 * @param {string} campaignId
 * @param {Array<Object>} influencers
 * @param {{ taskId?: number|null, runId?: string|null, searchKeyword?: string|null }} [taskMeta]
 * @returns {Promise<{ inserted: number }>}
 */
export async function upsertCandidatesForCampaign(campaignId, influencers, taskMeta = {}) {
  if (!campaignId || !Array.isArray(influencers) || influencers.length === 0) {
    return { inserted: 0, emailPatched: 0, newRecommendedInserted: 0 };
  }

  const exclusionMaps = await loadGlobalContactExclusionMaps();
  const existingRows = await queryTikTok(
    `
    SELECT LOWER(COALESCE(platform, '')) AS p, LOWER(tiktok_username) AS u
    FROM tiktok_campaign_influencer_candidates
    WHERE campaign_id = ?
  `,
    [campaignId]
  );
  // 去重键 = platform|handle：同 handle 跨平台是两个候选，不能互相跳过
  const existingHandles = new Set(
    (existingRows || [])
      .map((r) => {
        const p = String(r.p || "").trim();
        const u = String(r.u || "").trim();
        return p && u ? `${p}|${u}` : "";
      })
      .filter(Boolean)
  );

  const allowIncompleteCandidates =
    process.env.DEBUG_WRITE_INCOMPLETE_CANDIDATES === "1";
  const globalEmailByUsername = await loadGlobalInfluencerEmailMap(
    influencers.map((inf) => resolveTiktokUsername(inf))
  );

  let newRecommendedInserted = 0;
  for (const inf of influencers) {
    if (inf?.dataIncomplete === true && !allowIncompleteCandidates) continue;
    const tiktokUsername = resolveTiktokUsername(inf);
    if (!tiktokUsername) continue;
    const infPlatformSlug = normalizePlatformSlugInput(
      inf?.platform || inf?.platformSlug
    );
    if (isHandleExcluded(exclusionMaps, infPlatformSlug, tiktokUsername)) {
      // 命中不联系名单：无论搜索/导入如何推荐，都强制不联系
      inf.isRecommended = false;
      inf.doNotContact = true;
      inf.exclusionSource = "global_contact_exclusion";
    }
    if (inf?.isRecommended !== true) continue;
    const handleKey = candidateHandleKey(infPlatformSlug, tiktokUsername);
    if (handleKey && existingHandles.has(handleKey)) continue;

    try {
      await ingestKeywordSignalsFromRecommendedInfluencer(campaignId, inf, {
        productInfo: taskMeta.productInfo || {},
        taskMeta,
      });
    } catch (signalErr) {
      console.warn(
        `[upsertCandidatesForCampaign] 信号提取失败 @${tiktokUsername}:`,
        signalErr?.message || signalErr
      );
    }
    newRecommendedInserted += 1;
    if (handleKey) existingHandles.add(handleKey);
  }

  const now = new Date();
  const rows = [];

  for (const inf of influencers) {
    if (inf?.dataIncomplete === true && !allowIncompleteCandidates) continue;
    const tiktokUsername = resolveTiktokUsername(inf);
    if (!tiktokUsername) continue;
    const infPlatformSlug = normalizePlatformSlugInput(
      inf?.platform || inf?.platformSlug
    );
    const isExcluded = isHandleExcluded(exclusionMaps, infPlatformSlug, tiktokUsername);
    if (isExcluded) {
      inf.isRecommended = false;
      inf.doNotContact = true;
      inf.exclusionSource = inf.exclusionSource || "global_contact_exclusion";
    }
    const infForSnapshot = applyGlobalEmailFallback(
      inf,
      tiktokUsername,
      globalEmailByUsername
    );
    const platformInfluencerId = resolvePlatformInfluencerId(infForSnapshot);

    const matchScore =
      typeof infForSnapshot.recommendationScore === "number"
        ? infForSnapshot.recommendationScore
        : typeof infForSnapshot.score === "number"
          ? infForSnapshot.score
          : null;

    const shouldContact =
      infForSnapshot.doNotContact === true
        ? 0
        : typeof infForSnapshot.isRecommended === "boolean"
          ? infForSnapshot.isRecommended
            ? 1
            : 0
          : 0;
    const doNotContact = infForSnapshot.doNotContact === true ? 1 : 0;

    const snapshot = buildNormalizedInfluencerSnapshot(infForSnapshot, taskMeta);
    const email = snapshot.email;
    const hasEmail = email ? 1 : 0;
    const analysisSummary = snapshot.analysisSummary;
    const matchAnalysis = JSON.stringify(snapshot.matchAnalysis);

    rows.push({
      tiktokUsername,
      platformInfluencerId,
      matchScore,
      shouldContact,
      analysisSummary,
      matchAnalysis,
      email,
      hasEmail,
      snapshot,
      doNotContact,
    });
  }

  if (rows.length === 0) {
    return { inserted: 0, emailPatched: 0, newRecommendedInserted };
  }

  const candidateSource =
    typeof taskMeta.source === "string" && taskMeta.source.trim()
      ? taskMeta.source.trim()
      : "web_search";

  for (const r of rows) {
    if (r.doNotContact !== 1) {
      await syncGlobalInfluencerFromCandidateRow(campaignId, r);
    }
  }

  const values = [];
  const placeholders = [];
  for (const r of rows) {
    placeholders.push("(?,?,?,?,?,?,?,?,?,?,?,?,?)");
    values.push(
      campaignId,
      r.tiktokUsername,
      r.platformInfluencerId,
      candidateSource,
      JSON.stringify(r.snapshot),
      r.matchScore,
      r.shouldContact,
      r.analysisSummary,
      r.matchAnalysis,
      r.email,
      r.hasEmail,
      r.doNotContact,
      now
    );
  }

  const sql = `
    INSERT INTO tiktok_campaign_influencer_candidates (
      campaign_id,
      tiktok_username,
      influencer_id,
      source,
      influencer_snapshot,
      match_score,
      should_contact,
      analysis_summary,
      match_analysis,
      email,
      has_email,
      do_not_contact,
      analyzed_at
    )
    VALUES ${placeholders.join(",")}
    ON DUPLICATE KEY UPDATE
      should_contact = IF(
        VALUES(should_contact) = 1,
        1,
        tiktok_campaign_influencer_candidates.should_contact
      ),
      email = IF(
        tiktok_campaign_influencer_candidates.has_email = 0
          AND VALUES(has_email) = 1,
        VALUES(email),
        tiktok_campaign_influencer_candidates.email
      ),
      has_email = IF(
        tiktok_campaign_influencer_candidates.has_email = 0
          AND VALUES(has_email) = 1,
        1,
        tiktok_campaign_influencer_candidates.has_email
      ),
      influencer_snapshot = IF(
        tiktok_campaign_influencer_candidates.has_email = 0
          AND VALUES(has_email) = 1,
        VALUES(influencer_snapshot),
        tiktok_campaign_influencer_candidates.influencer_snapshot
      ),
      updated_at = IF(
        tiktok_campaign_influencer_candidates.has_email = 0
          AND VALUES(has_email) = 1,
        VALUES(analyzed_at),
        tiktok_campaign_influencer_candidates.updated_at
      )
  `;

  const [resultHeader] = await tiktokPool.query(sql, values);
  const affected = Number(resultHeader?.affectedRows ?? 0) || 0;
  const inserted = affected === 1 ? 1 : 0;
  const emailPatched = affected === 2 ? 1 : 0;

  const taskIdNum = Number(taskMeta.taskId || 0);
  if (taskIdNum > 0 && newRecommendedInserted > 0) {
    await bumpSearchTaskNewRecommendedInsertProgress(taskIdNum, newRecommendedInserted);
  }

  return { inserted, emailPatched, newRecommendedInserted };
}

/**
 * 从 tiktok_campaign_influencer_candidates 回填 tiktok_influencer（缓存键优先平台 userId，否则 handle）。
 */
export async function backfillTiktokInfluencerFromCampaignCandidates(campaignId) {
  if (!campaignId) return { attempted: 0, skippedNoProfileUrl: 0 };
  const dbRows = await queryTikTok(
    `
    SELECT tiktok_username, influencer_id, email, influencer_snapshot
    FROM tiktok_campaign_influencer_candidates
    WHERE campaign_id = ?
  `,
    [campaignId]
  );
  let attempted = 0;
  let skippedNoProfileUrl = 0;
  for (const row of dbRows || []) {
    const snapshot = parseJson(row.influencer_snapshot) || {};
    const url = snapshot.profileUrl;
    if (!url || typeof url !== "string" || !url.trim()) {
      skippedNoProfileUrl += 1;
      continue;
    }
    attempted += 1;
    await syncGlobalInfluencerFromCandidateRow(campaignId, {
      tiktokUsername: row.tiktok_username,
      platformInfluencerId: row.influencer_id || null,
      email: row.email || snapshot.email || null,
      snapshot,
    });
  }
  return { attempted, skippedNoProfileUrl, totalCandidates: (dbRows || []).length };
}

export async function bumpSearchTaskNewRecommendedInsertProgress(taskId, delta = 1) {
  const id = Number(taskId || 0);
  const d = Number(delta || 0);
  if (!id || d <= 0) return;
  await queryTikTok(
    `
    UPDATE tiktok_influencer_search_task
    SET progress_new_recommended_insert_count = progress_new_recommended_insert_count + ?,
        last_progress_at = NOW(),
        updated_at = NOW()
    WHERE id = ?
  `,
    [d, id]
  );
}

export async function bumpSearchTaskProgress(
  taskId,
  analyzedDelta,
  { recommendedDelta = 0, contactableDelta = 0 } = {}
) {
  const id = Number(taskId || 0);
  const analyzed = Number(analyzedDelta || 0);
  const recommended = Number(recommendedDelta || 0);
  const contactable = Number(contactableDelta || 0);
  if (!id || (analyzed <= 0 && recommended <= 0 && contactable <= 0)) return;
  await queryTikTok(
    `
    UPDATE tiktok_influencer_search_task
    SET progress_analyzed_count = progress_analyzed_count + ?,
        progress_recommended_count = progress_recommended_count + ?,
        progress_contactable_count = progress_contactable_count + ?,
        last_progress_at = NOW(),
        updated_at = NOW()
    WHERE id = ? AND status = 'processing'
  `,
    [analyzed, recommended, contactable, id]
  );
}

/** 搜索阶段结束：写入关键词搜索池频道数 */
export async function setSearchTaskSearchFoundCount(taskId, count) {
  const id = Number(taskId || 0);
  const n = Number(count || 0);
  if (!id || n < 0) return;
  await queryTikTok(
    `
    UPDATE tiktok_influencer_search_task
    SET progress_search_found_count = ?,
        last_progress_at = NOW(),
        updated_at = NOW()
    WHERE id = ? AND status = 'processing'
  `,
    [n, id]
  );
}

/** 任务收尾：一次性写入最终指标（worker-influencer-search 收尾调用，绝对覆盖非累加） */
export async function setSearchTaskFinalMetrics(taskId, metrics = {}) {
  const id = Number(taskId || 0);
  if (!id) return;
  const m = {
    searchFoundCount: Number(metrics.searchFoundCount || 0),
    profileBrowsedCount: Number(metrics.profileBrowsedCount || 0),
    analyzedCount: Number(metrics.analyzedCount || 0),
    recommendedCount: Number(metrics.recommendedCount || 0),
    contactableCount: Number(metrics.contactableCount || 0),
    skipCountryUnknownCount: Number(metrics.skipCountryUnknownCount || 0),
    skipCountryMismatchCount: Number(metrics.skipCountryMismatchCount || 0),
    newRecommendedInsertCount: Number(metrics.newRecommendedInsertCount || 0),
  };
  await queryTikTok(
    `
    UPDATE tiktok_influencer_search_task
    SET progress_search_found_count = ?,
        progress_profile_browsed_count = ?,
        progress_analyzed_count = ?,
        progress_recommended_count = ?,
        progress_contactable_count = ?,
        progress_skip_country_unknown_count = ?,
        progress_skip_country_mismatch_count = ?,
        progress_new_recommended_insert_count = ?,
        updated_at = NOW()
    WHERE id = ?
  `,
    [
      m.searchFoundCount,
      m.profileBrowsedCount,
      m.analyzedCount,
      m.recommendedCount,
      m.contactableCount,
      m.skipCountryUnknownCount,
      m.skipCountryMismatchCount,
      m.newRecommendedInsertCount,
      id,
    ]
  );
}

export async function bumpSearchTaskProfileBrowsedProgress(taskId, delta = 1) {
  const id = Number(taskId || 0);
  const d = Number(delta || 0);
  if (!id || d <= 0) return;
  await queryTikTok(
    `
    UPDATE tiktok_influencer_search_task
    SET progress_profile_browsed_count = progress_profile_browsed_count + ?,
        last_progress_at = NOW(),
        updated_at = NOW()
    WHERE id = ? AND status = 'processing'
  `,
    [d, id]
  );
}

export async function bumpSearchTaskSkipCountryProgress(
  taskId,
  { unknownDelta = 0, mismatchDelta = 0 } = {}
) {
  const id = Number(taskId || 0);
  const unknown = Number(unknownDelta || 0);
  const mismatch = Number(mismatchDelta || 0);
  if (!id || (unknown <= 0 && mismatch <= 0)) return;
  await queryTikTok(
    `
    UPDATE tiktok_influencer_search_task
    SET progress_skip_country_unknown_count = progress_skip_country_unknown_count + ?,
        progress_skip_country_mismatch_count = progress_skip_country_mismatch_count + ?,
        last_progress_at = NOW(),
        updated_at = NOW()
    WHERE id = ? AND status = 'processing'
  `,
    [unknown, mismatch, id]
  );
}

/** 记录国家过滤之前就已跳过的候选人。 */
export async function bumpSearchTaskEarlySkipProgress(taskId, reason) {
  const id = Number(taskId || 0);
  if (!id) return;
  await queryTikTok(
    `
    UPDATE tiktok_influencer_search_task
    SET progress_skip_existing_candidate_count = COALESCE(progress_skip_existing_candidate_count, 0) + ?,
        progress_skip_about_email_count = COALESCE(progress_skip_about_email_count, 0) + ?,
        last_progress_at = NOW(),
        updated_at = NOW()
    WHERE id = ? AND status = 'processing'
  `,
    [Number(reason === "already_in_candidate_pool"), Number(reason === "about_email_not_found"), id]
  );
}

/** 工作笔记 / 任务结束摘要：从 task 表读取展示指标 */
export async function fetchSearchTaskWorkNoteMetrics(taskId) {
  const id = Number(taskId || 0);
  if (!id) {
    return {
      searchFoundCount: 0,
      profileBrowsedCount: 0,
      analyzedCount: 0,
      recommendedCount: 0,
      contactableCount: 0,
      skipCountryUnknownCount: 0,
      skipCountryMismatchCount: 0,
      skipExistingCandidateCount: 0,
      skipAboutEmailCount: 0,
      newRecommendedInsertCount: 0,
    };
  }
  const rows = await queryTikTok(
    `
    SELECT
      progress_search_found_count AS searchFound,
      progress_profile_browsed_count AS profileBrowsed,
      progress_analyzed_count AS analyzed,
      progress_recommended_count AS recommended,
      progress_contactable_count AS contactable,
      progress_skip_country_unknown_count AS skipUnknown,
      progress_skip_country_mismatch_count AS skipMismatch,
      progress_skip_existing_candidate_count AS skipExistingCandidateCount,
      progress_skip_about_email_count AS skipAboutEmailCount,
      progress_new_recommended_insert_count AS newRecommendedInsert
    FROM tiktok_influencer_search_task
    WHERE id = ?
    LIMIT 1
  `,
    [id]
  );
  const r = rows?.[0] || {};
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    searchFoundCount: num(r.searchFound ?? r.searchfound ?? r.SEARCH_FOUND),
    profileBrowsedCount: num(r.profileBrowsed ?? r.profilebrowsed ?? r.PROFILE_BROWSED),
    analyzedCount: num(r.analyzed ?? r.ANALYZED),
    recommendedCount: num(r.recommended ?? r.RECOMMENDED),
    contactableCount: num(r.contactable ?? r.CONTACTABLE),
    skipCountryUnknownCount: num(r.skipUnknown ?? r.skipunknown ?? r.SKIP_UNKNOWN),
    skipCountryMismatchCount: num(r.skipMismatch ?? r.skipmismatch ?? r.SKIP_MISMATCH),
    skipExistingCandidateCount: num(r.skipExistingCandidateCount),
    skipAboutEmailCount: num(r.skipAboutEmailCount),
    newRecommendedInsertCount: num(
      r.newRecommendedInsert ?? r.newrecommendedinsert ?? r.NEW_RECOMMENDED_INSERT
    ),
  };
}

/** 仅刷新 last_progress_at，供 worker 僵死回收判断（搜索结束 / 每条 enrich 完成） */
export async function touchSearchTaskLastProgressAt(taskId) {
  const id = Number(taskId || 0);
  if (!id) return;
  await queryTikTok(
    `
    UPDATE tiktok_influencer_search_task
    SET last_progress_at = NOW(),
        updated_at = NOW()
    WHERE id = ? AND status = 'processing'
  `,
    [id]
  );
}

export async function bumpSearchTaskCountryProgress(
  taskId,
  { checkedDelta = 0, passedDelta = 0 } = {}
) {
  const id = Number(taskId || 0);
  const checked = Number(checkedDelta || 0);
  const passed = Number(passedDelta || 0);
  if (!id || (checked <= 0 && passed <= 0)) return;
  await queryTikTok(
    `
    UPDATE tiktok_influencer_search_task
    SET progress_country_checked_count = progress_country_checked_count + ?,
        progress_country_passed_count = progress_country_passed_count + ?,
        last_progress_at = NOW(),
        updated_at = NOW()
    WHERE id = ? AND status = 'processing'
  `,
    [checked, passed, id]
  );
}

function parseTaskPayload(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return { ...raw };
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/** 追加本任务国家过滤结果到 payload.countryFilter.outcomes */
export async function appendSearchTaskCountryOutcome(
  taskId,
  outcome,
  allowedCountries = []
) {
  const id = Number(taskId || 0);
  if (!id || !outcome) return;

  const rows = await queryTikTok(
    `SELECT payload FROM tiktok_influencer_search_task WHERE id = ? LIMIT 1`,
    [id]
  );
  if (!rows?.length) return;

  const payload = parseTaskPayload(rows[0].payload);
  if (!payload.countryFilter || typeof payload.countryFilter !== "object") {
    payload.countryFilter = { allowed: [], outcomes: [] };
  }
  if (!Array.isArray(payload.countryFilter.outcomes)) {
    payload.countryFilter.outcomes = [];
  }
  payload.countryFilter.allowed = (allowedCountries || [])
    .map((c) => String(c || "").trim())
    .filter(Boolean);
  payload.countryFilter.outcomes.push(outcome);

  await queryTikTok(
    `
    UPDATE tiktok_influencer_search_task
    SET payload = ?,
        updated_at = NOW()
    WHERE id = ?
  `,
    [JSON.stringify(payload), id]
  );
}
