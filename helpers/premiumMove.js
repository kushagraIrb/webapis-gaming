const crypto = require('crypto');
const db = require('../config/database');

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
//   waiting  plays here as normal; each request is noted, because the move only starts once the user is away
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
    const [rows] = await db.promise().query('SELECT status FROM tbl_premium_move WHERE user_id = ?', [userId]);
    return rows.length ? rows[0].status : null;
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

module.exports = { blockFor, assertCanLogin, errorBody, touchMany, premiumLink };
