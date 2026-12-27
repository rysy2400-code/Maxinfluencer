import { createHash } from "node:crypto";
import {
  createCampaign,
  getCampaignBySessionId,
  findCampaignsByNormalizedProductLink,
} from "../db/campaign-dao.js";
import { normalizeProductLink } from "../campaign/product-link.js";
import { upsertReportConfig } from "../db/campaign-report-config-dao.js";
import { resolveNeedSample } from "../execution/need-sample.js";

export async function publishCampaign(
  data,
  sessionId = "",
  advertiserAuth = null,
) {
  try {
    console.log("[publish_campaign] 开始发布 Campaign...");

    const influencersPerDay = 100;
    const reportTime = "10:00";

    const sid = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!sid) {
      return {
        success: false,
        error:
          "缺少会话 sessionId，无法写入 tiktok_campaign；请从前端带会话发布",
      };
    }

    const existing = await getCampaignBySessionId(sid);
    if (existing)
      return { success: false, error: "此会话已发布，请刷新查看已有 Campaign" };
    // 产品链接查重：归一化（去 https://、www.、尾斜杠）后与其他 campaign 比较，
    // 发现重复直接阻止发布（排除本会话已有 campaign，同会话禁止重新发布）。
    const productLink = data.productInfo?.productLink || "";
    const normalizedLink = normalizeProductLink(productLink);
    if (normalizedLink) {
      const dupes = await findCampaignsByNormalizedProductLink(normalizedLink, {
        excludeSessionId: sid,
      });
      if (dupes.length > 0) {
        return {success:false,error:"已经有其他用户发布了该产品链接的campaign，不能重复发布"};
      }
    }
    // Concurrent confirmations of a session target the same primary key.
    const id =
      "CAMP-" + createHash("sha256").update(sid).digest("hex").slice(0, 30);
    const { id: campaignId } = await createCampaign({
      ...data,
      id,
      sessionId: sid,
      influencersPerDay,
    });

    try {
      const needSample = resolveNeedSample(data.productInfo);
      const defaultMetrics = needSample
        ? [
            "pending_price_count",
            "pending_sample_count",
            "pending_draft_count",
            "published_count",
          ]
        : ["pending_price_count", "pending_draft_count", "published_count"];

      await upsertReportConfig({
        campaignId,
        intervalHours: 24,
        reportTime,
        contentPreference: "brief",
        includeMetrics: defaultMetrics,
      });
    } catch (e) {
      console.warn(
        "[publish_campaign] 汇报配置写入失败（可忽略）:",
        e?.message,
      );
    }

    // 生成推荐的 Session 标题：品牌名 + 产品名（或类型）
    const brand = data.productInfo?.brandName || "";
    const product =
      data.productInfo?.productName || data.productInfo?.productType || "";
    const sessionTitle =
      [brand, product].filter(Boolean).join(" ").trim() ||
      `Campaign ${campaignId}`;

    console.log(
      `[publish_campaign] Campaign 发布成功，ID: ${campaignId}, title: ${sessionTitle}`,
    );
    return {
      success: true,
      campaignId,

      influencersPerDay,
      reportTime,
      sessionTitle,
    };
  } catch (error) {
    console.error("[publish_campaign] 发布失败:", error);
    return {
      success: false,
      error: error.message || "发布操作失败",
    };
  }
}
