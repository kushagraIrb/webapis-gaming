-- New-user gate for Match ID and Transfer (webapis-gaming: services/newUserGateService.js).
--
-- A user may request a Match ID or a Transfer only when 24 hours have passed since registration AND an admin has
-- approved or added a deposit for them (or they already own a Match ID). Once a user qualifies they stay unlocked,
-- even if an admin later revokes the deposit approval. This table remembers that: one row per unlocked user,
-- written the first time the gate finds the user eligible.
--
-- The gate keeps working if this table does not exist yet (it then checks the rules live every time and logs one
-- warning), so this can be run before or after the code is deployed. Safe to run twice.
--
-- reason:  owns_match_id | qualified
-- All times are IST, like the rest of the app.
--
-- Switch for the gate itself (not in this table): environment variable MATCH_ID_GATE_MODE of the user API
--   enforce (default) = block;  log = never block, only log who would have been blocked;  off = gate disabled.

CREATE TABLE IF NOT EXISTS tbl_new_user_gate_unlock (
  user_id     INT UNSIGNED NOT NULL,
  unlocked_at DATETIME NOT NULL,
  reason      VARCHAR(30) NOT NULL,
  PRIMARY KEY (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
