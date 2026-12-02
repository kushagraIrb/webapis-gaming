const db = require('../config/database');

// Data the new-user gate decides on (see services/newUserGateService.js).
//
// The registration time ("created") is stored as an IST wall-clock value, but this pool reads DATETIME columns as UTC
// ("timezone: 'Z'"), so any age worked out with JavaScript dates would be 5.5 hours off. Everything time-related is
// therefore done inside MySQL, against an IST "now" string that the caller passes in.

class NewUserGateModel {
    // One row of facts about the user, or null when the user does not exist.
    //
    //  age_seconds            seconds between registration and nowIst
    //  eligible_at            registration + gate hours, as 'YYYY-MM-DD HH:mm:ss' (IST)
    //  owns_match_id          the user already has a Match ID
    //  has_verified_deposit   an admin-verified, non-fake deposit (the dual approval sets verified = 1)
    //  has_admin_deposit      a deposit an admin added for the user (Add W&D or W&D with Screenshot, credit side)
    static async getFacts(userId, nowIst, gateHours) {
        const [rows] = await db.promise().query(
            `SELECT r.id,
                    TIMESTAMPDIFF(SECOND, r.created, ?) AS age_seconds,
                    DATE_FORMAT(DATE_ADD(r.created, INTERVAL ? HOUR), '%Y-%m-%d %H:%i:%s') AS eligible_at,
                    EXISTS (SELECT 1 FROM tbl_user_match_ids m WHERE m.user_id = r.id) AS owns_match_id,
                    EXISTS (SELECT 1 FROM tbl_deposit_list d
                             WHERE d.user_id = r.id AND d.status = 1 AND d.verified = 1 AND d.fake_deposit = 0) AS has_verified_deposit,
                    EXISTS (SELECT 1 FROM tbl_with_dep w
                             WHERE w.user_id = r.id AND w.trans_type = 2 AND w.method IN (1, 2)) AS has_admin_deposit
               FROM tbl_registration r
              WHERE r.id = ?
              LIMIT 1`,
            [nowIst, gateHours, userId]
        );
        if (!rows.length) return null;
        const row = rows[0];
        return {
            // A NULL or zero-date "created" makes TIMESTAMPDIFF return NULL. Keep that as NaN (not 0) so the service
            // fails closed to "review" instead of showing a wait time it cannot work out.
            ageSeconds: row.age_seconds == null ? NaN : Number(row.age_seconds),
            eligibleAt: row.eligible_at,
            ownsMatchId: Boolean(row.owns_match_id),
            hasVerifiedDeposit: Boolean(row.has_verified_deposit),
            hasAdminDeposit: Boolean(row.has_admin_deposit),
        };
    }

    // True when the user was unlocked before (see sql/20261202-new-user-gate-unlock.sql).
    static async isUnlocked(userId) {
        const [rows] = await db.promise().query(
            'SELECT 1 FROM tbl_new_user_gate_unlock WHERE user_id = ? LIMIT 1',
            [userId]
        );
        return rows.length > 0;
    }

    // Remembers that the user qualified. Safe to call twice.
    static async saveUnlock(userId, reason, nowIst) {
        await db.promise().query(
            'INSERT IGNORE INTO tbl_new_user_gate_unlock (user_id, unlocked_at, reason) VALUES (?, ?, ?)',
            [userId, nowIst, reason]
        );
    }
}

module.exports = NewUserGateModel;
