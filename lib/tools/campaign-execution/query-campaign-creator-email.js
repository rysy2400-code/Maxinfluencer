import { assertUserCanAccessCampaign } from "../../auth/campaign-access.js";
import { queryTikTok } from "../../db/mysql-tiktok.js";
import {
  formatCampaignEmailEvidence,
  requestedEmailTopics,
  selectCampaignEmailEvidence,
  selectCampaignEmailArtifacts,
  selectProductRegistrationEmails,
} from "./campaign-email-evidence.js";

export const CAMPAIGN_CREATOR_EMAIL_TOOL = "query_campaign_creator_email";

const unavailable = { success: false, status: 404, message: "无法查询当前 Campaign 和红人的邮件记录。" };

// In-Reply-To and stored Message-ID can differ in whether they include angle brackets.
const PARENT_ID = "TRIM(BOTH '>' FROM TRIM(BOTH '<' FROM TRIM(e.in_reply_to)))";
const PARENT_KEYS = `(${PARENT_ID}, CONCAT('<', ${PARENT_ID}, '>'))`;

// Make inbound attribution depend on the exact sent parent and matching envelope.
const EMAIL_SQL = (order) => `
  SELECT direction, body_text, parent_body_text, parent_is_seed, at, row_id, email_event_id
  FROM (
    SELECT m.direction, LEFT(m.body_text, 16001) AS body_text, NULL AS parent_body_text, 0 AS parent_is_seed,
           COALESCE(m.sent_at, m.event_time, m.created_at) AS at, m.id AS row_id, NULL AS email_event_id
    FROM tiktok_influencer_conversation_messages m
    WHERE m.campaign_id = ? AND m.influencer_id = ? AND m.channel = 'email'
      AND m.direction = 'bin' AND m.event_type IN ('email_outbound', 'draft_outbound')
      AND m.message_id IS NOT NULL AND m.message_id <> ''
      AND (
        JSON_UNQUOTE(JSON_EXTRACT(m.payload, '$.status')) IN ('succeeded', 'approved_sent')
        OR (m.source_type = 'seed_outreach' AND m.event_type = 'email_outbound'
            AND JSON_EXTRACT(m.payload, '$.status') IS NULL)
      )
    UNION ALL
    SELECT 'influencer', LEFT(e.body_text, 16001), LEFT(p.body_text, 16001),
           p.source_type = 'seed_outreach',
           COALESCE(e.received_at, e.created_at), e.id, e.id
    FROM tiktok_influencer_email_events e
    JOIN tiktok_influencer_conversation_messages p
      ON p.message_id IN ${PARENT_KEYS}
      AND BINARY TRIM(BOTH '>' FROM TRIM(BOTH '<' FROM p.message_id)) = BINARY ${PARENT_ID}
      AND p.influencer_id = e.influencer_id
      AND p.to_email = e.from_email AND p.from_email = e.to_email
    WHERE p.campaign_id = ? AND e.influencer_id = ? AND p.channel = 'email'
      AND ${PARENT_ID} <> ''
      AND NOT EXISTS (
        SELECT 1 FROM tiktok_influencer_conversation_messages duplicate_parent
        WHERE duplicate_parent.influencer_id = p.influencer_id
          AND duplicate_parent.message_id IN ${PARENT_KEYS}
          AND duplicate_parent.id <> p.id
      )
      AND p.direction = 'bin' AND p.event_type IN ('email_outbound', 'draft_outbound')
      AND (
        JSON_UNQUOTE(JSON_EXTRACT(p.payload, '$.status')) IN ('succeeded', 'approved_sent')
        OR (p.source_type = 'seed_outreach' AND p.event_type = 'email_outbound'
            AND JSON_EXTRACT(p.payload, '$.status') IS NULL)
      )
      AND (e.candidate_campaign_ids IS NULL OR JSON_LENGTH(e.candidate_campaign_ids) = 0
           OR JSON_CONTAINS(e.candidate_campaign_ids, JSON_QUOTE(p.campaign_id)))
      AND COALESCE(e.received_at, e.created_at) >= COALESCE(p.sent_at, p.event_time, p.created_at)
      AND NOT EXISTS (
        SELECT 1 FROM tiktok_influencer_conversation_messages inbound
        WHERE inbound.influencer_id = e.influencer_id AND inbound.message_id = e.message_id
          AND inbound.campaign_id IS NOT NULL AND inbound.campaign_id <> p.campaign_id
      )
  ) scoped_mail
  ORDER BY at ${order}, row_id ${order}, direction
  LIMIT 75 OFFSET ?
`;

export async function queryCampaignCreatorEmail(params, context, dependencies = {}) {
  const authorize = dependencies.authorize || assertUserCanAccessCampaign;
  const query = dependencies.query || queryTikTok;
  const { campaignId, sessionId, advertiserAuth } = context;
  const creator = typeof params?.influencerId === "string" ? params.influencerId.trim().replace(/^@/, "") : "";
  if (!campaignId || !advertiserAuth || !creator || creator.length > 128) return unavailable;

  try {
    const access = await authorize(campaignId, advertiserAuth);
    if (!access.ok || (sessionId && access.campaign?.sessionId !== sessionId)) return unavailable;

    const topics = requestedEmailTopics(context.lastUserMessage);
    if (!topics.length) {
      return { success: true, message: "可以核对本次合作邮件中的报价、交付、付款约定、发布时间、产品注册邮箱、注册和寄样状态、视频草稿、发布链接与投流码。请具体说一下你想确认的事项。" };
    }

    const creators = await query(
      `SELECT influencer_id FROM tiktok_campaign_execution WHERE campaign_id = ? AND influencer_id = ?
       UNION
       SELECT influencer_id FROM tiktok_campaign_execution WHERE campaign_id = ? AND tiktok_username = ?
       LIMIT 2`,
      [campaignId, creator, campaignId, creator]
    );
    if (creators.length !== 1 || !creators[0].influencer_id) return unavailable;

    const id = creators[0].influencer_id;
    const order = /最初|最早|\b(?:first|initial|original)\b/i.test(context.lastUserMessage) ? "ASC" : "DESC";
    const artifactTopics = topics.filter((topic) => ["adCode", "publishedLink", "draftLink"].includes(topic));
    const registrationRequested = topics.includes("registrationEmail");
    const deadline = Date.now() + 10000;
    const rows = [];
    const artifactEvents = [];
    let evidence = [];
    let artifacts = [];
    for (let offset = 0; offset < 300 && Date.now() < deadline; offset += 75) {
      const page = await query(EMAIL_SQL(order), [campaignId, id, campaignId, id, offset], {
        timeout: Math.min(7000, Math.max(1, deadline - Date.now())),
      });
      rows.push(...page);
      const emailIds = page.map((row) => row.email_event_id).filter(Number.isSafeInteger);
      if (artifactTopics.length && emailIds.length && Date.now() < deadline) {
        artifactEvents.push(...await query(
          `SELECT JSON_UNQUOTE(JSON_EXTRACT(a.payload, '$.emailEvent.id')) AS email_event_id,
                  JSON_UNQUOTE(JSON_EXTRACT(a.payload, '$.promoCode')) AS ad_code,
                  JSON_UNQUOTE(JSON_EXTRACT(a.payload, '$.videoLink')) AS video_link,
                  JSON_UNQUOTE(JSON_EXTRACT(a.payload, '$.draftLink')) AS draft_link,
                  x.platform, x.adcode AS recorded_ad_code,
                  JSON_UNQUOTE(JSON_EXTRACT(x.last_event, '$.promoCode')) AS recorded_promo_code,
                  JSON_CONTAINS(JSON_EXTRACT(x.last_event, '$.publishedVideos'),
                    JSON_OBJECT('promoCode', JSON_UNQUOTE(JSON_EXTRACT(a.payload, '$.promoCode')))) AS recorded_video_code
           FROM tiktok_advertiser_agent_event a
           JOIN tiktok_campaign_execution x ON x.campaign_id = a.campaign_id AND x.influencer_id = a.influencer_id
           WHERE a.campaign_id = ? AND a.influencer_id = ?
             AND a.event_type = 'execution_update_suggested' AND a.status = 'succeeded'
             AND CAST(JSON_UNQUOTE(JSON_EXTRACT(a.payload, '$.emailEvent.id')) AS UNSIGNED) IN (?)`,
          [campaignId, id, emailIds], { timeout: Math.min(7000, Math.max(1, deadline - Date.now())) }
        ));
      }
      evidence = selectCampaignEmailEvidence(rows, topics, campaignId);
      artifacts = selectCampaignEmailArtifacts(rows, artifactEvents, artifactTopics, campaignId);
      if (registrationRequested) artifacts.push(...selectProductRegistrationEmails(rows, campaignId));
      const existence = /有无|有没有|是否.{0,8}(?:发送|发过|收到)|\b(?:did|has)\b/i.test(context.lastUserMessage);
      const allArtifactTopicsFound = artifactTopics.length === topics.length &&
        artifactTopics.every((topic) => artifacts.some((item) => item.topic === topic));
      if (page.length < 75 || (existence && allArtifactTopicsFound)) break;
    }
    return { success: true, message: formatCampaignEmailEvidence(evidence, artifacts) };
  } catch {
    return { success: false, message: "邮件查询暂时不可用，请稍后重试。" };
  }
}
