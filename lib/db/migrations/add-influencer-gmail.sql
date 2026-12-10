CREATE TABLE IF NOT EXISTS influencer_gmail_connections (
  influencer_id VARCHAR(191) PRIMARY KEY,
  email VARCHAR(254) NOT NULL UNIQUE,
  refresh_token TEXT,
  history_id VARCHAR(64),
  connected_at_ms BIGINT,
  bin_subject VARCHAR(512) NOT NULL,
  bin_parent VARCHAR(255) NOT NULL,
  auto_brief TINYINT NOT NULL DEFAULT 0,
  auto_brief_after_ms BIGINT,
  rule_code CHAR(12),
  rule_event VARCHAR(255),
  account_notice VARCHAR(64),
  last_poll_at DATETIME(3),
  watch_renew_at_ms BIGINT,
  consent_generation CHAR(24)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS influencer_gmail_invites (
  token_hash CHAR(64) PRIMARY KEY,
  event_id BIGINT NOT NULL UNIQUE,
  influencer_id VARCHAR(191) NOT NULL,
  email VARCHAR(254) NOT NULL,
  bin_subject VARCHAR(512) NOT NULL,
  bin_parent VARCHAR(255) NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS influencer_gmail_replies (
  influencer_id VARCHAR(191) NOT NULL,
  gmail_message_id VARCHAR(128) NOT NULL,
  gmail_thread_id VARCHAR(128) NOT NULL,
  code CHAR(12) NOT NULL UNIQUE,
  version INT NOT NULL DEFAULT 1,
  status VARCHAR(24) NOT NULL,
  recipient VARCHAR(254),
  subject VARCHAR(512),
  body TEXT,
  basis TEXT,
  reply_message_id VARCHAR(255),
  send_started_at DATETIME(3),
  notified_version INT NOT NULL DEFAULT 0,
  receipt_sent TINYINT NOT NULL DEFAULT 0,
  command_message_id VARCHAR(255),
  auto_selected TINYINT NOT NULL DEFAULT 0,
  PRIMARY KEY (influencer_id, gmail_message_id),
  INDEX gmail_replies_work (influencer_id, status, notified_version),
  INDEX gmail_replies_thread (influencer_id, gmail_thread_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS influencer_gmail_commands (
  influencer_id VARCHAR(191) NOT NULL,
  gmail_message_id VARCHAR(128) NOT NULL,
  PRIMARY KEY (influencer_id,gmail_message_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS influencer_gmail_automations (
  influencer_id VARCHAR(191) NOT NULL,
  name VARCHAR(64) NOT NULL,
  code CHAR(12) NOT NULL UNIQUE,
  generation CHAR(24) NOT NULL,
  status VARCHAR(16) NOT NULL,
  spec JSON NOT NULL,
  start_ms BIGINT NOT NULL,
  next_run_ms BIGINT,
  last_run_ms BIGINT,
  PRIMARY KEY (influencer_id,name),
  INDEX gmail_automation_due (influencer_id,status,next_run_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS influencer_gmail_automation_runs (
  influencer_id VARCHAR(191) NOT NULL,
  run_key VARCHAR(191) NOT NULL,
  delivery_status VARCHAR(12) NOT NULL DEFAULT 'sent',
  PRIMARY KEY (influencer_id,run_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
