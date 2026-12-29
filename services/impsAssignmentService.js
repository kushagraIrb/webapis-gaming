const model = require('../models/bankAssignmentModel');
const featureModel = require('../models/featureModel');
const bankAssignmentService = require('./bankAssignmentService');
const { rankAccounts } = require('../utils/bankAssignmentRank');
const { METHODS, hasDepositMethod } = require('../helpers/depositMethod');
const { logger } = require('../logger');
const db = require('../config/database');

// Which IMPS account a user is shown. Same ranges, universal accounts and 20% rule as UPI, with these differences:
//   * an account is held by ONE user at a time; another user's account is never shown
//   * an account the user paid into before comes first
//   * the daily limit is strict: the day total plus this amount must fit in it
//   * there is no "switch account" and no list of earlier accounts
// All IMPS selections run one after the other (lockImps), and the unique key on exclusive_bank_id backs that up.

const UNAVAILABLE = 'IMPS is not available right now, please use UPI';

// IMPS is only offered from this amount up (the Make Deposit page shows the same rule, in English and Hindi)
const IMPS_MIN_AMOUNT = 1000;

const paise = (rupees) => Math.round(Number(rupees) * 100);

function unavailable() {
    const err = new Error(UNAVAILABLE);
    err.statusCode = 503;
    err.code = 'IMPS_UNAVAILABLE';
    return err;
}

// Room for `amount` today. An IMPS account without a limit is treated as not set up.
const fits = (account, amount) =>
    account.dailyLimit != null && paise(account.dayTotal) + paise(amount) <= paise(account.dailyLimit);

class ImpsAssignmentService {
    // The accounts of the range this amount falls in, with their day totals. `own` is the user's current hold, whose
    // amount is left out so that it does not count against the user themselves.
    static async rangeFor(conn, amount, clock, own) {
        const range = await model.findRangeForAmount(conn, amount, METHODS.IMPS);
        if (!range) return { accounts: [], rangeId: null };
        const accounts = await model.rangeAccounts(conn, range.id, clock.today, clock.now, METHODS.IMPS);
        if (own) {
            for (const a of accounts) {
                if (a.bankId === own.bank_id) a.dayTotal -= Number(own.amount);
            }
        }
        return { accounts, rangeId: range.id };
    }

    static async pickAccount(conn, userId, amount, settings, clock) {
        const busy = new Set(await model.impsBusyBankIds(conn, userId));
        const used = await model.impsUsedBankIds(conn, userId); // most recently paid first
        const { accounts } = await this.rangeFor(conn, amount, clock);
        const usable = accounts.filter((a) => !busy.has(a.bankId) && fits(a, amount));

        const previous = used.find((bankId) => usable.some((a) => a.bankId === bankId));
        if (previous) return { bankId: previous, universal: false };

        const rangeTotal = accounts.reduce((sum, a) => sum + a.dayTotal, 0);
        const ranked = rankAccounts(usable, rangeTotal, {
            balancePercent: settings.balance_percent,
            minVolume: settings.min_volume_amount,
        });
        if (ranked.length > 0) return { bankId: ranked[0].bankId, universal: false };

        // nothing in the range: a free universal account, one the user knows if there is one
        const universal = (await model.universalAccounts(conn, METHODS.IMPS)).filter((a) => !busy.has(a.bankId));
        const known = used.find((bankId) => universal.some((a) => a.bankId === bankId));
        if (known) return { bankId: known, universal: true };
        const oldest = rankAccounts(universal, 0, { minVolume: Infinity });
        return oldest.length > 0 ? { bankId: oldest[0].bankId, universal: true } : null;
    }

    // Can the account the user already holds stay for this amount?
    static async keeps(conn, live, amount, clock) {
        const state = await model.getAccountState(conn, live.bank_id);
        if (!state || state.bankStatus !== 1 || state.method !== METHODS.IMPS || !state.role) return false;
        if (state.role === 'UNIVERSAL') return Number(live.amount) === amount;
        const { accounts, rangeId } = await this.rangeFor(conn, amount, clock, live);
        if (rangeId !== state.rangeId) return false;
        const mine = accounts.find((a) => a.bankId === live.bank_id);
        return Boolean(mine && fits(mine, amount));
    }

    static async describe(conn, assignmentRow, extra = {}) {
        const state = await model.getAccountState(conn, assignmentRow.bank_id);
        return {
            assignment_id: assignmentRow.id,
            method: METHODS.IMPS,
            bank: await model.getBank(conn, assignmentRow.bank_id),
            previous: [],
            is_universal: Boolean(state && state.role === 'UNIVERSAL'),
            can_switch: false,
            valid_until: assignmentRow.valid_until,
            ...extra,
        };
    }

    // Should the deposit page offer IMPS to this user at all?
    static async offered(userId) {
        if (!(await hasDepositMethod(db.promise()))) return false;
        // REMOVE after retire: feature bank_assignment
        if (!(await featureModel.isLiveForUser(bankAssignmentService.FEATURE_KEY, userId))) return false;
        return model.impsIsSetUp();
    }

    // Throws IMPS_UNAVAILABLE when there is nothing to show (also before the migration has run, or while the feature
    // is not launched for this user). IMPS never falls back to the old rotation.
    static async assign(userId, rawAmount) {
        const amount = bankAssignmentService.parseAmount(rawAmount);
        if (amount < IMPS_MIN_AMOUNT) {
            const err = unavailable();
            err.statusCode = 400;
            err.message = 'IMPS is available only for deposits above ₹1,000.';
            throw err;
        }
        if (!(await hasDepositMethod(db.promise()))) throw unavailable();
        // REMOVE after retire: feature bank_assignment
        if (!(await featureModel.isLiveForUser(bankAssignmentService.FEATURE_KEY, userId))) throw unavailable();

        const settings = await model.getSettings();
        const clock = bankAssignmentService.impsClock(settings);

        const data = await bankAssignmentService.withTransaction(userId, async (conn) => {
            await model.lockImps(conn); // first, before any row is touched
            await model.expireStale(conn, userId, clock.now);
            await model.releaseStaleImpsHolds(conn, clock.now);

            const live = await model.findLiveAssignment(conn, userId, clock.now, false, METHODS.IMPS);
            let chain = { chainId: null, hardUntil: clock.newHardUntil };
            if (live) {
                if (await this.keeps(conn, live, amount, clock)) {
                    await model.touchAssignment(conn, live.id, { now: clock.now, validUntil: clock.validUntil(live.hard_until), amount });
                    return this.describe(conn, await model.getAssignment(conn, live.id, userId));
                }
                await model.releaseImpsHold(conn, live.id, 'REPLACED');
                chain = { chainId: live.chain_id, hardUntil: live.hard_until };
            }

            const picked = await this.pickAccount(conn, userId, amount, settings, clock);
            // the release above is still committed: an account that cannot be kept is freed for others
            if (!picked) return null;

            const id = await model.insertAssignment(conn, {
                userId, bankId: picked.bankId, amount, source: picked.universal ? 'UNIVERSAL' : 'AUTO',
                chainId: chain.chainId, tried: null, now: clock.now, nowMs: clock.nowMs,
                validUntil: clock.validUntil(chain.hardUntil), hardUntil: chain.hardUntil, method: METHODS.IMPS,
            });
            const row = await model.getAssignment(conn, id, userId);
            return this.describe(conn, row, live ? { replaced: 'ACCOUNT_CHANGED' } : {});
        });

        if (!data) {
            logger.warn(`impsAssignment: no free account user=${userId} amount=${amount}`);
            throw unavailable();
        }
        return data;
    }
}

module.exports = ImpsAssignmentService;
