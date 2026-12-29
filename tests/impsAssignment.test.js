const test = require('node:test');
const assert = require('node:assert');
const model = require('../models/bankAssignmentModel');
const imps = require('../services/impsAssignmentService');

// The choice of an IMPS account, with the database answers replaced. accounts: [bankId, dailyLimit, dayTotal, lastAssignedAt]
function fake(t, { accounts = [], universal = [], busy = [], used = [] }) {
    t.mock.method(model, 'findRangeForAmount', async () => ({ id: 1 }));
    t.mock.method(model, 'rangeAccounts', async () =>
        accounts.map(([bankId, dailyLimit, dayTotal, lastAssignedAt = null]) => ({ bankId, dailyLimit, dayTotal, lastAssignedAt })));
    t.mock.method(model, 'universalAccounts', async () => universal.map((bankId) => ({ bankId, lastAssignedAt: null })));
    t.mock.method(model, 'impsBusyBankIds', async () => busy);
    t.mock.method(model, 'impsUsedBankIds', async () => used);
}
const settings = { imps_balance_percent: 20, imps_min_volume_amount: 50000 };
const pick = async (amount) => imps.pickAccount({}, 1, amount, settings, {});

test('the account the user paid into last comes first', async (t) => {
    fake(t, { accounts: [[1, 10000, 0, 1], [2, 10000, 0, 2]], used: [2, 1] });
    assert.deepStrictEqual(await pick(500), { bankId: 2, universal: false });
});

test('an account held by someone else is never chosen, even if the user paid into it', async (t) => {
    fake(t, { accounts: [[1, 10000, 0, 1], [2, 10000, 0, 2]], used: [2], busy: [2] });
    assert.strictEqual((await pick(500)).bankId, 1);
});

test('the daily limit is strict, and an account without one is not used', async (t) => {
    fake(t, { accounts: [[1, 1000, 600], [2, null, 0], [3, 1000, 500]] });
    assert.strictEqual((await pick(500)).bankId, 3);
});

test('universal accounts are the last resort, and then nothing', async (t) => {
    fake(t, { accounts: [[1, 1000, 1000]], universal: [9] });
    assert.deepStrictEqual(await pick(500), { bankId: 9, universal: true });
});

test('every account busy or full: none', async (t) => {
    fake(t, { accounts: [[1, 1000, 0]], universal: [9], busy: [1, 9] });
    assert.strictEqual(await pick(500), null);
});
