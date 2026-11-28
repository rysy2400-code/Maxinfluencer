-- 首触达/报价跟进路径慢查询修复（2026-11-27 故障复盘）
--
-- 现象：VAST / CapCut 等 campaign 的 first_outreach 事件大量失败，错误为
--   `未捕获错误: Query inactivity timeout`（mysql2 客户端查询超时，默认 120s）。
-- 根因：发信路径里两条查询在超大表上退化成全表扫描：
--
-- 1) tiktok_campaign_execution 按红人定位
--      WHERE campaign_id = ? AND (tiktok_username = ? OR influencer_id = ?)
--    旧索引只有 uk_campaign_platform_handle(campaign_id, platform, tiktok_username)
--    与 idx_execution_platform_influencer_id(influencer_id)：只给 tiktok_username 时无
--    可用前缀，优化器退回 idx_campaign_stage(campaign_id, stage)，回表扫描该 campaign
--    全部执行行（VAST CAMP-1782463190123-3BETBZB1B 1.1 万行、influencer_snapshot ~48MB），
--    单次实测 ~181s，超时失败。加 tiktok_username 单列索引后该 OR 走 index_merge，只读 2 行。
--
-- 2) tiktok_influencer 规范 id 查询（normalizeCanonicalInfluencerId）
--      WHERE influencer_id = ? OR LOWER(TRIM(username)) = ? OR LOWER(TRIM(display_name)) = ?
--    表约 490 万行 / 43GB，列上套函数导致无法用索引、全表扫描（EXPLAIN type=ALL）。
--    代码侧已改为分步精确查询（influencer_id / username / display_name），
--    display_name 需要单列索引（前缀 64）才能走 ref。
--
-- 注：上述两条索引在故障处置时已应用到生产库；本迁移用于在其它环境（及新装库）幂等补齐。

ALTER TABLE tiktok_campaign_execution
  ADD INDEX idx_exec_handle (tiktok_username);

ALTER TABLE tiktok_influencer
  ADD INDEX idx_display_name (display_name(64));
