-- Apply after add-creator-referrals.sql, with the mail and reward workers stopped.
-- Keep the legacy table intact for reconciliation. Never infer an owner by company alone.
CREATE TABLE IF NOT EXISTS bin_referral_contact (
 contact_email VARCHAR(254) CHARACTER SET ascii COLLATE ascii_general_ci PRIMARY KEY,
 advertiser_user_id INT UNIQUE, advertiser_id INT,
 creator_id VARCHAR(128) NOT NULL, creator_email VARCHAR(254) NOT NULL,
 thread_id BIGINT NOT NULL UNIQUE, starts_at DATETIME NOT NULL, ends_at DATETIME NOT NULL,
 rate_bps INT NOT NULL DEFAULT 500, KEY(creator_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO bin_referral_contact(contact_email,advertiser_user_id,advertiser_id,creator_id,creator_email,thread_id,starts_at,ends_at,rate_bps)
SELECT LOWER(TRIM(t.sender)),u.id,o.advertiser_id,o.creator_id,o.creator_email,o.thread_id,o.starts_at,o.ends_at,o.rate_bps
FROM bin_referral_owner o JOIN bin_referral_thread t ON t.id=o.thread_id
JOIN tiktok_advertiser_user u ON u.advertiser_id=o.advertiser_id AND u.username=t.sender
WHERE NOT EXISTS (SELECT 1 FROM bin_referral_contact c WHERE c.thread_id=o.thread_id);

-- Carry over open, pre-migration introductions without replacing any legacy awards.
INSERT INTO bin_referral_contact(contact_email,creator_id,creator_email,thread_id,starts_at,ends_at)
SELECT LOWER(TRIM(t.sender)),t.creator_id,t.creator_email,t.id,t.created_at,DATE_ADD(t.created_at,INTERVAL 12 MONTH)
FROM bin_referral_thread t
WHERE t.state IN ('introduced','draft','review') AND t.session_id IS NULL
 AND NOT EXISTS (SELECT 1 FROM tiktok_advertiser_user u WHERE u.username=t.sender)
 AND NOT EXISTS (SELECT 1 FROM bin_referral_contact c WHERE c.contact_email=t.sender)
 AND NOT EXISTS (SELECT 1 FROM bin_referral_thread earlier WHERE earlier.sender=t.sender AND earlier.id<t.id);

-- Unresolved legacy records must be checked before enabling reward processing.
SELECT o.thread_id FROM bin_referral_owner o LEFT JOIN bin_referral_contact c
 ON c.thread_id=o.thread_id WHERE c.thread_id IS NULL;

CREATE TABLE IF NOT EXISTS bin_referral_agreement (
 creator_id VARCHAR(128) PRIMARY KEY, number VARCHAR(60) NOT NULL UNIQUE,
 email VARCHAR(254) NOT NULL, pdf MEDIUMBLOB NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
 event_id BIGINT UNIQUE, status VARCHAR(20) NOT NULL, confirmed_at DATETIME
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS bin_referral_reward (
 execution_id BIGINT PRIMARY KEY, campaign_id VARCHAR(36) NOT NULL, advertiser_id INT NOT NULL,
 creator_id VARCHAR(128) NOT NULL, currency VARCHAR(8) NOT NULL, fee DECIMAL(14,2) NOT NULL,
 reward DECIMAL(14,2) NOT NULL, status VARCHAR(24) NOT NULL DEFAULT 'review',
 completed_at DATETIME, reversal_ref VARCHAR(128) UNIQUE, settlement_ref VARCHAR(128) UNIQUE, payout_ref VARCHAR(128) UNIQUE, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
 KEY(creator_id,status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
