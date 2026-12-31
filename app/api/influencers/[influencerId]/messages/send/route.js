import { NextResponse } from "next/server";
import { getInfluencerById } from "../../../../../../lib/db/influencer-dao.js";
import { getLatestInboundMessageId } from "../../../../../../lib/db/influencer-conversations-dao.js";
import { queryTikTok } from "../../../../../../lib/db/mysql-tiktok.js";
import { resolveInfluencerThreadMailContext } from "../../../../../../lib/email/influencer-thread-mail.js";
import { sendMail } from "../../../../../../lib/email/enterprise-mail-client.js";
import { logConversationMessage } from "../../../../../../lib/db/influencer-conversation-dao.js";
import { markDraftOutboundSent } from "../../../../../../lib/db/influencer-draft-dao.js";
import { isBusinessMailboxProfileReady } from "../../../../../../lib/influencer/business-profile.js";
import { seedKnownPlatformProfiles } from "../../../../../../lib/influencer/business-profile-platform-identity.js";
import {
  attachOutboundAttachmentsToConversationMessage,
  insertOutboundAttachment,
} from "../../../../../../lib/db/influencer-outbound-attachments-dao.js";
import { readSessionImportFile } from "../../../../../../lib/influencer/session-import-storage.js";
import {
  buildTraceIdFromInboundMessageId,
  buildTraceIdFromSourceKey,
} from "../../../../../../lib/utils/timeline-ids.js";
import { requireInboxAdmin } from "../../../../../../lib/auth/influencer-inbox-auth-http.js";

function nonEmpty(v) {
  const s = v == null ? "" : String(v).trim();
  return s ? s : null;
}

export async function POST(req, { params }) {
  try {
    const gate = await requireInboxAdmin(req);
    if (!gate.ok) return gate.response;

    const influencerId = params?.influencerId;
    if (!influencerId) {
      return NextResponse.json(
        { success: false, error: "缺少 influencerId" },
        { status: 400 }
      );
    }

    const influencer = await getInfluencerById(influencerId);
    if (!influencer) {
      return NextResponse.json(
        { success: false, error: "找不到 influencer" },
        { status: 404 }
      );
    }

    const form = await req.formData();
    const text = nonEmpty(form.get("text"));
    const campaignId = nonEmpty(form.get("campaignId"));
    const draftEventId = nonEmpty(form.get("draftEventId"));
    const contentOrigin = nonEmpty(form.get("contentOrigin")) || null; // human_written / human_edited_agent
    const sendMode = nonEmpty(form.get("sendMode")) || null; // human_manual_send / human_approved

    if (!text) {
      return NextResponse.json(
        { success: false, error: "缺少 text" },
        { status: 400 }
      );
    }

    let referralPdf;
    if (draftEventId) {
      const [draft] = await queryTikTok(
        `SELECT source_event_id, JSON_UNQUOTE(JSON_EXTRACT(payload, '$.referralPdf')) AS pdf,
                JSON_UNQUOTE(JSON_EXTRACT(payload, '$.businessProfileMailStep')) AS step,
                JSON_UNQUOTE(JSON_EXTRACT(payload, '$.status')) AS status
           FROM tiktok_influencer_conversation_messages
          WHERE id = ? AND influencer_id = ? AND event_type = 'draft_outbound'`,
        [draftEventId, influencerId]
      );
      if (draft?.pdf && draft.pdf !== "null") {
        const [row] = await queryTikTok(
          "SELECT number,pdf,event_id FROM bin_referral_agreement WHERE creator_id=? AND email=? AND event_id=? AND status='draft'",
          [influencerId,influencer.influencerEmail,draft.source_event_id]);
        if (!row || draft.pdf !== row.number + ".pdf" || draft.status !== "drafted") {
          return NextResponse.json({success:false,error:"推荐协议或收件人已变更，请核对"}, {status:409});
        }
        referralPdf = row;
      }
      if (draft?.step === "mailbox_invite") {
        const [sent] = await queryTikTok(
          `SELECT id FROM tiktok_influencer_conversation_messages
            WHERE influencer_id = ? AND direction = 'bin' AND channel = 'email'
              AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.businessProfileMailStep')) = 'mailbox_invite'
              AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.status')) IN ('succeeded', 'approved_sent')
            LIMIT 1`,
          [influencerId]
        );
        const profile = seedKnownPlatformProfiles(influencer.businessProfileMarkdown, [influencer]);
        if (draft.status !== "drafted" || sent || !isBusinessMailboxProfileReady(profile)) {
          return NextResponse.json(
            { success: false, error: "挂邮箱邀请已发送，或红人的合作账号和起步价尚未齐全。" },
            { status: 409 }
          );
        }
      }
    }

    const toEmail = influencer.influencerEmail;
    if (!toEmail) {
      return NextResponse.json(
        { success: false, error: "红人缺少 influencer_email" },
        { status: 400 }
      );
    }

    const latestInboundMid = await getLatestInboundMessageId(influencerId);
    const ctx = await resolveInfluencerThreadMailContext({
      influencerId,
      influencer,
      preferredInReplyToMessageId: latestInboundMid,
      campaignId,
    });

    const subject = ctx.subjectForSend;

    const headers = {
      "X-Maxin-Influencer-Id": influencerId || "",
      "X-Maxin-Campaign-Id": campaignId || "",
      "X-Maxin-Source": "HumanOperator",
    };
    if (ctx.inReplyTo) headers["In-Reply-To"] = ctx.inReplyTo;
    if (ctx.references) headers["References"] = ctx.references;
    // 冷号发出的邮件（含人工发送的首封）：回信引到品牌信箱并留档
    if (ctx.replyTo) headers["Reply-To"] = ctx.replyTo;
    if (ctx.cc) headers["Cc"] = ctx.cc;

    const files = form.getAll("attachments") || [];
    const clientMessageId = `human-${Date.now()}-${Math.random()
      .toString(16)
      .slice(2)}`;

    const dedupeKeys = [];
    const attachmentMetas = [];
    const nodemailerAttachments = [];
    if (referralPdf) {
      delete headers.Cc;
      nodemailerAttachments.push({filename:referralPdf.number+".pdf",contentType:"application/pdf",content:referralPdf.pdf});
    }

    for (let idx = 0; idx < files.length; idx++) {
      const f = files[idx];
      if (!f || typeof f.arrayBuffer !== "function") continue;
      const buf = Buffer.from(await f.arrayBuffer());
      const filename = nonEmpty(f.name) || `attachment-${idx + 1}`;
      const contentType = nonEmpty(f.type) || null;
      const sizeBytes = typeof f.size === "number" ? f.size : buf.length;
      const dedupeKey = `outatt:${clientMessageId}:${idx}`;

      const attachmentId = await insertOutboundAttachment({
        dedupeKey,
        filename,
        contentType,
        sizeBytes,
        content: buf,
      });

      dedupeKeys.push(dedupeKey);
      attachmentMetas.push({
        attachmentId: attachmentId || null,
        dedupeKey,
        filename,
        contentType,
        sizeBytes,
      });
      nodemailerAttachments.push({
        filename,
        contentType,
        content: buf,
      });
    }

    // 草稿审批：agent 草稿若携带附件引用（storageKey），发送时一并解析并附上
    if (draftEventId) {
      try {
        const draftRows = await queryTikTok(
          `
          SELECT payload
          FROM tiktok_influencer_conversation_messages
          WHERE id = ? AND event_type = 'draft_outbound'
          LIMIT 1
        `,
          [draftEventId]
        );
        const draftPayloadRaw = draftRows?.[0]?.payload;
        let draftPayload = null;
        if (typeof draftPayloadRaw === "string") {
          try {
            draftPayload = JSON.parse(draftPayloadRaw);
          } catch {
            draftPayload = null;
          }
        } else if (draftPayloadRaw && typeof draftPayloadRaw === "object") {
          draftPayload = draftPayloadRaw;
        }
        const draftAttachments = Array.isArray(draftPayload?.attachments?.items)
          ? draftPayload.attachments.items.filter((a) => a?.storageKey && a?.fileName)
          : [];
        for (let idx = 0; idx < draftAttachments.length; idx++) {
          const a = draftAttachments[idx];
          const buf = readSessionImportFile(a.storageKey);
          if (!buf?.length) {
            return NextResponse.json(
              {
                success: false,
                error: `草稿附件「${a.fileName}」不存在或读取失败，无法发送`,
              },
              { status: 400 }
            );
          }
          const filename = String(a.fileName || `attachment-${idx + 1}`);
          const contentType = String(a.contentType || "").trim() || "application/pdf";
          const sizeBytes =
            typeof a.sizeBytes === "number" && Number.isFinite(a.sizeBytes)
              ? a.sizeBytes
              : buf.length;
          const dedupeKey = `outatt:${clientMessageId}:draft:${idx}`;
          const attachmentId = await insertOutboundAttachment({
            dedupeKey,
            filename,
            contentType,
            sizeBytes,
            content: buf,
          });
          dedupeKeys.push(dedupeKey);
          attachmentMetas.push({
            attachmentId: attachmentId || null,
            dedupeKey,
            filename,
            contentType,
            sizeBytes,
          });
          nodemailerAttachments.push({
            filename,
            contentType,
            content: buf,
          });
        }
      } catch (err) {
        console.warn("[Influencer Send API] 读取草稿附件失败:", err?.message || err);
      }
    }

    const traceId = latestInboundMid
      ? buildTraceIdFromInboundMessageId(latestInboundMid)
      : ctx.parentMessageId
        ? buildTraceIdFromInboundMessageId(ctx.parentMessageId)
        : buildTraceIdFromSourceKey(`human_send:${clientMessageId}`);

    if (referralPdf) {
      const claim = await queryTikTok("UPDATE bin_referral_agreement SET status='sending' WHERE event_id=? AND status='draft'",[referralPdf.event_id]);
      if (!claim.affectedRows) return NextResponse.json({success:false,error:"推荐协议已处理"}, {status:409});
    }
    let result = null;
    let sendErr = null;
    try {
      result = await sendMail({
        fromAccount: ctx.fromAccount,
        to: toEmail,
        subject,
        text,
        headers,
        attachments: nodemailerAttachments,
      });
    } catch (err) {
      sendErr = err;
    }

    // 写入时间线（失败也写）
    await logConversationMessage({
      influencerId,
      campaignId,
      direction: "bin",
      channel: "email",
      fromEmail:
        ctx.fromAccount.email ||
        ctx.fromAccount.email_address ||
        ctx.fromAccount.username ||
        ctx.fromAccount.account ||
        null,
      toEmail: toEmail,
      subject,
      bodyText: text,
      messageId: result?.messageId || `client:${clientMessageId}`,
      sourceType: "human_outbound_email",
      sourceEventTable: null,
      sourceEventId: null,
      sentAt: new Date(),
      eventType: "email_outbound",
      eventTime: new Date(),
      actorType: "human",
      sendMode: sendMode || (draftEventId ? "human_approved" : "human_manual_send"),
      contentOrigin:
        contentOrigin || (draftEventId ? "human_edited_agent" : "human_written"),
      traceId,
      payload: {
        kind: "email_outbound",
        status: sendErr ? "failed" : "succeeded",
        error: sendErr ? { message: sendErr?.message || String(sendErr) } : null,
        email: {
          to: toEmail,
          subject,
          inReplyTo: latestInboundMid || ctx.parentMessageId || null,
          messageId: result?.messageId || null,
          clientMessageId,
        },
        attachments: {
          source: "outbound_attachments",
          items: attachmentMetas.map((a) => ({
            attachmentId: a.attachmentId,
            dedupeKey: a.dedupeKey,
            filename: a.filename,
            contentType: a.contentType,
            sizeBytes: a.sizeBytes,
          })),
        },
      },
    });

    // 绑定附件到 conversation_message_id（通过 message_id 回查最新插入行）
    if (dedupeKeys.length) {
      const lookupMid = result?.messageId || `client:${clientMessageId}`;
      const rows = await queryTikTok(
        `
        SELECT id
        FROM tiktok_influencer_conversation_messages
        WHERE influencer_id = ? AND message_id = ?
        ORDER BY id DESC
        LIMIT 1
      `,
        [influencerId, lookupMid]
      );
      const conversationMessageId = rows?.[0]?.id || null;
      if (conversationMessageId) {
        await attachOutboundAttachmentsToConversationMessage({
          conversationMessageId,
          dedupeKeys,
        });
      }
    }

    if (referralPdf) await queryTikTok("UPDATE bin_referral_agreement SET status=? WHERE event_id=?",
      [sendErr ? "uncertain" : "sent", referralPdf.event_id]);
    if (!sendErr && draftEventId) {
      await markDraftOutboundSent({
        draftEventId,
        sentMessageId: result?.messageId || `client:${clientMessageId}`,
        sentAt: new Date(),
      });
    }

    return NextResponse.json({
      success: !sendErr,
      messageId: result?.messageId || null,
      clientMessageId,
      error: sendErr ? sendErr?.message || String(sendErr) : null,
    });
  } catch (error) {
    console.error("[Influencer Send API] 失败:", error);
    return NextResponse.json(
      { success: false, error: error?.message || "发送失败" },
      { status: 500 }
    );
  }
}
