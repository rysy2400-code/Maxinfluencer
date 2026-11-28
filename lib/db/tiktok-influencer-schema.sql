-- TikTok Influencer 相关表（tiktok 库）
-- 1) tiktok_influencer：全局红人主数据/缓存（用于减少第三方 API 调用）
-- 2) tiktok_campaign_influencer_candidates：按 campaign 维度的候选池 + 分析结果（支撑“已分析红人”与心跳挑选）

CREATE TABLE IF NOT EXISTS tiktok_influencer (
  influencer_id VARCHAR(128) PRIMARY KEY COMMENT '红人唯一标识（建议使用 EchoTik creator_oecuid 或平台唯一 ID）',

  platform VARCHAR(32) NOT NULL DEFAULT 'tiktok' COMMENT '平台，如 tiktok/instagram/youtube（预留）',
  region VARCHAR(64) NULL COMMENT '主地区，如 US',

  username VARCHAR(128) NULL COMMENT '用户名/@handle',
  display_name VARCHAR(256) NULL COMMENT '展示名',
  avatar_url TEXT NULL,

  follower_count INT NULL,
  avg_views INT NULL COMMENT '近似平均播放量（如有）',

  influencer_email VARCHAR(255) NULL COMMENT '主联系邮箱（主页抓取 profile_data.userInfo.email）',
  shipping_info JSON NULL COMMENT '红人常用寄样信息（地址/收件人/电话/备注等）',
  business_profile_markdown MEDIUMTEXT NULL COMMENT '红人商务档案（固定 Markdown 模板，唯一内容存储）',
  business_profile_updated_at DATETIME NULL COMMENT '商务档案最近更新时间',
  business_profile_source_message_id VARCHAR(255) NULL COMMENT '最近一次更新档案的来源邮件 Message-ID',
  contact_status VARCHAR(32) NOT NULL DEFAULT 'contactable' COMMENT 'contactable|do_not_contact',
  do_not_contact_at DATETIME NULL COMMENT '红人明确要求停止联系的时间',
  do_not_contact_reason TEXT NULL COMMENT '停止联系的原始原因摘要',
  do_not_contact_source_message_id VARCHAR(255) NULL COMMENT '停止联系的来源邮件 Message-ID',
  handover_mode ENUM('auto','assist') NOT NULL DEFAULT 'auto' COMMENT '红人对话托管模式：auto=全托管，assist=半托管',
  source VARCHAR(32) NULL COMMENT '数据来源，如 echotik',
  source_ref VARCHAR(128) NULL COMMENT '来源侧 ID，如 creator_oecuid',
  source_payload JSON COMMENT '来源原始快照（可选，用于调试/补字段）',

  last_fetched_at TIMESTAMP NULL DEFAULT NULL COMMENT '上次从第三方刷新时间',

  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  INDEX idx_platform_region (platform, region),
  INDEX idx_username (username),
  INDEX idx_display_name (display_name(64)),
  INDEX idx_followers (follower_count DESC),
  INDEX idx_updated_at (updated_at DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='TikTok Influencer 全局缓存表';


CREATE TABLE IF NOT EXISTS tiktok_campaign_influencer_candidates (
  id INT AUTO_INCREMENT PRIMARY KEY,
  campaign_id VARCHAR(36) NOT NULL COMMENT 'tiktok_campaign.id',
  tiktok_username VARCHAR(128) NOT NULL COMMENT 'TikTok handle（无 @），与执行表一致',
  influencer_id VARCHAR(128) NULL COMMENT 'TikTok userId，与 tiktok_influencer.influencer_id 一致（可空、可回填）',

  source VARCHAR(32) NOT NULL DEFAULT 'echotik' COMMENT '候选来源',
  influencer_snapshot JSON COMMENT '候选时的红人快照（用于审计/回溯，可为空）',

  match_score INT NULL COMMENT '匹配度评分（0-100 或自定义）',
  should_contact TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否建议联系（1=建议联系）',
  do_not_contact TINYINT(1) NOT NULL DEFAULT 0 COMMENT '用户导入不联系名单标记（1=硬性不联系，不随分析结果翻回）',
  email VARCHAR(255) NULL COMMENT '候选红人的主联系邮箱（标准化）',
  has_email TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否有邮箱（1=有）',
  analysis_summary TEXT NULL COMMENT '匹配结论摘要（给前端展示）',
  match_analysis JSON NULL COMMENT '结构化匹配分析（长文等）；analysis_summary 为短摘要',
  analyzed_at TIMESTAMP NULL DEFAULT NULL COMMENT '分析完成时间',

  picked_at TIMESTAMP NULL DEFAULT NULL COMMENT '已被执行心跳消费并入执行表的时间',

  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  UNIQUE KEY uk_campaign_influencer (campaign_id, tiktok_username),
  INDEX idx_candidates_platform_influencer_id (influencer_id),
  INDEX idx_campaign_contact (campaign_id, should_contact, picked_at),
  INDEX idx_campaign_email_contact (campaign_id, has_email, should_contact, picked_at),
  INDEX idx_campaign_score (campaign_id, match_score DESC),
  INDEX idx_campaign_analyzed_cursor (campaign_id, analyzed_at DESC, id DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Campaign 候选红人池 + 分析结果';


-- 3) tiktok_influencer_contact_exclusion：历史全局红人触达排除名单；
--    新的「仅排重/不联系」导入不再写入该表，仅标记本 campaign 候选表
CREATE TABLE IF NOT EXISTS tiktok_influencer_contact_exclusion (
  id INT AUTO_INCREMENT PRIMARY KEY,
  platform VARCHAR(32) NOT NULL COMMENT '平台 slug：youtube/instagram/tiktok',
  handle VARCHAR(128) NOT NULL COMMENT '小写 handle（无 @）',
  profile_url VARCHAR(1024) NULL COMMENT '规范化主页链接',
  display_name VARCHAR(256) NULL COMMENT '展示名（如有）',
  source_file VARCHAR(255) NULL COMMENT '来源文件名',
  source_batch_id VARCHAR(64) NULL COMMENT '来源导入批次',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_platform_handle (platform, handle),
  INDEX idx_handle (handle)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='全局红人触达排除名单（用户导入，不联系）';
