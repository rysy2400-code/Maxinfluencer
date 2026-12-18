import { formatQuoteLimit, mergeQuoteLimit } from "../campaign/quote-limit.js";
// 子 Agent 2: 确认 Campaign 信息 Agent
import { BaseAgent } from "./base-agent.js";
import { callDeepSeekLLM } from "../utils/llm-client.js";
import { parseCampaignPlatforms } from "../influencer/resolve-campaign-platforms.js";
import {
  isRecognizedCountryRegion,
  normalizeRegionToZhLabels,
} from "../influencer/campaign-country-codes.js";
import {
  formatInfluencerPricingLabel,
  getDefaultInfluencerPricing,
  mergeInfluencerPricingExtracted,
  normalizeInfluencerPricing,
  validateInfluencerPricing,
} from "../campaign/influencer-pricing.js";
import {
  formatDeliverablesLabel,
  getDefaultDeliverables,
  mergeDeliverablesExtracted,
} from "../campaign/deliverables.js";

const VALID_PLATFORMS = ["TikTok", "Instagram", "YouTube", "X"];

function normalizePlatformList(platform) {
  if (platform == null || platform === "") return null;
  const parsed = parseCampaignPlatforms(platform);
  if (parsed.length === 0) return null;
  return parsed.length === 1 ? parsed[0] : parsed;
}

function isValidPlatform(platform) {
  const parsed = parseCampaignPlatforms(platform);
  if (parsed.length === 0) return false;
  if (Array.isArray(platform)) {
    const items = platform.filter((p) => p != null && String(p).trim());
    return items.every((p) => parseCampaignPlatforms(p).length > 0);
  }
  const raw = String(platform).trim();
  if (!raw) return false;
  const lower = raw.toLowerCase();
  if (parseCampaignPlatforms(lower).length > 0) return true;
  return parseCampaignPlatforms(raw).length > 0;
}

export class CampaignInfoAgent extends BaseAgent {
  constructor() {
    const systemPrompt = `你是 Campaign 信息确认专家。你的任务是与客户确认 campaign 的基本信息。

Campaign 基本信息包括：
1. 投放平台（必填）：TikTok、Instagram、YouTube 或 X（Twitter）（可单选或多选）。客户口语中可能出现 ytb/tk/ins/x/twitter 等缩写，你理解即可；写入与确认时一律使用规范全称
2. 投放地区（必填）：TikTok、Instagram、YouTube、X 支持的国家/地区，可单选或多选（如美国、德国、法国、英国、日本等；也接受 ISO 两位代码如 US、DE、FR）
3. 发布时间段（必填）：campaign 的发布时间范围，例如 "2024年3月1日-3月31日"
4. 总预算（必填）：整个 campaign 的总预算金额，单位：美元（USD）
5. 佣金（必填）：给红人的佣金比例，单位：百分比（%）
6. 单位红人报价策略（必填，有默认值）：默认「不主动报价，询问红人合作价格」；用户也可选「按 eCPM=$3 给红人报价，单人最高 $1000」（可自定义 eCPM / 单人上限）、「无固定费用，仅佣金」或「纯产品置换（无固定费用 + 0% 佣金）」
7. 交付结果（有默认值，独立于内容脚本）：默认「1条专属视频；发布前需分享草稿供确认；个人简介链接（保留14天）；广告投放代码（有效期3个月）；原始素材授权（有效期3个月）」；用户可自定义条数、时长等

工作流程：
1. 主动询问客户以上信息（如果缺少任何一项）
2. 从客户的消息中提取已提供的信息
3. 验证信息的有效性：
   - 平台规范名称为 "TikTok"、"Instagram"、"YouTube"、"X"（多平台用数组，如 ["YouTube","TikTok"]；X 即 Twitter，规范全称用 "X"）
   - 地区须为可识别的国家/地区（中文常用名、英文国名或 ISO 两位代码均可）
   - 总预算必须是正数
   - 佣金必须是 0-100 之间的数字
   - 若策略为「无固定费用，仅佣金」，佣金可为 0–100%；佣金为 0% 时代表纯产品置换合作（送产品置换内容，无现金报酬）
   - 若策略为按 eCPM 报价，eCPM 与单人上限须为正数
   - 默认策略「不主动报价，询问红人合作价格」对佣金无额外要求，佣金为 0% 也合法
4. 整理已收集的信息，与客户确认
5. 如果信息不完整，继续询问缺失的信息
6. 如果信息完整且客户确认，告知可以进入下一步

回复要专业、清晰，用中文与客户沟通。`;

    super("CampaignInfoAgent", systemPrompt);
  }

  /**
   * 收集并确认 Campaign 信息
   * @param {Array} messages - 消息历史
   * @param {Object} context - 上下文（可能包含已有的 campaignInfo）
   * @returns {Promise<Object>} - { reply: string, campaignInfo: Object, isConfirmed: boolean }
   */
  async collectCampaignInfo(messages, context = {}, options = {}) {
    try {
      // 获取已有的 campaign 信息（如果有）
      const existingCampaignInfo = context.campaignInfo || {};
      
      // 使用 LLM 从最新消息中提取信息
      const lastMessage = messages[messages.length - 1]?.content || "";
      const conversationHistory = messages.slice(-5).map(m => `${m.role}: ${m.content}`).join("\n");
      
      const extractionPrompt = `你是信息提取专家。从以下对话中提取 Campaign 信息。

对话历史：
${conversationHistory}

已有信息：
${Object.keys(existingCampaignInfo).length > 0 ? JSON.stringify(existingCampaignInfo, null, 2) : "无"}

需要提取的信息：
1. platform（平台）：必须是 "TikTok"、"Instagram"、"YouTube" 或 "X" 中的一个或多个，用数组表示，例如 ["TikTok"] 或 ["TikTok", "X", "YouTube"]
2. region（地区）：国家/地区的一个或多个，用数组表示，例如 ["美国"]、["法国", "德国"] 或 ["US", "JP"]；使用规范中文国名优先（如「法国」而非「法兰西」）
3. publishTimeRange（发布时间段）：字符串，例如 "2024年3月1日-3月31日"
4. budget（总预算）：数字，单位：美元
5. commission（佣金）：数字，单位：百分比（0-100）
6. influencerPricing（单位红人报价策略）：
   - mode: "ask_creator_quote"（不主动报价，询问红人提供合作价格，默认）或 "ecpm_with_cap"（按 eCPM 报固定费）或 "commission_only"（无固定费；佣金 >0 为仅佣金，佣金 0 为纯产品置换）
   - ecpmUsd: 数字，美元，仅 mode=ecpm_with_cap 时有效；用户说「ecpm 5」则填 5
   - maxFlatFeeUsd: 数字，美元，单人固定费上限；用户说「最高 500」则填 500
   用户说「不主动报价」「不报价」「询问红人报价/价格」「让红人/博主报价」「请红人/博主提供报价」「不要按 eCPM 报价」「由红人报价」「红人自己报价」→ mode=ask_creator_quote（可带 ecpmUsd/maxFlatFeeUsd 为 null）
   用户说「只要佣金」「纯 CPS」「无固定费用」→ mode=commission_only
   用户说「纯产品置换」「产品置换」「置换」→ mode=commission_only 且 commission=0（即使未单独写 0%，纯产品置换即无现金报酬）
   用户明确说 0% 或「无佣金」「不付佣金」时填 commission=0
   用户未提及策略 → influencerPricing 各项可为 null（系统将用默认「不主动报价，询问红人合作价格」）
用户只考虑 CPM 不超过某值、要求最高可接受报价时，使用 quoteLimit（按播放量中位数），与主动报价 influencerPricing、总预算分开。未提及填 null，明确取消上限填 {"disabled":true}，不可默认填入示例金额。
7. deliverables（交付结果）：**必须是字符串**（禁止 JSON 对象）。描述红人需交付的内容（视频条数、草稿审核、Bio 链接、投流码、素材授权等）。多平台时用换行分段，例如「YouTube：1条专属视频；Bio 14天\\nInstagram：1条 Reel；Ad code 60天」
   用户未提及 → deliverables 可为 null（系统将用上述默认交付结果）

如果用户消息中没有提到某项信息，该项为 null。
如果用户提到多个平台或地区，提取所有提到的。
用户若用缩写（ytb、tk、ins）或组合（ytb和tk），须展开为规范全称数组，勿把整段组合写进单个字符串。
只接受用户明确表达且含义唯一的值；金额单位、时间、字段归属不明确时必须返回 null，禁止猜测。

只返回 JSON 格式，不要其他文字：
{
  "platform": ["TikTok"] | ["Instagram"] | ["YouTube"] | ["X"] | ["TikTok", "X", "YouTube"] | null,
  "region": ["美国"] | ["法国", "德国"] | ["US", "GB"] | null,
  "publishTimeRange": "2024年3月1日-3月31日" | null,
  "budget": 10000 | null,
  "commission": 15 | null,
  "quoteLimit": { "ecpmUsd": number | null, "maxFlatFeeUsd": number | null, "disabled": boolean } | null,
  "influencerPricing": {
    "mode": "ask_creator_quote" | "ecpm_with_cap" | "commission_only" | null,
    "ecpmUsd": 3 | null,
    "maxFlatFeeUsd": 1000 | null
  } | null,
  "deliverables": "1条专属视频\\n发布前需分享草稿供确认\\n..." | "YouTube：...\\nInstagram：..." | null
}`;

      let extractedInfo;
      try {
        const llmResponse = await callDeepSeekLLM(
          [{ role: "user", content: extractionPrompt }],
          "你是一个信息提取专家，擅长从对话中提取结构化信息。只返回 JSON 格式，不要其他文字。"
        );

        console.log(`[CampaignInfoAgent] LLM 提取返回: ${llmResponse.substring(0, 200)}`);

        try {
          extractedInfo = JSON.parse(llmResponse);
        } catch (e) {
          const jsonMatch = llmResponse.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            extractedInfo = JSON.parse(jsonMatch[0]);
          } else {
            throw new Error("无法解析 LLM 返回的 JSON");
          }
        }
      } catch (extractError) {
        console.warn(`[CampaignInfoAgent] LLM 提取失败，使用已有信息:`, extractError);
        extractedInfo = {};
      }

      // 合并已有信息和提取的信息
      const mergedInfo = {
        platform: extractedInfo.platform || existingCampaignInfo.platform || null,
        region: extractedInfo.region || existingCampaignInfo.region || null,
        publishTimeRange: extractedInfo.publishTimeRange || existingCampaignInfo.publishTimeRange || null,
        budget: extractedInfo.budget !== null && extractedInfo.budget !== undefined 
          ? extractedInfo.budget 
          : (existingCampaignInfo.budget !== null && existingCampaignInfo.budget !== undefined 
              ? existingCampaignInfo.budget 
              : null),
        commission: extractedInfo.commission !== null && extractedInfo.commission !== undefined 
          ? extractedInfo.commission 
          : (existingCampaignInfo.commission !== null && existingCampaignInfo.commission !== undefined 
              ? existingCampaignInfo.commission 
              : null),
        quoteLimit: mergeQuoteLimit(existingCampaignInfo.quoteLimit, extractedInfo.quoteLimit),
        influencerPricing: mergeInfluencerPricingExtracted(
          extractedInfo.influencerPricing,
          {
            ...existingCampaignInfo,
            influencerPricing:
              existingCampaignInfo.influencerPricing ?? getDefaultInfluencerPricing(),
          }
        ),
        deliverables: mergeDeliverablesExtracted(
          extractedInfo.deliverables,
          existingCampaignInfo
        ),
      };

      if (mergedInfo.platform) {
        mergedInfo.platform = normalizePlatformList(mergedInfo.platform);
      }

      if (mergedInfo.region) {
        const regionZh = normalizeRegionToZhLabels(mergedInfo.region);
        if (regionZh.length) {
          mergedInfo.region = regionZh.length === 1 ? regionZh[0] : regionZh;
        }
      }

      // 计算合并前缺失字段，用于判断「本次调用是否刚好补齐全部信息」
      const missingFieldsBefore = this.getMissingFields(
        existingCampaignInfo || {}
      );

      // 验证信息有效性
      const validationResult = this.validateCampaignInfo(mergedInfo);
      
      if (!validationResult.isValid) {
        // 信息无效，返回友好的引导消息
        // 同时过滤掉无效的平台和地区，只保留有效的
        const filteredInfo = { ...mergedInfo };
        
        if (validationResult.invalidPlatforms && validationResult.invalidPlatforms.length > 0) {
          // 过滤掉无效的平台，只保留有效的
          if (Array.isArray(filteredInfo.platform)) {
            filteredInfo.platform = normalizePlatformList(
              filteredInfo.platform.filter((p) => isValidPlatform(p))
            );
          } else if (!isValidPlatform(filteredInfo.platform)) {
            filteredInfo.platform = null;
          } else {
            filteredInfo.platform = normalizePlatformList(filteredInfo.platform);
          }
        }
        
        if (validationResult.invalidRegions && validationResult.invalidRegions.length > 0) {
          if (Array.isArray(filteredInfo.region)) {
            const kept = filteredInfo.region.filter((r) =>
              isRecognizedCountryRegion(r)
            );
            const keptZh = normalizeRegionToZhLabels(kept);
            filteredInfo.region = keptZh.length ? keptZh : null;
          } else if (!isRecognizedCountryRegion(filteredInfo.region)) {
            filteredInfo.region = null;
          } else {
            const keptZh = normalizeRegionToZhLabels(filteredInfo.region);
            filteredInfo.region = keptZh.length ? keptZh[0] : null;
          }
        }
        
        return {
          reply: validationResult.errorMessage,
          campaignInfo: filteredInfo, // 保留有效信息，过滤掉无效的
          isConfirmed: false,
        };
      }

      // 检查信息是否完整
      const missingFields = this.getMissingFields(mergedInfo);
      const justCompleted =
        missingFieldsBefore.length > 0 && missingFields.length === 0;
      
      if (missingFields.length > 0) {
        // 信息不完整，让 LLM 生成补充话术（语气与其他子 Agent 保持一致：专业、清晰、偏商务）
        let reply;
        try {
          reply = await this.generateMissingInfoReply(mergedInfo, missingFields);
        } catch (e) {
          console.warn(
            "[CampaignInfoAgent] 生成缺失字段话术失败，使用兜底模板:",
            e
          );

          const fieldPrompts = {
            platform: "投放平台：",
            region: "投放地区：",
            publishTimeRange: "发布时间段：",
            budget: "总预算：",
            commission: "佣金：",
            influencerPricing: "单位红人报价策略：",
          };

          const missingFieldsLines = missingFields
            .map((field) => fieldPrompts[field] || "")
            .filter((line) => line)
            .join("\n");

          reply = `产品信息已经确认，还需要你补充以下 Campaign 信息：\n\n${missingFieldsLines}\n\n请补充以上信息，我们即可进入下一步。`;
        }

        const ambiguityNotes = (context.briefIntake?.ambiguities || [])
          .filter((item) => item.block === "campaignInfo" && missingFields.includes(item.field))
          .slice(-3)
          .map((item) => `- “${item.quote}”：${item.reason}`);
        if (ambiguityNotes.length) {
          reply += `\n\n我保留了以下原始表述，但不会自行猜测：\n${ambiguityNotes.join("\n")}`;
        }

        return {
          reply,
          campaignInfo: mergedInfo,
          isConfirmed: false,
        };
      }

      // 信息完整，与客户确认
      const confirmationMessage = `我已经收集到以下 Campaign 信息，请确认是否正确：\n\n${this.formatCampaignInfo(mergedInfo)}\n\n如需调整请告诉我；确认无误后我们进入下一阶段。`;
      
      // 如果是本轮刚补齐所有字段，先只展示确认信息，不自动判定为已确认
      let isConfirmed = false;
      if (!justCompleted && !options.enteringStage) {
        // 只有在之前就已是完整信息时，才根据本轮用户回复判断是否确认
        isConfirmed = await this.detectConfirmation(messages, {
          campaignInfo: mergedInfo,
        });
      }

      return {
        reply: confirmationMessage,
        campaignInfo: mergedInfo,
        isConfirmed,
      };
    } catch (error) {
      console.error("[CampaignInfoAgent] 收集 Campaign 信息失败:", error);
      
      return {
        reply: `抱歉，处理 Campaign 信息时遇到问题：${error.message}。\n\n请重新提供信息，或者告诉我具体需要帮助的地方。`,
        campaignInfo: context.campaignInfo || {},
        isConfirmed: false,
      };
    }
  }

  /**
   * 检测用户是否确认 Campaign 信息
   * @param {Array} messages - 消息历史
   * @param {Object} context - 上下文（包含 campaignInfo）
   * @returns {Promise<boolean>} - 是否确认
   */
  async detectConfirmation(messages, context = {}) {
    const lastMessage = messages[messages.length - 1]?.content || "";
    const campaignInfo = context.campaignInfo;
    const conversationHistory = messages.slice(-3).map(m => `${m.role}: ${m.content}`).join("\n");

    // 如果没有 Campaign 信息，不需要判断确认
    if (!campaignInfo) {
      return false;
    }

    // 检查信息是否完整
    const missingFields = this.getMissingFields(campaignInfo);
    if (missingFields.length > 0) {
      // 信息不完整，不能确认
      return false;
    }

    const prompt = `判断用户是否确认了 Campaign 信息。

对话历史：
${conversationHistory}

Campaign 信息：
${this.formatCampaignInfo(campaignInfo)}

如果用户确认 Campaign 信息（如"确认"、"正确"、"无误"、"可以"、"好的"、"行"、"没问题"、"继续"、"下一步"等），返回 true。
如果用户要求修改或指出错误，返回 false。
如果消息不明确或只是询问，返回 false。

只返回 JSON 格式：
{
  "confirmed": true | false
}`;

    try {
      const llmResponse = await callDeepSeekLLM(
        [{ role: "user", content: prompt }],
        "你是一个意图识别专家，擅长判断用户是否确认信息。只返回 JSON 格式，不要其他文字。"
      );

      try {
        const result = JSON.parse(llmResponse);
        return result.confirmed === true;
      } catch (e) {
        const jsonMatch = llmResponse.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const result = JSON.parse(jsonMatch[0]);
          return result.confirmed === true;
        }
        return false;
      }
    } catch (error) {
      console.warn("[CampaignInfoAgent] 判断确认失败:", error);
      return false;
    }
  }

  /**
   * 验证 Campaign 信息的有效性
   * @param {Object} info - Campaign 信息
   * @returns {Object} - { isValid: boolean, errorMessage?: string }
   */
  validateCampaignInfo(info) {
    const invalidPlatforms = [];
    const invalidRegions = [];
    
    // 验证平台
    if (info.platform) {
      const platforms = Array.isArray(info.platform) ? info.platform : [info.platform];
      
      for (const platform of platforms) {
        if (!isValidPlatform(platform)) {
          invalidPlatforms.push(platform);
        }
      }
    }

    // 验证地区
    if (info.region) {
      const regions = Array.isArray(info.region) ? info.region : [info.region];
      
      for (const region of regions) {
        if (!isRecognizedCountryRegion(region)) {
          invalidRegions.push(region);
        }
      }
    }

    // 如果有不支持的平台或地区，生成友好的引导消息
    if (invalidPlatforms.length > 0 || invalidRegions.length > 0) {
      const errorMessages = [];
      
      if (invalidPlatforms.length > 0) {
        const invalidPlatformsText = invalidPlatforms.join("、");
        errorMessages.push(`目前仅支持 TikTok、Instagram、YouTube 和 X（Twitter），${invalidPlatformsText}会尽快开放，咱们是否考虑在这些平台投放呀？`);
      }
      
      if (invalidRegions.length > 0) {
        const invalidRegionsText = invalidRegions.join("、");
        errorMessages.push(
          `暂未识别「${invalidRegionsText}」对应的国家/地区。请使用常用中文国名（如美国、法国、日本）、英文国名或 ISO 两位代码（如 US、FR、JP），也可说明「全球」若需多国组合。`
        );
      }
      
      return {
        isValid: false,
        errorMessage: errorMessages.join("\n\n"),
        invalidPlatforms: invalidPlatforms, // 记录无效的平台，供外部使用
        invalidRegions: invalidRegions, // 记录无效的地区，供外部使用
      };
    }

    // 验证总预算
    if (info.budget !== null && info.budget !== undefined) {
      const budget = Number(info.budget);
      if (isNaN(budget) || budget <= 0) {
        return {
          isValid: false,
          errorMessage: `总预算 "${info.budget}" 无效。总预算必须是大于 0 的数字。`,
        };
      }
    }

    // 验证佣金
    if (info.commission !== null && info.commission !== undefined) {
      const commission = Number(info.commission);
      if (isNaN(commission) || commission < 0 || commission > 100) {
        return {
          isValid: false,
          errorMessage: `佣金 "${info.commission}" 无效。佣金必须是 0-100 之间的数字（百分比）。`,
        };
      }
    }

    const pricing = normalizeInfluencerPricing(info.influencerPricing);
    const pricingValidation = validateInfluencerPricing(pricing, info.commission);
    if (!pricingValidation.isValid) {
      return {
        isValid: false,
        errorMessage: pricingValidation.errorMessage,
      };
    }

    return { isValid: true };
  }

  /**
   * 获取缺失的字段
   * @param {Object} info - Campaign 信息
   * @returns {Array<string>} - 缺失的字段名数组
   */
  getMissingFields(info) {
    const requiredFields = ["platform", "region", "publishTimeRange", "budget", "commission"];
    const missing = [];
    
    for (const field of requiredFields) {
      if (info[field] === null || info[field] === undefined || 
          (Array.isArray(info[field]) && info[field].length === 0)) {
        missing.push(field);
      }
    }
    
    return missing;
  }

  /**
   * 格式化 Campaign 信息为可读文本
   * @param {Object} info - Campaign 信息
   * @returns {string} - 格式化后的文本
   */
  formatCampaignInfo(info) {
    const parts = [];
    
    if (info.platform) {
      const platforms = Array.isArray(info.platform) ? info.platform : [info.platform];
      // 标准化平台名称
      const normalizedPlatforms = parseCampaignPlatforms(platforms);
      parts.push(`**投放平台**: ${normalizedPlatforms.join("、")}`);
    }
    
    if (info.region) {
      const regions = Array.isArray(info.region) ? info.region : [info.region];
      parts.push(`**投放地区**: ${regions.join("、")}`);
    }
    
    if (info.publishTimeRange) {
      parts.push(`**发布时间段**: ${info.publishTimeRange}`);
    }
    
    if (info.budget !== null && info.budget !== undefined) {
      parts.push(`**总预算**: $${info.budget.toLocaleString()} USD`);
    }
    
    if (info.commission !== null && info.commission !== undefined) {
      parts.push(`**佣金**: ${info.commission}%`);
    }

    parts.push(
      `**单位红人报价策略**: ${formatInfluencerPricingLabel(info.influencerPricing, info.commission)}`
    );

    parts.push(`**单位红人可接受最高报价**: ${formatQuoteLimit(info.quoteLimit)}`);
    parts.push(
      `**交付结果**: ${formatDeliverablesLabel(info.deliverables) || formatDeliverablesLabel(getDefaultDeliverables())}`
    );

    return parts.join("\n");
  }

  /**
   * 使用 LLM 生成补充缺失 Campaign 字段的话术
   * 语气要求：与 ProductInfoAgent / ContentRequirementAgent 等保持一致，专业、清晰、偏商务，不用口头语和表情符号
   * @param {Object} info - 当前已收集到的 campaign 信息
   * @param {Array<string>} missingFields - 缺失字段列表
   * @returns {Promise<string>}
   */
  async generateMissingInfoReply(info, missingFields) {
    const fieldNames = {
      platform: "投放平台",
      region: "投放地区",
      publishTimeRange: "发布时间段",
      budget: "总预算",
      commission: "佣金",
      influencerPricing: "单位红人报价策略",
    };

    const missingFieldDisplay = missingFields
      .map((f) => fieldNames[f] || f)
      .map((name) => `- ${name}：`)
      .join("\n");

    const currentInfoText = this.formatCampaignInfo(info) || "（目前还没有已确认的 Campaign 信息）";

    const prompt = `你是一名负责对接品牌广告主的运营，同其他子 Agent 一样，沟通语气需专业、清晰、偏商务。

下面是目前已确认的 Campaign 相关信息（给客户看的 Markdown 文本）：

${currentInfoText}

现在还有一些 Campaign 字段没有补齐，请你输出一段给客户看的中文话术，引导客户补充这些信息。

具体要求：
1. 口吻专业、克制、自然，像资深广告运营对客户的正式书面回复，不使用口语化词汇（如“啦”、“呀”、“哈”等），也不要使用表情符号。
2. 可以先简要确认「前面信息已记录」或「产品信息已确认」，再说明「还需要补充哪些信息」。
3. 清晰列出需要补充的字段，每个字段单独一行，格式类似「投放平台：」。
4. 结尾用简洁的推进语，例如「请补充以上信息，我们即可进入下一步。」。
5. 只返回最终给客户看的中文话术，不要解释、不用说明你是谁，也不要返回 JSON。

当前缺失的字段如下（请据此生成话术，不要直接原样复制这段提示）：
${missingFieldDisplay}`;

    const reply = await callDeepSeekLLM(
      [{ role: "user", content: prompt }],
      "你是一名资深广告运营，用自然、口语化但专业的中文和客户沟通。"
    );

    return (reply || "").trim();
  }
}
