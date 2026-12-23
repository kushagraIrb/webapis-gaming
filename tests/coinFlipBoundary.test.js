// End-to-end check of the 22 Dec 2026 case with the REAL settle and the REAL createGame.
// The clock is virtual: every reading moves 6 ms on, like the few milliseconds between the
// "is it due" check and the "is it waiting" check on the live server.
//
// Run with:  node --test tests/coinFlipBoundary.test.js
// To run the same scenarios on the old code: COINFLIP_SERVICE=../services/coinFlipService.old.tmp.js
// Needs the LOCAL gaming_rewamp database. Never point this at a live database.

require('moment-timezone');
const test = require('node:test');
const assert = require('node:assert/strict');
const moment = require('moment-timezone');
require('dotenv').config();

const db = require('../config/database');
const Service = require(process.env.COINFLIP_SERVICE || '../services/coinFlipService');
const IST = 'Asia/Kolkata';
const q = (s, p) => db.promise().query(s, p);

let stashed = [];
let templateId = null;
const createdIds = [];
let clock = null; // moment, advances 6 ms per reading
const realSeconds = Service._secondsUntilMatch;
const realNow = Service._nowIst;

const tick = () => { clock = clock.clone().add(6, 'milliseconds'); return clock.clone(); };
function installClock() {
  Service._nowIst = () => tick();
  Service._secondsUntilMatch = function (match, now = null) {
    const at = moment.tz(`${moment(match.match_date).format('YYYY-MM-DD')} ${match.match_time}`, 'YYYY-MM-DD HH:mm:ss', IST);
    return at.diff(now || tick(), 'seconds', true);
  };
}

test.before(async () => {
  assert.match(String(process.env.DB_HOST), /^(localhost|127\.0\.0\.1)$/);
  assert.equal(process.env.DB_NAME, 'gaming_rewamp');
  const since = moment().tz(IST).subtract(2, 'day').format('YYYY-MM-DD');
  const [rows] = await q('SELECT id FROM tbl_upcoming_match_coinflip WHERE status = 1 AND match_date >= ?', [since]);
  stashed = rows.map((r) => r.id);
  if (stashed.length) await q('UPDATE tbl_upcoming_match_coinflip SET status = 9 WHERE id IN (?)', [stashed]);
  // The template the game copies from: the newest repeatable row, kept far in the past so it is never "open".
  const [ins] = await q(
    `INSERT INTO tbl_upcoming_match_coinflip (match_name, match_date, match_time, isHomePage, win_ratio, status, isLive, cancel, result,
       final_result, \`repeat\`, userBy, modified, archive, copyof)
     VALUES ('CoinProbe Template', '2020-01-01', '00:00:00', 0, '90', 2, 1, 1, 'Head', 'Head', 1, 1, NOW(), '0', 0)`);
  templateId = ins.insertId;
  installClock();
});

test.after(async () => {
  Service._nowIst = realNow; Service._secondsUntilMatch = realSeconds;
  await q('DELETE FROM tbl_upcoming_match_coinflip WHERE copyof = ? OR id = ?', [templateId, templateId]);
  if (stashed.length) await q('UPDATE tbl_upcoming_match_coinflip SET status = 1 WHERE id IN (?) AND status = 9', [stashed]);
  db.end();
});

// A copy of the template whose time is `matchAt` (moment). Returns its id.
async function makeCopy(matchAt) {
  const [ins] = await q(
    `INSERT INTO tbl_upcoming_match_coinflip (match_name, match_date, match_time, isHomePage, win_ratio, status, isLive, cancel, result,
       final_result, \`repeat\`, userBy, modified, archive, copyof)
     VALUES ('CoinProbe Copy', ?, ?, 0, '90', 1, 1, 1, 'Head', '', 1, 1, NOW(), '0', ?)`,
    [matchAt.format('YYYY-MM-DD'), matchAt.format('HH:mm:ss'), templateId]);
  return ins.insertId;
}
const copies = async () => (await q('SELECT id, status FROM tbl_upcoming_match_coinflip WHERE copyof = ? ORDER BY id', [templateId]))[0];
async function reset() { await q('DELETE FROM tbl_upcoming_match_coinflip WHERE copyof = ?', [templateId]); }

// Match A is due at 12:14:20. The run reads the clock 5.003 seconds before that, then 6 ms later: the 22 Dec case.
test('22 Dec case: the clock crosses the 5-second line between the two checks', async () => {
  await reset();
  const at = moment.tz('2026-12-22 12:14:20', IST);
  clock = at.clone().subtract(5009, 'milliseconds'); // first reading (+6 ms) is 5.003 s to go, the second 4.997 s
  const a = await makeCopy(at);

  await Service.settleEligibleMatch({ thenCreateNext: true });
  const afterRun1 = await copies();
  const aRow = afterRun1.find((c) => c.id === a);
  const created = afterRun1.filter((c) => c.id !== a);
  // THE BUG: A left unsettled while a newer match exists.
  const orphaned = aRow.status === 1 && created.length > 0;
  console.log(`  run 1: A status=${aRow.status}, new matches created=${created.length}, orphaned=${orphaned}`);
  assert.equal(orphaned, false, 'match A must never be left open with a newer match created after it');

  // The next run, 30 seconds later: A is settled.
  clock = clock.clone().add(30, 'seconds');
  await Service.settleEligibleMatch({ thenCreateNext: true });
  const afterRun2 = await copies();
  assert.equal(afterRun2.find((c) => c.id === a).status, 2, 'A is settled by the next run');
  assert.ok(afterRun2.length >= 2, 'the game kept going: a next match exists');
});

test('exactly 5.000 s to go: A is settled and the next match is created after it', async () => {
  await reset();
  const at = moment.tz('2026-12-22 12:20:20', IST);
  clock = at.clone().subtract(5000, 'milliseconds').subtract(6, 'milliseconds'); // first reading lands on 5.000
  const a = await makeCopy(at);
  await Service.settleEligibleMatch({ thenCreateNext: true });
  const rows = await copies();
  assert.equal(rows.find((c) => c.id === a).status, 2);
  assert.equal(rows.filter((c) => c.id !== a).length, 1, 'one next match, not two');
});

test('normal case: a match 2 s past its time is settled and exactly one next match is created', async () => {
  await reset();
  const at = moment.tz('2026-12-22 12:30:20', IST);
  clock = at.clone().add(2, 'seconds');
  const a = await makeCopy(at);
  await Service.settleEligibleMatch({ thenCreateNext: true });
  const rows = await copies();
  assert.equal(rows.find((c) => c.id === a).status, 2);
  assert.equal(rows.filter((c) => c.id !== a).length, 1);
});

test('normal case: a match with 25 s to go is left alone and no extra match is created', async () => {
  await reset();
  const at = moment.tz('2026-12-22 12:40:20', IST);
  clock = at.clone().subtract(25, 'seconds');
  const a = await makeCopy(at);
  await Service.settleEligibleMatch({ thenCreateNext: true });
  const rows = await copies();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 1);
  assert.equal(rows[0].id, a);
});
