const test = require('node:test');
const assert = require('node:assert');
const model = require('../models/bankAssignmentModel');
const upi = require('../services/bankAssignmentService');

// The strict UPI daily limit, with the database answers replaced. accounts: [bankId, dailyLimit, dayTotal]
function fake(t, { accounts = [], universal = [] }) {
    t.mock.method(model, 'findRangeForAmount', async () => ({ id: 1 }));
    t.mock.method(model, 'lockRange', async () => {});
    t.mock.method(model, 'lockUniversal', async () => {});
    t.mock.method(model, 'rangeAccounts', async () =>
        accounts.map(([bankId, dailyLimit, dayTotal]) => ({ bankId, dailyLimit, dayTotal, lastAssignedAt: null })));
    t.mock.method(model, 'universalAccounts', async () => universal.map((bankId) => ({ bankId, lastAssignedAt: null })));
}
const settings = { balance_percent: 20, min_volume_amount: 50000 };
const pick = (amount) => upi.pickAccount({}, amount, [], settings, {});

test('an amount that would take the account over its limit is not given that account', async (t) => {
    fake(t, { accounts: [[1, 5000, 500], [2, 20000, 0]] });
    assert.strictEqual((await pick(5000)).bankId, 2);
});

test('filling the limit exactly is allowed, one paisa more is not', async (t) => {
    fake(t, { accounts: [[1, 5000, 4500]], universal: [9] });
    assert.deepStrictEqual(await pick(500), { bankId: 1, universal: false });
    assert.deepStrictEqual(await pick(500.01), { bankId: 9, universal: true });
});

test('an account without a limit is still used', async (t) => {
    fake(t, { accounts: [[1, null, 1000000]] });
    assert.strictEqual((await pick(500)).bankId, 1);
});

test('nothing has room and there is no universal account: none', async (t) => {
    fake(t, { accounts: [[1, 1000, 600]] });
    assert.strictEqual(await pick(500), null);
});

test("the user's own hold does not count against keeping the account", async (t) => {
    fake(t, { accounts: [[1, 1000, 800]] }); // 800 = 300 of others + the user's own hold of 500
    const live = { bank_id: 1, amount: 500 };
    assert.strictEqual(await upi.keeps({}, live, 1, 700, {}), true);
    assert.strictEqual(await upi.keeps({}, live, 1, 701, {}), false);
});
