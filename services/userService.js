const otpService = require('./otpService');
const DeviceTrust = require('./deviceTrustService');
const userModel = require('../models/userModel');

const db = require('../config/database');
const bcrypt = require('bcrypt');

const randomstring = require('randomstring');

const jwt = require('jsonwebtoken');
const { logger } = require('../logger');
const payoutLimit = require('../helpers/payoutChangeLimit');
const premiumMove = require('../helpers/premiumMove');
const { JWT_SECRET, BASE_URL } = process.env;

const requestIp = require('request-ip');
const sendMail = require('../helpers/sendMail');
const crypto = require('crypto');
const mustChange = require('../helpers/mustChangePassword');
const passwordAttempts = require('../models/passwordChangeAttemptModel');
const authLog = require('../models/authLogModel');
const moment = require('moment-timezone');
const { deliverOtp } = require('../helpers/otpDelivery');
const browserName = require('../helpers/browserName');
const { clientIp, clientBrowser } = require('../helpers/clientInfo');

// Change password: 3 wrong old passwords block changing the password for 24 hours.
const OLD_PASSWORD_MAX_WRONG = 3;
const OLD_PASSWORD_BLOCK_MINUTES = 24 * 60;
const OLD_PASSWORD_WINDOW_MINUTES = 24 * 60;

const blockTimeText = (blockedUntil) =>
    moment.tz(blockedUntil, 'YYYY-MM-DD HH:mm:ss', 'Asia/Kolkata').format('DD MMM YYYY, hh:mm A');

const passwordBlockedError = (blockedUntil) => {
    const when = blockTimeText(blockedUntil);
    const err = new Error(`Too many wrong attempts. You can change your password again after ${when} (IST).`);
    err.statusCode = 429;
    err.blockedUntil = blockedUntil;
    return err;
};

class UserService {

    static async verifyGoogleCredential(credential) {
        if (!credential) {
            const err = new Error('Google credential is required.');
            err.statusCode = 400;
            throw err;
        }

        const googleResponse = await fetch(
            `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
        );
        if (!googleResponse.ok) {
            const err = new Error('Google authentication failed.');
            err.statusCode = 401;
            throw err;
        }

        const googleUser = await googleResponse.json();
        const expectedClientId = process.env.GOOGLE_CLIENT_ID;
        const validIssuer = googleUser.iss === 'accounts.google.com' || googleUser.iss === 'https://accounts.google.com';
        if (!expectedClientId || googleUser.aud !== expectedClientId || !validIssuer || googleUser.email_verified !== 'true') {
            const err = new Error('Google account verification failed.');
            err.statusCode = 401;
            throw err;
        }

        const email = String(googleUser.email || '').trim().toLowerCase();
        if (!email || !googleUser.sub) {
            const err = new Error('Google did not provide a valid email.');
            err.statusCode = 401;
            throw err;
        }

        return googleUser;
    }

    // Pass `req` for a login: an unrecognised device then gets a pending OTP check instead of a
    // session. Registration passes nothing (the new account's own device is trusted by the caller).
    static async issueGoogleSession(user, req) {
        if (user.is_verified !== 1 || user.status !== 1 || user.ip_status !== 1) {
            const err = new Error('Your login Id is blocked, please contact the administrator.');
            err.statusCode = 403;
            throw err;
        }

        await premiumMove.assertCanLogin(user.id);

        if (req) {
            const gate = await DeviceTrust.gate(user, req, 'google');
            if (!gate.trusted) {
                return { otpRequired: true, challengeId: gate.challengeId, maskedEmail: gate.maskedEmail, method: gate.method };
            }
        }

        const { accessToken, refreshToken } = await this.issueSession(user.id);

        return { msg: 'Google login successful!', accessToken, refreshToken, userId: user.id };
    }

    static async issueSession(userId) {
        await premiumMove.assertCanLogin(userId);
        const accessToken = jwt.sign({ id: userId }, JWT_SECRET, { expiresIn: '30d' });
        const refreshToken = jwt.sign({ id: userId }, JWT_SECRET, { expiresIn: '30d' });
        await userModel.updateSessionToken(userId, accessToken, refreshToken);
        return { accessToken, refreshToken };
    }

    // Second step of a new-device login: the emailed code turns the pending login into a session.
    static async completeDeviceLogin(challengeId, otp, req) {
        const { user, deviceId, method } = await DeviceTrust.verify(challengeId, otp, req);
        const { accessToken, refreshToken } = await this.issueSession(user.id);
        const msg = method === 'google' ? 'Google login successful!' : 'Login successful!';
        return { msg, accessToken, refreshToken, deviceId, userId: user.id, method };
    }

    // Login by a user with no email: add it and prove it with a code first (see DeviceTrust.completeEmailSetup).
    static async beginLoginEmailSetup(challengeId, email, req) {
        return DeviceTrust.beginEmailSetup(challengeId, email, req);
    }

    static async resendLoginEmailSetup(challengeId, req) {
        return DeviceTrust.resendEmailSetup(challengeId, req);
    }

    static async completeLoginEmailSetup(challengeId, code, req) {
        const result = await DeviceTrust.completeEmailSetup(challengeId, code, req);
        if (result.gate) {
            // Authenticator is still needed after the email: hand back that next step.
            return { otpRequired: true, challengeId: result.gate.challengeId, maskedEmail: result.gate.maskedEmail, method: result.gate.method, userId: result.user.id };
        }
        const { accessToken, refreshToken } = await this.issueSession(result.user.id);
        const msg = result.method === 'google' ? 'Google login successful!' : 'Login successful!';
        return { msg, accessToken, refreshToken, deviceId: result.deviceId, userId: result.user.id, method: result.method };
    }

    static async resendLoginOtp(challengeId) {
        return DeviceTrust.resend(challengeId);
    }

    static async googleRegister({ credential, phone }, ipAddress) {
        const googleUser = await this.verifyGoogleCredential(credential);
        const email = String(googleUser.email).trim().toLowerCase();

        const linkedUser = await userModel.findUserByGoogleId(googleUser.sub);
        const emailUsers = await userModel.findUserByEmail(email);
        if (linkedUser || emailUsers.length) {
            const err = new Error('This Google account is already registered. Please use Google login.');
            err.statusCode = 409;
            throw err;
        }

        const normalizedPhone = String(phone || '').replace(/\D/g, '');
        if (!/^\d{10}$/.test(normalizedPhone)) {
            const err = new Error('A valid 10-digit phone number is required for first-time Google registration.');
            err.statusCode = 400;
            throw err;
        }

        const existingPhone = await userModel.findUserByPhone(normalizedPhone);
        if (existingPhone.length) {
            const err = new Error('User already exists with same phone number.');
            err.statusCode = 409;
            throw err;
        }

        const randomPassword = crypto.randomBytes(32).toString('hex');
        const hashedPassword = await bcrypt.hash(randomPassword, 10);
        const newUser = await userModel.createGoogleUser({
            firstName: String(googleUser.given_name || googleUser.name || 'Gaming').slice(0, 25),
            lastName: String(googleUser.family_name || '').slice(0, 25),
            email,
            hashedPassword,
            phone: normalizedPhone,
            googleId: googleUser.sub,
            ipAddress
        });

        return this.issueGoogleSession({ id: newUser.insertId, status: 1, ip_status: 1, is_verified: 1 });
    }

    static async googleLogin({ credential }, req) {
        const googleUser = await this.verifyGoogleCredential(credential);
        const user = await userModel.findUserByGoogleId(googleUser.sub);
        if (!user) {
            const err = new Error('No Google account found. Please register first.');
            err.statusCode = 404;
            throw err;
        }

        return this.issueGoogleSession(user, req);
    }

    // Fetch user details based on jwt token
    static async fetchUserDetailsByJwtToken(userId) {
        const userDetails = await userModel.fetchUserDetailsByJwtToken(userId);
    
        // ❌ User not found → 404
        if (!userDetails) {
            const err = new Error('User not found');
            err.statusCode = 404;
            throw err;
        }
    
        // The site sends the user to the change-password page while this is true.
        return { ...userDetails, mustChangePassword: await mustChange.isRequired(userId) };
    }
    
    static async processSendOtp(email, phone, name) {
        const existingEmail = await userModel.findUserByEmail(email);
        const existingPhone = await userModel.findUserByPhone(phone);
    
        // ❌ Email already exists → 409 Conflict
        if (existingEmail && existingEmail.length > 0) {
            const err = new Error('Email already exists.');
            err.statusCode = 409;
            throw err;
        }
    
        // ❌ Phone already exists → 409 Conflict
        if (existingPhone && existingPhone.length > 0) {
            const err = new Error('Phone number already exists.');
            err.statusCode = 409;
            throw err;
        }
    
        const otp = otpService.generateOtp();
    
        const mailSubject = 'GamingHelper: Your Email Verification Code';
    
        const content = `
            <div style="font-family: Arial, sans-serif; background-color: #f4f6f8; padding: 30px 0;">
            
                <div style="max-width: 480px; margin: auto; background: #ffffff; border-radius: 10px; padding: 25px; box-shadow: 0 2px 8px rgba(0,0,0,0.05);">
            
                    <!-- Logo -->
                    <div style="text-align: center; margin-bottom: 15px;">
                        <img 
                            src="https://gaminghelperonline.com/assets/gaminglogo-BXD6Vttg.png" 
                            alt="GamingHelper Logo" 
                            style="max-width: 120px; height: auto;" 
                        />
                    </div>
            
                    <!-- Title -->
                    <h2 style="text-align: center; color: #2c3e50; margin-bottom: 20px;">
                        Verify Your Email
                    </h2>
            
                    <!-- Content -->
                    <p style="color: #333;">Dear ${name || 'User'},</p>
            
                    <p style="color: #555;">
                        Thank you for registering with <b>GamingHelper</b>.
                    </p>
            
                    <p style="color: #555;">
                        Your One-Time Password (OTP) to verify your email is:
                    </p>
            
                    <!-- OTP -->
                    <div style="text-align: center; margin: 20px 0;">
                        <span style="
                            display: inline-block;
                            font-size: 28px;
                            letter-spacing: 8px;
                            font-weight: bold;
                            color: #000;
                            background: #f1f3f5;
                            padding: 10px 20px;
                            border-radius: 6px;
                        ">
                            ${otp}
                        </span>
                    </div>
            
                    <p style="text-align: center; color: #777;">
                        This OTP is valid for <b>5 minutes</b>.
                    </p>
            
                    <p style="color: #777;">
                        If you did not request this, you can safely ignore this email.
                    </p>
            
                    <hr style="margin: 25px 0; border: none; border-top: 1px solid #eee;" />
            
                    <!-- Footer -->
                    <div style="text-align: center; font-size: 13px; color: #888;">
                        <p style="margin: 5px 0;">Regards,</p>
                        <p style="margin: 5px 0;"><b>GamingHelper Team</b></p>
            
                        <p style="margin: 8px 0;">
                            🌐 <a href="https://gaminghelperonline.com" style="color: #1a73e8; text-decoration: none;">
                                Visit our website
                            </a>
                        </p>
            
                        <p style="margin-top: 10px; font-size: 11px; color: #aaa;">
                            © ${new Date().getFullYear()} GamingHelper. All rights reserved.
                        </p>
                    </div>
            
                </div>
            
            </div>
        `;
    
        // Save OTP first, so it is valid the moment the mail arrives.
        await userModel.saveOtp(email, phone, otp);

        // The mail goes out in the background: sendMail opens two SMTP sessions (verify, then send), which made the
        // Register pop-up wait 3-4 seconds before showing the OTP box. sendMail never throws (it logs its own
        // failures), so nothing was ever reported to the user from here anyway; the catch is only a safety net.
        otpService.sendOtpEmail(email, mailSubject, content, otp).catch((mailError) => {
            logger.error(`OTP email could not be sent: ${mailError.message}`);
        });
    
        return { msg: 'OTP has been sent successfully!' };
    }

    // static async processSendOtp(email, phone) {
    //     const existingEmail = await userModel.findUserByEmail(email);
    //     const existingPhone = await userModel.findUserByPhone(phone);

    //     // ❌ Email already exists → 409 Conflict
    //     if (existingEmail && existingEmail.length > 0) {
    //         const err = new Error('Email already exists.');
    //         err.statusCode = 409;
    //         throw err;
    //     }
    
    //     // ❌ Phone already exists → 409 Conflict
    //     if (existingPhone && existingPhone.length > 0) {
    //         const err = new Error('Phone number already exists.');
    //         err.statusCode = 409;
    //         throw err;
    //     }

    //     const otp = otpService.generateOtp();

    //     const mailSubject = 'Account Verification';
    //     const content = `
    //         <p>
    //             Dear User, You have requested to register on Gaming Helper Online as a Registered User. 
    //             The confidential OTP to verify your email id is ${otp}. 
    //             In case you have not requested the OTP, please ignore this email. 
    //             The OTP is valid for 15 seconds only.<br><br>
    //             Regards, Gaming Helper Online Administrator <br>
    //             <b>Note:</b> This is a system-generated message, please do not reply to it.<br><br>
    //             <b>Notice:</b> The information contained in this e-mail message and/or attachments may contain confidential or privileged information. 
    //             If you are not the intended recipient, any dissemination, use, review, distribution, or copying is strictly prohibited. 
    //             If received in error, please notify us immediately and delete this message permanently.<br><br>
    //             Thank you.
    //         </p>`;

    //     await otpService.sendOtpEmail(email, mailSubject, content);

    //     // Save OTP in the database
    //     const insertedId = await userModel.saveOtp(email, phone, otp);

    //     return { msg: 'OTP has been sent successfully!' };
    // }

    static async checkNameExists(firstName, lastName, userId = null) {
        return await userModel.checkUserNameExists(firstName, lastName, userId);
    }

    static async generateNameSuggestions(firstName, lastName) {
        const timestamp = Date.now().toString().slice(-4);
        const randomNum = () => Math.floor(Math.random() * 90 + 10);

        // If lastName is provided, append variations to it
        if (lastName) {
            return [
                { first_name: firstName, last_name: `${lastName}${randomNum()}` },
                { first_name: firstName, last_name: `${lastName}_${randomNum()}` },
                { first_name: firstName, last_name: `${lastName}_${timestamp}` }
            ];
        } else {
            // If lastName is not provided, append variations to firstName and return as last_name
            return [
                { first_name: `${firstName}${randomNum()}` },
                { first_name: `${firstName}_${randomNum()}` },
                { first_name: `${firstName}_${timestamp}` }
            ];
        }
    }

    static async updateUserName(userId, firstName, lastName) {
        return await userModel.updateUserName(userId, firstName, lastName);
    }

    static async validateOtp(email, phone, otp) {
        const isValidOtp = await userModel.checkOtp(email, phone, otp);
        return isValidOtp;
    }

    static async registerUser(userData, ipAddress) {

        // 1. Check if phone number already exists
        const existingPhone = await userModel.findUserByPhone(userData.phone);

        if (existingPhone && existingPhone.length > 0) {
            const err = new Error('User already exists with same phone number.');
            err.statusCode = 409;
            throw err;
        }

        const hashedPassword = await bcrypt.hash(userData.password, 10);
        const userState = await this.getStateByPincode(userData.pincode) || userData.state;

        let referralDetails = await this.getReferralDetails(userData);

        // Generate referral code
        const referralCode = this.generateReferralCode();

        // Save user to database
        const newUser = await userModel.createUser(
            userData.first_name,
            userData.last_name || null,
            userData.email,
            hashedPassword,
            userData.phone,
            userData.pincode,
            userState,
            userData.is_eighteen,
            referralDetails.isRefer,
            referralDetails.userRefcode,
            referralDetails.adminRefcode,
            ipAddress
        );

        const LastUserID = newUser.insertId;
        const fullReferralCode = `${referralCode}${LastUserID}`;

        // Update the user registration table with the referral code
        const arrData = {
            referral_code: fullReferralCode,
            unique_id: LastUserID
        };

        await userModel.updateUser(LastUserID, arrData);

        if (referralDetails.isRefer) {
            // The account already exists at this point, so a problem recording the referral
            // must not turn a successful signup into an error (a retry would say "already exists").
            try {
                await this.handleReferralBonuses(LastUserID, referralDetails);
            } catch (referralError) {
                logger.error(`Referral bonus not recorded for new user ${LastUserID}: ${referralError.message}`, { stack: referralError.stack });
            }
        }

        // Generate the JWT access token (valid for 15 minutes)
        const accessToken = jwt.sign(
            { id: LastUserID },
            JWT_SECRET,
            { expiresIn: '30d' } // Short-lived token
        );

        // Generate the JWT refresh token (valid for 30 days)
        const refreshToken = jwt.sign(
            { id: LastUserID },
            JWT_SECRET, // Use a different secret for refresh tokens
            { expiresIn: '30d' } // Long-lived token
        );

        // Update session token in the database
        await userModel.updateSessionToken(LastUserID, accessToken, refreshToken);

        // return { msg: 'The user has been registered successfully!', userDetails: userDetails };
        return { msg: 'The user has been registered successfully!', accessToken, refreshToken, userId: LastUserID };
    }

    // Fetch state name based on pincode
    static async getStateByPincode(pincode) {
        const stateName = await userModel.fetchState(pincode);
        return stateName || null;
    }

    // Helper to get referral details
    static async getReferralDetails(userData) {
        let isRefer = userData.is_referral ? 1 : 0;
        let referralAmount = 0, bonusStatus = '', UidR = '0', calculateTotBonus = 0;
        let adminRefcode = null, userRefcode = null, isType = 0;

        if (isRefer) {
            const adminRef = await userModel.findCouponByCode(userData.refer_to);
            if (adminRef) {
                referralAmount = adminRef.price;
                bonusStatus = 'Referral Bonus';
                adminRefcode = userData.refer_to;
                isType = adminRef.is_admin;
                calculateTotBonus = adminRef.price;
            } else {
                const refBonus = await userModel.getReferalamount();
                const referUid = await userModel.findUserByReferralCode(userData.refer_to);

                bonusStatus = 'Referral';
                UidR = referUid ? referUid.id : '0';
                userRefcode = userData.refer_to;

                const configuredAmount = Number(refBonus && refBonus.bonus_amount) || 0;
                if (referUid && configuredAmount > 0) {
                    const totalBonus = Number(await userModel.CalculateBonusByUID(referUid.id)) || 0;
                    calculateTotBonus = configuredAmount + totalBonus;
                    referralAmount = configuredAmount;
                }
            }
        }

        return { isRefer, referralAmount, bonusStatus, UidR, calculateTotBonus, adminRefcode, userRefcode, isType };
    }

    // Helper to generate referral code
    static generateReferralCode() {
        const Yr = new Date().getFullYear();
        const randomString = randomstring.generate({ length: 4, charset: 'numeric' });
        return `GH${Yr}${randomString}`;
    }

    // Helper to handle referral bonuses
    static async handleReferralBonuses(LastUserID, details) {
        const { referralAmount, UidR, calculateTotBonus, adminRefcode, bonusStatus, isType } = details;

        // Nothing is configured to be paid for this code (or the code is unknown): nothing to record.
        if (!(Number(referralAmount) > 0)) {
            return;
        }

        if (isType) {
            // Admin Referral
            const referralId = await userModel.insertReferralHistory(referralAmount, LastUserID, LastUserID, adminRefcode);
            await userModel.insertBonusHistory(referralId, LastUserID, referralAmount, calculateTotBonus, 'Credit', bonusStatus, adminRefcode);
        } else {
            // User Referral
            const referralId = await userModel.insertReferralHistory(referralAmount, LastUserID, UidR, adminRefcode);
            await userModel.insertBonusHistory(referralId, UidR, referralAmount, calculateTotBonus, 'Credit', bonusStatus, adminRefcode);

            // Self Referral
            const selfReferralId = await userModel.insertReferralHistory(referralAmount, LastUserID, LastUserID, adminRefcode);
            await userModel.insertBonusHistory(selfReferralId, LastUserID, referralAmount, referralAmount, 'Credit', bonusStatus, adminRefcode);
        }
    }

    static async loginUser(req, userData) {
        // Check if the user exists by phone
        const user = await this.validateUser(req, userData);

        if (!user) {
            const err = new Error('Incorrect phone number or password!');
            err.statusCode = 401;
            throw err;
        }
        
        if (user.is_verified !== 1 || user.status !== 1 || user.ip_status !== 1) {
            req.authFailReason = 'account_blocked';
            const err = new Error('Your login Id is blocked, please contact the administrator.');
            err.statusCode = 403;
            throw err;
        }

        // Moved (or moving) to Premium: the password was right, so say where the account is now.
        await premiumMove.assertCanLogin(user.id);

        // A browser this account has not passed the email OTP on gets no session yet.
        const gate = await DeviceTrust.gate(user, req, 'password');
        if (!gate.trusted) {
            return { otpRequired: true, challengeId: gate.challengeId, maskedEmail: gate.maskedEmail, method: gate.method };
        }

        // Generate a new access token
        const newAccessToken = jwt.sign(
            { id: user.id },
            JWT_SECRET,
            { expiresIn: '30d' } // Short-lived token
        );

        // Optionally, regenerate the refresh token
        const newRefreshToken = jwt.sign(
            { id: user.id },
            JWT_SECRET,
            { expiresIn: '30d' } // Long-lived token
        );

        // Update session token in the database
        await userModel.updateSessionToken(user.id, newAccessToken, newRefreshToken);

        return { msg: 'Login successful!', newAccessToken, newRefreshToken, userId: user.id };
    }

    // Validate user by phone
    static async validateUser(req, userData) {
        const loginQuery = userModel.getLoginQuery(userData.phone);

        const [user] = await db.promise().query(loginQuery.sql, loginQuery.params);

        // If the user doesn't exist, return null
        if (!user || user.length === 0) {
            req.authFailReason = 'unknown_phone';
            return null;
        }

        const storedPassword = user[0].password.replace("$2y$", "$2b$");
        // Check if the password is correct
        const validPassword = await bcrypt.compare(userData.password, storedPassword);
        if (!validPassword) {
            req.authFailReason = 'wrong_password';
            return null; // Password is incorrect
        }

        const clientIp6 = requestIp.getClientIp(req);
        const clientIp4 = clientIp6.replace(/^::ffff:/, '');

        const userAgent = req.headers['user-agent'];

        // const logData = {
        //     phone: userData.phone,
        //     password: userData.password,
        //     result: user ? 1 : 0,
        //     query: JSON.stringify(loginQuery),
        //     ip_address: clientIp4,
        //     browser_info: JSON.stringify(userAgent),
        //     created_at: new Date()
        // };

        // await userModel.insertinLog(logData);
        await userModel.updateUserIpAddress(clientIp4, userData.phone);

        return user[0];
    }

    static async getBonusLeagueInfo(userId) {
        try {
            const leagueName = await userModel.fetchBonusLeagueInfo(userId);
            return leagueName || 'No League Assigned'; // Default value if league name is null
        } catch (error) {
            throw new Error('Error fetching bonus league info');
        }
    }

    static async calculateTotalEarnings(userId) {
        try {
            // Step 1: Get the maximum transaction ID for the user
            const TotalEarnAmount = await userModel.TotalEarnAmount(userId);
            return TotalEarnAmount || 0;
        } catch (error) {
            throw new Error('Error calculating wallet amount');
        }
    }

    static async calculateReferralEarnings(userId) {
        try {
            // Step 1: Get the maximum transaction ID for the user
            const TotalReferralAmount = await userModel.TotalReferralAmount(userId);
            return TotalReferralAmount || 0;
        } catch (error) {
            throw new Error('Error calculating wallet amount');
        }
    }

    // An email to the owner of the account when a wrong old password was typed in Change Password: when, from which
    // IP address and browser, and what to do. It is sent for each counted wrong try (3 at most, then the block starts
    // and later tries send nothing). It follows the EMAIL_OTP_ENABLED switch like the other alert emails, never
    // fails the request, and never contains a password.
    static sendPasswordChangeAlert(req, userId, outcome) {
        (async () => {
            const [users] = await db.promise().query('SELECT email, first_name FROM tbl_registration WHERE id = ?', [userId]);
            const email = String((users[0] && users[0].email) || '').trim();
            if (!email) return;

            const { escapeHtml } = DeviceTrust.shared;
            const when = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
            const blockedLine = outcome && outcome.blockedUntil
                ? `<p>For your security, changing your password is now blocked until <strong>${escapeHtml(blockTimeText(outcome.blockedUntil))} (IST)</strong>.</p>`
                : '';
            const content = `
                <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto;">
                    <h2>Gaming Helper Online</h2>
                    <p>Hello ${escapeHtml(users[0].first_name || 'there')},</p>
                    <p>Someone tried to change the password of your Gaming Helper Online account, but the old password that was entered was incorrect. Your password has <strong>not</strong> been changed.</p>
                    <p style="color: #444;">Time: ${escapeHtml(when)} (IST)<br>IP address: ${escapeHtml(clientIp(req) || 'Unknown')}<br>Browser: ${escapeHtml(browserName(clientBrowser(req)))}</p>
                    ${blockedLine}
                    <p>If this was you, there is nothing more to do. If it was not you, someone may be trying to get into your account. Please contact our support team right away, and do not share your password or any verification code with anyone.</p>
                </div>`;
            await deliverOtp({ kind: 'password change alert', to: email, subject: 'Gaming Helper Online - Failed attempt to change your password', html: content });
        })().catch((error) => logger.error(`Password change alert email could not be sent: ${error.message}`));
    }

    static async changeUserPassword(password, userId, req, currentPassword) {
        const [rows] = await db.promise().query('SELECT password FROM tbl_registration WHERE id = ?', [userId]);
        const stored = rows[0] && rows[0].password ? rows[0].password : null;
        if (!stored) {
            const err = new Error('Password update failed. User not found.');
            err.statusCode = 404;
            throw err;
        }
        const current = stored.replace('$2y$', '$2b$');
        const fingerprint = passwordAttempts.fingerprintOf(stored);

        // Blocked after 3 wrong old passwords: refused even with the right one until the block ends.
        const blockedUntil = await passwordAttempts.activeBlock(userId, fingerprint);
        if (blockedUntil) {
            throw passwordBlockedError(blockedUntil);
        }

        // The old password has to be typed and has to be right.
        const oldIsRight = typeof currentPassword === 'string' && currentPassword.length > 0
            && (await bcrypt.compare(currentPassword, current));
        if (!oldIsRight) {
            const outcome = await passwordAttempts.registerFailure(
                userId, fingerprint, OLD_PASSWORD_MAX_WRONG, OLD_PASSWORD_BLOCK_MINUTES, OLD_PASSWORD_WINDOW_MINUTES
            );
            if (req) {
                const count = outcome ? ` (${outcome.count} of ${OLD_PASSWORD_MAX_WRONG})` : '';
                authLog.recordFailure(req, {
                    method: 'session', reason: 'wrong_old_password', userId, eventType: 'profile_update',
                    details: `password change: wrong old password${count}${outcome && outcome.blockedUntil ? ', blocked for 24 hours' : ''}`,
                });
            }
            // One email for each guess that was counted (3 at most), so nobody can flood an inbox with them. Without
            // the table nothing is counted, so nothing is sent.
            if (req && outcome && outcome.counted) {
                this.sendPasswordChangeAlert(req, userId, outcome);
            }
            if (outcome && outcome.blockedUntil) {
                throw passwordBlockedError(outcome.blockedUntil);
            }
            const left = outcome ? OLD_PASSWORD_MAX_WRONG - outcome.count : null;
            const err = new Error(
                left === null ? 'Old password is incorrect.' : `Old password is incorrect. ${left} attempt${left === 1 ? '' : 's'} left.`
            );
            err.statusCode = 400;
            throw err;
        }

        // The new password has to be a different one. (A password an admin set is only temporary: the user has to
        // pick one of their own.)
        if (await bcrypt.compare(password, current)) {
            const err = new Error(
                (await mustChange.isRequired(userId))
                    ? 'Please choose a new password, different from the one you were given.'
                    : 'The new password must be different from the old password.'
            );
            err.statusCode = 400;
            throw err;
        }

        try {
            const hashedPassword = await bcrypt.hash(password, 10);

            const pwdUpdate = await userModel.changeUserPassword(hashedPassword, userId);

            if (pwdUpdate.affectedRows === 0) {
                const err = new Error('Password update failed. User not found.');
                err.statusCode = 404;
                throw err;
            }

            // The browser the user changed it on stays trusted; every other one must pass the OTP again.
            if (req) {
                await DeviceTrust.clearOthersForUser(userId, req);
            }

            await passwordAttempts.clear(userId);
            if (req) {
                authLog.record(req, { userId, eventType: 'profile_update', method: 'session', details: 'password changed' });
            }

            return { status: 'Password updated successfully' };
        } catch (error) {
            throw new Error('Error updating password: ' + error.message);
        }
    }

    static async editProfile(userId, profileData) {
        try {
            const profileUpdate = await userModel.updateProfile(userId, profileData);

            if (profileUpdate.affectedRows === 0) {
                const err = new Error('Profile update failed. User not found.');
                err.statusCode = 404;
                throw err;
            }

            return { status: 'Profile updated successfully' };
        } catch (error) {
            throw new Error('Error updating profile: ' + error.message);
        }
    }

    // Bank account change limit (helpers/payoutChangeLimit.js): 2 new accounts in 30 days, the first one free. The
    // count and the insert run under one per-user lock. Until its SQL is run, everything works exactly as before.
    // req is only used to record the IP address and browser in the log.
    static async addAccount(userId, accountData, req = null) {
        if (await payoutLimit.ready()) {
            return payoutLimit.withUserLock(userId, async () => {
                const first = await payoutLimit.isFirstAccount(userId);
                if (!first) await payoutLimit.assertAllowed(userId, 'add');
                const response = await this.saveAccount(userId, accountData);
                await payoutLimit.log(req, { userId, acId: response.acId, action: 'add', exempt: first });
                return response;
            });
        }
        return this.saveAccount(userId, accountData);
    }

    static async saveAccount(userId, accountData) {
        try {
            const result = await userModel.addAccount(userId, accountData);

            if (result && result.blocked) {
                const err = new Error('You already have an account added. Adding a new account is temporarily not allowed.');
                err.statusCode = 400;
                err.blocked = true;
                throw err;
            }

            if (!result || result.affectedRows === 0) {
                const err = new Error('Account addition failed.');
                err.statusCode = 500;
                throw err;
            }

            // A new account is not primary at once when the user already has one: say so.
            const status = result.primaryLockHours
                ? `Account added. For your security it can be made your primary account after ${result.primaryLockHours} hours.`
                : 'Account information added successfully.';
            return { status, acId: result.insertId };
        } catch (error) {
            if (error.blocked) throw error;
            throw new Error('Error updating profile: ' + error.message);
        }
    }

    static async getAccountData(userId) {
        try {
            const result = await userModel.fetchAccountDetails(userId);

            if (!result || result.length === 0) {
                return null;
            }

            return result; // Return the account details
        } catch (error) {
            throw new Error('Error retrieving account details: ' + error.message);
        }
    }

    static async resetLink(email) {
        try {
            const user = await userModel.findUserByEmail(email);

            if (!user || user.length === 0) {
                const err = new Error('User not found with the provided email.');
                err.statusCode = 404;
                throw err;
            }

            const resetToken = this.signResetToken(user[0]);

            const resetLink = `${BASE_URL}/Verify?token=${encodeURIComponent(resetToken)}`;
            const emailSent = await this.sendResetEmail(user[0].email, user[0].first_name, resetLink);

            if (!emailSent) {
                const err = new Error('Failed to send reset email.');
                err.statusCode = 500;
                throw err;
            }
        
            return { resetLink };
        } catch (error) {
            throw new Error(error.message);
        }
    }

    static async sendResetEmail(email, name, resetLink) {
        try {
            const mailSubject = `Password Reset for Gaming Helper Online`;
            const content = `
                <div style="text-align: center; font-family: Arial, sans-serif;">
                    <h2>Gaming Helper Online</h2>
                    <p>Hello ${name},</p>
                    <p>We received a request to reset your password. You can reset it by clicking the link below:</p>
                    <a href="${resetLink}" style="background-color: #007bff; color: #fff; padding: 10px 20px; text-decoration: none; border-radius: 5px;">Reset Password</a>
                    <p>If you didn't request this, please ignore this email.</p>
                    <p>Thanks, <br> The Gaming Helper Online Team</p>
                </div>
            `;

            await sendMail(email, mailSubject, content);
            return true;
        } catch (error) {
            console.error('Email Error:', error.message);
            return false;
        }
    }

    // Reset tokens are signed, expire in 30 minutes, and are bound to the user's current
    // password hash, so they stop working as soon as the password is changed (single use).
    static resetTokenSecret() {
        return `${JWT_SECRET}:password-reset`;
    }

    static passwordFingerprint(user) {
        return crypto.createHash('sha256').update(String(user.password || '')).digest('hex').slice(0, 32);
    }

    static signResetToken(user) {
        return jwt.sign(
            { id: user.id, purpose: 'password-reset', pf: this.passwordFingerprint(user) },
            this.resetTokenSecret(),
            { expiresIn: '30m' }
        );
    }

    static async forgotUserPassword(newPassword, token) {
        try {
            if (!token) {
                return { success: false, msg: 'Invalid or expired reset link.' };
            }

            let decoded;
            try {
                decoded = jwt.verify(String(token), this.resetTokenSecret());
            } catch (e) {
                return { success: false, msg: 'Invalid or expired reset link.' };
            }

            if (!decoded || decoded.purpose !== 'password-reset' || !decoded.id) {
                return { success: false, msg: 'Invalid or expired reset link.' };
            }

            const user = await userModel.findUserById(decoded.id);

            if (!user || user.length === 0 || this.passwordFingerprint(user[0]) !== decoded.pf) {
                return { success: false, msg: 'Invalid or expired reset link.' };
            }

            const hashedPassword = await bcrypt.hash(newPassword, 10);
            const result = await userModel.changeUserPassword(hashedPassword, user[0].id);

            if (!result || result.affectedRows === 0) {
                return { success: false, msg: 'Password update failed. Please try again.' };
            }

            // A reset means the old password may be known to someone else: no device stays trusted.
            await DeviceTrust.clearAllForUser(user[0].id);

            return { success: true };
        } catch (error) {
            return { success: false, msg: 'Error updating password: ' + error.message };
        }
    }

    static async regenerateAccessToken(incomingRefreshToken) {
        try {
            // Verify the refresh token
            const decoded = jwt.verify(incomingRefreshToken, JWT_SECRET);

            await premiumMove.assertCanLogin(decoded.id);

            // Fetch the user's current refresh token from the database
            const userTokens = await userModel.fetchTokens(decoded.id);

            if (!userTokens || userTokens.refresh_token !== incomingRefreshToken) {
                const err = new Error('Invalid refresh token.');
                err.statusCode = 401;
                throw err;
            }

            // Generate a new access token (session_token)
            const newAccessToken = jwt.sign(
                { id: decoded.id },
                JWT_SECRET,
                { expiresIn: '30d' } // Short-lived token
            );

            // Update the new access token in the database
            await userModel.regenerateAccessToken(decoded.id, newAccessToken);

            // Return the new access token
            return { accessToken: newAccessToken };
        } catch (err) {
            if (err.premium) throw err;

            // A bad, expired, replaced or cleared (force logout) refresh token is the caller's
            // problem: 401, not a server error. Anything else (for example the database being
            // down) keeps the generic message and stays a 500 so it is still logged.
            const rejected = err.statusCode === 401
                || ['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(err.name);
            const failure = new Error('Invalid refresh token.');
            if (rejected) {
                failure.statusCode = 401;
            }
            throw failure;
        }
    }

    static async logoutUser(userId) {
        try {
            // Ends the session: both the refresh token and the session token are cleared.
            await userModel.clearRefreshToken(userId);
        } catch (error) {
            throw new Error('Error while logging out.');
        }
    }
}

module.exports = UserService;
