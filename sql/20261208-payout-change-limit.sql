-- Bank account change limit: in any 30 days a user may add 2 bank accounts and delete 2 bank accounts.
-- A change over that is refused (no admin review). A user's very first bank account is not counted.
-- Primary account switches are not limited (the 24 hour rule for new accounts stays as it is).
--
-- tbl_payout_change_log   one row per add or delete a user makes, from the day this is run.
--   action   'add' or 'delete'
--   status   'applied'
--   exempt   1 = the user's very first bank account, never counted
--
-- Safe to run twice. The user API works exactly as before (no limit) until this is run.
CREATE TABLE IF NOT EXISTS tbl_payout_change_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id INT NOT NULL,
  ac_id INT NULL,
  action VARCHAR(10) NOT NULL,
  status VARCHAR(10) NOT NULL,
  exempt TINYINT(1) NOT NULL DEFAULT 0,
  ip_address VARCHAR(45) NULL,
  browser VARCHAR(512) NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY idx_pcl_user_action_time (user_id, action, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
