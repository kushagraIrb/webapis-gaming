const db = require('../config/database');
const { clientIp, clientBrowser } = require('./clientInfo');

// Bank account change limit. In any 30 days a user may:
//   - add 2 bank accounts     (action 'add')
//   - delete 2 bank accounts  (action 'delete')
// A change over the limit is refused, with the date the next one is allowed. A user's very first bank account is
// never counted. Primary account switches are not limited here (the 24 hour rule in helpers/primaryLock.js stays).
// Counting starts the day sql/20261208-payout-change-limit.sql is run; until then ready() is false and everything
// works exactly as before (no limit, nothing logged).
const LIMITS = { add: 2, delete: 2 };
const WINDOW_DAYS = 30;

let isReady = false;
let checkedAt = 0;
let checking = null;

// Callers that arrive while the lookup is still running wait for its answer (same as helpers/primaryLock.js).
async function ready() {
    if (isReady) return true;
    if (checking) return checking;
    if (Date.now() - checkedAt < 60 * 1000) return false;
    checking = (async () => {
        try {
            const [table] = await db.promise().query("SHOW TABLES LIKE 'tbl_payout_change_log'");
            isReady = table.length > 0;
        } catch (error) {
            isReady = false;
        }
        checkedAt = Date.now();
        checking = null;
        return isReady;
    })();
    return checking;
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

// Changes of one kind that count against the limit in the last 30 days, and when the next one is allowed
// (null while one is still left).
async function used(userId, action) {
    const [rows] = await db.promise().query(
        // As seconds since 1970, so the date shown is right whatever time zone the database clock uses.
        `SELECT UNIX_TIMESTAMP(created_at + INTERVAL ${WINDOW_DAYS} DAY) AS frees_at
           FROM tbl_payout_change_log
          WHERE user_id = ? AND action = ? AND status = 'applied' AND exempt = 0
            AND created_at > NOW() - INTERVAL ${WINDOW_DAYS} DAY
          ORDER BY created_at DESC`,
        [userId, action]
    );
    const limit = LIMITS[action];
    // With the limit used up, a change is allowed again when the oldest of the last `limit` changes is 30 days old.
    const nextAt = rows.length >= limit ? rows[limit - 1].frees_at : null;
    return { used: rows.length, limit, left: Math.max(0, limit - rows.length), nextAt };
}

// True when the user has never had a bank account (their first one is not counted).
async function isFirstAccount(userId) {
    const [rows] = await db.promise().query('SELECT 1 FROM tbl_user_account WHERE user_id = ? LIMIT 1', [userId]);
    return rows.length === 0;
}

// "12 Jan 2027, 3:40 pm" in Indian time, from seconds since 1970.
function formatWhen(seconds) {
    const ms = Number(seconds) * 1000;
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const p = {};
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
        hour: 'numeric', minute: '2-digit', hour12: true,
    }).formatToParts(new Date(ms));
    for (const { type, value } of parts) p[type] = value;
    return `${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute} ${String(p.dayPeriod || '').toLowerCase()}`;
}

// Throws when the user has used up the change of this kind. Nothing is checked until the SQL is run.
async function assertAllowed(userId, action) {
    if (!(await ready())) return;
    const u = await used(userId, action);
    if (u.left > 0) return;
    const what = action === 'add' ? 'add' : 'delete';
    const err = new Error(
        `You can ${what} only ${u.limit} bank accounts in ${WINDOW_DAYS} days. You can ${what} another after ${formatWhen(u.nextAt)}.`
    );
    err.statusCode = 400;
    err.limitReached = true;
    throw err;
}

async function log(req, { userId, acId = null, action, exempt = 0 }) {
    await db.promise().query(
        `INSERT INTO tbl_payout_change_log (user_id, ac_id, action, status, exempt, ip_address, browser, created_at)
         VALUES (?, ?, ?, 'applied', ?, ?, ?, NOW())`,
        [userId, acId, action, exempt ? 1 : 0,
            req ? (clientIp(req) || null) : null, req ? String(clientBrowser(req) || '').slice(0, 512) || null : null]
    );
}

// What the account pages show: adds and deletes left in the last 30 days (null until the SQL is run).
async function usage(userId) {
    if (!(await ready())) return null;
    const [add, del] = await Promise.all([used(userId, 'add'), used(userId, 'delete')]);
    return {
        windowDays: WINDOW_DAYS,
        add: { ...add, nextAt: add.nextAt && formatWhen(add.nextAt) },
        delete: { ...del, nextAt: del.nextAt && formatWhen(del.nextAt) },
    };
}

module.exports = { LIMITS, WINDOW_DAYS, ready, withUserLock, used, isFirstAccount, assertAllowed, log, usage };
