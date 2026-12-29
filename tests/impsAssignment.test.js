const test = require('node:test');
const assert = require('node:assert');
const model = require('../models/bankAssignmentModel');
const imps = require('../services/impsAssignmentService');

// The choice of an IMPS account, with the database answers replaced.
// accounts: [bankId, dailyLimit, received, heldByOthers]
function fake(t, { accounts = [], universal = [], used = [] }) {
    t.mock.method(model, 'findRangeForAmount', async () => ({ id: 1 }));
    t.mock.method(model, 'rangeAccounts', async () =>
        accounts.map(([bankId, dailyLimit, counted, held = 0]) => ({ bankId, dailyLimit, counted, dayTotal: counted + held, lastAssignedAt: bankId })));
    t.mock.method(model, 'universalAccounts', async () => universal.map((bankId) => ({ bankId, lastAssignedAt: null })));
    t.mock.method(model, 'impsUsedBankIds', async () => used);
}
const settings = { imps_balance_percent: 20, imps_min_volume_amount: 0 };
const pick = (amount, tried = []) => imps.pickAccount({}, 1, amount, tried, settings, {});

test('an account others are holding is shared while the limit has room', async (t) => {
    fake(t, { accounts: [[1, 10000, 0, 3000]] });
    assert.deepStrictEqual(await pick(1000), { bankId: 1, universal: false });
});

test('the account the user paid into comes first while it has room', async (t) => {
    fake(t, { accounts: [[1, 10000, 0], [2, 10000, 5000]], used: [2] });
    assert.strictEqual((await pick(1000)).bankId, 2);
});

test('an account with room is preferred over one that is full only because of holds', async (t) => {
    fake(t, { accounts: [[1, 5000, 0, 5000], [2, 5000, 4000]], universal: [9] });
    assert.strictEqual((await pick(1000)).bankId, 2);
});

test('holds fill every account: 20% rule on the money received, not the universal account', async (t) => {
    fake(t, { accounts: [[1, 5000, 3000, 2000], [2, 5000, 1000, 4000]], universal: [9], used: [1] });
    assert.deepStrictEqual(await pick(1000), { bankId: 2, universal: false });
});

test('every account has received its limit: universal, then nothing', async (t) => {
    fake(t, { accounts: [[1, 5000, 4500]], universal: [9] });
    assert.deepStrictEqual(await pick(1000), { bankId: 9, universal: true });
    assert.strictEqual(await pick(1000, [9]), null);
});

test('switching never offers an account already tried', async (t) => {
    fake(t, { accounts: [[1, 5000, 0], [2, 5000, 0]], universal: [9], used: [1] });
    assert.strictEqual((await pick(1000, [1])).bankId, 2);
    assert.strictEqual((await pick(1000, [1, 2])).bankId, 9);
});

test('an account without a limit is not used', async (t) => {
    fake(t, { accounts: [[1, null, 0]] });
    assert.strictEqual(await pick(1000), null);
});
