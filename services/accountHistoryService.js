const accountHistoryModel = require('../models/accountHistoryModel');
const payoutLimit = require('../helpers/payoutChangeLimit');
const db = require('../config/database');

class AccountHistoryModel {
    // Fetch account history or count for a user
    static async fetchAccountHistory(userId, page, perPage) {
        try {
            const start = (page - 1) * perPage; // Calculate offset for pagination
            const accountData = await accountHistoryModel.getAccountData(userId, start, perPage);
            const totalCount = await accountHistoryModel.getAccountCount(userId); // Fetch total count

            return { accountData, totalCount };
        } catch (error) {
            console.error('Error in Account Service:', error.message);
            throw new Error('Failed to fetch Account history data');
        }
    }

    // Change the primary account. With the payout change limit on (helpers/payoutChangeLimit.js), a user who
    // already switched 2 times in the last 30 days gets a request for an admin instead; the current primary
    // account stays in use until it is approved. req is only used for the IP address and browser in the log.
    static async changePrimaryAccount(userId, accountId, req = null) {
        try {
            if (!(await payoutLimit.ready())) {
                await accountHistoryModel.changePrimaryAccount(userId, accountId);
                return { pendingReview: false };
            }

            return await payoutLimit.withUserLock(userId, async () => {
                const fromAcId = await accountHistoryModel.getPrimaryAccountId(userId);

                // Choosing the account that is already primary changes nothing and is not counted.
                if (fromAcId !== null && Number(fromAcId) === Number(accountId)) {
                    await accountHistoryModel.changePrimaryAccount(userId, accountId);
                    return { pendingReview: false };
                }

                const used = await payoutLimit.usedRecently(userId, 'primary');
                if (used >= payoutLimit.LIMITS.primary) {
                    if (await payoutLimit.pendingPrimary(userId)) {
                        const err = new Error('You already have a primary account change waiting for review.');
                        err.statusCode = 400;
                        throw err;
                    }
                    // The same checks as a direct change, so only a change that could be made now is queued.
                    await accountHistoryModel.assertCanMakePrimary(userId, accountId);
                    await payoutLimit.log(req, { userId, acId: accountId, fromAcId, action: 'primary', status: 'pending' });
                    return { pendingReview: true, message: payoutLimit.reviewMessage('primary') };
                }

                await accountHistoryModel.changePrimaryAccount(userId, accountId);
                await payoutLimit.log(req, { userId, acId: accountId, fromAcId, action: 'primary', status: 'applied' });
                return { pendingReview: false };
            });
        } catch (error) {
            if (error.statusCode) throw error;
            console.error('Error in Account Service:', error.message);
            throw new Error('Failed to update primary account');
        }
    }

    // Checked before the OTP email is sent: a second primary switch cannot be queued while one waits.
    static async assertNoWaitingPrimary(userId, accountId) {
        if (!(await payoutLimit.ready())) return;
        const fromAcId = await accountHistoryModel.getPrimaryAccountId(userId);
        if (fromAcId !== null && Number(fromAcId) === Number(accountId)) return;
        if ((await payoutLimit.usedRecently(userId, 'primary')) < payoutLimit.LIMITS.primary) return;
        if (await payoutLimit.pendingPrimary(userId)) {
            const err = new Error('You already have a primary account change waiting for review.');
            err.statusCode = 400;
            throw err;
        }
    }

    static async softDeleteAccount(userId, accountId) {
        try {
            // First check if the account is primary
            const account = await accountHistoryModel.getAccountById(userId, accountId);

            if (!account) {
                const notFound = new Error('Account not found');
                notFound.statusCode = 404;
                throw notFound;
            }

            if (account.primary_account === 1) {
                // Primary account cannot be deleted
                return false;
            }

            // Proceed with soft delete
            const result = await accountHistoryModel.softDeleteAccount(userId, accountId);

            // A deleted account can no longer be approved: close any request still waiting for it.
            if (await payoutLimit.ready()) {
                await db.promise().query(
                    `UPDATE tbl_payout_change_log SET status = 'cancelled', reviewed_at = NOW(), review_note = 'Account deleted by the user'
                      WHERE user_id = ? AND ac_id = ? AND status = 'pending'`,
                    [userId, accountId]
                );
            }
            return result;

        } catch (error) {
            console.error('Error in softDeleteAccount service:', error.message);
            throw error;
        }
    }

    //Get Primary Account Details
    static async getPrimaryAccount(userId) {
        try {
            const primaryAccount = await accountHistoryModel.getPrimaryAccount(userId);

            if (!primaryAccount) {
                return { success: false, message: 'No primary account found' };
            }

            return { success: true, data: primaryAccount };
        } catch (error) {
            console.error('Error in getPrimaryAccount service:', error.message);
            throw new Error('Failed to fetch primary account details');
        }
    }

}

module.exports = AccountHistoryModel;
