const db = require('../config/database');
const moment = require('moment');
const mustChange = require('../helpers/mustChangePassword');
const primaryLock = require('../helpers/primaryLock');

// The one-account-per-user rule is lifted: a user can add more accounts again (the bank account
// OTP still applies). To bring the rule back, set this to true (the panel has the same constant in
// src/components/AddAccountForm.tsx).
const SINGLE_ACCOUNT_ONLY = false;

// OTP expiry and attempt limit need two columns (see sql/20261110-otp-expiry-and-attempts.sql).
// They are used as soon as the columns exist, so the code can ship before or after the migration.
const OTP_VALID_MINUTES = 5;
const OTP_MAX_ATTEMPTS = 5;
let otpGuardColumns = { exists: false, checkedAt: 0 };

async function hasOtpGuardColumns() {
    if (otpGuardColumns.exists || Date.now() - otpGuardColumns.checkedAt < 60000) {
        return otpGuardColumns.exists;
    }
    const [rows] = await db.promise().query("SHOW COLUMNS FROM otp_verified WHERE Field IN ('created_at', 'attempts')");
    otpGuardColumns = { exists: rows.length === 2, checkedAt: Date.now() };
    return otpGuardColumns.exists;
}

class UserModel {
    // Fetch user details based on jwt token
    static async fetchUserDetailsByJwtToken(userId) {
        try {
            const query = `
                SELECT 
                    r.id, r.first_name, r.last_name, r.email, r.phone, 
                    r.pincode, r.state, r.profile_image, r.traffic_source, r.attr, r.status, r.ip_status,
                    r.created AS created_at,
                    b.league_name 
                FROM tbl_registration AS r
                LEFT JOIN tbl_bonus_league AS b ON r.bonus_league_id = b.id
                WHERE r.id = ?
            `;
            const [result] = await db.promise().query(query, [userId]);
            return result[0] || null;
        } catch (error) {
            throw new Error('Database query error');
        }
    }

    static async getBonusIdByUserId(userId) {
        try {
            const query = `SELECT bonus_league_id FROM tbl_registration WHERE id = ?`;
            const [rows] = await db.promise().query(query, [userId]);
            return rows.length ? rows[0] : null;
        } catch (error) {
            console.error('Error fetching user:', error);
            throw new Error('Error fetching user.');
        }
    }

    // Fetch user's current tokens
    static async fetchTokens(userId) {
        try {
            const query = `SELECT session_token, refresh_token FROM tbl_registration WHERE id = ?`;
            const [result] = await db.promise().query(query, [userId]);
            return result[0] || null;
        } catch (error) {
            throw new Error('Database query error');
        }
    }

    // Update session token (access token) in the database
    static async regenerateAccessToken(userId, newAccessToken) {
        try {
            const query = `UPDATE tbl_registration SET session_token = ? WHERE id = ?`;
            await db.promise().execute(query, [newAccessToken, userId]);
        } catch (error) {
            throw new Error('Database update error');
        }
    }

    static async findUserByEmail(email) {
        const [result] = await db.promise().query(
            `SELECT * FROM tbl_registration WHERE LOWER(email) = LOWER(?)`,
            [email]
        );
        return result;
    }

    static async findUserByGoogleId(googleId) {
        const [result] = await db.promise().query(
            `SELECT * FROM tbl_registration WHERE google_id = ? LIMIT 1`,
            [googleId]
        );
        return result[0] || null;
    }

    static async linkGoogleAccount(userId, googleId) {
        const [result] = await db.promise().query(
            `UPDATE tbl_registration
             SET google_id = ?, auth_provider = 'google', modified = ?
             WHERE id = ?`,
            [googleId, moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss"), userId]
        );
        return result;
    }

    static async createGoogleUser({ firstName, lastName, email, hashedPassword, phone, googleId, ipAddress }) {
        const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");
        const [result] = await db.promise().query(
            `INSERT INTO tbl_registration
             (first_name, last_name, email, password, phone, pincode, state,
              is_eighteen, is_verified, isRefer, user_status, created, modified,
              ip_address, status, ip_status, bonus_league_id, google_id, auth_provider)
             VALUES (?, ?, ?, ?, ?, NULL, NULL, 1, 1, 0, 'active', ?, ?, ?, 1, 1, 1, ?, 'google')`,
            [firstName, lastName || null, email, hashedPassword, phone, istTime, istTime, ipAddress, googleId]
        );
        return result;
    }

    static async findUserByPhone(phone) {
        const [result] = await db.promise().query(
            `SELECT * FROM tbl_registration WHERE phone = ?`,
            [phone]
        );
        return result;
    }

    static async findUserById(userId) {
        const [result] = await db.promise().query(
            `SELECT * FROM tbl_registration WHERE id = ?`,
            [userId]
        );
        return result;
    }

    static async getUserByIdAndEmail(userId, email) {
        try {
            const query = `SELECT * FROM tbl_registration WHERE id = ? AND email = ?`;
            const [rows] = await db.promise().query(query, [userId, email]);
            return rows.length ? rows[0] : null;
        } catch (error) {
            console.error('Error fetching user:', error);
            throw new Error('Error fetching user.');
        }
    }

    static async saveOtp(email, phone, otp) {
        const query = `INSERT INTO otp_verified (email, phone, otp, otp_type) VALUES(?, ?, ?, ?)`;
        const [result] = await db.promise().query(query, [email, phone, otp, 1]);
        return result.insertId;
    }

    static async fetchState(pincode) {
        const [result] = await db.promise().query(
            `SELECT state_name FROM tbl_states_pincode WHERE pincode = ? LIMIT 1`,
            [pincode]
        );
        return result.length > 0 ? result[0].state_name : null;
    }

    static async findCouponByCode(refer_to) {
        const [result] = await db.promise().query(
            `SELECT code,price,is_admin FROM tbl_coupon_code WHERE is_delete = ? AND status=? AND code = ?`,
            [1, 1, refer_to]
        );
        return result[0] || null;
    }

    static async getReferalamount() {
        const [result] = await db.promise().query(
            'SELECT bonus_amount FROM tbl_referral_bonus WHERE status = 1'
        );
        return result[0] || null;
    }

    static async findUserByReferralCode(refer_to) {
        const [result] = await db.promise().query(
            `SELECT id FROM tbl_registration WHERE referral_code = ?`,
            [refer_to]
        );
        return result[0] || null;
    }

    static async CalculateBonusByUID(userId) {
        // Step 1: Get the maximum `bonus_id` for the given `user_id`
        const [result] = await db.promise().query(
            `SELECT MAX(bonus_id) AS bonus_id FROM tbl_bonus_history WHERE user_id = ?`,
            [userId]
        );

        // Step 2: If a bonus_id is found, fetch the `total_bonus` for that `bonus_id`
        if (result && result[0] && result[0].bonus_id) {
            const [bonusResult] = await db.promise().query(
                `SELECT total_bonus FROM tbl_bonus_history WHERE bonus_id = ?`,
                [result[0].bonus_id]
            );

            // Step 3: Return the total bonus or 0 if no bonus is found
            if (bonusResult && bonusResult.length > 0) {
                return bonusResult[0].total_bonus;
            } else {
                return 0;
            }
        }

        // If no bonus_id found, return 0
        return 0;
    }

    static async checkUserNameExists(firstName, lastName, userId = null) {
        let query, params;

        if (lastName) {
            query = `
                SELECT COUNT(*) AS count 
                FROM tbl_registration 
                WHERE first_name = ? AND last_name = ?
            `;
            params = [firstName, lastName];
        } else {
            query = `
                SELECT COUNT(*) AS count 
                FROM tbl_registration 
                WHERE first_name = ? AND (last_name IS NULL OR last_name = '')
            `;
            params = [firstName];
        }

        // If it's an existing user, exclude their own record
        if (userId) {
            query += ` AND id != ?`;
            params.push(userId);
        }

        const [rows] = await db.promise().query(query, params);
        return rows[0].count > 0;
    }

    static async updateUserName(userId, firstName, lastName) {
        const query = `
            UPDATE tbl_registration 
            SET first_name = ?, last_name = ?
            WHERE id = ?
        `;
        const [result] = await db.promise().query(query, [firstName, lastName, userId]);
        return result.affectedRows > 0;
    }

    static async checkOtp(email, phone, otp) {
        const guarded = await hasOtpGuardColumns();
        const query = guarded
            ? `SELECT id, otp, attempts, TIMESTAMPDIFF(MINUTE, created_at, NOW()) AS age_minutes
               FROM otp_verified WHERE email = ? AND phone = ? ORDER BY id DESC LIMIT 1`
            : `SELECT id, otp FROM otp_verified WHERE email = ? AND phone = ? ORDER BY id DESC LIMIT 1`;
        const [result] = await db.promise().query(query, [email, phone]);

        if (result.length === 0) {
            return false;
        }
        const row = result[0];

        if (guarded) {
            // Expired, or too many wrong guesses already: the code is dead whatever is typed.
            if (row.age_minutes === null || row.age_minutes >= OTP_VALID_MINUTES || row.attempts >= OTP_MAX_ATTEMPTS) {
                return false;
            }
        }

        if (row.otp !== String(otp)) {
            if (guarded) {
                await db.promise().query('UPDATE otp_verified SET attempts = attempts + 1 WHERE id = ?', [row.id]);
            }
            return false;
        }
        return true;
    }

    static async createUser(firstName, lastName, email, hashedPassword, phone, pincode, userState, isEighteen, isRefer = 0, userRefcode = null, adminRefcode = null, ipAddress) {
        // Get the current time in IST
        const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");

        let query = `INSERT INTO tbl_registration 
            (first_name, email, password, phone, pincode, state, is_eighteen, is_verified, isRefer, isRefer_to, admin_referral, user_status, created, modified, ip_address, status, ip_status, bonus_league_id) 
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

        let queryParams = [firstName, email, hashedPassword, phone, pincode, userState, isEighteen, 1, isRefer, userRefcode, adminRefcode, "active", istTime, istTime, ipAddress, 1, 1, 1];

        if (lastName) {
            query = `INSERT INTO tbl_registration 
                (first_name, last_name, email, password, phone, pincode, state, is_eighteen, is_verified, isRefer, isRefer_to, admin_referral, user_status, created, modified, ip_address, status, ip_status, bonus_league_id) 
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

            queryParams = [firstName, lastName, email, hashedPassword, phone, pincode, userState, isEighteen, 1, isRefer, userRefcode, adminRefcode, "active", istTime, istTime, ipAddress, 1, 1, 1];
        }

        const [result] = await db.promise().query(query, queryParams);
        return result;
    }

    static async updateUser(LastUserID, arrData) {
        const [result] = await db.promise().query(
            `UPDATE tbl_registration SET referral_code = ? WHERE id = ?`,
            [arrData.referral_code, LastUserID]

        );
        return result;
    }

    static async insertReferralHistory(referralAmount, referalUid, refertoUid, adminRefcode) {
        // Get the current time in IST
        const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");

        const [result] = await db.promise().query(
            `INSERT INTO tbl_referral_history (referal_amount, referal_uid, referto_uid, admin_referral, modified) VALUES (?, ?, ?, ?, ?)`,
            [referralAmount, referalUid, refertoUid, adminRefcode, istTime]
        );
        return result.insertId;
    }

    // Insert bonus history into the database
    static async insertBonusHistory(referaalId, userId, creditBonus, totalBonus, bonusType, bonusStatus, adminRefcode) {
        // Get the current time in IST
        const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");

        const [result] = await db.promise().query(
            `INSERT INTO tbl_bonus_history (rid, user_id, credit_bonus, total_bonus, bonus_type, bonus_status, admin_referral, created_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [referaalId, userId, creditBonus, totalBonus, bonusType, bonusStatus, adminRefcode, istTime]
        );
        return result;
    }

    static getLoginQuery(phone) {
        return {
            sql: 'SELECT * FROM tbl_registration WHERE phone = ?',
            params: [String(phone)]
        };
    }

    // static async updateSessionToken(userId, accessToken, refreshToken) {
    //     const query = `UPDATE tbl_registration SET session_token = ?, refresh_token = ? WHERE id = ?`;
    //     return db.execute(query, [accessToken, refreshToken, userId]);
    // }
    
    static async updateSessionToken(userId, accessToken, refreshToken) {
        const query = `UPDATE tbl_registration SET session_token = ?, refresh_token = ? WHERE id = ?`;
        // ADDED await and .promise()
        const [result] = await db.promise().execute(query, [accessToken, refreshToken, userId]);
        return result;
    }
    
    // DISABLED for now: this wrote the raw password the user typed into temp_login_log.
    // The method stays so the callers keep working; it just does not write anything.
    // To turn it back on, uncomment the block below (better: without the password column).
    static async insertinLog(logData) {
        return null;

        // const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");
        //
        // const [result] = await db.promise().query(
        //     `INSERT INTO temp_login_log
        //     (phone, password, result, query, ip_address, browser_info, api_response, created_at)
        //     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        //     [
        //         logData.phone,
        //         logData.password,
        //         logData.result,
        //         logData.query,
        //         logData.ip_address,
        //         logData.browser_info,
        //         logData.api_response,
        //         istTime
        //     ]
        // );
        //
        // return result;
    }

    // static async insertinLog(logData) {
    //     // Get the current time in IST
    //     const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");

    //     const [result] = await db.promise().query(
    //         `INSERT INTO temp_login_log (phone, password, result, query, ip_address, browser_info, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    //         [logData.phone, logData.password, logData.result, logData.query, logData.ip_address, logData.browser_info, istTime]
    //     );
    //     return result;
    // }

    static async updateUserIpAddress(ipAddress, phone) {
        try {
            const [result] = await db.promise().query(
                `UPDATE tbl_registration SET ip_address = ? WHERE phone = ?`,
                [ipAddress, phone]
            );
            return result;
        } catch (error) {
            console.error('Error updating user IP address:', error);
            throw new Error('Error updating user IP address');
        }
    }

    static async fetchBonusLeagueInfo(userId) {
        try {
            // Step 1: Get bonus_league_id from tbl_registration
            const leagueQuery = `SELECT bonus_league_id FROM tbl_registration WHERE id = ?`;
            const [leagueResult] = await db.promise().query(leagueQuery, [userId]);

            if (!leagueResult.length || !leagueResult[0].bonus_league_id) {
                return null; // Return null if no league ID found
            }

            const bonusLeagueId = leagueResult[0].bonus_league_id;

            // Step 2: Get league_name from tbl_bonus_league using bonus_league_id
            const nameQuery = `SELECT league_name FROM tbl_bonus_league WHERE id = ?`;
            const [nameResult] = await db.promise().query(nameQuery, [bonusLeagueId]);

            return nameResult.length ? nameResult[0].league_name : null;
        } catch (error) {
            console.error('Error updating user IP address:', error);
            throw new Error('Error fetching bonus league info');
        }
    }

    static async TotalEarnAmount(userId) {
        try {
            const query = `SELECT SUM(credit_amount) AS total_earnings FROM tbl_transaction_history WHERE user_id = ? AND t_status = 'Win'`;
            const [result] = await db.promise().query(query, [userId]);
            return result[0]?.total_earnings || 0; // Default to 0 if no earnings found
        } catch (error) {
            throw new Error('Error fetching total earnings');
        }
    }

    static async TotalReferralAmount(userId) {
        try {
            const query = `SELECT SUM(referal_amount) AS total_referal_earnings FROM tbl_referral_history WHERE referto_uid = ?`;
            const [result] = await db.promise().query(query, [userId]);
            return result[0]?.total_referal_earnings || 0; // Default to 0 if no earnings found
        } catch (error) {
            throw new Error('Error fetching total earnings');
        }
    }

    static async changeUserPassword(hashedPassword, userId) {
        try {
            // Clearing both tokens invalidates every existing device session.
            // The user now has a password of their own: an admin-set one no longer has to be changed.
            const clearMustChange = (await mustChange.columnReady()) ? ', must_change_password = 0' : '';
            const query = `UPDATE tbl_registration SET password = ?, session_token = NULL, refresh_token = NULL${clearMustChange} WHERE id = ?`;
            const [result] = await db.promise().query(query, [hashedPassword, userId]);
            return result;
        } catch (error) {
            console.error('Error updating user password:', error);
            throw new Error('Error updating user password');
        }
    }

    static async updateProfile(userId, profileData) {
        // Get the current time in IST
        const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");

        let query = `UPDATE tbl_registration SET first_name = ?, profile_image = ?, modified = ?`;
        let queryParams = [profileData.first_name, profileData.profile_image, istTime];

        if (profileData.last_name) {
            query += `, last_name = ?`;
            queryParams.push(profileData.last_name);
        }

        query += ` WHERE id = ?`;
        queryParams.push(userId);

        const [result] = await db.promise().query(query, queryParams);
        return result;
    }

    // Read-only version of the SINGLE_ACCOUNT_ONLY rule, so a bank account OTP is not sent for an
    // account that addAccount below would refuse. addAccount still makes the real, atomic check.
    static async isAddAccountBlocked(userId) {
        if (!SINGLE_ACCOUNT_ONLY) return false;
        const [rows] = await db.promise().query(
            'SELECT 1 FROM tbl_user_account WHERE user_id = ? AND is_soft_deleted = 0 LIMIT 1',
            [userId]
        );
        return rows.length > 0;
    }

    // options.pendingReview: the user is over the payout change limit (helpers/payoutChangeLimit.js). The account is
    // saved with review_status 'pending' and is never primary; an admin approves or rejects it.
    static async addAccount(userId, accountData, options = {}) {
        const pendingReview = !!options.pendingReview;
        // TEMPORARY: while SINGLE_ACCOUNT_ONLY is true, a user who already has an account
        // cannot add another. The check and the insert are one statement, so two quick
        // clicks cannot both get through. To lift the rule, set it to false (or remove the block).
        if (SINGLE_ACCOUNT_ONLY) {
            const istNow = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");
            const [inserted] = await db.promise().query(
                `INSERT INTO tbl_user_account
                 (user_id, bank_name, account_number, ifsc, ac_holder_name, account_type, addhar_number, upi_id, phone_pay, g_pay, paytm, primary_account, modified)
                 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?
                 FROM DUAL
                 WHERE NOT EXISTS (
                     SELECT 1 FROM tbl_user_account WHERE user_id = ? AND is_soft_deleted = 0
                 )`,
                [
                    userId, accountData.bank_name, accountData.account, accountData.ifsc_code,
                    accountData.holder_name, accountData.account_type, accountData.addhar_number,
                    accountData.upi_id, accountData.phone_pay, accountData.g_pay, accountData.paytm,
                    istNow, userId,
                ]
            );
            if (inserted.affectedRows === 0) {
                return { blocked: true, affectedRows: 0 };
            }
            // Any older (deleted) accounts of this user must not stay primary.
            await db.promise().query(
                `UPDATE tbl_user_account SET primary_account = 0 WHERE user_id = ? AND ac_id <> ?`,
                [userId, inserted.insertId]
            );
            return inserted;
        }

        // A new account becomes primary at once only when the user has no primary account (their first
        // one). Otherwise it is added as a normal account and may be made primary after 24 hours (see
        // helpers/primaryLock.js); the existing primary account keeps being used for withdrawals.
        // The check and the insert are one statement, so two quick clicks cannot both become primary.
        const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");
        const lockOn = await primaryLock.columnReady();
        const noPrimary = `NOT EXISTS (SELECT 1 FROM tbl_user_account WHERE user_id = ? AND is_soft_deleted = 0 AND primary_account = 1)`;
        const [insertResult] = await db.promise().query(
            `INSERT INTO tbl_user_account
             (user_id, bank_name, account_number, ifsc, ac_holder_name, account_type, addhar_number, upi_id, phone_pay, g_pay, paytm, primary_account, modified${lockOn ? ', primary_allowed_at' : ''}${pendingReview ? ', review_status' : ''})
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${pendingReview ? '0' : noPrimary}, ?${lockOn ? `, IF(${noPrimary}, NULL, DATE_ADD(NOW(), INTERVAL ${primaryLock.LOCK_HOURS} HOUR))` : ''}${pendingReview ? ", 'pending'" : ''}
             FROM DUAL`,
            [
                userId, accountData.bank_name, accountData.account, accountData.ifsc_code,
                accountData.holder_name, accountData.account_type, accountData.addhar_number,
                accountData.upi_id, accountData.phone_pay, accountData.g_pay, accountData.paytm,
                ...(pendingReview ? [] : [userId]), istTime,
                ...(lockOn ? [userId] : []),
            ]
        );

        const [[added]] = await db.promise().query(
            'SELECT primary_account FROM tbl_user_account WHERE ac_id = ?',
            [insertResult.insertId]
        );
        const isPrimary = !!added && added.primary_account === 1;
        if (isPrimary) {
            // Any older (deleted) accounts of this user must not stay primary.
            await db.promise().query(
                'UPDATE tbl_user_account SET primary_account = 0 WHERE user_id = ? AND ac_id <> ?',
                [userId, insertResult.insertId]
            );
        }
        return { ...insertResult, isPrimary, primaryLockHours: !isPrimary && lockOn ? primaryLock.LOCK_HOURS : 0 };
    }

    static async fetchAccountDetails(userId) {
        const query = `SELECT * FROM tbl_user_account WHERE user_id = ? AND primary_account = 1 AND is_soft_deleted = 0 ORDER BY ac_id DESC LIMIT 1`;

        const [result] = await db.promise().query(query, [userId]);
        return result;
    }

    static async findUserByRefreshToken(refreshToken) {
        const query = `SELECT id FROM tbl_registration WHERE refresh_token = ?`;
        const [result] = await db.promise().query(query, [refreshToken]);
        return result[0] || null;
    }

    static async clearRefreshToken(userId) {
        // session_token is what every request is checked against, so it must be cleared too.
        const query = `UPDATE tbl_registration SET refresh_token = NULL, session_token = NULL WHERE id = ?`;
        await db.promise().query(query, [userId]);
    }
}

module.exports = UserModel;
