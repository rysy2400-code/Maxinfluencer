import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { AgentRouter } from "../../../lib/utils/agent-router.js";
import { getAuthenticatedAdvertiserUser } from "../../../lib/auth/advertiser-auth-http.js";
import { assertUserCanAccessSession } from "../../../lib/auth/session-access.js";

import { appendCampaignEmailRound, updateCampaignSession } from "../../../lib/db/campaign-session-dao.js";
import { findCampaignEmailRound } from "../../../lib/chat/session-messages.js";

export const dynamic = "force-dynamic";

export async function POST(req) {
  try {
    const auth = await getAuthenticatedAdvertiserUser(req);
    if (!auth) {
      return NextResponse.json({ error: "请先登录" }, { status: 401 });
    }

    const body = await req.json();
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const rawContext = body.context || {};
    // 会话 ID 单独传参，避免写进 DB 的 context JSON；发布成功后会话需据此标记 published
    const sessionId = body.sessionId || rawContext.sessionId || null;
    let sessionAccess;
    if (sessionId) {
      const access = await assertUserCanAccessSession(sessionId, auth);
      if (!access.ok) {
        return NextResponse.json(
          { error: access.status === 403 ? "无权访问该会话" : "会话不存在" },
          { status: access.status }
        );
      }
      sessionAccess = access.session;
    }
    const advertiserAuth = {
      advertiserId: auth.advertiserId,
      advertiserUserId: auth.advertiserUserId,
      isAdmin: auth.isAdmin,
      isActingAs: auth.isActingAs,
      companyName: auth.companyName,
    };
    const context = sessionId
      ? { ...rawContext, sessionId, advertiserAuth }
      : { ...rawContext, advertiserAuth };
    // A preview from a stale browser tab must never publish over later edits.
    if (sessionAccess && rawContext.previewToken && rawContext.previewToken !== sessionAccess.context?.previewToken) {
      return NextResponse.json({error:"投放信息已更新，请刷新后核对最新预览。"}, {status:409});
    }
    const stream = body.stream !== false; // 默认启用流式传输

    if (!messages.length) {
      return NextResponse.json(
        { error: "缺少消息内容" },
        {
          status: 400
        }
      );
    }

    if (body.readOnlyCampaignEmail === true) {
      return NextResponse.json({ error: "请刷新页面后重新发送，让 BIN 识别本轮意图。" }, { status: 409 });
    }

    const last = messages.at(-1);
    const turnId = typeof body.turnId === "string" && /^[a-f0-9-]{36}$/i.test(body.turnId)
      ? body.turnId : randomUUID();
    const saved = findCampaignEmailRound(sessionAccess?.messages, turnId);
    if (saved && saved.userMessage.content !== last?.content) {
      return NextResponse.json({ error: "此查询请求标识已经使用。" }, { status: 409 });
    }
    const finish = async (result) => {
      if (sessionId && result.context?.creationDraft && !result.context.published) {
        const { advertiserAuth: ignoredAuth, sessionId: ignoredId, ...draft } = result.context;
        const assistantMessage = {
          role:"assistant", name:"Bin", content:result.reply, createdAt:new Date().toISOString(),
        };
        const savedDraft = await updateCampaignSession(sessionId, {
          context:draft, messages:[...messages,assistantMessage],
        });
        if (!savedDraft.success) throw new Error("草稿未保存，请重试");
        return {...result,context:draft,userMessage:last,assistantMessage};
      }
      if (!sessionId || last?.role !== "user" || typeof last.content !== "string" ||
          result.thinking?.subAgentResult?.action !== "query_campaign_creator_email" ||
          !result.thinking.subAgentResult.success) return result;
      const round = await appendCampaignEmailRound(sessionId, turnId, last.content, result.reply);
      return { ...result, reply: round.assistantMessage.content, ...round };
    };
    const replay = saved ? { reply: saved.assistantMessage.content, ...saved } :
      process.env.BIN_EMAIL_ORDERS_ENABLED === "1" && sessionId ?
      await (await import("../../../lib/referrals/orders.js")).orderChat(sessionId, auth.advertiserUserId, turnId, last) : null;

    // 如果启用流式传输，使用 SSE
    if (stream) {
      const encoder = new TextEncoder();
      const readableStream = new ReadableStream({
        async start(controller) {
          let isClosed = false;
          
          const send = (data) => {
            // 检查流是否已关闭
            if (isClosed) {
              return; // 静默忽略，不抛出错误
            }
            
            try {
              const chunk = encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
              controller.enqueue(chunk);
            } catch (error) {
              // 如果流已关闭，标记并忽略错误
              if (error.code === 'ERR_INVALID_STATE' || error.message?.includes('closed')) {
                isClosed = true;
                console.warn('[Chat API] SSE 流已关闭，停止发送更新');
              } else {
                // 其他错误仍然记录
                console.error('[Chat API] 发送 SSE 数据失败:', error);
              }
            }
          };

          try {
            // 使用 Agent Router 处理消息，传入回调函数实时发送更新
            const router = new AgentRouter();
            const result = replay || await finish(await router.process(messages, context, (payload) => {
              // 截图单独事件发送，避免大 base64 混在 thinking 里导致前端解析失败
              if (payload && payload.type === "screenshot") {
                send({ type: "screenshot", data: payload.data });
                return;
              }
              send({ type: "thinking", data: payload });
            }));

            // 发送最终结果
            send({
              type: "complete",
              data: result,
            });

            isClosed = true;
            controller.close();
          } catch (error) {
            if (!isClosed) {
              try {
                send({
                  type: "error",
                  data: {
                    error: error.message,
                  },
                });
              } catch (sendError) {
                console.error('[Chat API] 发送错误消息失败:', sendError);
              }
            }
            isClosed = true;
            try {
              controller.close();
            } catch (closeError) {
              // 流可能已经关闭，忽略错误
            }
          }
        },
      });

      return new Response(readableStream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
        },
      });
    } else {
      // 非流式传输（兼容旧版本）
      const router = new AgentRouter();
      const result = replay || await finish(await router.process(messages, context));

      return NextResponse.json(result);
    }
  } catch (err) {
    console.error("Chat API error", err);
    return NextResponse.json(
      { error: "服务器内部错误", details: err.message },
      {
        status: 500
      }
    );
  }
}