-- Map only aliases already provisioned on the shared mailbox.
CREATE TABLE IF NOT EXISTS bin_referral_alias (
 email VARCHAR(254) PRIMARY KEY, creator_id VARCHAR(128) NOT NULL UNIQUE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bin_referral_thread (
 id BIGINT PRIMARY KEY, creator_id VARCHAR(128) NOT NULL, creator_email VARCHAR(254) NOT NULL,
 sender VARCHAR(254) NOT NULL, company VARCHAR(255), origin VARCHAR(24) NOT NULL,
 state VARCHAR(32) NOT NULL DEFAULT 'introduced', session_id VARCHAR(36) UNIQUE,
 advertiser_id INT, campaign_id VARCHAR(36) UNIQUE, context JSON, last_message VARCHAR(255),
 created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, KEY(sender)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- First eligible introduction owns the company. A later campaign never extends the term.
CREATE TABLE IF NOT EXISTS bin_referral_owner (
 advertiser_id INT PRIMARY KEY, creator_id VARCHAR(128) NOT NULL, creator_email VARCHAR(254) NOT NULL,
 thread_id BIGINT NOT NULL UNIQUE, starts_at DATETIME NOT NULL, ends_at DATETIME NOT NULL,
 rate_bps INT NOT NULL DEFAULT 500, KEY(creator_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bin_referral_outbox (
 dedup VARCHAR(128) PRIMARY KEY, thread_id BIGINT NOT NULL, message_id VARCHAR(255) NOT NULL UNIQUE,
 recipient VARCHAR(254) NOT NULL, mail JSON NOT NULL, status VARCHAR(20) DEFAULT 'queued',
 created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, KEY(status), KEY(thread_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
