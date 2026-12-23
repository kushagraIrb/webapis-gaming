// tbl_withdrawal.requested_at comes from the admin API's migrations/20261223-withdrawal-requested-at.sql.
// Until it has run everything keeps working as before. A "missing" answer is looked up again after a
// minute, so running it needs no restart.
let state = { exists: false, checkedAt: 0 };

async function hasRequestedAt(db) {
    if (state.exists || Date.now() - state.checkedAt < 60000) return state.exists;
    const [rows] = await db.promise().query("SHOW COLUMNS FROM tbl_withdrawal LIKE 'requested_at'");
    state = { exists: rows.length > 0, checkedAt: Date.now() };
    return state.exists;
}

module.exports = { hasRequestedAt };
