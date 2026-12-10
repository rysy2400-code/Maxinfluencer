CREATE TABLE IF NOT EXISTS influencer_product_feedback (
  event_id BIGINT UNSIGNED NOT NULL,
  thread_key CHAR(64) CHARACTER SET ascii NOT NULL,
  body_hash CHAR(64) CHARACTER SET ascii NOT NULL,
  category ENUM('bug','suggestion','complaint') NOT NULL,
  summary VARCHAR(1000) NOT NULL,
  merged_into_event_id BIGINT UNSIGNED NULL,
  forwarded_at DATETIME(3) NULL,
  recorded_notice_at DATETIME(3) NULL,
  acknowledged_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (event_id),
  INDEX idx_feedback_thread (thread_key, event_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
