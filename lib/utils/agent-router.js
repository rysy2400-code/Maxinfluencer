import { CampaignCreationAgent } from "../agents/campaign-creation-agent.js";
import { CampaignExecutionAgent } from "../agents/campaign-execution-agent.js";
import { executeCampaignExecutionTool } from "../tools/campaign-execution/campaign-execution-tools.js";
import { promoteSessionToPublished } from "../db/campaign-session-dao.js";
import { getCampaignBySessionId } from "../db/campaign-dao.js";
import { runExecutionHeartbeatTick } from "../heartbeat/execution-heartbeat.js";

import { CAMPAIGN_CREATOR_EMAIL_TOOL } from "../tools/campaign-execution/query-campaign-creator-email.js";

const CAMPAIGN_EXECUTION_TOOLS = new Set([
  CAMPAIGN_CREATOR_EMAIL_TOOL,
  "set_report_schedule",
  "set_execution_pacing",
  "set_campaign_status",
  "modify_campaign",
  "ask_influencer_special_request",
  "get_influencer_special_request_feedback",
  "finalize_contract_terms",
  "get_campaign_execution_status",
  "approve_quote",
  "reject_quote",
  "confirm_ship",
  "approve_draft",
  "reject_draft",
  "update_published",
  "import_influencer_list",
]);

export class AgentRouter {
  constructor() {
    this.creationAgent = new CampaignCreationAgent();
    this.campaignExecutionAgent = new CampaignExecutionAgent();
  }

  async persistPublishedSession(context, publishResult, newContext) {
    try {
      const sessionId = context.sessionId || newContext?.sessionId;
      if (!publishResult?.published || !sessionId) {
        if (publishResult?.published && !sessionId) {
          console.warn(
            "[AgentRouter] 发布成功但请求未带 sessionId，无法将会话从草稿移到「已发布」；请检查前端 /api/chat 是否传递 sessionId",
          );
        }
        return;
      }
      const upd = await promoteSessionToPublished(sessionId, {
        context: newContext,
        title: publishResult.sessionTitle || undefined,
        campaignId: publishResult.campaignId || newContext.campaignId,
      });
      if (!upd.success) {
        console.warn("[AgentRouter] 会话标记 published 失败:", upd.message);
      }
      try {
        await runExecutionHeartbeatTick(new Date());
      } catch (hbErr) {
        console.warn(
          "[AgentRouter] 发布后触发 execution heartbeat 失败:",
          hbErr?.message || hbErr,
        );
      }
    } catch (e) {
      console.warn("[AgentRouter] 更新会话状态异常:", e?.message || e);
    }
  }

  /**
   * 处理用户消息，协调主 Agent 和子 Agent
   * @param {Array} messages - 消息历史
   * @param {Object} context - 上下文（产品信息、内容脚本等）
   * @param {Function} onThinkingUpdate - 思考过程更新回调函数（可选，用于流式传输）
   * @returns {Promise<Object>} - { reply: string, context: Object, thinking?: Object }
   */
  async process(messages, context = {}, onThinkingUpdate = null) {
    try {
      // 初始化思考过程
      const thinking = {
        steps: [],
        currentState: context.workflowState || "idle",
        nextState: null,
        toolCall: null,
        subAgentResult: null,
        influencerAnalyses: [], // 实时累积的红人分析卡片（每分析完一个就追加）
      };

      // 发送思考过程更新的辅助函数（截图单独以 type:'screenshot' 发送，避免大 payload 导致前端收不到）
      const sendThinkingUpdate = (update) => {
        if (!onThinkingUpdate) return;
        try {
          if (update && update.type === "screenshot") {
            onThinkingUpdate(update);
            return;
          }
          // 确保 browserSteps、screenshots、influencerAnalyses 始终被包含
          const fullUpdate = {
            ...thinking,
            ...update,
            browserSteps:
              update.browserSteps !== undefined
                ? update.browserSteps
                : thinking.browserSteps || [],
            screenshots:
              update.screenshots !== undefined
                ? update.screenshots
                : thinking.screenshots || [],
            influencerAnalyses:
              update.influencerAnalyses !== undefined
                ? update.influencerAnalyses
                : thinking.influencerAnalyses || [],
          };
          onThinkingUpdate(fullUpdate);
        } catch (error) {
          if (
            error.code === "ERR_INVALID_STATE" ||
            error.message?.includes("closed")
          ) {
            console.warn("[AgentRouter] SSE 流已关闭，停止发送更新");
          } else {
            console.error("[AgentRouter] 发送思考更新失败:", error);
          }
        }
      };

      const isExecutionMode = !!(
        context.campaignId &&
        (context.published === true || context.workflowState === "published")
      );
      if (!isExecutionMode) {
        const progress = (action) => {
          thinking.steps.push({
            agent: "CampaignCreationAgent",
            action,
            timestamp: new Date().toISOString(),
          });
          if (action !== "整理投放需求")
            thinking.toolCall = { toolName: action };
          sendThinkingUpdate({ steps: thinking.steps.slice() });
        };
        progress("整理投放需求");
        const result = await this.creationAgent.process(
          messages,
          context,
          progress,
        );
        thinking.nextState = result.context.workflowState;
        if (result.context.published) {
          await this.persistPublishedSession(
            context,
            { ...result, ...result.context },
            result.context,
          );
        }
        return { ...result, thinking };
      }

      // 感知提速：LLM 意图识别可能耗时数秒到数十秒，先推一条 thinking，
      // 避免用户对着空白气泡等待；调度器流式返回时会持续更新该步骤。
      const receivingStep = {
        agent: "AgentRouter",
        action: "意图识别",
        result: "正在分析你的请求…",
        timestamp: new Date().toISOString(),
      };
      thinking.steps.push(receivingStep);
      sendThinkingUpdate({ steps: [...thinking.steps] });

      const binResult = await this.campaignExecutionAgent.processWithTools(
        messages,
        context,
        {
          onSchedulerProgress: (text) => {
            const last = thinking.steps[thinking.steps.length - 1];
            // 仅更新「意图识别」进度步，避免覆盖后续步骤
            if (last && last.action === "意图识别") {
              thinking.steps[thinking.steps.length - 1] = {
                ...last,
                result: text,
                timestamp: new Date().toISOString(),
              };
              sendThinkingUpdate({ steps: [...thinking.steps] });
            }
          },
        },
      );
      const intentStep = {
        agent: "CampaignExecutionAgent",
        action: "意图识别",
        result: binResult.toolCall
          ? {
              needTool: true,
              toolName: binResult.toolCall.toolName,
              params: binResult.toolCall.params,
            }
          : {
              needTool: false,
              reason: "直接回复用户，无需调用工具",
            },
        timestamp: new Date().toISOString(),
      };
      thinking.steps.push(intentStep);
      sendThinkingUpdate({ steps: [...thinking.steps] });

      // 2. 如果需要调用工具，执行子 Agent 或 Campaign Execution 工具
      if (binResult.toolCall) {
        const { toolName, params } = binResult.toolCall;

        // 2a. Campaign 执行阶段工具（汇报、节奏、修改、红人特殊请求等）
        if (CAMPAIGN_EXECUTION_TOOLS.has(toolName)) {
          thinking.toolCall = { toolName, params };
          const routeStep = {
            agent: "AgentRouter",
            action: "路由决策",
            result: `准备执行 ${toolName}`,
            timestamp: new Date().toISOString(),
          };
          thinking.steps.push(routeStep);
          sendThinkingUpdate({
            steps: [...thinking.steps],
            toolCall: thinking.toolCall,
          });

          let execCampaignId =
            typeof context.campaignId === "string"
              ? context.campaignId.trim()
              : "";
          const execSessionId =
            typeof context.sessionId === "string"
              ? context.sessionId.trim()
              : "";
          if (execSessionId) {
            try {
              const bySession = await getCampaignBySessionId(execSessionId);
              if (bySession?.id) execCampaignId = bySession.id;
            } catch (e) {
              console.warn(
                "[AgentRouter] 按 session 解析 campaignId 失败:",
                e?.message || e,
              );
            }
          }

          const execContext = {
            campaignId: execCampaignId || params.campaignId,
            sessionId: execSessionId || context.sessionId || null,
            advertiserAuth: context.advertiserAuth || null,
            influencerAgentClient: context.influencerAgentClient || null,
            /** 供 ask_influencer_special_request 等工具补全 requestDetail */
            lastUserMessage: messages[messages.length - 1]?.content || "",
            campaignSnapshotHint: binResult.campaignSnapshotHint || null,
            lastSpecialRequestId: context.lastSpecialRequestId || null,
          };
          if (toolName === CAMPAIGN_CREATOR_EMAIL_TOOL) {
            // Scope comes from the active campaign, never scheduler parameters.
            execContext.campaignId = execCampaignId;
            if (!execSessionId) {
              return {
                reply: "请在对应的 Campaign 对话中 @ 红人查询邮件。",
                context,
                thinking,
              };
            }
          }
          const toolResult = await executeCampaignExecutionTool(
            toolName,
            params,
            execContext,
          );
          const reply = await this.campaignExecutionAgent.replyFromToolResult(
            toolName,
            toolResult,
            messages,
            execContext,
          );
          thinking.subAgentResult = {
            agent: "CampaignExecutionAgent",
            action: toolName,
            success: toolResult.success,
            summary: toolResult.message,
          };
          sendThinkingUpdate({ subAgentResult: thinking.subAgentResult });
          return {
            reply,
            context: {
              ...context,
              ...(execCampaignId ? { campaignId: execCampaignId } : {}),
              ...(toolName === "ask_influencer_special_request" &&
              toolResult.success
                ? {
                    lastSpecialRequestId:
                      toolResult.data?.sent?.length === 1
                        ? toolResult.data.sent[0].specialRequestId
                        : null,
                  }
                : {}),
            },
            thinking,
          };
        }

        return { reply: "当前执行阶段不支持这个操作。", context, thinking };
      }
      return { reply: binResult.reply, context, thinking };
    } catch (error) {
      console.error("[AgentRouter] 处理失败:", error);
      throw error;
    }
  }
}
