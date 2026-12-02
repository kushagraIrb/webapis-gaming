// New-user gate for Match ID and Transfer (services/newUserGateService.js, helpers/newUserGate.js,
// routes/matchIdRouter.js).
//
// Run with:  node --test tests/newUserGate.test.js
//
// Needs the LOCAL gaming_rewamp database (and sql/20261202-new-user-gate-unlock.sql applied to it). It mounts the real
// Match ID router on a throwaway local HTTP server, so no separately running API is needed. Every test creates its own
// throwaway users (first name "GateProbe") and removes them and their rows in a `finally` block.
// Never point this at a live database.

require('moment-timezone'); // same reason as tests/security-regression.test.js: patch the shared moment first

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');
const moment = require('moment-timezone');
require('dotenv').config();

const db = require('../config/database');
const matchIdRouter = require('../routes/matchIdRouter');
const NewUserGateService = require('../services/newUserGateService');

const JWT_SECRET = process.env.JWT_SECRET;
const IST = 'Asia/Kolkata';
const SQL_TIME = 'YYYY-MM-DD HH:mm:ss';

let server;
let baseUrl;
let counter = 0;
const createdUsers = [];

// Defined before the hooks below: node:test can start running them before the rest of this file has been evaluated.
const q = (sql, params) => db.promise().query(sql, params);

test.before(async () => {
  assert.match(String(process.env.DB_HOST), /^(localhost|127\.0\.0\.1)$/, 'this test must only run against a local database');
  assert.equal(process.env.DB_NAME, 'gaming_rewamp', 'this test renames and deletes rows: only the local gaming_rewamp database is allowed');
  // A previous run that was killed during the "table does not exist" test leaves the table renamed: put it back.
  const [hidden] = await q("SHOW TABLES LIKE 'tbl_new_user_gate_unlock_hidden'");
  const [visible] = await q("SHOW TABLES LIKE 'tbl_new_user_gate_unlock'");
  if (hidden.length && !visible.length) await q('RENAME TABLE tbl_new_user_gate_unlock_hidden TO tbl_new_user_gate_unlock');
  process.env.MATCH_ID_GATE_MODE = 'enforce';
  const app = express();
  app.use('/api/match-id', matchIdRouter);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/match-id`;
});

test.after(async () => {
  for (const id of createdUsers) await removeUser(id);
  await new Promise((resolve) => server.close(resolve));
  delete process.env.MATCH_ID_GATE_MODE;
  db.end();
});

test.beforeEach(() => {
  process.env.MATCH_ID_GATE_MODE = 'enforce';
});

// A throwaway user registered `hoursOld` hours ago (IST wall clock, the way the app stores it).
const makeUser = (hoursOld) =>
  makeUserCreatedAt(moment().tz(IST).subtract(Math.round(hoursOld * 3600), 'seconds').format(SQL_TIME));

// A throwaway user whose registration time is exactly `created` ('YYYY-MM-DD HH:mm:ss', IST).
//
// The local gaming_rewamp database holds wallet rows (tbl_transaction_history) for user ids ABOVE its highest registered
// user, so a fresh auto-increment id can land on someone else's old balance. Such a user could pass the wallet check
// after the gate and create a real request, so an id that already has wallet rows is thrown away and the next one used.
async function makeUserCreatedAt(created) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    counter += 1;
    const [ins] = await q(
      `INSERT INTO tbl_registration
         (first_name, last_name, email, password, phone, pincode, is_eighteen, is_verified, user_status, created, status, ip_status)
       VALUES ('GateProbe','Throwaway',?,'x',?,'000000',1,1,'active',?,1,1)`,
      [`gate-probe-${Date.now()}-${counter}@invalid.local`, `8${String(Date.now()).slice(-8)}${counter}`.slice(0, 15), created]
    );
    const userId = ins.insertId;
    const [[ledger]] = await q('SELECT COUNT(*) AS n FROM tbl_transaction_history WHERE user_id = ?', [userId]);
    if (ledger.n > 0) {
      await q('DELETE FROM tbl_registration WHERE id = ?', [userId]);
      continue;
    }
    createdUsers.push(userId);
    const token = jwt.sign({ id: userId }, JWT_SECRET, { expiresIn: '1h' });
    await q('UPDATE tbl_registration SET session_token = ? WHERE id = ?', [token, userId]);
    return { userId, token };
  }
  throw new Error('could not find a user id with no wallet rows in 200 tries');
}

async function removeUser(userId) {
  for (const table of ['tbl_deposit_list', 'tbl_with_dep', 'tbl_user_match_ids', 'tbl_new_user_gate_unlock', 'tbl_transfer_requests', 'tbl_match_id_reqs']) {
    await q(`DELETE FROM ${table} WHERE user_id = ?`, [userId]).catch(() => {});
  }
  await q('DELETE FROM tbl_registration WHERE id = ?', [userId]).catch(() => {});
}

const addDeposit = (userId, { verified = 0, fake = 0, status = 1 } = {}) =>
  q('INSERT INTO tbl_deposit_list (user_id, deposit_amount_step1, status, verified, fake_deposit, approved_date) VALUES (?, 500, ?, ?, ?, NOW())', [userId, status, verified, fake]);

const addWithDep = (userId, { method, transType }) =>
  q('INSERT INTO tbl_with_dep (method, user_id, amount, trans_type, userBy, created_date) VALUES (?, ?, 500, ?, 1, NOW())', [method, userId, transType]);

async function call(token, method, route, body) {
  const resp = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: resp.status, json, text };
}

const getId = (token) => call(token, 'POST', '/get-id', { site_id: 1, requested_amount: 500 });
const transfer = (token) => call(token, 'POST', '/transfer-req', { site_id: 1, requested_amount: 500, transfer_type: 'app_to_id' });

// A request the gate lets through reaches the controller, and a user with an empty wallet is stopped there. That 400 is
// what "passed the gate" looks like in these tests, and it writes nothing.
const assertPassedGate = (resp) => {
  assert.equal(resp.status, 400);
  assert.equal(resp.json.status, false);
  assert.notEqual(resp.json.code, 'NEW_USER_WAIT');
  assert.notEqual(resp.json.code, 'NEW_USER_REVIEW');
  assert.match(resp.json.message, /Insufficient wallet balance/);
};

const assertWait = (resp) => {
  assert.equal(resp.status, 400);
  assert.equal(resp.json.status, false);
  assert.equal(resp.json.code, 'NEW_USER_WAIT');
  assert.match(resp.json.message, /first 24 hours/);
  assert.match(resp.json.message, /Please wait/);
};

const assertReview = (resp) => {
  assert.equal(resp.status, 400);
  assert.equal(resp.json.status, false);
  assert.equal(resp.json.code, 'NEW_USER_REVIEW');
};

// ── Under 24 hours ──────────────────────────────────────────────────────────────────────────────────────────────────
test('a user under 24 hours old is told to wait, on both Match ID and Transfer', async () => {
  const { token } = await makeUser(1);
  const matchId = await getId(token);
  assertWait(matchId);
  assert.ok(matchId.json.seconds_remaining > 22.5 * 3600 && matchId.json.seconds_remaining <= 23 * 3600, `seconds_remaining ${matchId.json.seconds_remaining}`);
  assert.match(matchId.json.eligible_at_text, /IST$/);
  assert.ok(matchId.json.eligible_at, 'eligible_at is returned');
  assertWait(await transfer(token));
});

test('an admin-verified deposit inside the first 24 hours does not open it early: the user still waits', async () => {
  const { userId, token } = await makeUser(5);
  await addDeposit(userId, { verified: 1 });
  assertWait(await getId(token));
  assertWait(await transfer(token));
});

test('the clock is IST: 5 hours old waits about 19 hours more, 23.9 hours old is still waiting, 24.1 hours old is not', async () => {
  const five = await makeUser(5);
  const resp = await getId(five.token);
  assertWait(resp);
  assert.ok(resp.json.seconds_remaining > 18.9 * 3600 && resp.json.seconds_remaining < 19.1 * 3600, `seconds_remaining ${resp.json.seconds_remaining}`);

  assertWait(await getId((await makeUser(23.9)).token));
  assertReview(await getId((await makeUser(24.1)).token));
});

// ── 24 hours passed ─────────────────────────────────────────────────────────────────────────────────────────────────
test('24 hours passed with no approved deposit: a neutral message that never mentions a deposit', async () => {
  const { token } = await makeUser(25);
  for (const resp of [await getId(token), await transfer(token)]) {
    assertReview(resp);
    assert.doesNotMatch(resp.text, /deposit/i, 'the response must not mention a deposit');
    assert.doesNotMatch(resp.text, /reason|approv|verif|pending/i, 'the response must not say what is missing');
    assert.match(resp.json.message, /contact support/);
    assert.equal(resp.json.seconds_remaining, undefined);
  }
});

test('24 hours passed and an admin-verified deposit: allowed on both', async () => {
  const { userId, token } = await makeUser(25);
  await addDeposit(userId, { verified: 1 });
  assertPassedGate(await getId(token));
  assertPassedGate(await transfer(token));
});

test('24 hours passed and a deposit an admin added (Add W&D, and W&D with Screenshot): allowed', async () => {
  for (const method of [1, 2]) {
    const { userId, token } = await makeUser(25);
    await addWithDep(userId, { method, transType: 2 });
    assertPassedGate(await getId(token));
  }
});

test('deposits that do not count: not verified, marked fake, rejected, an admin withdrawal, an ID transfer', async () => {
  const cases = [
    ['user-made deposit nobody verified (verified = 0)', (id) => addDeposit(id, { verified: 0 })],
    ['verified but marked fake', (id) => addDeposit(id, { verified: 1, fake: 1 })],
    ['verified but status rejected', (id) => addDeposit(id, { verified: 1, status: 2 })],
    ['an admin withdrawal (trans_type 1)', (id) => addWithDep(id, { method: 1, transType: 1 })],
    ['an ID transfer credit (method 3)', (id) => addWithDep(id, { method: 3, transType: 2 })],
  ];
  for (const [label, setup] of cases) {
    const { userId, token } = await makeUser(25);
    await setup(userId);
    const resp = await getId(token);
    assert.equal(resp.json && resp.json.code, 'NEW_USER_REVIEW', label);
  }
});

// ── Exemption and staying unlocked ──────────────────────────────────────────────────────────────────────────────────
test('a user who already owns a Match ID is never blocked, even under 24 hours old with no deposit', async () => {
  const { userId, token } = await makeUser(1);
  await q("INSERT INTO tbl_user_match_ids (user_id, site_id, match_username, match_password) VALUES (?, 1, 'gate-probe', 'x')", [userId]);
  assertPassedGate(await getId(token));
  assertPassedGate(await transfer(token));
});

test('once unlocked, a user stays unlocked even if the deposit approval is revoked afterwards', async () => {
  const { userId, token } = await makeUser(25);
  await addDeposit(userId, { verified: 1 });
  assertPassedGate(await getId(token));
  const [[marker]] = await q('SELECT reason FROM tbl_new_user_gate_unlock WHERE user_id = ?', [userId]);
  assert.equal(marker.reason, 'qualified');

  await q('UPDATE tbl_deposit_list SET verified = 0 WHERE user_id = ?', [userId]); // admin revokes
  assertPassedGate(await getId(token));
  assertPassedGate(await transfer(token));
});

test('a revoked approval before the user ever tried does re-lock a user who never got the marker', async () => {
  const { userId, token } = await makeUser(25);
  await addDeposit(userId, { verified: 1 });
  await q('UPDATE tbl_deposit_list SET verified = 0 WHERE user_id = ?', [userId]);
  assertReview(await getId(token)); // nothing was remembered yet, so the live rules decide
});

// ── What stays open ─────────────────────────────────────────────────────────────────────────────────────────────────
test('a locked user can still use transfer history, demo sites, my IDs and cancel (none of these create a request)', async () => {
  const { token } = await makeUser(1);
  assert.equal((await call(token, 'GET', '/transfer-history?page=1&perPage=10')).status, 200);
  assert.equal((await call(token, 'GET', '/demo-sites?page=1&perPage=10')).status, 200);
  assert.equal((await call(token, 'GET', '/my-ids?page=1&perPage=10')).status, 200);
  const cancel = await call(token, 'POST', '/cancel-req', {});
  assert.notEqual(cancel.json && cancel.json.code, 'NEW_USER_WAIT');
  assert.match(cancel.json.message, /transfer_id is required/);
});

test('GET /access tells the website the state without blocking and without saying what is missing', async () => {
  const waiting = await call((await makeUser(2)).token, 'GET', '/access');
  assert.equal(waiting.status, 200);
  assert.equal(waiting.json.status, true);
  assert.equal(waiting.json.data.state, 'wait');
  assert.equal(waiting.json.data.code, 'NEW_USER_WAIT');
  assert.ok(waiting.json.data.seconds_remaining > 0);

  const review = await call((await makeUser(30)).token, 'GET', '/access');
  assert.equal(review.json.data.state, 'review');
  assert.equal(review.json.data.code, 'NEW_USER_REVIEW');
  assert.doesNotMatch(review.text, /deposit/i);

  const { userId, token } = await makeUser(30);
  await addDeposit(userId, { verified: 1 });
  const open = await call(token, 'GET', '/access');
  assert.deepEqual(open.json.data, { state: 'allowed' });
});

test('login errors are untouched: no token is still 401 from the auth middleware, not the gate', async () => {
  const resp = await fetch(`${baseUrl}/get-id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(resp.status, 401);
});

// ── The switch ──────────────────────────────────────────────────────────────────────────────────────────────────────
test('MATCH_ID_GATE_MODE=log never blocks; =off never blocks; unknown values mean enforce', async () => {
  const { token } = await makeUser(1);

  process.env.MATCH_ID_GATE_MODE = 'log';
  assertPassedGate(await getId(token));

  process.env.MATCH_ID_GATE_MODE = 'off';
  assertPassedGate(await getId(token));

  process.env.MATCH_ID_GATE_MODE = 'banana';
  assertWait(await getId(token));
});

// ── Service level ───────────────────────────────────────────────────────────────────────────────────────────────────
test('log mode records who would be blocked but allows; off mode allows without a check; an unset switch means enforce', async () => {
  const { userId } = await makeUser(1);

  process.env.MATCH_ID_GATE_MODE = 'log';
  const logged = await NewUserGateService.getAccess(userId);
  assert.equal(logged.state, 'allowed');
  assert.equal(logged.reason, 'log_only');
  assert.equal(logged.wouldBlock, 'wait', 'log mode must remember what enforce mode would have done');

  process.env.MATCH_ID_GATE_MODE = 'off';
  const off = await NewUserGateService.getAccess(userId);
  assert.equal(off.state, 'allowed');
  assert.equal(off.reason, 'gate_off');
  assert.equal(off.wouldBlock, undefined);

  delete process.env.MATCH_ID_GATE_MODE;
  assert.equal((await NewUserGateService.getAccess(userId)).state, 'wait');
});

test('the 24-hour line is exact: 86,399 seconds old still waits, 86,400 seconds old does not', async () => {
  const nowIst = '2026-12-10 12:00:00';
  const justUnder = await makeUserCreatedAt('2026-12-09 12:00:01'); // 86,399 s before nowIst
  const exactly = await makeUserCreatedAt('2026-12-09 12:00:00');   // 86,400 s before nowIst

  const waiting = await NewUserGateService.getAccess(justUnder.userId, { nowIst });
  assert.equal(waiting.state, 'wait');
  assert.equal(waiting.secondsRemaining, 1);

  const open = await NewUserGateService.getAccess(exactly.userId, { nowIst });
  assert.equal(open.state, 'review', '24 hours have passed; no deposit, so the neutral state');
});

test('a registration time that cannot be read fails closed to review, never to a wait time', async (t) => {
  const { userId } = await makeUser(30);
  try {
    await q("UPDATE tbl_registration SET created = '0000-00-00 00:00:00' WHERE id = ?", [userId]);
  } catch (error) {
    t.skip(`this MySQL does not allow a zero date here (${error.code})`);
    return;
  }
  const access = await NewUserGateService.getAccess(userId);
  assert.equal(access.state, 'review');
  assert.equal(access.secondsRemaining, undefined);
  assert.doesNotMatch(access.message, /Invalid date/);
});

test('a database failure while reading the unlock marker is not read as "never unlocked"', async () => {
  const { userId } = await makeUser(25);
  await addDeposit(userId, { verified: 1 });
  await NewUserGateService.getAccess(userId); // qualifies, so a marker is written
  await q('UPDATE tbl_deposit_list SET verified = 0 WHERE user_id = ?', [userId]); // approval revoked

  const NewUserGateModel = require('../models/newUserGateModel');
  const original = NewUserGateModel.isUnlocked;
  NewUserGateModel.isUnlocked = async () => { const e = new Error('Lock wait timeout exceeded'); e.code = 'ER_LOCK_WAIT_TIMEOUT'; throw e; };
  try {
    await assert.rejects(() => NewUserGateService.getAccess(userId), /Lock wait timeout/);
  } finally {
    NewUserGateModel.isUnlocked = original;
  }
  assert.equal((await NewUserGateService.getAccess(userId)).state, 'allowed', 'and once the database answers again the user is still unlocked');
});

test('a user that does not exist fails closed (review), never allowed', async () => {
  const access = await NewUserGateService.getAccess(2147480000);
  assert.equal(access.state, 'review');
});

test('the gate still works when tbl_new_user_gate_unlock does not exist yet (the live rules decide)', async () => {
  const ok = await makeUser(25);
  await addDeposit(ok.userId, { verified: 1 });
  const locked = await makeUser(25);

  await q('RENAME TABLE tbl_new_user_gate_unlock TO tbl_new_user_gate_unlock_hidden');
  try {
    assertPassedGate(await getId(ok.token));
    assertReview(await getId(locked.token));
  } finally {
    await q('RENAME TABLE tbl_new_user_gate_unlock_hidden TO tbl_new_user_gate_unlock');
  }
});

test('the public part of a result never carries the internal reason', async () => {
  const access = await NewUserGateService.getAccess((await makeUser(30)).userId);
  assert.equal(access.state, 'review');
  assert.ok(access.reason, 'the service keeps a reason for logs');
  const body = NewUserGateService.toPublic(access);
  assert.deepEqual(Object.keys(body).sort(), ['code', 'message', 'state']);
});

// ── No way around the gate ──────────────────────────────────────────────────────────────────────────────────────────
test('both routes that create a request carry the gate, ahead of the controller', () => {
  const found = {};
  for (const layer of matchIdRouter.stack) {
    if (!layer.route) continue;
    const route = layer.route;
    if (route.methods.post && ['/get-id', '/transfer-req'].includes(route.path)) {
      found[route.path] = route.stack.map((s) => s.name);
    }
  }
  assert.deepEqual(Object.keys(found).sort(), ['/get-id', '/transfer-req']);
  for (const [route, handlers] of Object.entries(found)) {
    assert.equal(handlers[0], 'newUserGate', `${route} must run newUserGate first`);
    assert.ok(handlers.length >= 2, `${route} must still reach the controller`);
  }
});

test('only matchIdService creates Match ID / Transfer requests, so no other code path can skip the gate', () => {
  const root = path.join(__dirname, '..');
  const skip = new Set(['node_modules', 'tests', 'sql', 'uploads', 'docs', 'swagger', 'info', '.git', '.github']);
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  })(root);

  const rel = (f) => path.relative(root, f).split(path.sep).join('/');
  const callers = (pattern) => files.filter((f) => pattern.test(fs.readFileSync(f, 'utf8'))).map(rel).sort();

  // model writers: defined in the model, called only from the service
  assert.deepEqual(callers(/\binsertMatchIdRequest\s*\(/), ['models/matchIdModel.js', 'services/matchIdService.js']);
  assert.deepEqual(callers(/\binsertTransferReq\s*\(/), ['models/matchIdModel.js', 'services/matchIdService.js']);
  // service writers: defined in the service, called only from the controller
  assert.deepEqual(callers(/\bcreateMatchIdRequest\s*\(/), ['controllers/MatchIdController.js', 'services/matchIdService.js']);
  assert.deepEqual(callers(/\bcreateTransferReq\s*\(/), ['controllers/MatchIdController.js', 'services/matchIdService.js']);
  // the controller actions are mounted only by the Match ID router
  assert.deepEqual(callers(/\bmatchIdController\.(createMatchIdRequest|createTransferReq)\b/), ['routes/matchIdRouter.js']);
});
