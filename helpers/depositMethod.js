// Payment methods of a deposit. UPI is what has always existed; IMPS is the second one.
// The columns come from gamingAdminNode/migrations/20261224-imps-phase1.sql. Until that migration has run every
// account is a UPI account, so the queries are left exactly as they were.

const METHODS = Object.freeze({ UPI: 'upi', IMPS: 'imps' });
const RECHECK_MS = 60 * 1000;
let cache = { exists: false, checkedAt: 0 };

// `runner` is anything with a promise query(): the transaction's connection, or db.promise()
async function hasDepositMethod(runner) {
    if (cache.exists || Date.now() - cache.checkedAt < RECHECK_MS) return cache.exists;
    const [rows] = await runner.query(
        `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'deposit_method'
            AND TABLE_NAME IN ('tbl_bank_details', 'tbl_ba_range', 'tbl_ba_assignment')`
    );
    cache = { exists: Number(rows && rows[0] && rows[0].n) === 3, checkedAt: Date.now() };
    return cache.exists;
}

// " AND <column> = 'upi'" (or 'imps'), or nothing before the migration has run. The value is one of METHODS,
// never something the user sent.
async function methodFilter(runner, column, method = METHODS.UPI) {
    if (!Object.values(METHODS).includes(method)) throw new Error(`Unknown deposit method: ${method}`);
    return (await hasDepositMethod(runner)) ? ` AND ${column} = '${method}'` : '';
}

function resetDepositMethodCache() {
    cache = { exists: false, checkedAt: 0 };
}

module.exports = { METHODS, hasDepositMethod, methodFilter, resetDepositMethodCache };

// Fixed by the client (not admin settings): the smallest IMPS deposit and the bonus added to every IMPS deposit
module.exports.IMPS_MIN_AMOUNT = 1000;
module.exports.IMPS_BONUS_PERCENT = 2.5;
