import { mergeQuoteLimit } from "../../campaign/quote-limit.js";
/**
 * Campaign Execution Agent 工具定义
 *
 * 用于发布 campaign 后的执行阶段，支持：
 * 1. 定时汇报（配置汇报间隔、内容偏好、执行速度）
 * 2. 修改 campaign（整体或单个红人，并同步给红人经纪人 agent）
 * 3. 与红人沟通特殊情况（传给红人经纪人 agent，回收反馈并同步广告主）
 */

import {
  getCampaignById,
  updateCampaign,
  findCampaignsByNormalizedProductLink,
  getCampaignExecutionStatus as getStatusFromDao,
  getExecutionRow,
  updateExecutionStage,
} from "../../db/campaign-dao.js";
import {
  isSameProductLink,
  normalizeProductLink,
} from "../../campaign/product-link.js";
import {
  getCampaignSessionById,
  updateCampaignSession,
} from "../../db/campaign-session-dao.js";
import { getReportConfigByCampaignId, upsertReportConfig } from "../../db/campaign-report-config-dao.js";
import {
  enqueueAskInfluencerSpecialRequest,
  findSpecialRequestFeedback,
} from "../../execution/special-request-events.js";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  normalizeAttachmentContentType,
} from "../../influencer/attachment-file-types.js";
import { applyContractUpdate } from "../../contract/apply-contract-update.js";
import { runExecutionHeartbeatTick } from "../../heartbeat/execution-heartbeat.js";
import { resolveNeedSample } from "../../execution/need-sample.js";
import { enqueueAdvertiserExecutionFollowup } from "../../execution/enqueue-advertiser-followup.js";
import { executeApproveQuote } from "../../execution/approve-quote.js";
import {
  findLatestPendingSpecialRequestContext,
  loadLatestPendingSpecialRequestContexts,
} from "../../execution/contract-finalization-context.js";
import {
  mergePublishedVideos,
  buildLegacyPublishedFields,
} from "../../execution/published-videos.js";
import {
  applyInfluencerPricingChanges,
  changesIncludeInfluencerPricing,
  formatInfluencerPricingLabel,
  validateInfluencerPricing,
} from "../../campaign/influencer-pricing.js";
import {
  applyDeliverablesChange,
  changesIncludeDeliverables,
  formatDeliverablesLabel,
} from "../../campaign/deliverables.js";
import { normalizeModifyCampaignChanges } from "../../campaign/normalize-modify-campaign-changes.js";
import { executeInfluencerListImport } from "../../influencer/execute-influencer-list-import.js";
import {
  CAMPAIGN_STATUS_WORK_NOTES_LABEL,
  isActiveRunningStatus,
} from "../../campaign/campaign-status.js";

import { assertUserCanAccessCampaign } from "../../auth/campaign-access.js";
import { formatExecInfluencerMention, resolveTiktokUsernameForExecution } from "../../execution/exec-influencer-mention.js";
import { conversationSamples, generateSpecialRequestReply } from "../../execution/creator-communication-reply.js";
import { CAMPAIGN_CREATOR_EMAIL_TOOL, queryCampaignCreatorEmail } from "./query-campaign-creator-email.js";

// ==================== Tool Schemas（供 LLM 意图识别 / 函数调用） ====================

/**
 * 工具定义列表，格式兼容 OpenAI function calling / DeepSeek 工具格式
 */
export const CAMPAIGN_EXECUTION_TOOL_SCHEMAS = [
  {
    name: CAMPAIGN_CREATOR_EMAIL_TOOL,
    description: "按广告主的问题核对当前 Campaign 中某位红人的历史邮件原话。只读。适用于已发生的报价、交付、付款约定、发布时间、产品注册邮箱、注册与寄样状态、视频草稿、发布链接和投流码。需要明确的 @红人。",
    parameters: {
      type: "object",
      properties: { influencerId: { type: "string", description: "用户明确 @ 的红人账号" } },
      required: ["influencerId"],
    },
  },
  {
    name: "set_report_schedule",
    description: "设置广告主的定时汇报偏好。可配置汇报时间间隔（以小时为单位，如 24h、48h、168h）、汇报时间点（如每天 9:00）、汇报内容偏好（简要/详细、包含哪些指标）。用户说「每两天上午 9 点汇报一次」「每 6 小时汇报一次」「以后日报里多加一下待审核草稿数」等，都应该调用此工具。",
    parameters: {
      type: "object",
      properties: {
        campaignId: {
          type: "string",
          description: "Campaign ID",
        },
        intervalHours: {
          type: "number",
          description: "两次汇报之间的间隔（小时）。例如：24=每天一次，48=每2天一次，168=每周一次。支持 0.5–336 小时区间。",
        },
        reportTime: {
          type: "string",
          description: "汇报时间，格式 HH:mm（24 小时制），如 09:00",
        },
        contentPreference: {
          type: "string",
          enum: ["brief", "detailed", "summary_only"],
          description: "汇报内容偏好：brief=简要, detailed=详细, summary_only=仅汇总",
        },
        includeMetrics: {
          type: "array",
          items: { type: "string" },
          description:
            "希望包含的指标，如 ['pending_price_count', 'pending_sample_count', 'pending_draft_count', 'published_count']。当需要在原有基础上“多加一个指标”时，请先读取现有配置，再在数组中追加新指标整体写回。",
        },
      },
      required: ["campaignId"],
    },
  },
  {
    name: "set_execution_pacing",
    description: "设置 campaign 执行速度，控制每天联系多少位红人。如每天 5 位、10 位等。用户说「每天联系 20 位」「以后每天只联系 3 个」等，优先使用 influencersPerDay 填入用户给出的数字；只有在用户没有给出具体数字、只说「慢一点/快一点/正常」时，才使用 pacingMode。",
    parameters: {
      type: "object",
      properties: {
        campaignId: {
          type: "string",
          description: "Campaign ID",
        },
        influencersPerDay: {
          type: "number",
          description: "每天联系的红人数量",
        },
        pacingMode: {
          type: "string",
          enum: ["slow", "normal", "fast", "custom"],
          description: "预设节奏：slow=慢(3/天), normal=正常(5/天), fast=快(10/天), custom=自定义（用 influencersPerDay）",
        },
      },
      required: ["campaignId"],
    },
  },
  {
    name: "set_campaign_status",
    description:
      "调整 campaign 生命周期与寻源模式。pause=暂停；resume=恢复到暂停前模式（自主或名单）；complete=已完成；to_passive=切换为只按名单分析联系（不自动搜索）；to_auto=切回自主分析联系。用户说「改为只按名单联系」「不要自动找红人」→ to_passive；「改回自动找红人」→ to_auto。",
    parameters: {
      type: "object",
      properties: {
        campaignId: {
          type: "string",
          description: "Campaign ID",
        },
        action: {
          type: "string",
          enum: ["pause", "resume", "complete", "to_passive", "to_auto"],
          description:
            "pause=暂停；resume=恢复；complete=已完成；to_passive=名单模式；to_auto=自主模式",
        },
        status: {
          type: "string",
          enum: ["running", "running_passive", "paused", "completed"],
          description: "与 action 二选一：running/running_passive/paused/completed",
        },
      },
      required: ["campaignId"],
    },
  },
  {
    name: "modify_campaign",
    description:
      "修改已发布 campaign 的内容。可针对整体或单个红人修改。整体修改支持：品牌/产品（brandName/productName/productLink，其中 productLink 仅更新链接字段，不重新提取其他产品信息；若与其他 campaign 链接重复会被拒绝）、投放与预算（platform/region/publishTimeRange/budget/commission）、单位红人可接受最高报价（changes.quoteLimit，只设单人金额用 {maxFlatFeeUsd:金额}，只设 CPM 用 {ecpmUsd:单价}，可同时设置，取消用 {disabled:true}）、首封邀约报价策略（changes.influencerPricing，仅控制 Bin 如何开价）、交付结果 deliverables（红人需交付的内容，独立于内容脚本）、红人画像 screeningConditions（与 influencer_profile 对齐：followerRange 粉丝量、viewRange 播放量、accountType 帐号类型/内容方向）、内容要求 contentRequirements、关键词策略 keywordStrategy（供搜索关键词生成参考）。首封报价策略与交付结果变更仅影响尚未发出首封邀约的红人。修改后需同步给红人经纪人 agent。",
    parameters: {
      type: "object",
      properties: {
        campaignId: {
          type: "string",
          description: "Campaign ID",
        },
        scope: {
          type: "string",
          enum: ["whole", "single_influencer"],
          description:
            "修改范围：whole=整单（关键词策略 keywordStrategy、红人画像 screeningConditions、内容要求等均必须用 whole）；single_influencer=仅单个红人且必须带 influencerId。改关键词策略时只能填 whole。",
        },
        influencerId: {
          type: "string",
          description: "当 scope 为 single_influencer 时必填，红人 ID",
        },
        changes: {
          type: "object",
          description: "具体修改内容",
          properties: {
            screeningConditions: {
              type: "object",
              description:
                "红人画像字段，写入 tiktok_campaign.influencer_profile：followerRange（粉丝量要求）、viewRange（播放量要求）、accountType（帐号类型与内容方向，可为长文本）。可只改其中若干项。",
            },
            publishTimeRange: {
              type: "string",
              description: "发布时间范围，如 2024-04-01 至 2024-04-15",
            },
            contentRequirements: {
              type: "object",
              description: "内容要求",
            },
            brandName: {
              type: "string",
              description: "品牌名（写入 product_info.brandName）",
            },
            productName: {
              type: "string",
              description: "产品名（写入 product_info.productName）",
            },
            productLink: {
              type: "string",
              description:
                "产品链接（写入 product_info.productLink，须为完整 http(s) URL）。仅更新链接字段，不重新提取品牌/名称/图片等其他产品信息；若该链接已被其他 campaign 使用，将拒绝修改。",
            },
            budget: { type: "number", description: "总预算（美元）" },
            commission: { type: "number" },
            quoteLimit: {
              type: "object", description: "单位红人可接受最高报价，限制红人回价与算法预估价。只填金额时仅设置 maxFlatFeeUsd，不改变首封报价策略",
              properties: { ecpmUsd: { type: "number" }, maxFlatFeeUsd: { type: "number" }, disabled: { type: "boolean" } },
            },
            influencerPricing: {
              type: "object",
              description:
                "单位红人报价策略：mode=ask_creator_quote（不主动报价，询问红人提供合作价格，默认）或 commission_only（无固定费，可仅佣金或 0% 佣金纯产品置换）或 ecpm_with_cap（按 eCPM 报固定费）；ecpmUsd、maxFlatFeeUsd 仅 ecpm_with_cap 时生效",
              properties: {
                mode: {
                  type: "string",
                  enum: ["ask_creator_quote", "commission_only", "ecpm_with_cap"],
                },
                ecpmUsd: { type: "number" },
                maxFlatFeeUsd: { type: "number" },
              },
            },
            pricingMode: {
              type: "string",
              enum: ["ask_creator_quote", "commission_only", "ecpm_with_cap"],
              description: "influencerPricing.mode 简写",
            },
            pricingEcpmUsd: { type: "number", description: "首封主动出价的 eCPM 美元单价" },
            pricingMaxFlatFeeUsd: {
              type: "number",
              description: "仅首封主动出价的封顶金额（美元）。广告主能接受的最高报价使用 quoteLimit.maxFlatFeeUsd",
            },
            deliverables: {
              type: "string",
              description:
                "交付结果（Deliverables）：红人需交付的内容。须为纯文本字符串；多平台时用换行分段，例如「YouTube：1条专属视频；Bio 保留14天\\nInstagram：1条 Reel；Ad code 60天」。禁止传 JSON 对象。",
            },
            platform: {
              type: "string",
              description:
                "投放平台（须为规范全称）。单平台填 \"TikTok\" / \"Instagram\" / \"YouTube\" / \"X\"；多平台用 JSON 数组 [\"YouTube\",\"TikTok\",\"X\"]。勿将 ytb、tk、ins、x 或「ytb和tk」等缩写/组合写进单个字符串（落库时会规范化，但请优先输出全称数组）。",
            },
            region: {
              type: "string",
              description:
                "已废弃：禁止使用。修改投放地区时必须用 countries 输出官方 ISO 数组，不要填 region。",
            },
            countries: {
              type: "array",
              items: { type: "string" },
              description:
                "投放国家 ISO 3166-1 alpha-2 代码数组，例如 [\"FR\",\"DE\",\"KR\"]。语义分组（欧洲/英语区/拉美等）必须展开成具体 ISO 列表；只接受官方 ISO，UK/USA/EU/GLOBAL 等会被拒绝。",
            },
            notes: {
              type: "string",
              description: "其他修改说明",
            },
            keywordStrategy: {
              type: "string",
              description:
                "红人搜索关键词策略（简短文本）。用户说明优先搜哪些词、避开哪些方向时使用；供执行心跳生成关键词参考。可为「暂无」表示清空策略。",
            },
          },
        },
      },
      required: ["campaignId", "scope", "changes"],
    },
  },
  {
    name: "ask_influencer_special_request",
    description: "向某位或多位红人发起特殊沟通请求（如询问是否可延后发布时间、同步物流单号与内容建议）。将请求传给红人经纪人 agent，经纪人基于与红人的上下文与红人沟通，回收反馈后同步给广告主；多位红人时用 requests 数组逐位发起。",
    parameters: {
      type: "object",
      properties: {
        campaignId: {
          type: "string",
          description: "Campaign ID",
        },
        influencerId: {
          type: "string",
          description: "红人 ID（单一位红人时使用）",
        },
        requests: {
          type: "array",
          description: "一次向多位红人发起特殊请求时使用：每位红人一个对象 { influencerId, requestType, requestDetail, deadline, attachments }",
          items: {
            type: "object",
            properties: {
              influencerId: { type: "string", description: "红人 ID（username / @handle）" },
              requestType: {
                type: "string",
                enum: ["delay_publish", "change_content", "adjust_price", "other"],
                description: "请求类型：delay_publish=延后发布, change_content=修改内容, adjust_price=调整报价, other=其他（未明确表达语义时用 other）",
              },
              requestDetail: { type: "string", description: "该红人对应的请求详情，只包含该红人自己的内容，不要混入其他红人" },
              deadline: { type: "string", description: "期望得到红人回复的截止时间，ISO 8601 格式" },
              attachments: {
                type: "array",
                description: "随信发给该红人的资料附件（PDF / Word / PPT / 图片 / 视频，单封最多 5 个，单文件≤25MB 且单封合计≤25MB；每项 { fileName, storageKey, contentType, sizeBytes }，取自附件上下文，禁止编造 storageKey；超限的大文件改为在 requestDetail 里给公开链接）",
                items: {
                  type: "object",
                  properties: {
                    fileName: { type: "string", description: "附件文件名，如 brand-brief.pdf" },
                    storageKey: { type: "string", description: "附件存储 key（来自上传响应或附件上下文）" },
                    contentType: { type: "string", description: "MIME 类型，PDF 为 application/pdf" },
                    sizeBytes: { type: "number", description: "附件字节数（可省略）" },
                  },
                },
              },
            },
            required: ["influencerId", "requestType", "requestDetail"],
          },
        },
        requestType: {
          type: "string",
          enum: ["delay_publish", "change_content", "adjust_price", "other"],
          description: "请求类型（单一位红人时使用）：delay_publish=延后发布, change_content=修改内容, adjust_price=调整报价, other=其他",
        },
        requestDetail: {
          type: "string",
          description: "请求详情（单一位红人时使用），如「是否可将发布时间延后 2 天至 4 月 5 日」",
        },
        deadline: {
          type: "string",
          description: "期望得到红人回复的截止时间，ISO 8601 格式",
        },
        attachments: {
          type: "array",
          description: "随信发给该红人的资料附件（PDF / Word / PPT / 图片 / 视频，单封最多 5 个，单文件≤25MB 且单封合计≤25MB；每项 { fileName, storageKey, contentType, sizeBytes }，取自附件上下文，禁止编造 storageKey；超限的大文件改为在 requestDetail 里给公开链接）",
          items: {
            type: "object",
            properties: {
              fileName: { type: "string", description: "附件文件名，如 brand-brief.pdf" },
              storageKey: { type: "string", description: "附件存储 key（来自上传响应或附件上下文）" },
              contentType: { type: "string", description: "MIME 类型，PDF 为 application/pdf" },
              sizeBytes: { type: "number", description: "附件字节数（可省略）" },
            },
          },
        },
      },
      required: ["campaignId", "influencerId", "requestType", "requestDetail"],
    },
  },
  {
    name: "get_influencer_special_request_feedback",
    description: "获取之前发起的红人特殊请求的反馈。当红人经纪人 agent 收到红人回复后，可通过此工具查询并同步给广告主。",
    parameters: {
      type: "object",
      properties: {
        requestId: {
          type: "string",
          description: "请求 ID，有明确 ID 时传入，否则使用最近一条单人发送请求",
        },
      },
    },
  },
  {
    name: "finalize_contract_terms",
    description:
      "当广告主就红人提出的合同条款诉求给出最终结论、且双方已达成一致时调用：把协商结果写入合同（不冲突的新增条款写入 Additional Terms；与固定条款冲突的直接替换该条款文本），随后系统自动生成并发送带版本号的新版合同给红人。仅在双方文字已明确一致时调用，不要在仍有分歧时调用。",
    parameters: {
      type: "object",
      properties: {
        campaignId: { type: "string", description: "Campaign ID" },
        influencerId: { type: "string", description: "红人 ID（username / @handle）" },
        sourceSpecialRequestId: {
          type: "string",
          description: "对应的特殊请求 ID（如 SR-xxxx），用于幂等与审计",
        },
        additionalTerms: {
          type: "array",
          description:
            "与固定条款不冲突的新增条款，正式英文全文（每条一段，写入合同的 4. Additional Terms）",
          items: { type: "string" },
        },
        sectionOverrides: {
          type: "object",
          description:
            "与固定条款冲突、需要直接改写的条款：键取值 deliverables / fee / paymentMethod / paymentTiming / acceptance / general，值为该条款的完整替换英文文本（含编号，如 \"3.2 Payment Timing. ...\"）",
          additionalProperties: { type: "string" },
        },
        changeSummary: {
          type: "string",
          description: "一句话说明本次更新了什么，用于重发新合同的邮件正文（如：added the copyright clause）",
        },
      },
      required: [
        "campaignId",
        "influencerId",
        "sourceSpecialRequestId",
      ],
      anyOf: [
        { required: ["additionalTerms"] },
        { required: ["sectionOverrides"] },
      ],
    },
  },
  {
    name: "get_campaign_execution_status",
    description: "获取 campaign 当前执行状态，包括进度、各红人状态、最近事件等。用于生成汇报或回答广告主询问。",
    parameters: {
      type: "object",
      properties: {
        campaignId: {
          type: "string",
          description: "Campaign ID",
        },
      },
      required: ["campaignId"],
    },
  },
  {
    name: "approve_quote",
    description:
      "同意某位红人的报价，将其从「待审核价格」推进到「待寄送样品/待审核草稿」阶段。必须先确认 contentBriefMode：reference_script（严格参考脚本，scriptLink（https）与脚本附件至少提供一个）或 free_creative（红人基于产品卖点自由发挥）。scriptNotes 可选。批量同意多位红人时，须分别询问每位红人的模式与脚本来源/备注后再逐个调用。",
    parameters: {
      type: "object",
      properties: {
        campaignId: { type: "string", description: "Campaign ID" },
        influencerId: { type: "string", description: "红人 ID（用户名或 id）" },
        contentBriefMode: {
          type: "string",
          enum: ["reference_script", "free_creative"],
          description:
            "内容指引模式：reference_script=严格参考脚本（链接或附件）；free_creative=红人基于产品卖点自由发挥",
        },
        scriptLink: {
          type: "string",
          description:
            "reference_script 模式下的脚本链接，须以 https:// 开头；与 attachments 至少提供一个",
        },
        attachments: {
          type: "array",
          description:
            "reference_script 模式下随确认邮件发给红人的脚本 / 资料附件（取自附件上下文，禁止编造 storageKey；与 scriptLink 至少提供一个；单封最多 5 个，单文件≤25MB 且单封合计≤25MB）；每项 { fileName, storageKey, contentType, sizeBytes }",
          items: {
            type: "object",
            properties: {
              fileName: { type: "string", description: "附件文件名，如 script-brief.pdf" },
              storageKey: { type: "string", description: "附件存储 key（来自上传响应或附件上下文）" },
              contentType: { type: "string", description: "MIME 类型，可省略" },
              sizeBytes: { type: "number", description: "附件字节数（可省略）" },
            },
            required: ["fileName", "storageKey"],
          },
        },
        scriptNotes: {
          type: "string",
          description: "可选备注，两种模式均可填写",
        },
      },
      required: ["campaignId", "influencerId", "contentBriefMode"],
    },
  },
  {
    name: "reject_quote",
    description: "暂不通过某位红人的报价。用户说「暂不通过 alice」「拒绝 bob 的报价」等时调用。",
    parameters: {
      type: "object",
      properties: {
        campaignId: { type: "string", description: "Campaign ID" },
        influencerId: { type: "string", description: "红人 ID" },
        reason: { type: "string", description: "拒绝原因（可选）" },
      },
      required: ["campaignId", "influencerId"],
    },
  },
  {
    name: "confirm_ship",
    description: "确认已向某位红人寄送样品，将其从「待寄送样品」推进到「待审核草稿」阶段。用户说「已给 carol 寄样」「确认寄样给 dave_tech」等时调用。",
    parameters: {
      type: "object",
      properties: {
        campaignId: { type: "string", description: "Campaign ID" },
        influencerId: { type: "string", description: "红人 ID" },
        shippingAddress: {
          type: "object",
          description: "寄样地址（可选）",
          properties: {
            sku: { type: "string" },
            fullName: { type: "string" },
            country: { type: "string" },
            state: { type: "string" },
            city: { type: "string" },
            addressLine: { type: "string" },
            zipCode: { type: "string" },
            telephone: { type: "string" },
          },
        },
      },
      required: ["campaignId", "influencerId"],
    },
  },
  {
    name: "approve_draft",
    description: "通过某位红人的视频草稿，将其从「待审核草稿」推进到「已发布视频」阶段。用户说「通过 emma 的草稿」「emma_fit 的草稿可以」等时调用。",
    parameters: {
      type: "object",
      properties: {
        campaignId: { type: "string", description: "Campaign ID" },
        influencerId: { type: "string", description: "红人 ID" },
        draftLink: { type: "string", description: "草稿链接（可选）" },
      },
      required: ["campaignId", "influencerId"],
    },
  },
  {
    name: "reject_draft",
    description: "不通过某位红人的视频草稿，需提供修改建议。用户说「emma 的草稿不通过，需要加强产品特写」「frank 的草稿要改」等时调用。",
    parameters: {
      type: "object",
      properties: {
        campaignId: { type: "string", description: "Campaign ID" },
        influencerId: { type: "string", description: "红人 ID" },
        feedback: { type: "string", description: "修改建议（必填）" },
        draftLink: { type: "string", description: "草稿链接（可选）" },
      },
      required: ["campaignId", "influencerId", "feedback"],
    },
  },
  {
    name: "update_published",
    description:
      "更新某位已发布红人的视频数据（多平台链接、投流码、播放量、点赞、评论）。用户说「grace 的视频已发布，链接是 xxx」「她同时还发了 YouTube 和 TikTok」「更新 henry 的播放量 12 万」等时调用。红人回传多个平台时，把每个平台放进 videos 数组，不要只填一个 videoLink。",
    parameters: {
      type: "object",
      properties: {
        campaignId: { type: "string", description: "Campaign ID" },
        influencerId: { type: "string", description: "红人 ID" },
        videoLink: {
          type: "string",
          description: "单个视频发布链接（单平台时使用；多平台时用 videos）",
        },
        promoCode: { type: "string", description: "投流码（对应当前 videoLink 平台）" },
        videos: {
          type: "array",
          description: "多平台已发布视频（平台一条）",
          items: {
            type: "object",
            properties: {
              platform: {
                type: "string",
                description: "youtube | instagram | tiktok | x",
              },
              url: { type: "string", description: "该平台视频发布链接" },
              promoCode: { type: "string", description: "该平台投流码（如有）" },
            },
            required: ["url"],
          },
        },
        views: { type: "string", description: "播放量" },
        likes: { type: "string", description: "点赞量" },
        comments: { type: "string", description: "评论量" },
      },
      required: ["campaignId", "influencerId"],
    },
  },
  {
    name: "import_influencer_list",
    description:
      "导入红人名单（附件 Excel/CSV 或用户粘贴的链接/@用户名），后台 enrich 后按 contactMode 规则联系。通常由附件/粘贴意图分析自动触发，无需用户单独说出工具名。",
    parameters: {
      type: "object",
      properties: {
        campaignId: { type: "string", description: "Campaign ID" },
        sessionId: { type: "string", description: "会话 ID" },
        userMessage: { type: "string", description: "用户原始消息" },
        contactMode: {
          type: "string",
          enum: ["recommended_only", "contact_all", "do_not_contact"],
          description:
            "recommended_only=只联系符合campaign投放地区和红人画像要求且推荐的红人（默认）；contact_all=联系符合campaign投放地区的所有红人；do_not_contact=仅排重/不联系（不分析不联系，把名单写入本 campaign 候选表的不联系标记，仅当前 campaign 生效，用于避免重复触达）。必须在与用户确认模式后填写。",
        },
        attachmentPlan: { type: "object", description: "附件列映射方案" },
        textItems: {
          type: "array",
          description: "正文中 LLM 提取的 profileUrl 列表",
          items: { type: "object" },
        },
      },
      required: ["campaignId", "sessionId"],
    },
  },
];

// ==================== Tool Executor ====================

/**
 * 执行 Campaign Execution 工具
 * @param {string} toolName - 工具名称
 * @param {Object} params - 工具参数
 * @param {Object} context - 上下文（campaignId, influencerAgentClient 等）
 * @returns {Promise<Object>} - { success: boolean, data?: any, message?: string }
 */
export async function executeCampaignExecutionTool(toolName, params, context = {}) {
  const { campaignId, influencerAgentClient } = context;

  switch (toolName) {
    case CAMPAIGN_CREATOR_EMAIL_TOOL:
      return queryCampaignCreatorEmail(params, context);

    case "set_report_schedule":
      return await setReportSchedule(params, context);

    case "set_execution_pacing":
      return await setExecutionPacing(params, context);

    case "set_campaign_status":
      return await setCampaignStatus(params, context);

    case "modify_campaign":
      return await modifyCampaign(params, context);

    case "ask_influencer_special_request":
      return await askInfluencerSpecialRequest(params, context);

    case "get_influencer_special_request_feedback":
      return await getInfluencerSpecialRequestFeedback(params, context);

    case "finalize_contract_terms":
      return await finalizeContractTerms(params, context);

    case "get_campaign_execution_status":
      return await getCampaignExecutionStatus(params, context);

    case "approve_quote":
      return await updateExecutionStageAction(params, context, "approveQuote");
    case "reject_quote":
      return await updateExecutionStageAction(params, context, "rejectQuote");
    case "confirm_ship":
      return await updateExecutionStageAction(params, context, "confirmShip");
    case "approve_draft":
      return await updateExecutionStageAction(params, context, "approveDraft");
    case "reject_draft":
      return await updateExecutionStageAction(params, context, "rejectDraft");
    case "update_published":
      return await updateExecutionStageAction(params, context, "updatePublished");

    case "import_influencer_list":
      return await importInfluencerList(params, context);

    default:
      return {
        success: false,
        message: `未知工具: ${toolName}`,
      };
  }
}

// ==================== 各工具实现（接入 DB / InfluencerAgent） ====================

async function setReportSchedule(params, context) {
  const cid = params.campaignId || context.campaignId;
  const existing = await getReportConfigByCampaignId(cid);
  const DEFAULT_METRICS = [
    "pending_price_count",
    "pending_sample_count",
    "pending_draft_count",
    "published_count",
  ];

  let intervalHours = null;
  if (typeof params.intervalHours === "number" && Number.isFinite(params.intervalHours)) {
    intervalHours = params.intervalHours;
  } else if (typeof params.interval === "string" && params.interval.trim() !== "") {
    const t = params.interval.trim().toLowerCase();
    if (["daily", "每天", "everyday", "1d"].includes(t)) {
      intervalHours = 24;
    } else if (["every_2_days", "每2天", "每两天", "2d"].includes(t)) {
      intervalHours = 48;
    } else if (["every_3_days", "每3天", "每三天", "3d"].includes(t)) {
      intervalHours = 72;
    } else if (["weekly", "每周", "每星期", "1w"].includes(t)) {
      intervalHours = 168;
    }
  }

  if (intervalHours == null) {
    intervalHours =
      typeof existing?.intervalHours === "number" && Number.isFinite(existing.intervalHours)
        ? existing.intervalHours
        : 24;
  }
  intervalHours = Math.min(Math.max(intervalHours, 0.5), 336);

  const reportTime =
    typeof params.reportTime === "string" && params.reportTime.trim() !== ""
      ? params.reportTime.trim()
      : existing?.reportTime || "09:00";

  let contentPreference;
  if (params.contentPreference != null && String(params.contentPreference).trim() !== "") {
    const rawPref = params.contentPreference;
    contentPreference = rawPref;
    if (typeof rawPref === "string") {
      const p = rawPref.trim().toLowerCase();
      if (["brief", "简要", "概览"].includes(p)) {
        contentPreference = "brief";
      } else if (["detailed", "详细", "完整版", "详细报告"].includes(p)) {
        contentPreference = "detailed";
      } else if (
        ["summary_only", "summary-only", "only_summary", "只要汇总", "仅汇总", "仅数字"].includes(p)
      ) {
        contentPreference = "summary_only";
      } else if (!["brief", "detailed", "summary_only"].includes(p)) {
        contentPreference = existing?.contentPreference || "brief";
      }
    }
  } else {
    contentPreference = existing?.contentPreference || "brief";
  }

  const prevMetrics = Array.isArray(existing?.includeMetrics)
    ? existing.includeMetrics
    : DEFAULT_METRICS;
  let includeMetrics;
  if (Array.isArray(params.includeMetrics) && params.includeMetrics.length > 0) {
    const incoming = params.includeMetrics.filter(Boolean);
    const onlyAdding = incoming.every((m) => !prevMetrics.includes(m));
    includeMetrics =
      onlyAdding && incoming.length <= 2
        ? Array.from(new Set([...prevMetrics, ...incoming]))
        : Array.from(new Set(incoming));
  } else {
    includeMetrics = prevMetrics;
  }

  const campaign = await getCampaignById(cid);
  if (!campaign) {
    return { success: false, message: `Campaign ${cid} 不存在` };
  }

  await upsertReportConfig({
    campaignId: cid,
    intervalHours,
    reportTime,
    contentPreference,
    includeMetrics,
  });

  const hasExplicitTime = typeof params.reportTime === "string" && params.reportTime.trim() !== "";
  const intervalLabel =
    intervalHours % 24 === 0
      ? `每 ${intervalHours / 24} 天`
      : `每 ${intervalHours} 小时`;

  return {
    success: true,
    data: { campaignId: cid, intervalHours, reportTime, contentPreference, includeMetrics },
    message: hasExplicitTime
      ? `已设置汇报：${intervalLabel}，时间 ${reportTime}`
      : `已设置汇报：${intervalLabel}。`,
  };
}

async function setExecutionPacing(params, context) {
  const cid = params.campaignId || context.campaignId;
  const campaign = await getCampaignById(cid);
  if (!campaign) {
    return { success: false, message: `Campaign ${cid} 不存在` };
  }

  const current = typeof campaign.influencersPerDay === "number" && campaign.influencersPerDay > 0
    ? campaign.influencersPerDay
    : 5;

  let daily = params.influencersPerDay;
  if (typeof daily === "string" && daily.trim() !== "") {
    daily = Number(daily.replace(/,/g, "").trim());
  }

  // 当用户给出具体数字时，优先使用该数字
  if (typeof daily !== "number" || !Number.isFinite(daily) || daily <= 0) {
    const mode = params.pacingMode;
    if (mode === "slow") {
      daily = Math.max(1, Math.round(current * 0.5));
    } else if (mode === "fast") {
      daily = Math.max(1, Math.round(current * 1.5));
    } else if (mode === "normal") {
      daily = current;
    } else {
      // 未指定明确模式时，保持当前值
      daily = current;
    }
  }

  await updateCampaign(cid, { influencersPerDay: daily });

  try {
    await runExecutionHeartbeatTick(new Date());
  } catch (hbErr) {
    console.warn(
      "[set_execution_pacing] 保存后触发 execution heartbeat 失败:",
      hbErr?.message || hbErr
    );
  }

  return {
    success: true,
    data: { campaignId: cid, influencersPerDay: daily },
    message: `已设置执行速度：每天联系 ${daily} 位红人`,
  };
}

export const CAMPAIGN_STATUS_UI_LABEL = { ...CAMPAIGN_STATUS_WORK_NOTES_LABEL };

function resolveCampaignStatusAction(params = {}) {
  const action = typeof params.action === "string" ? params.action.trim().toLowerCase() : "";
  if (action === "pause") return { kind: "pause" };
  if (action === "resume") return { kind: "resume" };
  if (action === "complete") return { kind: "complete" };
  if (action === "to_passive") return { kind: "to_passive" };
  if (action === "to_auto") return { kind: "to_auto" };
  const status = typeof params.status === "string" ? params.status.trim().toLowerCase() : "";
  if (
    status === "paused" ||
    status === "running" ||
    status === "running_passive" ||
    status === "completed"
  ) {
    return { kind: "direct", status };
  }
  return null;
}

function campaignStatusHint(status) {
  return CAMPAIGN_STATUS_UI_LABEL[status] || status || "未知";
}

async function setCampaignStatus(params, context) {
  const cid = params.campaignId || context.campaignId;
  const resolved = resolveCampaignStatusAction(params);
  if (!resolved) {
    return {
      success: false,
      message:
        "请指定 action（pause / resume / complete / to_passive / to_auto）或 status（running / running_passive / paused / completed）。",
    };
  }

  const campaign = await getCampaignById(cid);
  if (!campaign) {
    return { success: false, message: `Campaign ${cid} 不存在` };
  }

  const current = campaign.status;

  if (current === "deleted" || current === "draft") {
    return {
      success: false,
      message: `当前 Campaign 状态为「${campaignStatusHint(current)}」，无法通过对话调整运行状态。`,
    };
  }

  if (resolved.kind === "to_passive") {
    if (current !== "running") {
      return {
        success: false,
        message:
          current === "running_passive"
            ? "Campaign 已是名单模式，只会按您导入的名单分析联系红人。"
            : `当前 Campaign 状态为「${campaignStatusHint(current)}」，无法切换为名单模式。`,
      };
    }
    await updateCampaign(cid, { status: "running_passive" });
    return {
      success: true,
      data: {
        campaignId: cid,
        status: "running_passive",
        statusLabel: CAMPAIGN_STATUS_UI_LABEL.running_passive,
      },
      message:
        "已切换为只按名单分析联系红人：不会新增搜索任务；您上传或粘贴名单后会分析并联系；队列中已有搜索任务会继续跑完。",
    };
  }

  if (resolved.kind === "to_auto") {
    if (current !== "running_passive") {
      return {
        success: false,
        message:
          current === "running"
            ? "Campaign 已是自主分析联系红人模式。"
            : `当前 Campaign 状态为「${campaignStatusHint(current)}」，无法切回自主模式。`,
      };
    }
    await updateCampaign(cid, { status: "running" });
    return {
      success: true,
      data: {
        campaignId: cid,
        status: "running",
        statusLabel: CAMPAIGN_STATUS_UI_LABEL.running,
      },
      message:
        "已切换为自主分析联系红人：后续心跳将恢复自动搜索；不会立即派发搜索任务。",
    };
  }

  let targetStatus =
    resolved.kind === "direct" ? resolved.status : null;
  if (resolved.kind === "pause") targetStatus = "paused";
  if (resolved.kind === "resume") {
    targetStatus = campaign.statusBeforePause || "running";
  }
  if (resolved.kind === "complete") targetStatus = "completed";

  if (current === "completed") {
    if (targetStatus === "completed") {
      return {
        success: true,
        data: { campaignId: cid, status: "completed", statusLabel: CAMPAIGN_STATUS_UI_LABEL.completed },
        message: "Campaign 已是已完成状态。",
      };
    }
    return {
      success: false,
      message: "Campaign 已标记为已完成，无法暂停或恢复自动拉新；已有红人的跟进仍可照常进行。",
    };
  }

  if (targetStatus === "completed") {
    if (!isActiveRunningStatus(current) && current !== "paused") {
      return {
        success: false,
        message: `当前 Campaign 状态为「${campaignStatusHint(current)}」，无法标记为已完成。`,
      };
    }
    await updateCampaign(cid, { status: "completed", statusBeforePause: null });
    return {
      success: true,
      data: {
        campaignId: cid,
        status: "completed",
        statusLabel: CAMPAIGN_STATUS_UI_LABEL.completed,
      },
      message:
        "已将 Campaign 标记为已完成：不再自动搜索、联系新红人或发送定时汇报；队列中的搜索任务会继续跑完，已有红人的跟进不受影响。",
    };
  }

  if (targetStatus === "paused") {
    if (!isActiveRunningStatus(current)) {
      if (current === "paused") {
        return {
          success: true,
          data: { campaignId: cid, status: "paused", statusLabel: CAMPAIGN_STATUS_UI_LABEL.paused },
          message: "Campaign 已是暂停状态，不会自动联系新红人。",
        };
      }
      return {
        success: false,
        message: `当前 Campaign 状态为「${campaignStatusHint(current)}」，无法暂停。`,
      };
    }
    await updateCampaign(cid, {
      status: "paused",
      statusBeforePause: current,
    });
    return {
      success: true,
      data: { campaignId: cid, status: "paused", statusLabel: CAMPAIGN_STATUS_UI_LABEL.paused },
      message:
        "已暂停 Campaign：不会再自动搜索或联系新红人；队列中的搜索任务会继续跑完，已有红人的跟进不受影响。",
    };
  }

  if (targetStatus === "running" || targetStatus === "running_passive") {
    if (current === targetStatus) {
      return {
        success: true,
        data: { campaignId: cid, status: targetStatus, statusLabel: CAMPAIGN_STATUS_UI_LABEL[targetStatus] },
        message:
          targetStatus === "running_passive"
            ? "Campaign 已是名单模式，只会按您导入的名单分析联系红人。"
            : "Campaign 已在自主模式，会继续按节奏自动搜索并联系新红人。",
      };
    }

    if (current !== "paused" && resolved.kind !== "resume") {
      return {
        success: false,
        message: `当前 Campaign 状态为「${campaignStatusHint(current)}」，仅暂停态可通过 resume 恢复。`,
      };
    }

    if (current !== "paused") {
      return {
        success: false,
        message: `当前 Campaign 状态为「${campaignStatusHint(current)}」，无法恢复。`,
      };
    }

    await updateCampaign(cid, {
      status: targetStatus,
      statusBeforePause: null,
    });

    try {
      await runExecutionHeartbeatTick(new Date());
    } catch (hbErr) {
      console.warn(
        "[set_campaign_status] 恢复后触发 execution heartbeat 失败:",
        hbErr?.message || hbErr
      );
    }

    return {
      success: true,
      data: {
        campaignId: cid,
        status: targetStatus,
        statusLabel: CAMPAIGN_STATUS_UI_LABEL[targetStatus],
      },
      message:
        targetStatus === "running_passive"
          ? "已恢复 Campaign（名单模式）：不会自动搜索，请导入名单后分析联系。"
          : "已恢复 Campaign（自主模式）：将按设定节奏自动搜索并联系新红人。",
    };
  }

  return {
    success: false,
    message: `无法处理的状态变更：${JSON.stringify(resolved)}`,
  };
}

/**
 * 意图模型常把 keywordStrategy 等放在 params 顶层，或把 changes 写成 {}。
 * 合并进 changes，并兼容 change 别名。
 */
function normalizeModifyCampaignParams(raw = {}) {
  const p = { ...raw };
  let nested =
    p.changes != null && typeof p.changes === "object" && !Array.isArray(p.changes)
      ? { ...p.changes }
      : p.change != null && typeof p.change === "object" && !Array.isArray(p.change)
        ? { ...p.change }
        : {};
  const liftKeys = [
    "keywordStrategy",
    "screeningConditions",
    "contentRequirements",
    "publishTimeRange",
    "brandName",
    "productName",
    "productLink",
    "budget",
    "commission",
    "platform",
    "region",
    "countries",
    "notes",
    "quoteLimit",
    "influencerPricing",
    "pricingMode",
    "pricingEcpmUsd",
    "pricingMaxFlatFeeUsd",
    "deliverables",
  ];
  for (const k of liftKeys) {
    if (p[k] !== undefined && nested[k] === undefined) {
      nested[k] = p[k];
    }
  }
  return { ...p, changes: nested };
}

async function modifyCampaign(params, context) {
  const normalized = normalizeModifyCampaignParams(params);
  const cid = normalized.campaignId || context.campaignId;
  const { scope, influencerId } = normalized;
  const influencerAgentClient = context.influencerAgentClient;

  const campaign = await getCampaignById(cid);
  if (!campaign) {
    return { success: false, message: `Campaign ${cid} 不存在` };
  }

  let ch =
    normalized.changes && typeof normalized.changes === "object"
      ? { ...normalized.changes }
      : {};
  let changeKeys = Object.keys(ch);

  if (changeKeys.length > 0) {
    const coerced = normalizeModifyCampaignChanges(ch);
    if (coerced.error) {
      return { success: false, message: coerced.error };
    }
    ch = coerced.changes || {};
    changeKeys = Object.keys(ch);
  }
  /** 这些字段只存在于「整单」维度，模型若误传 single_influencer 会导致 DB 不更新且回复里出现 undefined */
  const impliesWholeCampaign =
    ch.keywordStrategy !== undefined ||
    ch.screeningConditions != null ||
    ch.contentRequirements != null ||
    ch.publishTimeRange != null ||
    ch.brandName != null ||
    ch.productName != null ||
    ch.productLink != null ||
    ch.budget != null ||
    ch.commission != null ||
    ch.quoteLimit != null ||
    changesIncludeInfluencerPricing(ch) ||
    changesIncludeDeliverables(ch) ||
    ch.platform != null ||
    ch.region != null ||
    ch.countries != null ||
    ch.notes != null;

  let effectiveScope =
    scope === "whole" || scope === "single_influencer" ? scope : "whole";
  if (impliesWholeCampaign) {
    effectiveScope = "whole";
  }

  if (effectiveScope === "single_influencer") {
    const iid = influencerId != null ? String(influencerId).trim() : "";
    if (!iid) {
      return {
        success: false,
        message:
          "未识别到要修改的红人用户名。若你要改的是整单「关键词策略」或「红人画像筛选」，请直接说明；我会按整单（whole）写入。若只改某位红人，请带上其 TikTok 用户名。",
      };
    }
  }

  if (effectiveScope === "whole" && changeKeys.length === 0) {
    return {
      success: false,
      message:
        "未收到具体修改项（changes 为空）。请明确要改的字段，例如总预算、佣金、报价策略、投放平台、关键词策略或红人画像等。",
    };
  }

  if (effectiveScope === "whole" && changeKeys.length > 0) {
    const nextCampaignInfo = { ...(campaign.campaignInfo || {}) };
    const nextProductInfo = { ...(campaign.productInfo || {}) };
    const nextInfluencerProfile = { ...(campaign.influencerProfile || {}) };
    const nextContentScript = { ...(campaign.contentScript || {}) };
    if (ch.publishTimeRange != null) nextCampaignInfo.publishTimeRange = ch.publishTimeRange;
    if (ch.budget != null) nextCampaignInfo.budget = ch.budget;
    if (ch.commission != null) nextCampaignInfo.commission = ch.commission;
    if (ch.platform != null) nextCampaignInfo.platform = ch.platform;
    if (ch.countries != null) {
      // 新链路：countries 是唯一事实来源，region 仅作展示字段自动生成
      nextCampaignInfo.countries = ch.countries;
      delete nextCampaignInfo.region;
    } else if (ch.region != null) {
      nextCampaignInfo.region = ch.region;
      delete nextCampaignInfo.countries;
    }
    if (ch.brandName != null) {
      const brand = String(ch.brandName).trim();
      nextProductInfo.brandName = brand || "未知";
      nextContentScript.brandName = nextProductInfo.brandName;
    }
    if (ch.productName != null) {
      const product = String(ch.productName).trim();
      nextProductInfo.productName = product || "未知";
      nextContentScript.productName = nextProductInfo.productName;
    }
    if (ch.productLink != null) {
      const newLink = String(ch.productLink).trim();
      const currentLink = campaign.productInfo?.productLink || "";
      const normalizedNew = normalizeProductLink(newLink);
      if (normalizedNew && !isSameProductLink(newLink, currentLink)) {
        const dupes = await findCampaignsByNormalizedProductLink(normalizedNew, {
          excludeCampaignId: cid,
        });
        if (dupes.length > 0) {
          return {
            success: false,
            message:
              "已经有其他用户发布了该产品链接的campaign，不能重复发布",
          };
        }
      }
      nextProductInfo.productLink = newLink;
    }
    if (ch.screeningConditions != null) {
      // Text edits supersede the derived constraints from the initial preview.
      if (ch.screeningConditions.viewRange != null) delete nextInfluencerProfile.platformRequirements;
      if (ch.screeningConditions.accountType != null) {
        delete nextInfluencerProfile.accountCategories;
        delete nextInfluencerProfile.exclusions;
        delete nextInfluencerProfile.matchingMode;
      }
      Object.assign(nextInfluencerProfile, ch.screeningConditions);
    }
    if (ch.contentRequirements != null) Object.assign(nextContentScript, ch.contentRequirements);
    if (ch.quoteLimit) {
      nextCampaignInfo.quoteLimit = mergeQuoteLimit(nextCampaignInfo.quoteLimit, ch.quoteLimit);
    }
    if (changesIncludeInfluencerPricing(ch)) {
      if (nextCampaignInfo.creationVersion === 2) {
        return {success:false,message:"此 Campaign 固定先询问红人合作价格，可修改单位红人可接受最高报价。"};
      }
      applyInfluencerPricingChanges(nextCampaignInfo, ch);
    }
    if (changesIncludeDeliverables(ch)) {
      applyDeliverablesChange(nextCampaignInfo, ch.deliverables);
    }

    const pricingValidation = validateInfluencerPricing(
      nextCampaignInfo.influencerPricing,
      nextCampaignInfo.commission
    );
    if (!pricingValidation.isValid) {
      return {
        success: false,
        message: pricingValidation.errorMessage,
      };
    }

    const patch = {
      campaignInfo: nextCampaignInfo,
      productInfo: nextProductInfo,
      influencerProfile: nextInfluencerProfile,
      contentScript: nextContentScript,
    };
    if (ch.keywordStrategy !== undefined) {
      const ks = String(ch.keywordStrategy || "").trim();
      patch.keywordStrategy = ks || null;
    }
    await updateCampaign(cid, patch);

    const sessionId =
      typeof campaign.sessionId === "string" ? campaign.sessionId.trim() : "";
    if (sessionId) {
      try {
        const session = await getCampaignSessionById(sessionId);
        if (session) {
          const prevContext =
            session.context && typeof session.context === "object"
              ? session.context
              : {};
          const refreshed = await getCampaignById(cid);
          await updateCampaignSession(sessionId, {
            context: {
              ...prevContext,
              campaignInfo: refreshed?.campaignInfo ?? patch.campaignInfo,
              productInfo: refreshed?.productInfo ?? patch.productInfo,
              influencerProfile:
                refreshed?.influencerProfile ?? patch.influencerProfile,
              contentScript: refreshed?.contentScript ?? patch.contentScript,
            },
          });
        }
      } catch (err) {
        console.warn(
          "[modifyCampaign] 同步 session context 失败:",
          err?.message || err
        );
      }
    }
  }

  if (influencerAgentClient && typeof influencerAgentClient.syncCampaignChanges === "function") {
    await influencerAgentClient.syncCampaignChanges({
      campaignId: cid,
      scope: effectiveScope,
      influencerId: effectiveScope === "whole" ? null : influencerId,
      changes: ch,
    });
  }

  const pricingChanged = changesIncludeInfluencerPricing(ch);
  const deliverablesChanged = changesIncludeDeliverables(ch);
  const outreachScopedNote =
    pricingChanged || deliverablesChanged
      ? " 单位红人报价策略与交付结果变更仅影响尚未发出首封邀约的红人，已联系红人不受影响。"
      : "";

  let pricingSummary = "";
  if (pricingChanged && effectiveScope === "whole") {
    try {
      const refreshed = await getCampaignById(cid);
      const label = formatInfluencerPricingLabel(
        refreshed?.campaignInfo?.influencerPricing,
        refreshed?.campaignInfo?.commission
      );
      if (label) pricingSummary = ` 已将报价策略更新为「${label}」。`;
    } catch {
      /* ignore */
    }
  }

  let deliverablesSummary = "";
  if (deliverablesChanged && effectiveScope === "whole") {
    try {
      const refreshed = await getCampaignById(cid);
      const label = formatDeliverablesLabel(refreshed?.campaignInfo?.deliverables);
      if (label) deliverablesSummary = ` 已将交付结果更新为「${label}」。`;
    } catch {
      /* ignore */
    }
  }

  return {
    success: true,
    data: { campaignId: cid, scope: effectiveScope, requestedScope: scope, changes: ch },
    message:
      effectiveScope === "whole"
        ? `已修改整体 campaign 配置，${pricingSummary}${deliverablesSummary}并通知红人经纪人同步给相关红人。${outreachScopedNote}`
        : `已修改红人 ${influencerId} 的配置，并通知红人经纪人同步`,
  };
}

async function askInfluencerSpecialRequest(params, context) {
  const cid = params.campaignId || context.campaignId;

  const campaign = await getCampaignById(cid);
  if (!campaign) {
    return { success: false, message: `Campaign ${cid} 不存在` };
  }

  const items = normalizeAskSpecialRequestItems(params);
  if (!items.length) {
    return { success: false, message: "缺少红人 ID（username / @handle）" };
  }

  const sent = [];
  const skipped = [];
  const failed = [];

  for (const item of items) {
    const attachmentNames = (item.attachments || [])
      .map((a) => a.fileName)
      .filter(Boolean);
    const brandMessage =
      item.requestDetail ||
      (typeof context.lastUserMessage === "string" && context.lastUserMessage.trim()) ||
      (attachmentNames.length
        ? `请查收随附资料：${attachmentNames.join("、")}`
        : "");

    try {
      const enqueued = await enqueueAskInfluencerSpecialRequest({
        campaignId: cid,
        influencerHandle: item.influencerId,
        requestType: item.requestType,
        brandMessage,
        deadline: item.deadline || null,
        attachments: item.attachments || [],
      });
      sent.push({
        handle: item.influencerId,
        specialRequestId: enqueued.specialRequestId,
        influencerAgentEventId: enqueued.eventId,
        requestType: item.requestType,
        requestDetail: brandMessage,
        attachments: item.attachments || [],
        status: "pending_creator",
      });
    } catch (err) {
      const reason = err?.message || String(err);
      if (/未在本 Campaign 执行表中找到红人/.test(reason)) {
        skipped.push({ handle: item.influencerId, reason });
      } else {
        failed.push({ handle: item.influencerId, reason });
      }
    }
  }

  const lines = sent.length
    ? [sent.length === items.length ? "已发送。" : `已向 ${sent.length} 位红人发送。`]
    : [];
  lines.push(...skipped.map(({ handle }) => `@${handle} 不在本 Campaign，未提交。`));
  lines.push(...failed.map(({ handle, reason }) => `@${handle} 未提交：${reason}`));

  return {
    success: sent.length > 0,
    data: { sent, skipped, failed, campaignId: cid },
    message: lines.join("\n\n") || "未生成任何特殊请求。",
  };
}

/**
 * 归一化 ask_influencer_special_request 参数：
 * - 兼容单一位红人（influencerId）与多位红人（requests 数组）两种入参；
 * - 去除 @ 前缀并 trim；
 * - 同一红人重复出现只保留第一次；
 * - requestType 未明确/非法时统一为 other；
 * - 单红人走顶层 attachments，多红人走每位 request 的 attachments（缺失时回退顶层）。
 */
export function normalizeAskSpecialRequestItems(params = {}) {
  const topLevelAttachments = normalizeAskSpecialRequestAttachments(
    params.attachments
  );
  const rawItems =
    Array.isArray(params.requests) && params.requests.length
      ? params.requests
      : params.influencerId
        ? [
            {
              influencerId: params.influencerId,
              requestType: params.requestType,
              requestDetail: params.requestDetail,
              deadline: params.deadline,
              attachments: topLevelAttachments,
            },
          ]
        : [];

  const VALID_REQUEST_TYPES = ["adjust_price", "delay_publish", "change_content", "other"];
  const items = [];
  const seen = new Set();

  for (const raw of rawItems) {
    const handle = String(raw?.influencerId || "")
      .replace(/^@/, "")
      .trim();
    if (!handle) continue;
    const key = handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const itemAttachments = normalizeAskSpecialRequestAttachments(
      raw?.attachments
    );
    items.push({
      influencerId: handle,
      requestType: VALID_REQUEST_TYPES.includes(raw?.requestType)
        ? raw.requestType
        : "other",
      requestDetail: String(raw?.requestDetail || "").trim(),
      deadline: raw?.deadline || null,
      attachments: itemAttachments.length ? itemAttachments : topLevelAttachments,
    });
  }

  return items;
}

/**
 * 归一化特殊请求的资料附件元数据：过滤缺失 storageKey / fileName 的项、去重，
 * 并限制单封最多 MAX_ATTACHMENTS_PER_MESSAGE 个。
 */
function normalizeAskSpecialRequestAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments)) return [];
  const seen = new Set();
  const items = [];
  for (const raw of rawAttachments) {
    if (items.length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
    const storageKey = String(raw?.storageKey || "").trim();
    const fileName = String(raw?.fileName || "").trim();
    if (!storageKey || !fileName) continue;
    if (seen.has(storageKey)) continue;
    seen.add(storageKey);
    items.push({
      fileName,
      storageKey,
      contentType: normalizeAttachmentContentType(fileName, raw?.contentType),
      sizeBytes:
        typeof raw?.sizeBytes === "number" && Number.isFinite(raw.sizeBytes)
          ? raw.sizeBytes
          : null,
    });
  }
  return items;
}

/**
 * 广告主就红人合同条款诉求给出最终结论且双方达成一致后：写入合同并自动发送新版。
 */
async function finalizeContractTerms(params = {}, context = {}) {
  const campaignId = String(params.campaignId || context.campaignId || "").trim();
  const influencerId = String(params.influencerId || "").trim();
  if (!campaignId || !influencerId) {
    return { success: false, message: "缺少 campaignId 或 influencerId" };
  }

  const additionalTerms = Array.isArray(params.additionalTerms) ? params.additionalTerms : [];
  const sectionOverrides =
    params.sectionOverrides && typeof params.sectionOverrides === "object"
      ? params.sectionOverrides
      : {};
  if (!additionalTerms.length && !Object.keys(sectionOverrides).length) {
    return { success: false, message: "缺少 additionalTerms 或 sectionOverrides，未生成新合同" };
  }

  let sourceSpecialRequestId = String(
    params.sourceSpecialRequestId || ""
  ).trim();
  if (!sourceSpecialRequestId) {
    try {
      const pendingContexts =
        await loadLatestPendingSpecialRequestContexts(campaignId, { limit: 5 });
      sourceSpecialRequestId =
        findLatestPendingSpecialRequestContext(pendingContexts, influencerId)
          ?.specialRequestId || "";
    } catch {
      /* 交给下方校验返回明确错误 */
    }
  }
  if (!sourceSpecialRequestId) {
    return {
      success: false,
      message: "缺少最新未闭合特殊请求 ID，未生成新合同",
    };
  }

  try {
    const applied = await applyContractUpdate({
      campaignId,
      influencerHandle: influencerId,
      contractUpdate: {
        sourceSpecialRequestId,
        additionalTerms,
        sectionOverrides,
        changeSummary: params.changeSummary || null,
      },
    });
    if (!applied.applied) {
      return {
        success: false,
        data: applied,
        message: `未生成新合同（${applied.reason}）`,
      };
    }
    return {
      success: true,
      data: applied,
      message: `已按协商结果生成并发送新版合同（版本 R${applied.revision}）给红人 ${
        influencerId.startsWith("@") ? influencerId : `@${influencerId}`
      }。`,
    };
  } catch (err) {
    return {
      success: false,
      message: `生成新合同失败：${err?.message || String(err)}`,
    };
  }
}

async function getInfluencerSpecialRequestFeedback(params, context) {
  const requestId =
    params.requestId || params.specialRequestId || context.lastSpecialRequestId || "";
  if (!String(requestId).trim()) {
    return { success: false, message: "请明确要查哪一条请求。" };
  }

  const access = await assertUserCanAccessCampaign(context.campaignId, context.advertiserAuth);
  if (!access.ok || (context.sessionId && access.campaign?.sessionId !== context.sessionId)) {
    return { success: false, message: "本 Campaign 未找到这条请求。" };
  }
  const feedback = await findSpecialRequestFeedback(requestId, context.campaignId);
  if (!feedback || feedback.status === "unknown") {
    return { success: false, message: "本 Campaign 未找到这条请求。" };
  }

  if (feedback.status === "failed") {
    return { success: false, message: "这条请求发送失败。" };
  }

  if (feedback.status === "replied") {
    const username = await resolveTiktokUsernameForExecution(context.campaignId, feedback.influencerId) ||
      await resolveTiktokUsernameForExecution(context.campaignId, feedback.tiktokUsername);
    const sessionId = context.sessionId || access.campaign?.sessionId;
    const session = sessionId ? await getCampaignSessionById(sessionId).catch(() => null) : null;
    return {
      success: true,
      message: await generateSpecialRequestReply({
        creator: username ? formatExecInfluencerMention(username) : null,
        samples: conversationSamples(session?.messages, context.lastUserMessage),
        creatorMessage: feedback.influencerReply,
        note: feedback.note,
        status: feedback.specialRequestStatus,
        clarificationType: feedback.clarificationType,
      }),
    };
  }

  return {
    success: true,
    message: "红人尚未回复。",
  };
}

async function getCampaignExecutionStatus(params, context) {
  const cid = params.campaignId || context.campaignId;
  const data = await getStatusFromDao(cid);
  if (!data) {
    return { success: false, message: `Campaign ${cid} 不存在` };
  }
  return {
    success: true,
    data,
    message: "已获取 campaign 执行状态",
  };
}

/**
 * 统一执行阶段更新（与 API /api/campaigns/[id]/execution 逻辑一致）
 */
async function updateExecutionStageAction(params, context, action) {
  const cid = params.campaignId || context.campaignId;
  const influencerId = params.influencerId;
  if (!cid || !influencerId) {
    return { success: false, message: "缺少 campaignId 或 influencerId" };
  }

  const campaign = await getCampaignById(cid);
  if (!campaign) {
    return { success: false, message: `Campaign ${cid} 不存在` };
  }

  if (action === "approveQuote") {
    const auth = context.advertiserAuth;
    if (!auth?.advertiserId) {
      return { success: false, message: "缺少广告主鉴权信息" };
    }
    const chargeResult = await executeApproveQuote({
      campaignId: cid,
      influencerId,
      advertiserId: auth.advertiserId,
      advertiserUserId: auth.advertiserUserId,
      payload: { ...params, source: "campaign_execution_agent" },
    });
    if (!chargeResult.success) {
      return { success: false, message: chargeResult.message };
    }
    return {
      success: true,
      message: chargeResult.alreadyProcessed ? "已同意报价" : "已同意报价",
      data: {
        stage: chargeResult.stage,
        chargedAmount: chargeResult.chargedAmount,
        balanceAfter: chargeResult.balanceAfter,
      },
    };
  }

  let stage = null;
  let lastEvent = null;
  let quoteAppend = null;

  switch (action) {
    case "rejectQuote": {
      const row = await getExecutionRow(cid, influencerId);
      stage = "quote_rejected";
      const rejectReason = String(params.reason || "").trim();
      lastEvent = {
        quoteRejectedAt: new Date().toISOString(),
        rejectReason: rejectReason.slice(0, 2000),
      };
      quoteAppend = {
        role: "advertiser",
        amount: null,
        currency: row?.currency || "USD",
        reason: rejectReason || null,
        type: "quote_rejected",
        source: "campaign_execution_agent",
      };
      break;
    }
    case "confirmShip":
      stage = "pending_script";
      lastEvent = {
        shippingAddress: params.shippingAddress || {},
        sampleSentAt: new Date().toISOString(),
      };
      break;
    case "approveDraft": {
      const existing = await getExecutionRow(cid, influencerId);
      const prevLastEvent = existing?.lastEvent || {};
      const prevTimeline = Array.isArray(prevLastEvent.deliverablesTimeline)
        ? prevLastEvent.deliverablesTimeline
        : [];
      const lastSubmitted = [...prevTimeline]
        .reverse()
        .find((e) => e?.role === "influencer" && e?.type === "submitted");
      const hasScriptApproved = Boolean(
        prevLastEvent.scriptApprovedAt ||
          prevTimeline.some(
            (e) => e?.kind === "script" && e?.type === "approved"
          )
      );
      const hasDraftApproved = Boolean(
        prevLastEvent.draftApprovedAt ||
          prevTimeline.some(
            (e) => e?.kind === "video_draft" && e?.type === "approved"
          )
      );
      const kind =
        params.kind === "script" || params.kind === "video_draft"
          ? params.kind
          : lastSubmitted?.kind === "script"
          ? "script"
          : hasScriptApproved
          ? "video_draft"
          : lastSubmitted?.kind || "video_draft";
      const now = new Date().toISOString();
      const draftLink = params.draftLink || prevLastEvent.draftLink || null;
      const approvedEntry = {
        kind,
        role: "advertiser",
        type: "approved",
        link: draftLink,
        at: now,
        source: "campaign_execution_agent",
      };
      if (kind === "script") {
        if (hasScriptApproved) {
          return {
            success: true,
            data: { campaignId: cid, influencerId, stage: "pending_video", action },
            message: "脚本已通过，无需重复操作",
          };
        }
        stage = "pending_video";
        lastEvent = {
          scriptApprovedAt: now,
          scriptApprovedLink: draftLink,
          draftLink,
          deliverablesTimeline: [...prevTimeline, approvedEntry],
        };
      } else {
        if (hasDraftApproved) {
          return {
            success: true,
            data: { campaignId: cid, influencerId, stage: "published", action },
            message: "视频草稿已通过，无需重复操作",
          };
        }
        stage = "published";
        lastEvent = {
          draftApprovedAt: now,
          draftLink,
          deliverablesTimeline: [...prevTimeline, approvedEntry],
        };
      }
      break;
    }
    case "rejectDraft": {
      const feedback = String(params.feedback || params.draftFeedback || "").trim();
      if (!feedback) {
        return { success: false, message: "rejectDraft 需要非空修改建议 feedback" };
      }
      const existing = await getExecutionRow(cid, influencerId);
      const prevHistory = existing?.lastEvent?.revisionHistory || [];
      const prevTimeline = Array.isArray(existing?.lastEvent?.deliverablesTimeline)
        ? existing.lastEvent.deliverablesTimeline
        : [];
      const draftLink = params.draftLink || existing?.lastEvent?.draftLink;
      const lastSubmitted = [...prevTimeline]
        .reverse()
        .find((e) => e?.role === "influencer" && e?.type === "submitted");
      const kind =
        params.kind === "script"
          ? "script"
          : params.kind === "video_draft"
          ? "video_draft"
          : lastSubmitted?.kind || "video_draft";
      stage = kind === "script" ? "script_review" : "video_review";
      const now = new Date().toISOString();
      lastEvent = {
        draftFeedback: feedback.slice(0, 2000),
        draftLink,
        draftRejectedAt: now,
        revisionHistory: [
          ...prevHistory,
          {
            draftLink,
            feedback: feedback.slice(0, 2000),
            rejectedAt: now,
          },
        ],
        deliverablesTimeline: [
          ...prevTimeline,
          {
            kind,
            role: "advertiser",
            type: "feedback",
            content: feedback.slice(0, 2000),
            link: draftLink || null,
            at: now,
            source: "campaign_execution_agent",
          },
        ],
      };
      break;
    }
    case "updatePublished": {
      const publishedRow = await getExecutionRow(cid, influencerId);
      const prevVideos = Array.isArray(publishedRow?.lastEvent?.publishedVideos)
        ? publishedRow.lastEvent.publishedVideos
        : [];
      const nowIso = new Date().toISOString();
      const incoming = [];
      if (Array.isArray(params.videos)) {
        for (const item of params.videos) {
          const url =
            typeof item === "string"
              ? item
              : item?.url || item?.videoLink || item?.link || "";
          if (!url) continue;
          incoming.push({
            platform: item && typeof item === "object" ? item.platform : null,
            url,
            promoCode:
              item && typeof item === "object" ? item.promoCode || null : null,
            publishedAt: nowIso,
            source: "campaign_execution_agent",
          });
        }
      }
      if (params.videoLink) {
        incoming.push({
          url: params.videoLink,
          promoCode: params.promoCode || null,
          publishedAt: nowIso,
          source: "campaign_execution_agent",
        });
      }
      const mergedVideos = incoming.length
        ? mergePublishedVideos(prevVideos, incoming)
        : prevVideos;
      const legacy = buildLegacyPublishedFields(mergedVideos, {
        feeUsd: Number(publishedRow?.flat_fee) || null,
      });
      lastEvent = {
        ...(mergedVideos.length ? { publishedVideos: mergedVideos } : {}),
        ...(params.videoLink != null && { videoLink: legacy.videoLink }),
        ...(params.promoCode != null && { promoCode: legacy.promoCode }),
        ...(params.views != null && { views: params.views }),
        ...(params.likes != null && { likes: params.likes }),
        ...(params.comments != null && { comments: params.comments }),
      };
      break;
    }
    default:
      return { success: false, message: `未知 action: ${action}` };
  }

  await updateExecutionStage(cid, influencerId, { stage, lastEvent, quoteAppend });

  try {
    const executionRow = await getExecutionRow(cid, influencerId);
    const silentSystemQuoteRejection =
      action === "rejectQuote" &&
      executionRow?.quote_origin === "commerce_profile_estimate";
    if (!silentSystemQuoteRejection) {
      await enqueueAdvertiserExecutionFollowup({
        campaignId: cid,
        influencerId,
        action,
        campaign,
        executionRow,
        payload: params,
      });
    }
  } catch (enqueueErr) {
    console.warn(
      "[CampaignExecutionTools] 写入 Influencer Agent 跟进队列失败:",
      enqueueErr?.message || enqueueErr
    );
  }

  const labels = {
    approveQuote: "已同意报价",
    rejectQuote: "已暂不通过",
    confirmShip: "已确认寄样",
    approveDraft: "已通过草稿",
    rejectDraft: "已记录修改建议",
    updatePublished: "已更新发布数据",
  };
  return {
    success: true,
    data: { campaignId: cid, influencerId, stage, action },
    message: `${labels[action]}：${influencerId}`,
  };
}

async function importInfluencerList(params, context = {}) {
  const campaignId = params.campaignId || context.campaignId;
  const sessionId = params.sessionId || context.sessionId;
  const result = await executeInfluencerListImport({
    campaignId,
    sessionId,
    userMessage: params.userMessage || context.lastUserMessage || "",
    contactMode: params.contactMode || null,
    attachmentPlan: params.attachmentPlan || null,
    textItems: params.textItems || [],
  });
  if (!result.success) {
    return { success: false, message: result.message };
  }
  return {
    success: true,
    message: result.message,
    data: result.data,
  };
}
