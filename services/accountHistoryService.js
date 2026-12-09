const accountHistoryModel = require('../models/accountHistoryModel');
const payoutLimit = require('../helpers/payoutChangeLimit');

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

    // Fetch account history or count for a user
    static async changePrimaryAccount(userId, accountId) {
        try {
            return await accountHistoryModel.changePrimaryAccount(userId, accountId);
        } catch (error) {
            if (error.statusCode) throw error;
            console.error('Error in Account Service:', error.message);
            throw new Error('Failed to update primary account');
        }
    }

    // Bank account change limit (helpers/payoutChangeLimit.js): 2 deletes in 30 days. The count and the delete run
    // under one per-user lock; only a delete that was made is counted. req is only used for the IP address and browser.
    static async softDeleteAccount(userId, accountId, req = null) {
        if (await payoutLimit.ready()) {
            return payoutLimit.withUserLock(userId, async () => {
                await payoutLimit.assertAllowed(userId, 'delete');
                const result = await this.deleteAccount(userId, accountId);
                if (result !== false) await payoutLimit.log(req, { userId, acId: accountId, action: 'delete' });
                return result;
            });
        }
        return this.deleteAccount(userId, accountId);
    }

    static async deleteAccount(userId, accountId) {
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