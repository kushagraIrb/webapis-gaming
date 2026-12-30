const crypto = require('crypto');
const db = require('../config/database');
const premiumMove = require('./premiumMove');
const DeviceTrust = require('../services/deviceTrustService');
const { deliverOtp } = require('./otpDelivery');
const { clientIp } = require('./clientInfo');
const { logger } = require('../logger');

// In the Premium popup, after "Yes, move me", the user may change his phone number before he moves, because Premium
// logs in with the phone number and a code. Two steps, in this order:
//   1. a 6-digit code is emailed to the account's email; he enters it (startEmail, verifyEmail)
//   2. he types the new number, a 6-digit code is sent for it; he enters it and tbl_registration.phone is changed
//      (sendPhone, confirm)
// Each code: valid 10 minutes, 5 wrong tries, 3 resends 60 seconds apart, single use. After step 1 he has 15 minutes
// for step 2. The change is written to the Premium move log (old and new number, masked).
//
// The codes live in the existing otp_verified table, like the email-setup and bank account codes:
//   step 1: purpose 'premium_phone_email', otp_type 1, email = the account's email, phone empty
//   step 2: purpose 'premium_phone_new',   otp_type 2, phone = the new number,      email empty
// Both rows carry the user and the attempt's key (payload_hash). used_at marks a code that was entered right. A row
// never has both email and phone, so the signup code lookup (email AND phone) can never match it.
//
// There is no SMS yet, so the new number's code can only be shown on screen: PREMIUM_PHONE_CODE_ON_SCREEN=true
// (dev only). Without it the change is not offered at all, and the popup works as before.

const { OTP_VALID_MINUTES, OTP_MAX_ATTEMPTS, OTP_MAX_RESENDS, RESEND_GAP_SECONDS, sha256, escapeHtml, fail } = DeviceTrust.shared;
const EMAIL_STEP = 'premium_phone_email';
const PHONE_STEP = 'premium_phone_new';
const MAX_TRIES_PER_HOUR = 5;
const PHONE_STEP_MINUTES = 15;
const PHONE_FORMAT = /^\d{10}$/;

const codeOnScreen = () => String(process.env.PREMIUM_PHONE_CODE_ON_SCREEN || '').trim().toLowerCase() === 'true';
const isAvailable = () => codeOnScreen();
const newCode = () => String(crypto.randomInt(100000, 1000000));
const maskPhone = (phone) => {
    const text = String(phone || '');
    return text.length >= 4 ? `${text.slice(0, 2)}******${text.slice(-2)}` : '**********';
};
const sameText = (a, b) => {
    const left = Buffer.from(String(a || ''));
    const right = Buffer.from(String(b || ''));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
};
const expired = (message = 'This verification has expired. Please start again.') => fail(message, 400, { restartPhoneChange: true });
const assertCode = (code) => {
    if (!/^\d{6}$/.test(String(code || '').trim())) throw fail('Please enter the 6-digit code.', 400);
    return String(code).trim();
};

async function userRow(conn, userId, lock = false) {
    const [rows] = await conn.query(`SELECT id, first_name, phone, email FROM tbl_registration WHERE id = ?${lock ? ' FOR UPDATE' : ''}`, [userId]);
    return rows[0] || null;
}

// Only a user who has the Premium popup open (status offered) may do this.
async function assertOffered(userId) {
    const offer = await premiumMove.offerFor(userId);
    if (!offer.show) throw fail('There is no Premium upgrade waiting for your account.', 400);
}

async function numberTaken(conn, phone, userId) {
    const [rows] = await conn.query('SELECT id FROM tbl_registration WHERE phone = ? AND id <> ? LIMIT 1', [phone, userId]);
    return rows.length > 0;
}

// One code row of this attempt (step 1 or 2), with its timers.
async function codeRow(conn, userId, key, purpose, lock = false) {
    const [rows] = await conn.query(
        `SELECT id, user_id, email, phone, otp, attempts, resend_count, used_at,
                TIMESTAMPDIFF(SECOND, last_sent_at, NOW()) AS seconds_since_sent,
                TIMESTAMPDIFF(SECOND, used_at, NOW()) AS seconds_since_used
           FROM otp_verified WHERE purpose = ? AND payload_hash = ? ORDER BY id DESC LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
        [purpose, sha256(String(key || ''))]
    );
    const row = rows[0];
    return row && Number(row.user_id) === Number(userId) ? row : null;
}

const codeLive = (row) => !row.used_at && Number(row.seconds_since_sent) < OTP_VALID_MINUTES * 60;

// Step 1 passed, and not too long ago.
async function emailPassed(conn, userId, key) {
    const row = await codeRow(conn, userId, key, EMAIL_STEP);
    return !!row && !!row.used_at && Number(row.seconds_since_used) < PHONE_STEP_MINUTES * 60;
}

function sendEmailCode(email, firstName, code, ip) {
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; text-align: center;">
            <h2>Gaming Helper Online</h2>
            <p>Hello ${escapeHtml(firstName || 'there')},</p>
            <p>You asked to change your phone number before moving to Premium.</p>
            <p>Enter this code to confirm it is you:</p>
            <p style="font-size: 32px; letter-spacing: 8px; font-weight: bold; margin: 16px 0;">${code}</p>
            <p>This code is valid for ${OTP_VALID_MINUTES} minutes. Never share it with anyone.</p>
            <p style="color: #666; font-size: 13px;">IP address: ${escapeHtml(ip || 'Unknown')}</p>
            <p style="color: #666; font-size: 13px;">If you did not ask for this, ignore this email and contact support.</p>
        </div>`;
    return Promise.resolve(deliverOtp({ kind: 'premium phone change code', to: email, subject: 'Gaming Helper Online - Confirm your phone number change', html, code }))
        .catch((error) => logger.error(`Phone change mail could not be sent: ${error.message}`));
}

// When SMS exists, the new number's code is sent here. Until then it is only shown on screen (dev).
function sendPhoneCode() {}

// Counts a wrong code; answers the error to throw.
async function wrongCode(conn, row, label) {
    await conn.query('UPDATE otp_verified SET attempts = attempts + 1 WHERE id = ?', [row.id]);
    const left = OTP_MAX_ATTEMPTS - row.attempts - 1;
    if (left <= 0) return expired('Too many wrong codes. Please start again.');
    return fail(`The ${label} code is incorrect. ${left} attempt${left === 1 ? '' : 's'} left.`, 400);
}

// A new code for an existing row (resend): 60 seconds apart, at most 3 times.
async function replaceCode(conn, row) {
    if (row.resend_count >= OTP_MAX_RESENDS) throw expired('Too many codes requested. Please start again.');
    const wait = RESEND_GAP_SECONDS - Number(row.seconds_since_sent);
    if (wait > 0) throw fail(`Please wait ${wait} seconds before asking for a new code.`, 429);
    const code = newCode();
    await conn.query(
        'UPDATE otp_verified SET otp = ?, attempts = 0, resend_count = resend_count + 1, last_sent_at = NOW() WHERE id = ?',
        [code, row.id]
    );
    return code;
}

// What the screen needs: the user's own number to confirm (always shown, even when changing it is off), and
// whether he may change it. Changing needs a code on the new number, so it is only offered while codes can be
// delivered (PREMIUM_PHONE_CODE_ON_SCREEN until SMS exists).
async function info(userId) {
    const user = await userRow(db.promise(), userId);
    if (!user) return { available: false };
    return {
        available: isAvailable(),
        phone: String(user.phone || ''),
        maskedPhone: maskPhone(user.phone),
        hasEmail: !!String(user.email || '').trim(),
        maskedEmail: user.email ? DeviceTrust.maskEmail(user.email) : null,
    };
}

// Step 1a: email a code to the account's email.
async function startEmail(userId, req) {
    if (!isAvailable()) throw fail('Changing the phone number is not available right now.', 400);
    await assertOffered(userId);
    const conn = db.promise();
    const user = await userRow(conn, userId);
    if (!user) throw fail('User not found.', 404);
    const email = String(user.email || '').trim();
    if (!email) throw fail('Please add and verify your email address first.', 403, { emailRequired: true });

    const [[{ tries }]] = await conn.query(
        'SELECT COUNT(*) AS tries FROM otp_verified WHERE user_id = ? AND purpose = ? AND last_sent_at > NOW() - INTERVAL 1 HOUR',
        [userId, EMAIL_STEP]
    );
    if (Number(tries) >= MAX_TRIES_PER_HOUR) throw fail('Too many tries. Please try again after an hour.', 429);

    const key = crypto.randomBytes(32).toString('hex');
    const code = newCode();
    await conn.query(
        `INSERT INTO otp_verified (user_id, purpose, otp, otp_type, email, phone, payload_hash, last_sent_at)
         VALUES (?, ?, ?, 1, ?, NULL, ?, NOW())`,
        [userId, EMAIL_STEP, code, email, sha256(key)]
    );
    sendEmailCode(email, user.first_name, code, clientIp(req));
    return { key, maskedEmail: DeviceTrust.maskEmail(email) };
}

// Step 1b: check the email code.
async function verifyEmail(userId, key, emailCode) {
    const code = assertCode(emailCode);
    await assertOffered(userId);
    const conn = db.promise();
    const row = await codeRow(conn, userId, key, EMAIL_STEP);
    if (!row || !codeLive(row)) throw expired();
    if (row.attempts >= OTP_MAX_ATTEMPTS) throw expired('Too many wrong codes. Please start again.');
    if (!sameText(row.otp, code)) throw await wrongCode(conn, row, 'email');
    const [result] = await conn.query('UPDATE otp_verified SET used_at = NOW() WHERE id = ? AND used_at IS NULL', [row.id]);
    if (!result.affectedRows) throw expired();
    return { ok: true, message: 'Email verified. Now enter your new phone number.' };
}

// Step 2a: the new number; a code is sent for it. Called again (another number, or a resend) = new code, 60 seconds apart.
async function sendPhone(userId, key, rawPhone, req) {
    await assertOffered(userId);
    const conn = db.promise();
    if (!(await emailPassed(conn, userId, key))) throw expired();
    const user = await userRow(conn, userId);
    if (!user) throw fail('User not found.', 404);

    const phone = String(rawPhone || '').replace(/\D/g, '');
    if (!PHONE_FORMAT.test(phone)) throw fail('Please enter a valid 10-digit phone number.', 400);
    if (phone === String(user.phone)) throw fail('This is already your phone number.', 400);
    if (await numberTaken(conn, phone, userId)) throw fail('This phone number is already used by another account.', 409);

    const existing = await codeRow(conn, userId, key, PHONE_STEP);
    let code;
    if (existing && !existing.used_at) {
        code = await replaceCode(conn, existing);
        await conn.query('UPDATE otp_verified SET phone = ? WHERE id = ?', [phone, existing.id]);
    } else {
        code = newCode();
        await conn.query(
            `INSERT INTO otp_verified (user_id, purpose, otp, otp_type, email, phone, payload_hash, last_sent_at)
             VALUES (?, ?, ?, 2, NULL, ?, ?, NOW())`,
            [userId, PHONE_STEP, code, phone, sha256(String(key))]
        );
    }
    sendPhoneCode(phone, code, clientIp(req));
    return { maskedPhone: maskPhone(phone), ...(codeOnScreen() && { phoneCode: code }) };
}

// Sends the current step's code again: the email code before the email is verified, else the new number's code.
async function resend(userId, key, req) {
    const conn = db.promise();
    const emailRow = await codeRow(conn, userId, key, EMAIL_STEP);
    if (!emailRow) throw expired();
    if (emailRow.used_at) {
        const phoneRow = await codeRow(conn, userId, key, PHONE_STEP);
        if (!phoneRow || phoneRow.used_at) throw fail('Please enter your new phone number first.', 400);
        return sendPhone(userId, key, phoneRow.phone, req);
    }
    if (Number(emailRow.seconds_since_sent) >= OTP_VALID_MINUTES * 60) throw expired();
    const code = await replaceCode(conn, emailRow);
    const user = await userRow(conn, userId);
    sendEmailCode(emailRow.email, user && user.first_name, code, clientIp(req));
    return { maskedEmail: DeviceTrust.maskEmail(emailRow.email) };
}

// Step 2b: check the new number's code and change tbl_registration.phone. Answers { ok: true, maskedPhone }.
async function confirm(userId, key, phoneCode) {
    const code = assertCode(phoneCode);
    await assertOffered(userId);

    const conn = await db.promise().getConnection();
    try {
        await conn.beginTransaction();
        if (!(await emailPassed(conn, userId, key))) throw expired();
        const row = await codeRow(conn, userId, key, PHONE_STEP, true);
        if (!row || !codeLive(row)) throw expired();
        if (row.attempts >= OTP_MAX_ATTEMPTS) throw expired('Too many wrong codes. Please start again.');
        if (!sameText(row.otp, code)) {
            const error = await wrongCode(conn, row, 'phone');
            await conn.commit();
            throw error;
        }
        const user = await userRow(conn, userId, true);
        if (!user) throw fail('User not found.', 404);
        if (await numberTaken(conn, row.phone, userId)) {
            throw fail('This phone number is already used by another account.', 409, { restartPhoneChange: true });
        }
        await conn.query('UPDATE tbl_registration SET phone = ? WHERE id = ?', [row.phone, userId]);
        await conn.query('UPDATE otp_verified SET used_at = NOW() WHERE id = ?', [row.id]);
        await premiumMove.logOfferStep(conn, userId, 'phone_changed', `Phone changed from ${maskPhone(user.phone)} to ${maskPhone(row.phone)} (email code, then new number code)`);
        await conn.commit();
        return { ok: true, maskedPhone: maskPhone(row.phone), message: 'Your phone number is changed. Use the new number to log in to Premium.' };
    } catch (error) {
        try { await conn.rollback(); } catch (_) { /* already committed */ }
        throw error;
    } finally {
        conn.release();
    }
}

module.exports = { isAvailable, info, startEmail, verifyEmail, sendPhone, resend, confirm, maskPhone };
