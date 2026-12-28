const crypto = require('crypto');
const db = require('../config/database');
const premiumMove = require('./premiumMove');
const DeviceTrust = require('../services/deviceTrustService');
const { deliverOtp } = require('./otpDelivery');
const { clientIp } = require('./clientInfo');
const { logger } = require('../logger');

// In the Premium popup, after "Yes, move me", the user may change his phone number before he moves, because Premium
// logs in with the phone number and a code. He proves it with two 6-digit codes: one emailed to his account's email,
// one for the new number. Both are valid 10 minutes, 5 wrong tries, 3 resends 60 seconds apart, single use.
// Every try is a row in tbl_premium_phone_change; a finished one (done_at) is the record of the change.
//
// There is no SMS yet, so the new number's code can only be shown on screen: PREMIUM_PHONE_CODE_ON_SCREEN=true
// (dev only). Without it the change is not offered at all, and the popup works as before.

const { OTP_VALID_MINUTES, OTP_MAX_ATTEMPTS, OTP_MAX_RESENDS, RESEND_GAP_SECONDS, sha256, escapeHtml, fail } = DeviceTrust.shared;
const MAX_TRIES_PER_HOUR = 5;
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

async function userRow(conn, userId) {
    const [rows] = await conn.query('SELECT id, first_name, phone, email FROM tbl_registration WHERE id = ?', [userId]);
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

function sendEmailCode(email, firstName, code, newPhone, ip) {
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; text-align: center;">
            <h2>Gaming Helper Online</h2>
            <p>Hello ${escapeHtml(firstName || 'there')},</p>
            <p>You asked to change your phone number to <b>${escapeHtml(maskPhone(newPhone))}</b> before moving to Premium.</p>
            <p>Enter this code to confirm:</p>
            <p style="font-size: 32px; letter-spacing: 8px; font-weight: bold; margin: 16px 0;">${code}</p>
            <p>This code is valid for ${OTP_VALID_MINUTES} minutes. Never share it with anyone.</p>
            <p style="color: #666; font-size: 13px;">IP address: ${escapeHtml(ip || 'Unknown')}</p>
            <p style="color: #666; font-size: 13px;">If you did not ask for this, ignore this email and contact support.</p>
        </div>`;
    return Promise.resolve(deliverOtp({ kind: 'premium phone change code', to: email, subject: 'Gaming Helper Online - Confirm your new phone number', html, code }))
        .catch((error) => logger.error(`Phone change mail could not be sent: ${error.message}`));
}

// What the screen needs to show the choice.
async function info(userId) {
    if (!isAvailable()) return { available: false };
    const user = await userRow(db.promise(), userId);
    if (!user) return { available: false };
    return {
        available: true,
        maskedPhone: maskPhone(user.phone),
        hasEmail: !!String(user.email || '').trim(),
        maskedEmail: user.email ? DeviceTrust.maskEmail(user.email) : null,
    };
}

function answer(row, key) {
    return {
        key,
        maskedEmail: DeviceTrust.maskEmail(row.email),
        maskedPhone: maskPhone(row.new_phone),
        ...(codeOnScreen() && { phoneCode: row.phone_code }),
    };
}

async function start(userId, rawPhone, req) {
    if (!isAvailable()) throw fail('Changing the phone number is not available right now.', 400);
    await assertOffered(userId);
    const conn = db.promise();
    const user = await userRow(conn, userId);
    if (!user) throw fail('User not found.', 404);
    const email = String(user.email || '').trim();
    if (!email) throw fail('Please add and verify your email address first.', 403, { emailRequired: true });

    const phone = String(rawPhone || '').replace(/\D/g, '');
    if (!PHONE_FORMAT.test(phone)) throw fail('Please enter a valid 10-digit phone number.', 400);
    if (phone === String(user.phone)) throw fail('This is already your phone number.', 400);
    if (await numberTaken(conn, phone, userId)) throw fail('This phone number is already used by another account.', 409);

    const [[{ tries }]] = await conn.query(
        'SELECT COUNT(*) AS tries FROM tbl_premium_phone_change WHERE user_id = ? AND created_at > NOW() - INTERVAL 1 HOUR',
        [userId]
    );
    if (Number(tries) >= MAX_TRIES_PER_HOUR) throw fail('Too many tries. Please try again after an hour.', 429);

    const key = crypto.randomBytes(32).toString('hex');
    const row = { email, new_phone: phone, email_code: newCode(), phone_code: newCode() };
    await conn.query(
        `INSERT INTO tbl_premium_phone_change (user_id, key_hash, old_phone, new_phone, email, email_code, phone_code, sent_at, ip_address, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), ?, NOW())`,
        [userId, sha256(key), user.phone, phone, email, row.email_code, row.phone_code, clientIp(req)]
    );
    sendEmailCode(email, user.first_name, row.email_code, phone, clientIp(req));
    // When SMS exists, the new number's code is sent here.
    return answer(row, key);
}

async function liveRow(conn, userId, key, lock = false) {
    const [rows] = await conn.query(
        `SELECT *, TIMESTAMPDIFF(SECOND, sent_at, NOW()) AS seconds_since_sent,
                sent_at > NOW() - INTERVAL ${OTP_VALID_MINUTES} MINUTE AS is_live
           FROM tbl_premium_phone_change WHERE key_hash = ?${lock ? ' FOR UPDATE' : ''}`,
        [sha256(String(key || ''))]
    );
    const row = rows[0];
    if (!row || Number(row.user_id) !== Number(userId) || row.done_at || Number(row.is_live) !== 1) return null;
    return row;
}

async function resend(userId, key, req) {
    const conn = db.promise();
    const row = await liveRow(conn, userId, key);
    if (!row) throw expired();
    if (row.resend_count >= OTP_MAX_RESENDS) throw expired('Too many codes requested. Please start again.');
    const wait = RESEND_GAP_SECONDS - Number(row.seconds_since_sent);
    if (wait > 0) throw fail(`Please wait ${wait} seconds before asking for new codes.`, 429);

    row.email_code = newCode();
    row.phone_code = newCode();
    await conn.query(
        'UPDATE tbl_premium_phone_change SET email_code = ?, phone_code = ?, attempts = 0, resend_count = resend_count + 1, sent_at = NOW() WHERE id = ?',
        [row.email_code, row.phone_code, row.id]
    );
    const user = await userRow(conn, userId);
    sendEmailCode(row.email, user && user.first_name, row.email_code, row.new_phone, clientIp(req));
    return answer(row, key);
}

// Checks both codes and changes the number. Answers { ok: true, maskedPhone }.
async function confirm(userId, key, emailCode, phoneCode) {
    const codes = [emailCode, phoneCode].map((c) => String(c || '').trim());
    if (!codes.every((c) => /^\d{6}$/.test(c))) throw fail('Please enter both 6-digit codes.', 400);
    await assertOffered(userId);

    const conn = await db.promise().getConnection();
    try {
        await conn.beginTransaction();
        const row = await liveRow(conn, userId, key, true);
        if (!row) throw expired();
        if (row.attempts >= OTP_MAX_ATTEMPTS) throw expired('Too many wrong codes. Please start again.');

        if (!sameText(row.email_code, codes[0]) || !sameText(row.phone_code, codes[1])) {
            await conn.query('UPDATE tbl_premium_phone_change SET attempts = attempts + 1 WHERE id = ?', [row.id]);
            await conn.commit();
            const left = OTP_MAX_ATTEMPTS - row.attempts - 1;
            if (left <= 0) throw expired('Too many wrong codes. Please start again.');
            const which = !sameText(row.email_code, codes[0]) && !sameText(row.phone_code, codes[1])
                ? 'Both codes are' : !sameText(row.email_code, codes[0]) ? 'The email code is' : 'The phone code is';
            throw fail(`${which} incorrect. ${left} attempt${left === 1 ? '' : 's'} left.`, 400);
        }

        if (await numberTaken(conn, row.new_phone, userId)) {
            throw fail('This phone number is already used by another account.', 409, { restartPhoneChange: true });
        }
        const [result] = await conn.query('UPDATE tbl_registration SET phone = ? WHERE id = ? AND phone = ?', [row.new_phone, userId, row.old_phone]);
        if (!result.affectedRows) throw expired('Your phone number changed in the meantime. Please start again.');
        await conn.query('UPDATE tbl_premium_phone_change SET done_at = NOW(), attempts = attempts + 1 WHERE id = ?', [row.id]);
        await premiumMove.logOfferStep(conn, userId, 'phone_changed', `Phone changed from ${maskPhone(row.old_phone)} to ${maskPhone(row.new_phone)} (email and phone codes)`);
        await conn.commit();
        return { ok: true, maskedPhone: maskPhone(row.new_phone), message: 'Your phone number is changed. Use the new number to log in to Premium.' };
    } catch (error) {
        try { await conn.rollback(); } catch (_) { /* already committed */ }
        throw error;
    } finally {
        conn.release();
    }
}

module.exports = { isAvailable, info, start, resend, confirm, maskPhone };
