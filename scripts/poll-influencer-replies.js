import { setTimeout as delay } from "node:timers/promises";
/**
 * 轮询企业邮箱收件箱的脚本
 *
 * 职责：
 * - 从 op_contacts 中读取对外邮箱账号
 * - 调用 enterprise-mail-client.listRecentMessages 拉取近一段时间的新邮件
 * - 将每封邮件写入 tiktok_influencer_email_events 事件表（status=pending）
 *   不直接更新业务表，由后续 Worker / Agent 消费事件表进行决策
 *
 * 使用方式（示例）：
 *   node scripts/poll-influencer-replies.js
 */

import { pollRoute } from "../lib/referrals/mail.js";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import { queryTikTok } from "../lib/db/mysql-tiktok.js";
import { createInboundMailClient, listRecentMessages } from "../lib/email/enterprise-mail-client.js";
import { REPLY_HANDOFF_MAILBOX } from "../lib/email/influencer-thread-mail.js";
import {
  accountHasImapConfig,
  accountMatchesTemporaryOutboundPool,
  getOpContactEmail,
  IMAP_POLL_BATCH_SIZE,
  selectImapPollBatch,
} from "../lib/email/temporary-outbound-pool.js";
import { logConversationMessage } from "../lib/db/influencer-conversation-dao.js";
import { listInboundAttachmentsByEmailEventId } from "../lib/db/influencer-inbound-attachments-dao.js";
import { buildTraceIdFromInboundMessageId } from "../lib/utils/timeline-ids.js";
import {
  enqueueUnattributedEmail,
  cleanMessageId,
  isBounceEmail,
  resolveInfluencerIdForInboundEmail,
} from "../lib/influencer/inbound-email-attribution.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(projectRoot, ".env") });
dotenv.config({ path: path.join(projectRoot, ".env.local") });

// 运行看门狗：计划任务用 MultipleInstances=IgnoreNew，一旦某个实例卡死（IMAP 挂起、
// DB 慢查询等），后续每分钟的触发都会被忽略，整条收信链路静默停摆。这里给单次运行
// 加墙钟上限，到点强制退出，让下一轮触发接管。
const MAX_RUNTIME_MS =
  Number(process.env.POLL_INFLUENCER_REPLIES_MAX_RUNTIME_MS || 600000) || 600000;
const WATCH_SHARED = process.argv.includes("--watch-shared");
if (!WATCH_SHARED) setTimeout(() => {
  console.error(
    `[PollInfluencerReplies] 运行超时（${Math.round(
      MAX_RUNTIME_MS / 1000
    )}s），强制退出，交由下一轮触发接管。`
  );
  process.exit(124);
}, MAX_RUNTIME_MS);

function extractLatestReply(bodyText) {
  if (!bodyText) return "";
  const s = String(bodyText);

  // 常见引用开头模式（英文 / 中文）
  const patterns = [
    /\nOn .+wrote:/i,
    /\n于.+写道：/,
    /\n在.+写道：/,
    /\n-{2,}\s*Original Message\s*-{2,}/i,
    /\n_{2,}\s*Forwarded message\s*_{2,}/i,
    /\nFrom:\s.+\r?\n/i,
    /\n<[^>]+>\s.+写道：/, // Gmail 中文格式: <annie@...> 于xxx写道：
  ];

  let cutIndex = s.length;
  for (const re of patterns) {
    const idx = s.search(re);
    if (idx >= 0 && idx < cutIndex) {
      cutIndex = idx;
    }
  }

  // 兜底：遇到第一行以 ">" 开头的 block 时截断
  const quoteIdx = s.search(/\n>/);
  if (quoteIdx >= 0 && quoteIdx < cutIndex) {
    cutIndex = quoteIdx;
  }

  const main = s.slice(0, cutIndex).trim();
  return main || s.trim();
}

async function getAllOpContacts() {
  try {
    const rows = await queryTikTok("SELECT * FROM op_contacts");
    return rows || [];
  } catch (err) {
    console.error("[PollInfluencerReplies] 查询 op_contacts 失败:", err);
    return [];
  }
}

async function resolveInfluencerIdByEmail(email) {
  const e = (email || "").trim().toLowerCase();
  if (!e || !e.includes("@")) return null;
  try {
    // influencer_email 全表已规范化为「小写+去空格」（校验：0 行存在大小写/空格差异），
    // 因此直接用等值匹配走 idx_influencer_email；此前用 LOWER(TRIM(...)) 会全表扫描，
    // 512 万行下单次 20~145s，是轮询长时间卡死的直接原因。
    const rows = await queryTikTok(
      `
      SELECT influencer_id
      FROM tiktok_influencer
      WHERE influencer_email = ?
      LIMIT 1
    `,
      [e]
    );
    return rows && rows[0] ? rows[0].influencer_id : null;
  } catch (err) {
    console.error("[PollInfluencerReplies] 反查 influencer_id 失败:", err);
    return null;
  }
}

function hasImapConfig(account) {
  return accountHasImapConfig(account);
}

async function pollOnce(allAccounts, sharedAccount, connectedClient, minUid, onScannedUid) {
  const eligible = allAccounts.filter(
    (a) => accountMatchesTemporaryOutboundPool(a) && hasImapConfig(a) &&
      (!process.argv.includes("--exclude-shared") || getOpContactEmail(a)?.toLowerCase() !== REPLY_HANDOFF_MAILBOX)
  );
  if (!sharedAccount && !eligible.length) {
    console.warn(
      "[PollInfluencerReplies] 动态池内无可用 IMAP 账号（检查 op_contacts 是否含 smtp/imap/auth_code），退出。"
    );
    return;
  }

  const { batch, batchIndex, numBatches, totalAccounts } = selectImapPollBatch(
    eligible,
    { batchSize: IMAP_POLL_BATCH_SIZE }
  );
  const accounts = sharedAccount ? [sharedAccount] : batch;

  /**
   * 我方自有地址集合（op_contacts 全部邮箱）。
   * 用途：忽略「我们自己发出的邮件」——例如我们把邮件 CC/转发给自己时产生的副本。
   * 这类副本的 From 是我方地址、但主题符合 “Binfluencer x <名字>” 规范，
   * 会被主题归属误判成红人回信，进而触发一次不该发出的自动回复。
   */
  const ourAddresses = new Set(
    allAccounts
      .map((a) => String(getOpContactEmail(a) || "").trim().toLowerCase())
      .filter(Boolean)
  );

  console.log(
    `[PollInfluencerReplies] 分批轮询：第 ${batchIndex + 1}/${numBatches} 批，` +
      `本批 ${accounts.length} 个账号（池内共 ${totalAccounts} 个，每批约 ${IMAP_POLL_BATCH_SIZE} 个）`
  );

  if (!accounts.length) {
    console.warn("[PollInfluencerReplies] 本批无账号可轮询，退出。");
    return;
  }

  // 拉取最近 24 小时内的邮件；写入 event 时依赖 message_id 唯一键去重，只写入未处理过的新邮件
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);

  for (const account of accounts) {
    const accountEmail = getOpContactEmail(account) || "(unknown)";
    console.log("[PollInfluencerReplies] 开始轮询账号：", accountEmail);

    let messages = [];
    try {
      messages = await listRecentMessages({ account, since, connectedClient, minUid, onScannedUid });
    } catch (err) {
      if (connectedClient) throw err;
      console.error(
        "[PollInfluencerReplies] 账号轮询失败，跳过继续下一个：",
        accountEmail,
        err?.message || err
      );
      continue;
    }
    if (!messages || messages.length === 0) {
      console.log(
        "[PollInfluencerReplies] 本次轮询未发现新邮件（或均被过滤），账号：",
        accountEmail
      );
      continue;
    }

    console.log(
      "[PollInfluencerReplies] 本次轮询拉取到邮件数量：",
      messages.length,
      "（写入 event 时按 message_id 去重，仅新邮件会插入）示例：",
      messages.slice(0, 3).map((m) => ({
        uid: m.uid,
        messageId: m.messageId,
        from: m.from,
        to: m.to,
        subject: m.subject,
        date: m.date,
      }))
    );

    for (const msg of messages) {
      if (!msg.messageId) {
        continue;
      }

      // 跳过我们自己发出的邮件（CC/转发副本），避免被误判为红人回信
      const fromNormalized = String(msg.from || "").trim().toLowerCase();
      if (fromNormalized && ourAddresses.has(fromNormalized)) {
        console.log(
          "[PollInfluencerReplies] 跳过我方自己发出的邮件：",
          fromNormalized,
          "|",
          msg.subject || ""
        );
        continue;
      }

      const referralRoute = await pollRoute(msg, accountEmail);
      if (referralRoute) msg.to = REPLY_HANDOFF_MAILBOX;
      const advertiserReply = referralRoute === "reply" || referralRoute === "alias";
      const sharedInbox = String(msg.to || "").trim().toLowerCase() === REPLY_HANDOFF_MAILBOX;
      const parentId = cleanMessageId(msg.inReplyTo);
      const [brandParent] = sharedInbox && parentId
        ? await queryTikTok(
          `SELECT 1 FROM tiktok_influencer_conversation_messages
            WHERE message_id IN (?, ?) AND to_email = ?
              AND source_type = 'brand_inquiry_clarification' LIMIT 1`,
          [parentId, `<${parentId}>`, fromNormalized]
        )
        : [];
      let influencerId = brandParent || advertiserReply ? null : await resolveInfluencerIdByEmail(msg.from);
      if (!influencerId && !brandParent && !advertiserReply) {
        const deep = await resolveInfluencerIdForInboundEmail({
          fromEmail: msg.from,
          inReplyTo: msg.inReplyTo,
          subject: msg.subject,
        });
        influencerId = deep?.influencerId || null;
      }
      const cleanedBody = extractLatestReply(msg.bodyText || "");

      // 归属失败：退信直接跳过；真实邮件进“待确认队列”，不进入 LLM 处理
      const bounce = isBounceEmail(msg.from, msg.subject);
      const checkBrandInquiry = sharedInbox && !influencerId && !bounce && (!parentId || advertiserReply);
      const eventStatus = influencerId || checkBrandInquiry ? "pending" : "skipped";
      const eventError = influencerId || checkBrandInquiry
        ? null
        : bounce
          ? "bounce_email"
          : "unattributed_email";

      // 事件表使用 message_id 做唯一键，避免重复插入
      try {
        await queryTikTok(
          `
          INSERT IGNORE INTO tiktok_influencer_email_events (
            influencer_id,
            message_id,
            conversation_id,
            from_email,
            to_email,
            subject,
            body_text,
            raw_headers,
            in_reply_to,
            received_at,
            candidate_campaign_ids,
            status,
            error_message
          ) VALUES (
            ?,
            ?,
            NULL,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            ?,
            NULL,
            ?,
            ?
          )
        `,
          [
            influencerId,
            msg.messageId,
            msg.from || "",
            msg.to || "",
            msg.subject || "",
            cleanedBody,
            msg.rawHeaders || null,
            msg.inReplyTo || null,
            msg.date || null,
            eventStatus,
            eventError,
          ]
        );

        const idRows = await queryTikTok(
          "SELECT id FROM tiktok_influencer_email_events WHERE message_id = ? LIMIT 1",
          [msg.messageId]
        );
        const eventId = idRows && idRows[0] ? idRows[0].id : null;

        if (eventId && !influencerId && !bounce && !advertiserReply) {
          await enqueueUnattributedEmail({
            eventId,
            fromEmail: msg.from,
            toEmail: msg.to,
            subject: msg.subject,
            inReplyTo: msg.inReplyTo,
            bodyExcerpt: cleanedBody,
            reason: brandParent ? "brand_inquiry_reply" : "unresolved_at_poll",
          });
        }

        if (eventId && Array.isArray(msg.attachments) && msg.attachments.length) {
          for (const a of msg.attachments) {
            try {
              await queryTikTok(
                `
                INSERT IGNORE INTO tiktok_influencer_email_event_attachments (
                  event_id, message_id, part, content_id,
                  filename, content_type, size_bytes, content
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              `,
                [
                  eventId,
                  msg.messageId,
                  a.part || null,
                  a.contentId || null,
                  a.filename || null,
                  a.contentType || null,
                  typeof a.sizeBytes === "number" ? a.sizeBytes : null,
                  a.content,
                ]
              );
            } catch (err) {
              console.error(
                "[PollInfluencerReplies] 写入附件 tiktok_influencer_email_event_attachments 失败：",
                err
              );
            }
          }
        }

        // 记录红人来信到对话记忆表（仅保存清洗后的最新回复内容）
        try {
          const inboundAttachments = eventId
            ? await listInboundAttachmentsByEmailEventId(eventId)
            : [];
          const traceId = buildTraceIdFromInboundMessageId(msg.messageId);
          await logConversationMessage({
            influencerId,
            campaignId: null,
            direction: "influencer",
            channel: "email",
            fromEmail: msg.from || null,
            toEmail: msg.to || null,
            subject: msg.subject || null,
            bodyText: cleanedBody,
            messageId: msg.messageId || null,
            sourceType: "influencer_email_event",
            sourceEventTable: "tiktok_influencer_email_events",
            sourceEventId: eventId,
            sentAt: msg.date || null,
            eventType: "email_inbound",
            eventTime: msg.date || new Date(),
            actorType: "system",
            traceId,
            payload: {
              kind: "email_inbound",
              imap: {
                uid: msg.uid || null,
                receivedAt: msg.date || null,
              },
              email: {
                from: msg.from || null,
                to: msg.to || null,
                subject: msg.subject || null,
                messageId: msg.messageId || null,
                inReplyTo: msg.inReplyTo || null,
              },
              attachmentsCount: Array.isArray(msg.attachments)
                ? msg.attachments.length
                : inboundAttachments.length,
              attachments:
                inboundAttachments.length > 0
                  ? {
                      source: "inbound_email_event_attachments",
                      items: inboundAttachments.map((a) => ({
                        inboundAttachmentId: a.inboundAttachmentId,
                        filename: a.filename,
                        contentType: a.contentType,
                        sizeBytes: a.sizeBytes,
                      })),
                    }
                  : undefined,
            },
          });
        } catch (err) {
          console.error(
            "[PollInfluencerReplies] 写入 tiktok_influencer_conversation_messages 失败：",
            err
          );
        }

        console.log("[PollInfluencerReplies] 已写入事件 tiktok_influencer_email_events：", {
          messageId: msg.messageId,
          from: msg.from,
          to: msg.to,
          subject: msg.subject,
          attachments: Array.isArray(msg.attachments) ? msg.attachments.length : 0,
        });
      } catch (err) {
        if (connectedClient) throw err;
        console.error(
          "[PollInfluencerReplies] 写入 tiktok_influencer_email_events 失败：",
          err
        );
      }
    }
  }
}

async function watchSharedInbox() {
  let nextUid = null;
  let mailboxVersion;
  while (true) {
    let client;
    let retryDelay = 2_000;
    try {
      const accounts = await getAllOpContacts();
      const account = accounts.find((row) => getOpContactEmail(row)?.toLowerCase() === REPLY_HANDOFF_MAILBOX);
      client = account && createInboundMailClient(account);
      if (!client) throw new Error("共享邮箱缺少 IMAP 配置");
      let changed = false;
      let wake;
      const notify = () => {
        changed = true;
        wake?.();
      };
      client.on("exists", notify);
      client.on("close", notify);
      await client.connect();
      await client.mailboxOpen("INBOX");
      const supportsIdle = client.capabilities.has("IDLE");
      const initialUid = client.mailbox.uidNext;
      if (mailboxVersion !== client.mailbox.uidValidity) {
        mailboxVersion = client.mailbox.uidValidity;
        nextUid = null;
      }
      while (client.usable) {
        if (client.mailbox.uidValidity !== mailboxVersion) break;
        changed = false;
        let scannedUid = 0;
        await pollOnce(accounts, account, client, nextUid, (uid) => { scannedUid = uid; });
        nextUid = Math.max(nextUid || initialUid || 1, scannedUid + 1);
        if (!supportsIdle) {
          // Some servers only expose new messages after a fresh SELECT.
          retryDelay = 5_000;
          break;
        }
        if (!changed && client.usable) {
          await new Promise((resolve) => {
            const timer = setTimeout(() => wake(), 60_000);
            wake = () => {
              clearTimeout(timer);
              wake = null;
              resolve();
            };
          });
        }
      }
    } catch (err) {
      console.error("[PollInfluencerReplies] 共享邮箱连接中断:", err?.message || err);
    } finally {
      client?.close();
    }
    await delay(retryDelay);
  }
}

(WATCH_SHARED ? watchSharedInbox() : getAllOpContacts().then((accounts) => pollOnce(accounts)))
  .then(() => {
    console.log("[PollInfluencerReplies] 本次轮询完成。");
    process.exit(0);
  })
  .catch((err) => {
    console.error("[PollInfluencerReplies] 轮询过程中出错:", err);
    process.exit(1);
  });
