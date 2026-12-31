-- Install after referral-contact-v2.sql. New email accounts only, no retroactive conversion.
CREATE TABLE IF NOT EXISTS bin_email_account (
 user_id INT PRIMARY KEY, email VARCHAR(254) NOT NULL UNIQUE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS bin_email_order (
 thread_id BIGINT PRIMARY KEY, campaign_id VARCHAR(36) UNIQUE, user_id INT NOT NULL,
 state JSON NOT NULL, last_checked DATETIME NULL, KEY(user_id), KEY(last_checked)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS bin_email_file (
 id VARCHAR(36) PRIMARY KEY, thread_id BIGINT NOT NULL, filename VARCHAR(180) NOT NULL,
 content_type VARCHAR(128) NOT NULL, content MEDIUMBLOB NOT NULL, KEY(thread_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS bin_email_receipt (
 invoice VARCHAR(80) PRIMARY KEY, bank_reference VARCHAR(128) NOT NULL UNIQUE,
 amount_cents BIGINT NOT NULL, received_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS bin_email_turn (
 message_id VARCHAR(255) PRIMARY KEY, thread_id BIGINT NOT NULL,
 body TEXT NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, KEY(thread_id,created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
