const moment = require('moment-timezone');
const model = require('../models/newUserGateModel');
const { logger } = require('../logger');

// Match ID and Transfer are closed to new users until BOTH hold:
//   1. GATE_HOURS (24) hours have passed since the user registered, and
//   2. an admin has approved or added a deposit for the user (an admin-verified deposit, or a deposit an admin added).
// A user who already owns a Match ID is never blocked. A user who qualified once stays unlocked, even if an admin
// later revokes the deposit approval (remembered in tbl_new_user_gate_unlock).
//
// Three outcomes:
//   allowed  go ahead
//   wait     under 24 hours old: the user is told to wait, with the time it opens
//   review   24 hours passed but no admin-approved deposit: a neutral message that says nothing about deposits
//
// Switch: environment variable MATCH_ID_GATE_MODE = enforce (default) | log | off.
//   log   never blocks, only writes a log line for every user that enforce mode would have blocked
//   off   gate disabled, no database access at all

const GATE_HOURS = 24;
const GATE_SECONDS = GATE_HOURS * 3600;

const STATE = Object.freeze({ ALLOWED: 'allowed', WAIT: 'wait', REVIEW: 'review' });
const CODE = Object.freeze({ WAIT: 'NEW_USER_WAIT', REVIEW: 'NEW_USER_REVIEW' });

// The second message must never mention a deposit: the user should not be told what is missing.
const REVIEW_MESSAGE =
    "Match ID and Transfer aren't available on your account right now. Please contact support if you need help.";
const waitMessage = (eligibleAtText) =>
    `New users can't use Match ID or Transfer in the first ${GATE_HOURS} hours. Please wait. It will be available after ${eligibleAtText}.`;

const IST = 'Asia/Kolkata';
const SQL_FORMAT = 'YYYY-MM-DD HH:mm:ss';

let warnedNoTable = false;

function gateMode() {
    const mode = String(process.env.MATCH_ID_GATE_MODE || '').trim().toLowerCase();
    return mode === 'off' || mode === 'log' ? mode : 'enforce';
}

const nowIstString = () => moment().tz(IST).format(SQL_FORMAT);

function warnTableProblem(error) {
    if (error && error.code === 'ER_NO_SUCH_TABLE') {
        if (!warnedNoTable) {
            warnedNoTable = true;
            logger.warn('New-user gate: tbl_new_user_gate_unlock does not exist yet, so unlocks are not remembered. Run sql/20261202-new-user-gate-unlock.sql');
        }
        return;
    }
    logger.error(`New-user gate: could not read or write tbl_new_user_gate_unlock: ${(error && error.message) || error}`);
}

const allowed = (reason) => ({ state: STATE.ALLOWED, reason });

// Remembering an unlock is best effort: if it fails the user is still allowed this time.
async function rememberUnlock(userId, reason, nowIst) {
    try {
        await model.saveUnlock(userId, reason, nowIst);
    } catch (error) {
        warnTableProblem(error);
    }
}

async function evaluate(userId, nowIst) {
    try {
        if (await model.isUnlocked(userId)) return allowed('unlocked');
    } catch (error) {
        // Only a missing table (migration not run yet) means "carry on with the live rules". Any other failure, such as
        // a deadlock or a dropped connection, must not be read as "never unlocked": that could tell an unlocked user
        // "review" for one request. Let it surface (the middleware answers 500 and the user simply retries).
        if (!error || error.code !== 'ER_NO_SUCH_TABLE') throw error;
        warnTableProblem(error);
    }

    const facts = await model.getFacts(userId, nowIst, GATE_HOURS);
    if (!facts || !Number.isFinite(facts.ageSeconds)) {
        return { state: STATE.REVIEW, reason: 'user_not_found' }; // fail closed
    }

    if (facts.ownsMatchId) {
        await rememberUnlock(userId, 'owns_match_id', nowIst);
        return allowed('owns_match_id');
    }

    // Under 24 hours: wait, whatever the deposit says. A deposit approved at hour 5 still waits until hour 24.
    if (facts.ageSeconds < GATE_SECONDS) {
        const eligibleMoment = moment.tz(facts.eligibleAt, SQL_FORMAT, IST);
        return {
            state: STATE.WAIT,
            reason: 'under_24_hours',
            eligibleAt: eligibleMoment.format(),
            eligibleAtText: `${eligibleMoment.format('DD MMM YYYY, hh:mm A')} IST`,
            secondsRemaining: Math.max(1, GATE_SECONDS - facts.ageSeconds),
        };
    }

    if (facts.hasVerifiedDeposit || facts.hasAdminDeposit) {
        await rememberUnlock(userId, 'qualified', nowIst);
        return allowed('qualified');
    }

    return { state: STATE.REVIEW, reason: 'no_approved_deposit' };
}

class NewUserGateService {
    // What the user may do right now. Never throws for a "no": it returns state wait / review. It throws only when the
    // database itself fails, and the caller decides what to do then.
    //
    //   { state, code, message, eligibleAt, eligibleAtText, secondsRemaining, reason, wouldBlock }
    //
    // reason is for logs and tests only: it must not be sent to the user (it says what is missing).
    static async getAccess(userId, { nowIst } = {}) {
        const mode = gateMode();
        if (mode === 'off') return allowed('gate_off');

        const outcome = await evaluate(userId, nowIst || nowIstString());

        if (outcome.state === STATE.ALLOWED) return outcome;

        if (mode === 'log') {
            logger.info(`New-user gate (log only): user ${userId} would be blocked (${outcome.state}: ${outcome.reason})`);
            return { ...allowed('log_only'), wouldBlock: outcome.state };
        }

        return {
            ...outcome,
            code: outcome.state === STATE.WAIT ? CODE.WAIT : CODE.REVIEW,
            message: outcome.state === STATE.WAIT ? waitMessage(outcome.eligibleAtText) : REVIEW_MESSAGE,
        };
    }

    // The part of an access result that is safe to send to the browser (no reason, no deposit detail).
    static toPublic(access) {
        if (access.state === STATE.ALLOWED) return { state: STATE.ALLOWED };
        const body = { state: access.state, code: access.code, message: access.message };
        if (access.state === STATE.WAIT) {
            body.eligible_at = access.eligibleAt;
            body.eligible_at_text = access.eligibleAtText;
            body.seconds_remaining = access.secondsRemaining;
        }
        return body;
    }
}

NewUserGateService.STATE = STATE;
NewUserGateService.CODE = CODE;
NewUserGateService.GATE_HOURS = GATE_HOURS;
NewUserGateService.REVIEW_MESSAGE = REVIEW_MESSAGE;

module.exports = NewUserGateService;
