const moment = require('moment-timezone');
const model = require('../models/bankAssignmentModel');
const featureModel = require('../models/featureModel');
const bankAssignmentService = require('./bankAssignmentService');
const { rankAccounts } = require('../utils/bankAssignmentRank');
const { METHODS, IMPS_MIN_AMOUNT, hasDepositMethod } = require('../helpers/depositMethod');
const { logger } = require('../logger');
const db = require('../config/database');

// Which IMPS account a user is shown. Same ranges, universal accounts, 20% rule, "switch account" and earlier-accounts
// list as UPI, each with its own IMPS settings. The differences:
//   * the daily limit is strict: the amount must fit in it
//   * many users can be shown the same account while its limit has room for the amounts they are holding
//   * when the held amounts fill every account of the range, the choice is made again (20% rule) from the money
//     actually received, before the universal account is used
//   * an account the user paid into before comes first while there is room
// All IMPS selections run one after the other (lockImps).

const UNAVAILABLE = 'Use UPI. IMPS is not available at the moment.';

const paise = (rupees) => Math.round(Number(rupees) * 100);

function unavailable(message = UNAVAILABLE) {
    const err = new Error(message);
    err.statusCode = 503;
    err.code = 'IMPS_UNAVAILABLE';
    return err;
}

// Room for `amount` today. An IMPS account without a limit is treated as not set up.
const fits = (account, amount) =>
    account.dailyLimit != null && paise(account.dayTotal) + paise(amount) <= paise(account.dailyLimit);

const expired = () => bankAssignmentService.fail(
    409, 'ASSIGNMENT_EXPIRED', 'This bank account is no longer reserved for you. Please start again.'
);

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

    // The accounts of a range that may be given for this amount. First counting what other users are holding; only when
    // that leaves none, counting just the money received (`received` is then true, and dayTotal is that money).
    static candidates(accounts, amount, tried) {
        const open = (list) => list.filter((a) => !tried.includes(a.bankId) && fits(a, amount));
        const withHolds = open(accounts);
        if (withHolds.length > 0) return { usable: withHolds, all: accounts, received: false };
        const all = accounts.map((a) => ({ ...a, dayTotal: a.counted }));
        return { usable: open(all), all, received: true };
    }

    static async pickAccount(conn, userId, amount, tried, settings, clock) {
        const used = await model.impsUsedBankIds(conn, userId); // most recently paid first
        const { accounts } = await this.rangeFor(conn, amount, clock);
        const { usable, all, received } = this.candidates(accounts, amount, tried);

        if (!received) {
            const previous = used.find((bankId) => usable.some((a) => a.bankId === bankId));
            if (previous) return { bankId: previous, universal: false };
        }

        const rangeTotal = all.reduce((sum, a) => sum + a.dayTotal, 0);
        const ranked = rankAccounts(usable, rangeTotal, {
            balancePercent: settings.imps_balance_percent,
            minVolume: settings.imps_min_volume_amount,
        });
        if (ranked.length > 0) return { bankId: ranked[0].bankId, universal: false };

        // every account of the range has received its limit: a universal account, one the user knows if there is one
        const universal = (await model.universalAccounts(conn, METHODS.IMPS)).filter((a) => !tried.includes(a.bankId));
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
        if (!mine) return false;
        if (fits(mine, amount)) return true;
        // held amounts fill every account: this one stays while the money received leaves room
        return !accounts.some((a) => fits(a, amount)) && fits({ ...mine, dayTotal: mine.counted }, amount);
    }

    // Up to N accounts this user was shown before, still usable for this amount (not the current one, not tried)
    static async previousAccounts(conn, userId, currentBankId, amount, tried, settings, clock) {
        if (!(settings.imps_previous_accounts_shown > 0)) return [];
        const shown = await model.shownBankIds(conn, userId, 30, METHODS.IMPS);
        const { accounts } = await this.rangeFor(conn, amount, clock);
        const { usable } = this.candidates(accounts, amount, [...tried, currentBankId]);
        return shown.filter((id) => usable.some((a) => a.bankId === id)).slice(0, settings.imps_previous_accounts_shown);
    }

    static async describe(conn, userId, assignmentRow, settings, clock, extra = {}) {
        const state = await model.getAccountState(conn, assignmentRow.bank_id);
        const universal = Boolean(state && state.role === 'UNIVERSAL');
        const tried = bankAssignmentService.parseTried(assignmentRow.tried_bank_ids);
        const prevIds = universal ? [] : await this.previousAccounts(
            conn, userId, assignmentRow.bank_id, Number(assignmentRow.amount), tried, settings, clock
        );
        const previous = await model.getBanks(conn, prevIds);
        previous.sort((a, b) => prevIds.indexOf(a.id) - prevIds.indexOf(b.id));
        return {
            assignment_id: assignmentRow.id,
            method: METHODS.IMPS,
            bank: await model.getBank(conn, assignmentRow.bank_id),
            previous,
            is_universal: universal,
            can_switch: !universal,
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
        // the Make Deposit page shows the same rule, in English and Hindi
        if (amount < IMPS_MIN_AMOUNT) {
            const err = unavailable(`IMPS is available only for deposits above ₹${IMPS_MIN_AMOUNT.toLocaleString('en-IN')}.`);
            err.statusCode = 400;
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

            const live = await model.findLiveAssignment(conn, userId, clock.now, false, METHODS.IMPS);
            let chain = { chainId: null, hardUntil: clock.newHardUntil };
            let tried = [];
            if (live) {
                if (await this.keeps(conn, live, amount, clock)) {
                    await model.touchAssignment(conn, live.id, { now: clock.now, validUntil: clock.validUntil(live.hard_until), amount });
                    const row = await model.getAssignment(conn, live.id, userId);
                    return this.describe(conn, userId, row, settings, clock);
                }
                await model.setAssignmentStatus(conn, live.id, 'REPLACED');
                chain = { chainId: live.chain_id, hardUntil: live.hard_until };
                tried = bankAssignmentService.parseTried(live.tried_bank_ids);
            }

            const picked = await this.pickAccount(conn, userId, amount, tried, settings, clock);
            // the release above is still committed: an account that cannot be kept no longer counts as held
            if (!picked) return null;

            const id = await model.insertAssignment(conn, {
                userId, bankId: picked.bankId, amount, source: picked.universal ? 'UNIVERSAL' : 'AUTO',
                chainId: chain.chainId, tried: bankAssignmentService.triedToText(tried), now: clock.now, nowMs: clock.nowMs,
                validUntil: clock.validUntil(chain.hardUntil), hardUntil: chain.hardUntil, method: METHODS.IMPS,
            });
            const row = await model.getAssignment(conn, id, userId);
            return this.describe(conn, userId, row, settings, clock, live ? { replaced: 'ACCOUNT_CHANGED' } : {});
        });

        if (!data) {
            logger.warn(`impsAssignment: no free account user=${userId} amount=${amount}`);
            throw unavailable();
        }
        return data;
    }

    // ── "Can't pay? Switch account" ────────────────────────────────────────────

    static async switchAccount(userId, assignmentId, rawReason) {
        const settings = await model.getSettings();
        const clock = bankAssignmentService.impsClock(settings);
        const reason = rawReason == null ? null : String(rawReason).trim().slice(0, 500) || null;
        const { fail, parseTried, triedToText, FMT } = bankAssignmentService;

        const result = await bankAssignmentService.withTransaction(userId, async (conn) => {
            await model.lockImps(conn);
            const cur = await model.getAssignment(conn, assignmentId, userId);
            if (!cur || cur.status !== 'LIVE' || cur.valid_until <= clock.now || cur.hard_until <= clock.now) throw expired();
            const state = await model.getAccountState(conn, cur.bank_id);
            if (state && state.role === 'UNIVERSAL') {
                throw fail(400, 'UNIVERSAL_NO_SWITCH', 'No other account is available. Please contact support.');
            }
            const sinceCreated = moment.tz(clock.now, FMT, 'Asia/Kolkata').diff(moment.tz(cur.created_at, FMT, 'Asia/Kolkata'), 'seconds');
            if (sinceCreated < settings.imps_switch_cooldown_seconds) {
                throw fail(429, 'SWITCH_TOO_FAST', 'Please wait a moment before switching again.');
            }

            const amount = Number(cur.amount);
            await model.insertIssueReport(conn, { userId, bankId: cur.bank_id, assignmentId: cur.id, amount, reason, now: clock.now });

            const tried = [...parseTried(cur.tried_bank_ids), cur.bank_id];
            const picked = await this.pickAccount(conn, userId, amount, tried, settings, clock);
            // nothing else to offer: the report still counts (it is committed), the user keeps what they have
            if (!picked) return { noAccount: true, reported_bank_id: cur.bank_id };
            await model.setAssignmentStatus(conn, cur.id, 'SWITCHED');
            const id = await model.insertAssignment(conn, {
                userId, bankId: picked.bankId, amount, source: picked.universal ? 'UNIVERSAL' : 'SWITCH',
                chainId: cur.chain_id, tried: triedToText(tried), now: clock.now, nowMs: clock.nowMs,
                validUntil: clock.validUntil(cur.hard_until), hardUntil: cur.hard_until,
                shownAt: clock.now, method: METHODS.IMPS,
            });
            const row = await model.getAssignment(conn, id, userId);
            return { reported_bank_id: cur.bank_id, ...(await this.describe(conn, userId, row, settings, clock)) };
        });

        // the same alert as UPI, with the IMPS numbers. Never fails the switch.
        const alertSettings = {
            ...settings, alert_users: settings.imps_alert_users, alert_window_minutes: settings.imps_alert_window_minutes,
        };
        bankAssignmentService.checkAlert(result.reported_bank_id, alertSettings, clock).catch((error) =>
            logger.error(`impsAssignment: alert check failed bank=${result.reported_bank_id}: ${error.message}`, { stack: error.stack })
        );
        if (result.noAccount) {
            throw unavailable('No other IMPS account is available right now. Please use the account shown.');
        }
        return result;
    }

    // ── the user picked one of the earlier accounts from the dropdown ─────────

    static async select(userId, assignmentId, bankId) {
        const settings = await model.getSettings();
        const clock = bankAssignmentService.impsClock(settings);
        const wanted = Number(bankId);
        const { fail, parseTried, triedToText } = bankAssignmentService;

        return bankAssignmentService.withTransaction(userId, async (conn) => {
            await model.lockImps(conn);
            const cur = await model.getAssignment(conn, assignmentId, userId);
            if (!cur || cur.status !== 'LIVE' || cur.valid_until <= clock.now || cur.hard_until <= clock.now) throw expired();
            const amount = Number(cur.amount);
            const tried = parseTried(cur.tried_bank_ids);
            const allowed = await this.previousAccounts(conn, userId, cur.bank_id, amount, tried, settings, clock);
            if (!allowed.includes(wanted)) {
                throw fail(400, 'ACCOUNT_NOT_AVAILABLE', 'This bank account is not available any more. Please use the account shown.');
            }
            await model.setAssignmentStatus(conn, cur.id, 'REPLACED');
            const id = await model.insertAssignment(conn, {
                userId, bankId: wanted, amount, source: 'DROPDOWN',
                chainId: cur.chain_id, tried: triedToText(tried), now: clock.now, nowMs: clock.nowMs,
                validUntil: clock.validUntil(cur.hard_until), hardUntil: cur.hard_until,
                shownAt: clock.now, method: METHODS.IMPS,
            });
            const row = await model.getAssignment(conn, id, userId);
            return this.describe(conn, userId, row, settings, clock);
        });
    }
}

module.exports = ImpsAssignmentService;
