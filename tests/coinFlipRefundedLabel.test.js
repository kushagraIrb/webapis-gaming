// Coin flip history: a bet whose match was cancelled and refunded shows as "Refunded" (not Loss / Pending).
// (services/coinFlipService.js, models/coinFlipModel.js)
//
// Run with:  node --test tests/coinFlipRefundedLabel.test.js
// (several coin flip test files at once: add --test-concurrency=1, they share one local database)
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

// The state a hand refund leaves behind (what was done for user 13751 on 23 Dec): a Credit row for the bet,
// the bet closed and the match closed. The service no longer refunds by itself.
async function refund(matchId) {
  const [bets] = await q('SELECT bet_id, user_id, amount FROM tbl_coin_bet WHERE match_id = ? AND status = 1', [matchId]);
  for (const b of bets) {
    await q(`INSERT INTO tbl_transaction_history (bet_id, match_id, coin_match_id, user_id, credit_amount, total_amount, type, t_status, transaction_date)
             VALUES (?, ?, ?, ?, ?, 500, 'Credit', 'Cancel', ?)`, [b.bet_id, matchId, matchId, b.user_id, b.amount, moment().tz(IST).format(SQL_TIME)]);
    await q('UPDATE tbl_coin_bet SET status = 0 WHERE bet_id = ?', [b.bet_id]);
  }
  await q('UPDATE tbl_upcoming_match_coinflip SET status = 0 WHERE id = ?', [matchId]);
}

test('a bet refunded because its match was cancelled (refunded by hand) shows as Refunded in all three lists', async () => {
  const matchId = await makeMatch(-200);
  const { userId, betId } = await makeBettor(matchId, { wallet: 100, bonus: 0, prediction: 'Head' });
  await refund(matchId);
  assert.equal((await matchRow(matchId)).status, 0, 'the match is closed by the refund');

  const last5 = await CoinFlipService.userBetHistory(userId);
  assert.deepEqual(last5.map((r) => [r.result, r.final_result]), [['Refunded', 'Cancelled']]);

  const past = await CoinFlipService.userPastResults(userId);
  assert.equal(past.length, 1);
  assert.equal(past[0].result, 'Refunded');

  const { coinFlipHistory } = await CoinFlipService.coinFlipList(1, 10, userId);
  assert.equal(coinFlipHistory.length, 1);
  assert.equal(coinFlipHistory[0].bet_status, 'Refunded');
  assert.equal(coinFlipHistory[0].final_result, 'Cancelled');
  assert.equal(Number(coinFlipHistory[0].amount), 100);
  assert.equal(betId > 0, true);
});

test('a normal loss, a win and a pending bet are labelled exactly as before', async () => {
  const lostMatch = await makeMatch(-60, { finalResult: 'Tail' });
  await q('UPDATE tbl_upcoming_match_coinflip SET status = 2 WHERE id = ?', [lostMatch]);
  const lost = await makeBettor(lostMatch, { wallet: 50, bonus: 0, prediction: 'Head' });
  const won = await makeBettor(lostMatch, { wallet: 50, bonus: 0, prediction: 'Tail' });
  const openMatch = await makeMatch(25);
  const pending = await makeBettor(openMatch, { wallet: 50, bonus: 0, prediction: 'Head' });
  await q('UPDATE tbl_coin_report SET win_amount = 95 WHERE bet_id = ?', [won.betId]);

  assert.deepEqual((await CoinFlipService.userBetHistory(lost.userId)).map((r) => r.result), ['Loss']);
  assert.deepEqual((await CoinFlipService.userBetHistory(won.userId)).map((r) => r.result), ['Win']);
  assert.deepEqual((await CoinFlipService.userBetHistory(pending.userId)).map((r) => [r.result, r.final_result]), [['Pending', 'Pending']]);
  assert.equal((await CoinFlipService.userPastResults(lost.userId))[0].result, 'Loss');
  assert.equal((await CoinFlipService.userPastResults(won.userId))[0].result, 'Win');
  assert.equal((await CoinFlipService.coinFlipList(1, 10, lost.userId)).coinFlipHistory[0].bet_status, 'Loss');
  assert.equal((await CoinFlipService.coinFlipList(1, 10, won.userId)).coinFlipHistory[0].bet_status, 'Win');
});

test('a closed bet with no credit, or whose credit belongs to a regular bet with the same number, is NOT shown as Refunded', async () => {
  const matchId = await makeMatch(-60);
  const noCredit = await makeBettor(matchId, { wallet: 20, bonus: 0, prediction: 'Head' });
  await q('UPDATE tbl_coin_bet SET status = 0 WHERE bet_id = ?', [noCredit.betId]);
  const lookalike = await makeBettor(matchId, { wallet: 20, bonus: 0, prediction: 'Head' });
  await q('UPDATE tbl_coin_bet SET status = 0 WHERE bet_id = ?', [lookalike.betId]);
  // a Credit with the same bet number but not for this coin flip match (a regular bet's credit)
  await q(`INSERT INTO tbl_transaction_history (bet_id, match_id, coin_match_id, user_id, credit_amount, total_amount, type, t_status, transaction_date)
           VALUES (?, 999999999, 0, ?, 20, 500, 'Credit', 'Cancel', ?)`, [lookalike.betId, lookalike.userId, moment().tz(IST).format(SQL_TIME)]);

  for (const u of [noCredit, lookalike]) {
    const r = await CoinFlipService.userBetHistory(u.userId);
    assert.notEqual(r[0].result, 'Refunded');
    assert.notEqual((await CoinFlipService.coinFlipList(1, 10, u.userId)).coinFlipHistory[0].bet_status, 'Refunded');
  }
});
