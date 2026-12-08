const db = require('../config/database');
const { clientIp, clientBrowser } = require('./clientInfo');

// Payout detail change limit. In any 30 days a user may, on their own:
//   - add 2 bank accounts            (action 'add')
//   - switch their primary account 2 times (action 'primary')
// A change over the limit is not refused: it is saved as "waiting for review" and only takes effect
// when an admin approves it (admin panel -> Payout Change Requests). Deleting an account is not limited.
// A user's very first bank account is never counted. Counting starts the day sql/20261208-payout-change-limit.sql
// is run; until then ready() is false and everything works exactly as before (no limit, nothing logged).
const LIMITS = { add: 2, primary: 2 };
const WINDOW_DAYS = 30;

let isReady = false;
let checkedAt = 0;

async function ready() {
    if (isReady) return true;
    if (Date.now() - checkedAt < 60 * 1000) return false;
    checkedAt = Date.now();
    try {
        const [table] = await db.promise().query("SHOW TABLES LIKE 'tbl_payout_change_log'");
        const [column] = await db.promise().query("SHOW COLUMNS FROM tbl_user_account LIKE 'review_status'");
        isReady = table.length > 0 && column.length > 0;
    } catch (error) {
        isReady = false;
    }
    return isReady;
}

// Runs fn with a per-user lock, so two quick requests cannot both count as "within the limit".
async function withUserLock(userId, fn) {
    const conn = await db.promise().getConnection();
    const name = `payout_change_${Number(userId)}`;
    try {
        const [[got]] = await conn.query('SELECT GET_LOCK(?, 10) AS ok', [name]);
        if (!got || Number(got.ok) !== 1) {
            const err = new Error('Please wait a moment and try again.');
            err.statusCode = 429;
            throw err;
        }
        try {
            return await fn();
        } finally {
            await conn.query('SELECT RELEASE_LOCK(?)', [name]).catch(() => {});
        }
    } finally {
        conn.release();
    }
}

// Changes of one kind that count against the limit in the last 30 days (done at once or approved).
async function usedRecently(userId, action) {
    const [[row]] = await db.promise().query(
        `SELECT COUNT(*) AS used FROM tbl_payout_change_log
          WHERE user_id = ? AND action = ? AND status IN ('applied', 'approved') AND exempt = 0
            AND created_at > NOW() - INTERVAL ${WINDOW_DAYS} DAY`,
        [userId, action]
    );
    return Number(row.used) || 0;
}

// True when the user has never had a bank account (their first one is not counted).
async function isFirstAccount(userId) {
    const [rows] = await db.promise().query('SELECT 1 FROM tbl_user_account WHERE user_id = ? LIMIT 1', [userId]);
    return rows.length === 0;
}

async function pendingPrimary(userId) {
    const [rows] = await db.promise().query(
        `SELECT id, ac_id, created_at FROM tbl_payout_change_log
          WHERE user_id = ? AND action = 'primary' AND status = 'pending' ORDER BY id DESC LIMIT 1`,
        [userId]
    );
    return rows[0] || null;
}

async function log(req, { userId, acId = null, fromAcId = null, action, status, exempt = 0 }) {
    const [result] = await db.promise().query(
        `INSERT INTO tbl_payout_change_log (user_id, ac_id, from_ac_id, action, status, exempt, ip_address, browser, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [userId, acId, fromAcId, action, status, exempt ? 1 : 0,
            req ? (clientIp(req) || null) : null, req ? String(clientBrowser(req) || '').slice(0, 512) || null : null]
    );
    return result.insertId;
}

// What the account page shows: how many changes of each kind are left, and any waiting primary switch.
async function usage(userId) {
    if (!(await ready())) return null;
    const [add, primary, waiting] = await Promise.all([
        usedRecently(userId, 'add'),
        usedRecently(userId, 'primary'),
        pendingPrimary(userId),
    ]);
    return {
        windowDays: WINDOW_DAYS,
        add: { used: add, limit: LIMITS.add, left: Math.max(0, LIMITS.add - add) },
        primary: { used: primary, limit: LIMITS.primary, left: Math.max(0, LIMITS.primary - primary) },
        pendingPrimaryAcId: waiting ? Number(waiting.ac_id) : null,
    };
}

function reviewMessage(action) {
    return action === 'add'
        ? `You have already added ${LIMITS.add} bank accounts in the last ${WINDOW_DAYS} days. This account has been sent for review and can be used once our team approves it.`
        : `You have already changed your primary account ${LIMITS.primary} times in the last ${WINDOW_DAYS} days. This change has been sent for review; your current primary account stays in use until our team approves it.`;
}

module.exports = { LIMITS, WINDOW_DAYS, ready, withUserLock, usedRecently, isFirstAccount, pendingPrimary, log, usage, reviewMessage };
