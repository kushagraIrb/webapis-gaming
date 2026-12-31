const crypto = require('crypto');
const moment = require('moment-timezone');
const db = require('../config/database');
const { clientIp, clientBrowser } = require('./clientInfo');

// The Premium link carries a signed pass saying which user was sent, valid for 30 minutes, so Premium's
// "verify your number" step only accepts that user's own number. Premium checks it with the same
// PREMIUM_LINK_SECRET. Without the secret the plain address is sent, as before.
const PASS_MINUTES = 30;
function premiumLink(userId) {
    const base = process.env.PREMIUM_SITE_URL || null;
    const secret = process.env.PREMIUM_LINK_SECRET || '';
    if (!base || !secret) return base;
    const body = Buffer.from(JSON.stringify({ u: Number(userId), exp: Date.now() + PASS_MINUTES * 60 * 1000 })).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(`premium-link:${body}`).digest('base64url');
    return `${base}${base.includes('?') ? '&' : '?'}pass=${body}.${sig}`;
}

// A user promoted to Premium has a row in tbl_premium_move (made by the admin API, which also does the moving):
//   offered  plays here as normal; the site shows him the Premium popup (see offerFor) until he agrees
//   waiting  plays here as normal; each request is noted, because the move only starts once the user is away.
//            A user who agreed in the popup (accepted_at set) was logged out then and can't log in until it is done
//   moving   the account is frozen for a few minutes while it is copied
//   done     the account lives in Premium: no session, every login answers with the Premium address
// Any other status, or no row, changes nothing. Until the admin API's migration has been run the table does not
// exist and the whole feature is off.
let ready = false;
let checkedAt = 0;

async function tableReady() {
    if (ready) return true;
    if (Date.now() - checkedAt < 60 * 1000) return false;
    checkedAt = Date.now();
    const [rows] = await db.promise().query("SHOW TABLES LIKE 'tbl_premium_move'");
    ready = rows.length > 0;
    return ready;
}

async function readStatus(userId) {
    const [rows] = await db.promise().query('SELECT status, accepted_at FROM tbl_premium_move WHERE user_id = ?', [userId]);
    if (!rows.length) return null;
    // Agreed and logged out: for him the move has started, whatever is still left to settle.
    if (rows[0].status === 'waiting' && rows[0].accepted_at) return 'moving';
    return rows[0].status;
}

// Notes that the user is here. Returns false when the move has just started and it is too late for that.
async function touch(userId) {
    const [result] = await db.promise().query(
        "UPDATE tbl_premium_move SET last_seen_at = NOW() WHERE user_id = ? AND status = 'waiting'",
        [userId]
    );
    return result.affectedRows > 0;
}

// The "Congratulations" popup (which also opens Premium by itself) is shown this many times. After that the old site
// only shows a plain message with the Premium link. Several requests within a minute (one page load, one login) count
// once. Needs migrations/20261215-premium-move-popup-count.sql in the admin API; without it the popup always shows.
const POPUP_TIMES = 5;

async function popupsShown(userId) {
    try {
        await db.promise().query(
            `UPDATE tbl_premium_move SET popup_count = popup_count + 1, popup_last_at = NOW()
             WHERE user_id = ? AND status = 'done'
               AND (popup_last_at IS NULL OR popup_last_at < NOW() - INTERVAL 60 SECOND)`,
            [userId]
        );
        const [rows] = await db.promise().query('SELECT popup_count FROM tbl_premium_move WHERE user_id = ?', [userId]);
        return rows.length ? Number(rows[0].popup_count) || 0 : 0;
    } catch (error) {
        if (error.code === 'ER_BAD_FIELD_ERROR') return 0; // column not added yet: keep the popup
        throw error;
    }
}

// What to answer instead of doing the request, or null to carry on.
// `seen` = false for a check that is not the user being active.
async function blockFor(userId, { seen = true } = {}) {
    if (!(await tableReady())) return null;
    let status = await readStatus(userId);
    if (status === 'waiting' && seen && !(await touch(userId))) {
        status = await readStatus(userId);
    }
    if (status === 'moving') {
        const message = 'Please wait, your account is being upgraded to Premium. Try again in a few minutes.';
        return { statusCode: 409, body: { premiumMoving: true, message, msg: message } };
    }
    if (status === 'done') {
        const siteUrl = process.env.PREMIUM_SITE_URL || null;
        const premiumUrl = premiumLink(userId);
        if ((await popupsShown(userId)) > POPUP_TIMES) {
            // The message shows the plain address; premiumUrl (with the pass) is what a link or button opens.
            const message = `Your account is on Premium Gaming Helper${siteUrl ? `: ${siteUrl}` : '.'}`;
            return { statusCode: 403, body: { premiumMovedPlain: true, premiumUrl, premiumSiteUrl: siteUrl, message, msg: message } };
        }
        const message = 'Congratulations! You are now a Premium member. Please continue on Premium Gaming Helper.';
        return { statusCode: 403, body: { premiumMoved: true, premiumUrl, message, msg: message } };
    }
    return null;
}

// For the login code: throws an error the controllers answer with (see errorBody).
async function assertCanLogin(userId) {
    const block = await blockFor(userId);
    if (!block) return;
    const error = new Error(block.body.msg);
    error.statusCode = block.statusCode;
    error.premium = block.body;
    throw error;
}

const errorBody = (error) => (error && error.premium ? error.premium : {});

// Users with the site open count as being here even when they do nothing. Called with the ids connected to this
// process once a minute.
async function touchMany(userIds) {
    if (!userIds.length || !(await tableReady())) return;
    await db.promise().query(
        "UPDATE tbl_premium_move SET last_seen_at = NOW() WHERE status = 'waiting' AND user_id IN (?)",
        [userIds]
    );
}

// ---- The popup that asks a user marked Premium to move ----

// Shown again this long after he closes it (once a day at most, as agreed in the 28 Dec meeting).
const OFFER_SNOOZE_DAYS = 1;

// Same checks as the admin API's openActivity (models/premiumMoveModel.js): a user with any of these can't move yet.
const OPEN_ACTIVITY = [
    ['open bet', `SELECT COUNT(*) AS n FROM tbl_bet b JOIN tbl_upcoming_match m ON m.id = b.match_id
       WHERE b.user_id = ? AND b.status = 1 AND m.cancel = 1
         AND NOT EXISTS (SELECT 1 FROM tbl_winner w WHERE w.match_id = b.match_id)`],
    ['bet still being saved', 'SELECT COUNT(*) AS n FROM tbl_bet WHERE user_id = ? AND processing_flag = 1'],
    ['open Coin Flip bet', `SELECT COUNT(*) AS n FROM tbl_coin_bet b JOIN tbl_upcoming_match_coinflip m ON m.id = b.match_id
       WHERE b.user_id = ? AND b.status = 1 AND m.cancel = 1 AND b.bet_date > DATE_SUB(NOW(), INTERVAL 1 DAY)
         AND NOT EXISTS (SELECT 1 FROM tbl_coin_winner w WHERE w.match_id = b.match_id)`],
    ['pending deposit', `SELECT COUNT(*) AS n FROM tbl_deposit_list d
       WHERE d.user_id = ? AND d.deposit_id IS NOT NULL AND d.fake_deposit = 0 AND d.verified = 0
         AND NOT EXISTS (SELECT 1 FROM tbl_withdrawal w WHERE w.user_id = d.user_id AND w.withdrawal_date > d.approved_date)`],
    ['pending deposit request', "SELECT COUNT(*) AS n FROM tbl_transaction_request WHERE user_id = ? AND status = 'Pending'"],
    ['pending withdrawal', "SELECT COUNT(*) AS n FROM tbl_withdrawal WHERE user_id = ? AND status = '0'"],
    ['pending Match ID request', "SELECT COUNT(*) AS n FROM tbl_match_id_reqs WHERE user_id = ? AND status = 'pending'"],
    ['pending Match ID transfer', "SELECT COUNT(*) AS n FROM tbl_transfer_requests WHERE user_id = ? AND status = 'pending'"],
    ['pending Match ID password change', "SELECT COUNT(*) AS n FROM tbl_match_id_password_change_req WHERE user_id = ? AND status = 'pending'"],
];

async function openActivity(userId) {
    const found = [];
    for (const [label, sql] of OPEN_ACTIVITY) {
        const [[{ n }]] = await db.promise().query(sql, [userId]);
        if (Number(n) > 0) found.push(`${n} ${label}${Number(n) === 1 ? '' : 's'}`);
    }
    return found;
}

// Same rule as the admin API's loginProblem: Premium logs in only active, verified, unblocked accounts with a
// 10-digit phone number. Such a user must not be logged out here for a move that would never start.
async function loginProblem(userId) {
    const [[user]] = await db.promise().query('SELECT phone, status, ip_status, is_verified FROM tbl_registration WHERE id = ?', [userId]);
    if (!user) return 'the user was not found';
    if (!/^\d{10}$/.test(String(user.phone ?? ''))) return 'the phone number is not a valid 10-digit number';
    if (Number(user.status) !== 1 || Number(user.ip_status) !== 1 || Number(user.is_verified) !== 1) return 'the account is not active';
    return null;
}

async function offerBenefits() {
    try {
        const [rows] = await db.promise().query('SELECT name, description FROM tbl_premium_offer_benefit ORDER BY sort_order, code');
        return rows;
    } catch (error) {
        if (error.code === 'ER_NO_SUCH_TABLE') return [];
        throw error;
    }
}

async function offeredRow(conn, userId, lock = false) {
    try {
        const [rows] = await conn.query(
            `SELECT user_id, move_id, offer_snooze_until, offer_snooze_until > NOW() AS snoozed FROM tbl_premium_move
             WHERE user_id = ? AND status = 'offered'${lock ? ' FOR UPDATE' : ''}`,
            [userId]
        );
        return rows[0] || null;
    } catch (error) {
        if (error.code === 'ER_BAD_FIELD_ERROR' || error.code === 'ER_NO_SUCH_TABLE') return null; // migration not run yet
        throw error;
    }
}

const logStep = (conn, row, event, detail = null) =>
    conn.query(
        // IST, like the admin API's own log entries
        'INSERT INTO tbl_premium_move_log (user_id, move_id, event, detail, admin_id, created_at) VALUES (?, ?, ?, ?, NULL, ?)',
        [row.user_id, row.move_id, event, detail, moment().tz('Asia/Kolkata').format('YYYY-MM-DD HH:mm:ss')]
    );

// Should the popup show now, and with what. eligible: he was marked Premium and has not moved yet, so the site shows
// the "You are eligible for Premium" strip on every page, even on days the popup itself is not shown; the strip can
// open the popup again.
async function offerFor(userId) {
    if (!(await tableReady())) return { show: false, eligible: false };
    const row = await offeredRow(db.promise(), userId);
    if (!row) return { show: false, eligible: false };
    return { show: Number(row.snoozed) !== 1, eligible: true, benefits: await offerBenefits(), snoozeDays: OFFER_SNOOZE_DAYS };
}

// He closed the popup: ask again in OFFER_SNOOZE_DAYS.
async function closeOffer(userId) {
    const conn = db.promise();
    const row = await offeredRow(conn, userId);
    if (!row) return { ok: true };
    await conn.query(
        `UPDATE tbl_premium_move SET offer_snooze_until = NOW() + INTERVAL ${OFFER_SNOOZE_DAYS} DAY,
           offer_closed_count = offer_closed_count + 1 WHERE user_id = ? AND status = 'offered'`,
        [userId]
    );
    await logStep(conn, row, 'offer_closed', `Asked again in ${OFFER_SNOOZE_DAYS} day${OFFER_SNOOZE_DAYS === 1 ? '' : 's'}`);
    return { ok: true };
}

// Writes a step in the move log for a user who has the popup (used by the phone change).
async function logOfferStep(conn, userId, event, detail) {
    const row = await offeredRow(conn, userId);
    if (row) await logStep(conn, row, event, detail);
}

// Can he agree now? The same checks as acceptOffer, without changing anything, so the screen can tell him about open
// bets before it asks about his phone number. Answers { ok: true } or { ok: false, message, open }.
async function checkOffer(userId) {
    const promiseDb = db.promise();
    if (!(await offeredRow(promiseDb, userId))) {
        return { ok: false, message: 'There is no Premium upgrade waiting for your account.' };
    }
    if (await loginProblem(userId)) {
        return { ok: false, message: 'Your account can not be moved to Premium right now. Please contact support.' };
    }
    const open = await openActivity(userId);
    if (open.length) {
        return { ok: false, open, message: `You can move to Premium once these are finished: ${open.join(', ')}.` };
    }
    return { ok: true };
}

// He agreed: only when nothing is left open. Then he is logged out here and the admin API moves him shortly after.
// Answers { ok: true } or { ok: false, message, open } (nothing changed).
async function acceptOffer(userId, req) {
    const promiseDb = db.promise();
    if (!(await offeredRow(promiseDb, userId))) {
        return { ok: false, message: 'There is no Premium upgrade waiting for your account.' };
    }
    const problem = await loginProblem(userId);
    if (problem) {
        return { ok: false, message: 'Your account can not be moved to Premium right now. Please contact support.' };
    }
    const open = await openActivity(userId);
    if (open.length) {
        return { ok: false, open, message: `You can move to Premium once these are finished: ${open.join(', ')}.` };
    }
    // Proof of consent: when, from which address and on which device he agreed.
    const ip = req ? clientIp(req) : null;
    const device = req ? (clientBrowser(req) || '').slice(0, 255) || null : null;
    const conn = await promiseDb.getConnection();
    try {
        await conn.beginTransaction();
        const row = await offeredRow(conn, userId, true);
        if (!row) {
            await conn.rollback();
            return { ok: false, message: 'There is no Premium upgrade waiting for your account.' };
        }
        await conn.query(
            "UPDATE tbl_premium_move SET status = 'waiting', note = NULL, accepted_at = NOW(), accepted_ip = ?, accepted_device = ?, last_seen_at = NOW() WHERE user_id = ? AND status = 'offered'",
            [ip, device, userId]
        );
        // Logged out here everywhere: the move must not copy an account that is still in use.
        await conn.query('UPDATE tbl_registration SET session_token = NULL, refresh_token = NULL WHERE id = ?', [userId]);
        await logStep(conn, row, 'accepted', `The user agreed in the popup and was logged out (IP ${ip || 'unknown'})`);
        await conn.commit();
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
    return { ok: true, message: 'Your account is being moved to Premium. This takes a few minutes.' };
}

module.exports = { blockFor, assertCanLogin, errorBody, touchMany, premiumLink, offerFor, closeOffer, acceptOffer, checkOffer, logOfferStep };
