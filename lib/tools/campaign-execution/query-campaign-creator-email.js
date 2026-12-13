import { assertUserCanAccessCampaign } from "../../auth/campaign-access.js";
import { queryTikTok } from "../../db/mysql-tiktok.js";
import {
  formatCampaignEmailEvidence,
  requestedEmailTopics,
  selectCampaignEmailEvidence,
} from "./campaign-email-evidence.js";

export const CAMPAIGN_CREATOR_EMAIL_TOOL = "query_campaign_creator_email";

const unavailable = { success: false, status: 404, message: "无法查询当前 Campaign 和红人的邮件记录。" };

// In-Reply-To and stored Message-ID can differ in whether they include angle brackets.
const PARENT_ID = "TRIM(BOTH '>' FROM TRIM(BOTH '<' FROM TRIM(e.in_reply_to)))";
const PARENT_KEYS = `(${PARENT_ID}, CONCAT('<', ${PARENT_ID}, '>'))`;

// Make inbound attribution depend on the exact sent parent and matching envelope.
const EMAIL_SQL = `
  SELECT direction, body_text, parent_body_text, parent_is_seed, at, row_id
  FROM (
    SELECT m.direction, LEFT(m.body_text, 16001) AS body_text, NULL AS parent_body_text, 0 AS parent_is_seed,
           COALESCE(m.sent_at, m.event_time, m.created_at) AS at, m.id AS row_id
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
           COALESCE(e.received_at, e.created_at), e.id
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
  ORDER BY at DESC, row_id DESC, direction
  LIMIT 250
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
      return { success: true, message: "可以核对本次合作邮件中的报价、交付要求、审稿和发布时间。请具体说一下你想确认的事项。" };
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
    const rows = await query(EMAIL_SQL, [campaignId, id, campaignId, id], { timeout: 7000 });
    const evidence = selectCampaignEmailEvidence(rows, topics, campaignId);
    return { success: true, message: formatCampaignEmailEvidence(evidence) };
  } catch {
    return { success: false, message: "邮件查询暂时不可用，请稍后重试。" };
  }
}
