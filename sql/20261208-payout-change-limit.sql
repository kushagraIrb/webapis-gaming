-- Payout detail change limit: in any 30 days a user may add 2 bank accounts and switch their primary
-- account 2 times on their own. Further changes are saved as "waiting for review" and only take effect
-- when an admin approves them (admin panel: Bank Administration -> Payout Change Requests).
--
-- tbl_payout_change_log   one row per payout change by a user, from the day this is run.
--   action       'add' (new bank account) or 'primary' (switch primary account). Deletes are not limited.
--   status       'applied'   done at once (within the limit)
--                'pending'   over the limit, waiting for an admin
--                'approved'  approved by an admin and done
--                'rejected'  refused by an admin
--                'cancelled' the user deleted the waiting account themselves
--   exempt       1 = the user's very first bank account, never counted
--   from_ac_id   for 'primary': the account that was primary when asked (shown to the reviewer)
--
-- tbl_user_account.review_status
--   'approved' every existing account and every account added within the limit
--   'pending'  added over the limit: listed for the user, but cannot be made primary until approved
--   'rejected' refused by an admin (the account is also soft deleted)
--
-- Safe to run twice. The user API and the admin API both keep working (without the limit) until it is run.
CREATE TABLE IF NOT EXISTS tbl_payout_change_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id INT NOT NULL,
  ac_id INT NULL,
  from_ac_id INT NULL,
  action VARCHAR(10) NOT NULL,
  status VARCHAR(10) NOT NULL,
  exempt TINYINT(1) NOT NULL DEFAULT 0,
  ip_address VARCHAR(45) NULL,
  browser VARCHAR(512) NULL,
  created_at DATETIME NOT NULL,
  reviewed_by INT NULL,
  reviewed_at DATETIME NULL,
  review_note VARCHAR(255) NULL,
  PRIMARY KEY (id),
  KEY idx_pcl_user_action_time (user_id, action, created_at),
  KEY idx_pcl_status_time (status, created_at),
  KEY idx_pcl_ac (ac_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @s = IF((SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tbl_user_account' AND COLUMN_NAME = 'review_status') = 0,
  'ALTER TABLE tbl_user_account ADD COLUMN review_status VARCHAR(10) NOT NULL DEFAULT ''approved''', 'SELECT ''review_status already there'' AS note');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
