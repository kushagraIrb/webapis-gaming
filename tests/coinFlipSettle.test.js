// Coin flip settlement: one clock reading, retry of a missed match, refund of a match that
// never got a result, the 10-second cap on waiting before the next match.
// (services/coinFlipService.js, models/coinFlipModel.js)
//
// Run with:  node --test tests/coinFlipSettle.test.js
//
// Needs the LOCAL gaming_rewamp database. Every test makes its own throwaway users (first name "CoinProbe") and
// matches (match_name "CoinProbe Match") and removes them in `finally`. Any other open match in the last two days is
// set aside for the run and put back afterwards, so the settle step only ever sees the matches made here.
// Never point this at a live database.

require('moment-timezone');

const test = require('node:test');
const assert = require('node:assert/strict');
const moment = require('moment-timezone');
require('dotenv').config();

const db = require('../config/database');
const CoinFlipService = require('../services/coinFlipService');

const IST = 'Asia/Kolkata';
const SQL_TIME = 'YYYY-MM-DD HH:mm:ss';
const q = (sql, params) => db.promise().query(sql, params);

let counter = 0;
const createdUsers = [];
const createdMatches = [];
let stashedIds = [];

test.before(async () => {
  assert.match(String(process.env.DB_HOST), /^(localhost|127\.0\.0\.1)$/, 'this test must only run against a local database');
  assert.equal(process.env.DB_NAME, 'gaming_rewamp', 'only the local gaming_rewamp database is allowed');
  const since = moment().tz(IST).subtract(2, 'day').format('YYYY-MM-DD');
  const [rows] = await q('SELECT id FROM tbl_upcoming_match_coinflip WHERE status = 1 AND match_date >= ?', [since]);
  stashedIds = rows.map((r) => r.id);
  if (stashedIds.length) await q('UPDATE tbl_upcoming_match_coinflip SET status = 9 WHERE id IN (?)', [stashedIds]);
});

test.after(async () => {
  for (const id of createdMatches) {
    await q('DELETE FROM tbl_coin_winner WHERE match_id = ?', [id]).catch(() => {});
    // Ledger and bonus rows are removed per user below (indexed by user id).
    await q('DELETE FROM tbl_coin_report WHERE bet_id IN (SELECT bet_id FROM tbl_coin_bet WHERE match_id = ?)', [id]).catch(() => {});
    await q('DELETE FROM tbl_coin_bet WHERE match_id = ?', [id]).catch(() => {});
    await q('DELETE FROM tbl_upcoming_match_coinflip WHERE id = ?', [id]).catch(() => {});
  }
  for (const id of createdUsers) {
    await q('DELETE FROM tbl_transaction_history WHERE user_id = ?', [id]).catch(() => {});
    await q('DELETE FROM tbl_bonus_history WHERE user_id = ?', [id]).catch(() => {});
    await q('DELETE FROM tbl_registration WHERE id = ?', [id]).catch(() => {});
  }
  if (stashedIds.length) await q('UPDATE tbl_upcoming_match_coinflip SET status = 1 WHERE id IN (?) AND status = 9', [stashedIds]);
  db.end();
});

// Same idea as tests/newUserGate.test.js: skip auto-increment ids that already carry someone's old ledger rows.
async function makeUser() {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    counter += 1;
    const [ins] = await q(
      `INSERT INTO tbl_registration
         (first_name, last_name, email, password, phone, pincode, is_eighteen, is_verified, user_status, created, status, ip_status)
       VALUES ('CoinProbe','Throwaway',?,'x',?,'000000',1,1,'active',?,1,1)`,
      [`coin-probe-${Date.now()}-${counter}@invalid.local`, `7${String(Date.now()).slice(-8)}${counter}`.slice(0, 15),
        moment().tz(IST).format(SQL_TIME)]
    );
    const userId = ins.insertId;
    const [[ledger]] = await q('SELECT COUNT(*) AS n FROM tbl_transaction_history WHERE user_id = ?', [userId]);
    const [[bonus]] = await q('SELECT COUNT(*) AS n FROM tbl_bonus_history WHERE user_id = ?', [userId]);
    if (ledger.n > 0 || bonus.n > 0) {
      await q('DELETE FROM tbl_registration WHERE id = ?', [userId]);
      continue;
    }
    createdUsers.push(userId);
    return userId;
  }
  throw new Error('no free user id found');
}

// A match whose time is `secondsFromNow` from now (negative = already past), status 1, no result.
async function makeMatch(secondsFromNow, { finalResult = '', result = 'Head' } = {}) {
  const when = moment().tz(IST).add(secondsFromNow, 'seconds');
  const [ins] = await q(
    `INSERT INTO tbl_upcoming_match_coinflip
       (match_name, match_date, match_time, isHomePage, win_ratio, status, isLive, cancel, result, final_result,
        \`repeat\`, userBy, modified, archive, copyof)
     VALUES ('CoinProbe Match', ?, ?, 0, '90', 1, 1, 1, ?, ?, 0, 1, ?, '0', 0)`,
    [when.format('YYYY-MM-DD'), when.format('HH:mm:ss'), result, finalResult, moment().tz(IST).format(SQL_TIME)]
  );
  createdMatches.push(ins.insertId);
  return ins.insertId;
}

// A user with 500 in the wallet and 100 bonus, who then bets `wallet` + `bonus` on `matchId`.
async function makeBettor(matchId, { wallet, bonus, prediction }) {
  const userId = await makeUser();
  const now = moment().tz(IST).format(SQL_TIME);
  await q(`INSERT INTO tbl_transaction_history (user_id, credit_amount, total_amount, type, t_status, transaction_date)
           VALUES (?, 500, 500, 'Credit', 'Deposit', ?)`, [userId, now]);
  await q(`INSERT INTO tbl_bonus_history (user_id, bonusID, credit_bonus, total_bonus, bonus_type, bonus_status, created_date)
           VALUES (?, 0, 100, 100, 'Credit', 'Bonus', ?)`, [userId, now]);
  const amount = wallet + bonus;
  const [bet] = await q(
    `INSERT INTO tbl_coin_bet (user_id, match_id, amount, bonus_amount, wallet_amount, status, prediction, bet_date)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)`, [userId, matchId, amount, bonus, wallet, prediction, now]);
  const betId = bet.insertId;
  await q(`INSERT INTO tbl_coin_report (bet_id, user_id, bet_amount, bet_from_bonus, bet_from_wallet, inserted_date)
           VALUES (?, ?, ?, ?, ?, ?)`, [betId, userId, amount, bonus, wallet, now]);
  await q(`INSERT INTO tbl_transaction_history (bet_id, match_id, coin_match_id, user_id, debit_amount, total_amount, type, t_status, transaction_date)
           VALUES (?, ?, ?, ?, ?, ?, 'Debit', 'Bet', ?)`, [betId, matchId, matchId, userId, wallet, 500 - wallet, now]);
  if (bonus > 0) {
    await q(`INSERT INTO tbl_bonus_history (user_id, bet_id, match_id, bonusID, debit_bonus, total_bonus, bonus_type, bonus_status, created_date)
             VALUES (?, ?, ?, 0, ?, ?, 'Debit', 'Bet', ?)`, [userId, betId, matchId, bonus, 100 - bonus, now]);
  }
  return { userId, betId };
}

const walletOf = async (userId) =>
  Number((await q('SELECT total_amount FROM tbl_transaction_history WHERE user_id = ? ORDER BY trans_id DESC LIMIT 1', [userId]))[0][0].total_amount);
const bonusOf = async (userId) =>
  Number((await q('SELECT total_bonus FROM tbl_bonus_history WHERE user_id = ? ORDER BY bonus_id DESC LIMIT 1', [userId]))[0][0].total_bonus);
const matchRow = async (id) => (await q('SELECT status, final_result FROM tbl_upcoming_match_coinflip WHERE id = ?', [id]))[0][0];
// By bet id (indexed), not coin_match_id: that column has no index and the local table is large.
const creditRows = async (matchId) =>
  (await q(`SELECT user_id, credit_amount, t_status FROM tbl_transaction_history
            WHERE bet_id IN (SELECT bet_id FROM tbl_coin_bet WHERE match_id = ?) AND type = 'Credit'`, [matchId]))[0];

// ── the clock: the two checks can never both say "no" ────────────────────────────────────────────────────────
test('with one clock reading a match is always exactly one of "due" or "waiting"', () => {
  const now = moment.tz('2026-12-22 12:14:15', IST);
  for (const toGo of [-40, -1, 0, 4.9, 4.999, 5, 5.0001, 5.001, 6, 30, 59.9, 60]) {
    const when = now.clone().add(toGo * 1000, 'milliseconds');
    const match = { match_date: when.format('YYYY-MM-DD'), match_time: when.format('HH:mm:ss') };
    // The time column has whole seconds, so use the value the code really reads back.
    const secs = CoinFlipService._secondsUntilMatch(match, now);
    const due = CoinFlipService._isMatchDue(match, 5, now);
    const waiting = CoinFlipService._isMatchWaiting(match, 5, now);
    assert.equal(due !== waiting, true, `at ${secs}s to go the match must be due or waiting, never neither or both (due=${due}, waiting=${waiting})`);
  }
});

test('the exact case of 22 Dec: 5 seconds to go is settled, and the next match is not created ahead of it', () => {
  const now = moment.tz('2026-12-22 12:14:15', IST);
  const match = { match_date: '2026-12-22', match_time: '12:14:20' };
  assert.equal(CoinFlipService._isMatchDue(match, 5, now), true);
  assert.equal(CoinFlipService._isMatchWaiting(match, 5, now), false);
});

// ── settling ─────────────────────────────────────────────────────────────────────────────────────────────────
test('every due match is settled, oldest first, and a match not due yet is left alone', async () => {
  const older = await makeMatch(-25);          // missed its turn: 25 seconds past its time
  const newer = await makeMatch(-2);           // due
  const future = await makeMatch(25);          // the match players are betting on: not due
  const a = await makeBettor(older, { wallet: 100, bonus: 0, prediction: 'Head' });   // result is Head: wins
  const b = await makeBettor(newer, { wallet: 100, bonus: 0, prediction: 'Tail' });   // result is Head: loses
  await CoinFlipService.settleEligibleMatch({ thenCreateNext: false });

  assert.equal((await matchRow(older)).status, 2);
  assert.equal((await matchRow(older)).final_result, 'Head');
  assert.equal((await matchRow(newer)).status, 2);
  assert.equal((await matchRow(future)).status, 1, 'a match still counting down must not be settled early');
  assert.equal(await walletOf(a.userId), 400 + 190, 'the winner is paid stake plus 90%');
  assert.equal(await walletOf(b.userId), 400, 'the loser is not paid');
});

test('an old leftover (more than 30 minutes late) is neither settled nor refunded', async () => {
  const old = await makeMatch(-3600);
  const u = await makeBettor(old, { wallet: 100, bonus: 0, prediction: 'Head' });
  await CoinFlipService.settleEligibleMatch({ thenCreateNext: false });
  assert.equal((await matchRow(old)).status, 1);
  assert.equal(await walletOf(u.userId), 400);
});

// ── a match that cannot be settled ───────────────────────────────────────────────────────────────────────────
async function withFailingSettle(matchId, fn) {
  const real = CoinFlipService._settleMatch;
  CoinFlipService._settleMatch = async function (match, connection) {
    if (match.id === matchId) throw new Error('simulated failure');
    return real.call(this, match, connection);
  };
  try { return await fn(); } finally { CoinFlipService._settleMatch = real; }
}

test('a match that fails to settle is retried, not refunded, in the first 3 minutes', async () => {
  const id = await makeMatch(-60);
  const u = await makeBettor(id, { wallet: 100, bonus: 0, prediction: 'Head' });
  await withFailingSettle(id, () => CoinFlipService.settleEligibleMatch({ thenCreateNext: false }).catch(() => {}));
  assert.equal((await matchRow(id)).status, 1, 'still open, so the next run tries again');
  assert.equal((await creditRows(id)).length, 0, 'nothing refunded yet');
  assert.equal(await walletOf(u.userId), 400);

  // the next run, with settling working again, settles it
  await CoinFlipService.settleEligibleMatch({ thenCreateNext: false });
  assert.equal((await matchRow(id)).status, 2);
});

test('a match still unsettled 3 minutes after its time is refunded once: wallet part to wallet, bonus part to bonus', async () => {
  const id = await makeMatch(-200);
  const u = await makeBettor(id, { wallet: 70, bonus: 30, prediction: 'Head' });
  assert.equal(await walletOf(u.userId), 430);
  assert.equal(await bonusOf(u.userId), 70);

  await withFailingSettle(id, () => CoinFlipService.settleEligibleMatch({ thenCreateNext: false }).catch(() => {}));

  assert.equal(await walletOf(u.userId), 500, 'the wallet part is back');
  assert.equal(await bonusOf(u.userId), 100, 'the bonus part is back');
  assert.equal((await matchRow(id)).status, 0, 'the match is closed');
  const [[bet]] = await q('SELECT status FROM tbl_coin_bet WHERE bet_id = ?', [u.betId]);
  assert.equal(bet.status, 0, 'the bet is closed');
  const credits = await creditRows(id);
  assert.equal(credits.length, 1);
  assert.equal(credits[0].t_status, 'Refund');

  // running it again changes nothing
  await withFailingSettle(id, () => CoinFlipService.settleEligibleMatch({ thenCreateNext: false }).catch(() => {}));
  assert.equal(await walletOf(u.userId), 500, 'a repeat run never refunds twice');
  assert.equal(await bonusOf(u.userId), 100);
  assert.equal((await creditRows(id)).length, 1);
});

test('a bet that already has a credit is never refunded again', async () => {
  const id = await makeMatch(-200);
  const u = await makeBettor(id, { wallet: 100, bonus: 0, prediction: 'Head' });
  // the admin already refunded it by hand
  await q(`INSERT INTO tbl_transaction_history (bet_id, match_id, coin_match_id, user_id, credit_amount, total_amount, type, t_status, transaction_date)
           VALUES (?, ?, ?, ?, 100, 500, 'Credit', 'Cancel', NOW())`, [u.betId, id, id, u.userId]);
  await withFailingSettle(id, () => CoinFlipService.settleEligibleMatch({ thenCreateNext: false }).catch(() => {}));
  assert.equal(await walletOf(u.userId), 500, 'no second refund on top of the manual one');
  assert.equal((await creditRows(id)).length, 1);
});

test('paying that stops partway keeps the result, pays the rest on the next run, and never refunds the losers', async () => {
  const id = await makeMatch(-200, { result: 'Automatic' });
  const w1 = await makeBettor(id, { wallet: 100, bonus: 0, prediction: 'Head' });
  const w2 = await makeBettor(id, { wallet: 100, bonus: 0, prediction: 'Head' });
  const lose = await makeBettor(id, { wallet: 100, bonus: 0, prediction: 'Tail' });

  // Run 1: the result is chosen and saved, then paying fails for everyone.
  const realGive = CoinFlipService.giveWinnings;
  const realRandom = Math.random;
  Math.random = () => 0.1; // Automatic -> Head
  CoinFlipService.giveWinnings = async () => { throw new Error('simulated payout failure'); };
  try {
    await CoinFlipService.settleEligibleMatch({ thenCreateNext: false }).catch(() => {});
  } finally {
    CoinFlipService.giveWinnings = realGive;
    Math.random = realRandom;
  }
  const afterFail = await matchRow(id);
  assert.equal(afterFail.final_result, 'Head', 'the result that was chosen stays');
  assert.equal(afterFail.status, 1, 'open again so the next run pays');
  assert.equal(await walletOf(lose.userId), 400, 'the loser was not refunded');

  // Run 2: a different random draw must not change the result; the winners are paid.
  Math.random = () => 0.9; // would be Tail if a second result were drawn
  try {
    await CoinFlipService.settleEligibleMatch({ thenCreateNext: false });
  } finally { Math.random = realRandom; }
  assert.equal((await matchRow(id)).final_result, 'Head');
  assert.equal((await matchRow(id)).status, 2);
  assert.equal(await walletOf(w1.userId), 400 + 190);
  assert.equal(await walletOf(w2.userId), 400 + 190);
  assert.equal(await walletOf(lose.userId), 400);

  // Run 3: nothing is paid twice.
  await CoinFlipService.settleEligibleMatch({ thenCreateNext: false });
  assert.equal(await walletOf(w1.userId), 400 + 190);
});

// ── the 10-second cap ──────────────────────────────────────────────────────────────────────────────────────
test('a slow settlement does not hold the next match back for more than 10 seconds', { timeout: 40000 }, async () => {
  const realSettle = CoinFlipService._settleOpenMatches;
  const realCreate = CoinFlipService.createGame;
  const started = Date.now();
  let createdAfterMs = null;
  CoinFlipService._settleOpenMatches = () => new Promise((resolve) => setTimeout(() => resolve(null), 13000));
  CoinFlipService.createGame = async () => { createdAfterMs = Date.now() - started; };
  try {
    await CoinFlipService.settleEligibleMatch({ thenCreateNext: true });
  } finally {
    CoinFlipService._settleOpenMatches = realSettle;
    CoinFlipService.createGame = realCreate;
  }
  assert.ok(createdAfterMs !== null, 'the next match was created');
  assert.ok(createdAfterMs >= 9500 && createdAfterMs <= 11500, `created after ${createdAfterMs}ms: expected about 10 seconds`);
  assert.ok(Date.now() - started >= 12500, 'the call still waited for the slow settlement to finish before releasing the lock');
});

test('in the normal case the next match is created straight after settling, with no wait', async () => {
  const id = await makeMatch(-2);
  await makeBettor(id, { wallet: 100, bonus: 0, prediction: 'Head' });
  const realCreate = CoinFlipService.createGame;
  const started = Date.now();
  let createdAfterMs = null;
  CoinFlipService.createGame = async () => { createdAfterMs = Date.now() - started; };
  try {
    await CoinFlipService.settleEligibleMatch({ thenCreateNext: true });
  } finally { CoinFlipService.createGame = realCreate; }
  assert.ok(createdAfterMs !== null && createdAfterMs < 3000, `created after ${createdAfterMs}ms`);
  assert.equal((await matchRow(id)).status, 2);
});
