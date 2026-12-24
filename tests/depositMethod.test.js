// Run with:  node --test tests/depositMethod.test.js
// The payment method filter that keeps IMPS accounts out of every UPI query. No database: a fake runner answers.
const test = require('node:test');
const assert = require('node:assert');
const { methodFilter, resetDepositMethodCache } = require('../helpers/depositMethod');

const runner = (columns) => ({
    calls: 0,
    async query() {
        this.calls += 1;
        return [[{ n: columns }]];
    },
});

test.beforeEach(resetDepositMethodCache);

test('before the migration the queries are left as they were', async () => {
    assert.strictEqual(await methodFilter(runner(0), 'deposit_method'), '');
});

test('a half-run migration counts as not run', async () => {
    assert.strictEqual(await methodFilter(runner(2), 'deposit_method'), '');
});

test('after the migration a query is UPI unless it asks for IMPS', async () => {
    const db = runner(3);
    assert.strictEqual(await methodFilter(db, 'b.deposit_method'), " AND b.deposit_method = 'upi'");
    assert.strictEqual(await methodFilter(db, 'b.deposit_method', 'imps'), " AND b.deposit_method = 'imps'");
    assert.strictEqual(db.calls, 1, 'the column check is remembered');
});

test('only the known methods can reach the SQL', async () => {
    await assert.rejects(methodFilter(runner(3), 'deposit_method', "upi' OR 1=1 --"), /Unknown deposit method/);
});
