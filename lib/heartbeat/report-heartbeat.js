import { setTimeout as delay } from "node:timers/promises";
import { tiktokPool, queryTikTok } from "../db/mysql-tiktok.js";
import { getCampaignCoreById, getCampaignExecutionStatus } from "../db/campaign-dao.js";
import { loadExecutionStageCounts } from "../db/execution-counts-cache.js";
import { resolveNeedSample } from "../execution/need-sample.js";
import { generateExecutionReport, formatDailyProgress } from "./report-skill.js";

const HOUR = 3600000;
const shanghaiDay = date => Math.floor((date.getTime() + 8 * HOUR) / (24 * HOUR));

// last_report_at stores UTC wall time, even on workers running in Asia/Shanghai.
export function isReportDue(cfg, now, last) {
  const hours = Number(cfg.intervalHours) > 0 ? Number(cfg.intervalHours) : 24;
  if (hours % 24) return !last || now - last >= hours * HOUR;
  const [h, m] = (cfg.reportTime || "09:00").split(":").map(Number);
  const day = shanghaiDay(now);
  const due = day * 24 * HOUR + (h - 8) * HOUR + m * 60000;
  return now >= due && (!last || day - shanghaiDay(last) >= hours / 24);
}

export function previousDay(now) {
  const end = (shanghaiDay(now) * 24 - 8) * HOUR;
  return [new Date(end - 24 * HOUR), new Date(end)];
}

async function loadDailyActivity(campaignId, now) {
  const [start, end] = previousDay(now);
  const [mail] = await queryTikTok(
    `SELECT COUNT(CASE WHEN sent_at >= FROM_UNIXTIME(?) AND sent_at < FROM_UNIXTIME(?) THEN 1 END) AS invited,
            COUNT(CASE WHEN first_reply_at >= FROM_UNIXTIME(?) AND first_reply_at < FROM_UNIXTIME(?)
                       AND bounce_at IS NULL THEN 1 END) AS replied
       FROM email_outreach_delivery_fact WHERE campaign_id = ?`,
    [start / 1000, end / 1000, start / 1000, end / 1000, campaignId]);
  // Negotiation timestamps are UTC ISO strings. Multiple offers per creator
  // (and subsequent counteroffers) count only on the first creator quote.
  const [quotes] = await queryTikTok(
    `SELECT COUNT(*) AS quoted FROM (
       SELECT COALESCE(NULLIF(e.influencer_id, ''), e.tiktok_username) AS creator,
              MIN(j.quoted_at) AS first_at
         FROM tiktok_campaign_execution e
         JOIN JSON_TABLE(e.quote_negotiation, '$[*]' COLUMNS (
           actor VARCHAR(32) PATH '$.role', quoted_at VARCHAR(40) PATH '$.at'
         )) AS j ON j.actor = 'influencer'
        WHERE e.campaign_id = ? AND e.quote_negotiation IS NOT NULL
        GROUP BY creator
     ) AS first_quotes WHERE first_at >= ? AND first_at < ?`,
    [campaignId, start.toISOString(), end.toISOString()]);
  return { ...mail, ...quotes };
}

export function usesDailyProgress(cfg) {
  return (cfg.contentPreference || "brief") === "brief" && Number(cfg.intervalHours || 24) === 24;
}

export async function buildReport(campaignId, cfg, now = new Date()) {
  const campaign = await getCampaignCoreById(campaignId);
  if (!campaign) throw new Error("Campaign 不存在");
  const { totalByStage } = await loadExecutionStageCounts(campaignId);
  if (usesDailyProgress(cfg)) {
    const activity = await loadDailyActivity(campaignId, now);
    const product = campaign.productInfo || {};
    return formatDailyProgress(product.brandName || product.productName || "Campaign", now, activity, totalByStage);
  }
  const columns = {};
  if (cfg.contentPreference === "detailed") {
    for (const stage of ["pendingDraft", "published"]) {
      if (totalByStage[stage]) {
        const page = await getCampaignExecutionStatus(campaignId, { stage, limit: 5 });
        columns[stage] = page.columns[stage];
      }
    }
  }
  const { text } = generateExecutionReport({
    executionStatus: { campaignId, totalByStage, columns, needSample: resolveNeedSample(campaign.productInfo) },
    contentPreference: cfg.contentPreference || "brief",
    includeMetrics: (cfg.includeMetrics || []).filter(key => key !== "yesterday_activity"),
  });
  return "【执行进度汇报】\n\n" + text;
}

const lastSql = "DATE_FORMAT(rc.last_report_at, '%Y-%m-%dT%H:%i:%sZ') AS lastUtc";
const activeSql = "FROM tiktok_campaign_report_config rc JOIN tiktok_campaign c ON c.id = rc.campaign_id WHERE c.status IN ('running','running_passive')";

// Lock and recheck before appending. A lost commit response or concurrent tick
// must not duplicate a report or overwrite another chat message.
async function deliver(row, now, content, alert = false) {
  const db = await tiktokPool.getConnection();
  try {
    await db.beginTransaction();
    const [[current]] = await db.query(
      `SELECT c.session_id, ${lastSql}, rc.interval_hours AS intervalHours, rc.report_time AS reportTime
       ${activeSql} AND rc.campaign_id = ? FOR UPDATE`, [row.campaign_id]);
    if (!current || current.session_id !== row.session_id ||
        !isReportDue(current, now, current.lastUtc && new Date(current.lastUtc))) {
      await db.rollback();
      return;
    }
    const [[session]] = await db.query(
      "SELECT messages FROM tiktok_campaign_sessions WHERE id = ? FOR UPDATE", [row.session_id]);
    if (!session) throw new Error("日报会话不存在");
    const messages = typeof session.messages === "string" ? JSON.parse(session.messages) : session.messages ?? [];
    if (!Array.isArray(messages)) throw new Error("会话消息格式异常");
    const message = { role: "assistant", name: "Bin", content, createdAt: new Date().toISOString() };
    if (alert) {
      message.reportAlertKey = row.campaign_id + "/" + shanghaiDay(now);
      if (messages.some(m => m?.reportAlertKey === message.reportAlertKey)) {
        await db.rollback();
        return;
      }
    } else {
      await db.query("UPDATE tiktok_campaign_report_config SET last_report_at = ? WHERE campaign_id = ?",
        [now.toISOString().slice(0, 19).replace("T", " "), row.campaign_id]);
    }
    messages.push(message);
    await db.query(`UPDATE tiktok_campaign_sessions SET messages = ?,
      assistant_message_seq = COALESCE(assistant_message_seq, 0) + 1, updated_at = NOW()
      WHERE id = ?`, [JSON.stringify(messages), row.session_id]);
    await db.commit();
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
}

export async function sendDueReport(row, now, send = deliver, build = buildReport, wait = delay) {
  if (!isReportDue(row, now, row.lastUtc && new Date(row.lastUtc))) return;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const content = await build(row.campaign_id, row, now);
      await send(row, now, content);
      return;
    } catch (error) {
      console.error("[ReportHeartbeat]", row.campaign_id, attempt, error.message);
      if (attempt === 1) await wait(3000);
    }
  }
  await send(row, now, "【汇报延迟】执行进度汇报暂时生成或发送失败，系统会自动重试。", true);
}

export async function runReportHeartbeatTick(now = new Date()) {
  const rows = await queryTikTok(`SELECT rc.campaign_id, c.session_id, ${lastSql},
    rc.interval_hours AS intervalHours, rc.report_time AS reportTime,
    rc.content_preference AS contentPreference, rc.include_metrics AS metrics
    ${activeSql}`);
  const errors = [];
  let due = 0;
  for (const row of rows) {
    try {
      if (!isReportDue(row, now, row.lastUtc && new Date(row.lastUtc))) continue;
      due++;
      row.includeMetrics = typeof row.metrics === "string" ? JSON.parse(row.metrics) : row.metrics;
      await sendDueReport(row, now);
    } catch (error) {
      console.error("[ReportHeartbeat] 无法发送汇报或告警", row.campaign_id, error.message);
      errors.push(error);
    }
  }
  console.log(`[ReportHeartbeat] checked=${rows.length} due=${due} errors=${errors.length}`);
  if (errors.length) throw new AggregateError(errors, "部分 Campaign 汇报和告警失败");
}
