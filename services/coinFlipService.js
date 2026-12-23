const coinFlipModel = require('../models/coinFlipModel');
const userModel = require('../models/userModel');
const sendMail = require('../helpers/sendMail');
const { logger } = require('../logger');
const moment = require('moment-timezone'); // ✅ SAHI JAGAH: moment ko file ke top par require kiya
require("dotenv").config();
const { RECEIVER_EMAIL } = process.env;

const COIN_FLIP_MIN_ACCOUNT_AGE_DAYS = 7;
const COIN_FLIP_MIN_APPROVED_DEPOSIT = 5000;

// A user in the "Lose Until Balance 100 or Less" list stops being forced to lose once their balance is this or less.
const LOSE_UNTIL_BALANCE_LIMIT = 100;
// How far ahead of its time a match can be and still count as "the match we are waiting
// for" (they last 30 seconds).
const WAITING_MATCH_MAX_SECONDS = 60;
// The most a settle-and-create call waits for settling before it creates the next match
// anyway (the game must never stop making matches).
const SETTLE_WAIT_SECONDS = 10;
// A match still unsettled this long after its time is refunded and closed.
const FAILED_MATCH_REFUND_AFTER_SECONDS = 180;
// Open matches later than this are old leftovers, not retried or refunded automatically.
const OVERDUE_LOOKBACK_SECONDS = 30 * 60;

class CoinFlipService {
  static async getEligibility(userId) {
    const user = await coinFlipModel.getUserEligibilityData(userId);
    if (!user?.registered_at) {
      throw new Error('User account was not found.');
    }

    const now = moment().tz('Asia/Kolkata');
    const eligibleAt = moment
      .tz(user.registered_at, 'YYYY-MM-DD HH:mm:ss', 'Asia/Kolkata')
      .add(COIN_FLIP_MIN_ACCOUNT_AGE_DAYS, 'days');
    const approvedDepositTotal = Number(user.approved_deposit_total || 0);
    const accountAgeComplete = !now.isBefore(eligibleAt);
    const depositComplete = approvedDepositTotal >= COIN_FLIP_MIN_APPROVED_DEPOSIT;
    const reasons = [];

    if (!accountAgeComplete) reasons.push('ACCOUNT_AGE_NOT_MET');
    if (!depositComplete) reasons.push('MINIMUM_DEPOSIT_NOT_MET');

    return {
      eligible: accountAgeComplete && depositComplete,
      accountAge: {
        requiredDays: COIN_FLIP_MIN_ACCOUNT_AGE_DAYS,
        complete: accountAgeComplete,
        eligibleAt: eligibleAt.format('YYYY-MM-DD HH:mm:ss'),
        daysRemaining: Math.max(0, Math.ceil(eligibleAt.diff(now, 'hours', true) / 24)),
      },
      deposit: {
        requiredAmount: COIN_FLIP_MIN_APPROVED_DEPOSIT,
        approvedTotal: approvedDepositTotal,
        remainingAmount: Math.max(0, COIN_FLIP_MIN_APPROVED_DEPOSIT - approvedDepositTotal),
        complete: depositComplete,
      },
      reasons,
    };
  }

  static async currentCoinFlipMatch() {
    try {
      return await coinFlipModel.fetchCurrentMatch();
    } catch (error) {
      throw new Error('Failed to fetch current coin flip match or bet amount.');
    }
  }

  static async minBetAmount() {
    try {
      return await coinFlipModel.fetchMinBetAmount();
    } catch (error) {
      throw new Error('Failed to get past results.');
    }
  }

  static async getPastResults(copyof) {
    try {
      const results = await coinFlipModel.fetchPastResults(copyof);
      return results.map(row => ({
        final_result: row.final_result,
        created: row.created
      }));
    } catch (error) {
      throw new Error('Failed to get past results.');
    }
  }

  static async userPastResults(user_id) {
    try {
      const results = await coinFlipModel.fetchUserPastResults(user_id);

      // Convert win_amount to 'Win' or 'Loss'
      const formattedResults = results.map((item) => ({
        bet_amount: item.bet_amount,
        result: item.win_amount > 0 ? 'Win' : 'Loss',
        inserted_date: item.inserted_date
      }));

      return formattedResults;
    } catch (error) {
      throw new Error('Failed to get past results.');
    }
  }

  static async userBetHistory(user_id) {
    try {
      const history = await coinFlipModel.fetchUserBetHistory(user_id);

      return history.map(item => {
        const isPending = !item.final_result || item.final_result.trim() === '';

        const final_result = isPending ? 'Pending' : item.final_result;
        const result = isPending
          ? 'Pending'
          : item.prediction === item.final_result
            ? 'Win'
            : 'Loss';

        return {
          amount: item.amount,
          prediction: item.prediction,
          final_result,
          result
        };
      });
    } catch (error) {
      throw new Error('Failed to get bet history.');
    }
  }

  static async checkBettingStatus() {
    try {
      return await coinFlipModel.getBettingStatus();
    } catch (error) {
      console.error('Error fetching betting status:', error.message);
      throw new Error('Failed to fetch betting status');
    }
  }

  static async calculateWalletAmount(userId, connection) {
    try {
      // Step 1: Get the maximum transaction ID for the user
      const maxTransId = await coinFlipModel.getMaxTransactionId(userId, connection);
      if (!maxTransId) {
        return 0; // No transactions found
      }

      // Step 2: Get the wallet amount for the maximum transaction ID
      const walletAmount = await coinFlipModel.getWalletAmountByTransactionId(maxTransId, connection);
      return walletAmount;
    } catch (error) {
      throw new Error('Error calculating wallet amount');
    }
  }

  static async calculateBonus(userId, connection) {
    try {
      // Step 1: Get the maximum bonus ID for the user
      const maxBonusId = await coinFlipModel.getMaxBonusId(userId, connection);
      if (!maxBonusId) {
        return 0; // No bonuses found
      }

      // Step 2: Get the bonus amount for the maximum bonus ID
      const bonusAmount = await coinFlipModel.getBonusAmountByBonusId(maxBonusId, connection);
      return bonusAmount;
    } catch (error) {
      throw new Error('Error fetching bonus amount');
    }
  }

  static async getBetAmount(betId) {
    try {
      const betAmount = await coinFlipModel.fetchBetAmount(betId);
      return betAmount;
    } catch (error) {
      console.error("Error fetching bet amount in service:", error);
      throw new Error('Error fetching bet amount');
    }
  }

  static async getNumberOfCancelBet(userId, matchId) {
    try {
      return await coinFlipModel.fetchNumberOfCancelBet(userId, matchId);
    } catch (error) {
      throw new Error('Error fetching cancelled bets count');
    }
  }

  static async checkAlreadyBet(userId, matchId) {
    try {
      return await coinFlipModel.checkAlreadyBet(userId, matchId);
    } catch (error) {
      console.error('Error checking existing bet:', error.message);
      throw new Error('Error checking existing bet');
    }
  }

  // static async isMatchOver(userId, matchId) {
  //   try {
  //     const matchDetails = await coinFlipModel.getMatchTime(userId, matchId);

  //     if (!matchDetails || matchDetails.length === 0) {
  //       throw new Error('Match not found');
  //     }

  //     const { bet_date, match_date, match_time } = matchDetails[0];

  //     const moment = require('moment-timezone');
  //     const now = moment().tz('Asia/Kolkata');

  //     // Convert bet_date and add 60 seconds
  //     const betDatePlus60Sec = moment(bet_date).tz('Asia/Kolkata').add(60, 'seconds');

  //     // Merge match_date + match_time into one datetime
  //     const matchDateTime = moment(`${match_date} ${match_time}`, 'YYYY-MM-DD HH:mm:ss').tz('Asia/Kolkata');

  //     const isMatchOver = matchDateTime.isBefore(now);
  //     const isWithin60SecAfterBet = now.isBefore(betDatePlus60Sec);

  //     return { isMatchOver, isWithin60SecAfterBet };

  //   } catch (error) {
  //     throw new Error(`Error checking match status: ${error.message}`);
  //   }
  // }

  /*   static async isMatchOver(userId, matchId) 
  {
    try {
      const matchDetails = await coinFlipModel.getMatchTime(userId, matchId);

      if (!matchDetails || matchDetails.length === 0) {
        throw new Error('Match not found');
      }

      const { match_date, match_time } = matchDetails[0];

      const moment = require('moment-timezone');
      const now = moment().tz('Asia/Kolkata');

      // Combine match date and time
      const matchDateTime = moment(`${match_date} ${match_time}`, 'YYYY-MM-DD HH:mm:ss').tz('Asia/Kolkata');

      const isMatchOver = matchDateTime.isBefore(now);

      return { isMatchOver };

    } catch (error) {
      throw new Error(`Error checking match status: ${error.message}`);
    }
  }

  static async placeCoinBet(betData) {
    try {
      const newCoinBet = await coinFlipModel.saveCoinBet(betData);
      return newCoinBet;
    } catch (error) {
      throw new Error('Error placing the bet');
    }
  } */

  // Yahaan ham is function ko change kar rahe hain.
  // Ab ye function sirf ye nahi dekhega ki match shuru ho gaya hai ya nahi,
  // balki ye dekhega ki betting ka "deadline" nikal gaya hai ya nahi.
  static async isMatchOver(userId, matchId) {
    try {
      // NOTE: Ye make sure karna hoga ki getMatchTime function HAMESHA upcoming match ka time laaye.
      const matchDetails = await coinFlipModel.getMatchTime(userId, matchId);

      if (!matchDetails || matchDetails.length === 0) {
        // Agar match hi nahi mila, to bet nahi lagni chahiye
        throw new Error('Match not found or timing details missing');
      }

      // Agar matchDetails ek array return karta hai, to pehla element use karein
      const { match_date, match_time, status, final_result } = matchDetails[0];
      console.log('match_date:', match_date);
      console.log('match_time:', match_time);

      // IST Timezone mein current time
      const now = moment().tz('Asia/Kolkata');

      // Match start time ko combine kiya
      // const matchDateTime = moment(`${match_date} ${match_time}`, 'YYYY-MM-DD HH:mm:ss').tz('Asia/Kolkata');

      const formattedDate = moment(match_date).format('YYYY-MM-DD');
      const matchDateTime = moment.tz(
        `${formattedDate} ${match_time}`,
        'YYYY-MM-DD HH:mm:ss',
        'Asia/Kolkata'
      );
      console.log('match_date_time:', matchDateTime)

      // ❌ PURANA LOGIC: isMatchOver = matchDateTime.isBefore(now);
      // ISS LOGIC MEIN PROBLEM THI: Ye race condition ko nahi handle karta tha.

      // ✅ NAYA AUR SAHI LOGIC: Betting Deadline ko 3 seconds pehle set karo.
      // AGAR AB BHI 58 SECOND KI ENTRY AAYE, TO '3' KI JAGAH '4' YA '5' KAR DEIN.
      const BETTING_BUFFER_SECONDS = 5; // Aapne 3 seconds bola hai.

      // Deadline calculate karna
      const bettingDeadline = matchDateTime.clone().subtract(BETTING_BUFFER_SECONDS, 'seconds');
      console.log('bettingDeadline:', bettingDeadline)

      // Ab hum check karte hain ki kya "current time" betting deadline ke "baad" chala gaya hai.
      const isBettingWindowClosed = now.isAfter(bettingDeadline);
      console.log('isBettingWindowClosed:', isBettingWindowClosed)

      // A match that has already been settled takes no more bets, whatever the clock says:
      // its result is fixed, so a bet placed now would never be evaluated or paid (this
      // is what happened on 25 Oct 2026, when matches were settled seconds after being
      // created while their 30 second countdown was still running on players' screens).
      const hasResult = final_result !== null && final_result !== undefined
        && String(final_result).trim() !== '';
      const isAlreadySettled = Number(status) !== 1 || hasResult;

      // Agar betting band ho chuki hai, to 'true' return hoga, aur controller mein bet ruk jaayegi.
      return { isMatchOver: isBettingWindowClosed || isAlreadySettled };

    } catch (error) {
      // Error ko theek se log karein
      throw new Error(`Error checking match status: ${error.message}`);
    }
  }

  // Original placeCoinBet function
  static async placeCoinBet(betData) {
    try {
      const newCoinBet = await coinFlipModel.saveCoinBet(betData);
      return newCoinBet;
    } catch (error) {
      throw new Error('Error placing the bet');
    }
  }

  /*
  | Places a coin-flip bet atomically.
  |
  | Everything that decides "can this user afford and place this bet" and everything that
  | records it (bet row, report, bonus/wallet debit) happens on ONE transaction connection.
  | Concurrent bets by the same user queue on a lock on their tbl_registration row, so the
  | second one only starts after the first has committed and therefore sees the reduced
  | balance and the existing bet. The wallet debit is also a compare-and-swap against the
  | ledger row that was read, as a backstop against any writer that does not take that lock.
  |
  | Rejections are thrown as errors carrying `userMessage` + `statusCode`.
  */
  static async placeBetAtomic({ user_id, match_id, prediction, bet_amount, minimum_betamount }) {
    const reject = (userMessage, statusCode = 401) => {
      const err = new Error(userMessage);
      err.userMessage = userMessage;
      err.statusCode = statusCode;
      return err;
    };

    const amount = Number(bet_amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw reject('Invalid bet amount.', 400);
    }

    const serverMin = parseFloat(await coinFlipModel.fetchMinBetAmount());
    const minimumBet = Number.isFinite(serverMin) ? serverMin : (parseFloat(minimum_betamount) || 0);
    if (amount < minimumBet) {
      throw reject('Bet amount is less than the minimum bet amount!');
    }

    const db = require('../config/database');
    const connection = await db.promise().getConnection();

    try {
      await connection.beginTransaction();

      const user = await coinFlipModel.lockUserForBetting(connection, user_id);
      if (!user) {
        throw reject('Invalid user.');
      }

      if (await coinFlipModel.checkAlreadyBetForUpdate(connection, user_id, match_id)) {
        throw reject('You have already placed a bet on this match!');
      }

      // The bet/ledger tables are MyISAM, so a rollback cannot undo their writes: every
      // rejection check runs BEFORE the first write, and later failures are compensated.
      const wallet = await coinFlipModel.getLatestWalletForUpdate(connection, user_id);
      const bonusAmount = await coinFlipModel.getLatestBonusForUpdate(connection, user_id);

      if (amount > wallet.amount + bonusAmount) {
        throw reject('Your bet amount is greater than your wallet amount!');
      }

      let usedFromBonus = 0, usedFromWallet = 0;
      if (bonusAmount >= amount) {
        usedFromBonus = amount;
      } else {
        usedFromBonus = bonusAmount;
        usedFromWallet = amount - bonusAmount;
      }

      // Bet row (re-checks that the match is still open).
      let bet;
      try {
        bet = await coinFlipModel.saveCoinBet(
          { user_id, match_id, amount, bonusAmount, walletAmount: wallet.amount, prediction },
          connection
        );
      } catch (e) {
        throw reject('Sorry! Betting is closed for this match. Money not deducted. Try again.');
      }

      try {
        await coinFlipModel.insertReportData({
          bet_id: bet.betId,
          user_id,
          bet_amount: amount,
          bet_from_bonus: usedFromBonus,
          bet_from_wallet: usedFromWallet,
        }, connection);

        if (usedFromBonus > 0) {
          await coinFlipModel.insertBonusData({
            user_id,
            bet_id: bet.betId,
            match_id,
            debit_bonus: usedFromBonus,
            total_bonus: bonusAmount - usedFromBonus,
            bonus_type: 'Debit',
            bonus_status: 'Bet',
          }, connection);
        }

        if (usedFromWallet > 0) {
          await coinFlipModel.insertBetDebitIfUnchanged(connection, {
            bet_id: bet.betId,
            match_id,
            user_id,
            debit_amount: usedFromWallet,
            total_amount: wallet.amount - usedFromWallet,
            bonus_league_id: user.bonus_league_id ?? null,
            expectedTransId: wallet.transId,
            expectedAmount: wallet.amount,
          });
        }
      } catch (writeError) {
        await coinFlipModel.deleteBetArtifacts(connection, bet.betId, user_id, match_id);
        throw writeError;
      }

      await connection.commit();
      return { betId: bet.betId, usedFromBonus, usedFromWallet };
    } catch (error) {
      try { await connection.rollback(); } catch (_) { /* connection already gone */ }
      throw error;
    } finally {
      connection.release();
    }
  }

  // Get Bet by ID and User
  static async getBetByIdAndUser(user_id, bet_id) {
    try {
      const bet = await coinFlipModel.findOne({ user_id, bet_id });
      return bet;
    } catch (error) {
      console.error('Error fetching bet:', error);
      throw new Error('Error fetching bet');
    }
  }

  static async getThresholdAmount() {
    try {
      return await coinFlipModel.fetchThresholdAmount();
    } catch (error) {
      throw new Error('Error fetching threshold amount.');
    }
  }

  static async getUserDetails(user_id) {
    try {
      return await coinFlipModel.fetchUserDetails(user_id);
    } catch (error) {
      throw new Error('Error fetching user details.');
    }
  }

  // Send email using sendMail helper
  static async sendEmail(userData, bet_amount) {
    try {
      const subject = 'New Bet Information';
      const message = `<strong>${userData.first_name} ${userData.last_name}</strong> has placed a bet of Rs.<strong>${bet_amount}</strong> on <strong>Coin Flip Match</strong>. Phone: <strong>${userData.phone}</strong>`;

      await sendMail(RECEIVER_EMAIL, subject, message);

      console.log(`Email sent successfully to ${RECEIVER_EMAIL}`);
      return true;
    } catch (error) {
      console.error('Error sending email:', error.message);
      return false;
    }
  }

  static async insertReport(reportData) {
    try {
      const Report = await coinFlipModel.insertReportData(reportData);
      return Report;
    } catch (error) {
      console.error('Error inserting report:', error);
      throw new Error('Error inserting report');
    }
  }

  static async insertBonusHistory(bonusHistoryData) {
    try {
      const newBonusHistory = await coinFlipModel.insertBonusData(bonusHistoryData);
      return newBonusHistory;
    } catch (error) {
      console.error('Error inserting bonus history:', error);
      throw new Error('Error inserting bonus history');
    }
  }

  static async insertTransactionHistory(walletHistory) {
    try {
      // Fetch bonus_league_id before proceeding
      const bonusData = await userModel.getBonusIdByUserId(walletHistory.user_id);
      const bonus_league_id = bonusData ? bonusData.bonus_league_id : null;

      // Include bonus_league_id in walletHistory
      walletHistory.bonus_league_id = bonus_league_id;

      // Create a new transaction record
      const transactionId = await coinFlipModel.createTransaction(walletHistory);
      return transactionId;
    } catch (error) {
      throw new Error('Error recording transaction history');
    }
  }

  static async getEligibleMatch_old() {
    try {
      const match = await coinFlipModel.getEligibleMatch();
      if (!match) {
        return null;
      }

      let result = match.result;
      if (result === 'Automatic') {
        const arr = ['Tail', 'Head'];
        const random = Math.floor(Math.random() * 2);
        result = arr[random];
      }

      // Update the match record with the final result
      await coinFlipModel.updateMatchResult(match.id, result);

      // You can now return both match and result to continue further in another function or step
      return { match, result };

    } catch (error) {
      const message = 'Service: getEligibleMatch - ' + error.message;
      console.error(message);
      logger.error(message, { stack: error.stack });

      throw new Error('Error in giveWinning: ' + error.message);
    }
  }
  
  static async getEligibleMatch() {
        const match = await coinFlipModel.getEligibleMatch();
        if (!match) return null;
    
        let result = match.result;
    
        if (result === 'Automatic') {
            const highestBidder = await coinFlipModel.getHighestBidder(match.id);
    
            if (highestBidder) {
                const selectedUser = await coinFlipModel.getSelectedUser(highestBidder.user_id);
    
                if (selectedUser) {
                    // 🚨 Force loss
                    result = highestBidder.prediction === 'Head' ? 'Tail' : 'Head';
                
                    await coinFlipModel.incrementForcedLoss(highestBidder.user_id);
                
                    if (selectedUser.forced_loss_count + 1 >= 8) {
                        await coinFlipModel.softRemoveSelectedUser(highestBidder.user_id);
                        console.log(`User ${highestBidder.user_id} soft-removed after 8 forced losses`);
                    }
                } else {
                    // Normal random logic
                    result = Math.random() < 0.5 ? 'Head' : 'Tail';
                }
            } else {
                    // Normal random logic
                    result = Math.random() < 0.5 ? 'Head' : 'Tail';
            }
        }

        await coinFlipModel.updateMatchResult(match.id, result);
        return { match, result };
    }

  /*
  | settleEligibleMatch()
  |
  | Combines what used to be two separate, unsynchronized calls --
  | getEligibleMatch() (decide + write the result) and giveWinnings()
  | (pay winners) -- into one critical section, serialized against any
  | other concurrent settlement attempt.
  |
  | IMPORTANT: mutual exclusion here is a MySQL/MariaDB named advisory
  | lock (GET_LOCK/RELEASE_LOCK), NOT a row lock inside a DB transaction.
  | An earlier version of this method used SELECT ... FOR UPDATE inside
  | a BEGIN/COMMIT transaction, on the assumption that would serialize
  | concurrent callers the way it does on InnoDB. It does not: verified
  | directly against this database that tbl_upcoming_match_coinflip,
  | tbl_coin_bet, tbl_coin_report, tbl_coin_winner and
  | tbl_transaction_history are all MyISAM, which has no transaction or
  | row-locking support at all -- BEGIN/COMMIT/FOR UPDATE on those tables
  | are silent no-ops. A concurrency test (two simultaneous calls against
  | the same match) proved this: both calls ran the decision logic, and
  | only the pre-existing check-then-insert duplicate guards in
  | insertCoinWinner/insertTransaction happened to prevent a double
  | payout -- which is luck, not a guarantee, since MyISAM gives those
  | checks no isolation either.
  |
  | A named lock has no such dependency -- it's a server-level primitive
  | that works regardless of any table's storage engine, so it actually
  | delivers the serialization the task asked for, on the schema as it
  | exists today. tbl_coin_selected_users IS InnoDB, so the forced-loss
  | counter increment and the stop-condition update are additionally
  | protected by real row locks; the BEGIN/COMMIT here still wraps that
  | part correctly, it just isn't what's preventing double-settlement of
  | the match itself.
  |
  | Converting the MyISAM tables to InnoDB would let a real DB
  | transaction do this job instead, and would bring coin-flip in line
  | with tbl_deposit_list/tbl_withdrawal (already InnoDB) -- but that's a
  | separate, higher-blast-radius decision (full table rewrite on live
  | ledger tables) deliberately left out of this change pending explicit
  | sign-off.
  |
  | Returns null if there's no eligible match, another call already
  | settled it, or the lock could not be acquired within the timeout
  | (treated as "try again next tick", not an error).
  */
  static async settleEligibleMatch({ thenCreateNext = false } = {}) {
    const db = require('../config/database');
    const connection = await db.promise().getConnection();
    const LOCK_NAME = 'coinflip_settlement';
    const LOCK_TIMEOUT_SECONDS = 10;
    let lockAcquired = false;

    try {
      const [[lockRow]] = await connection.query(
        'SELECT GET_LOCK(?, ?) AS acquired',
        [LOCK_NAME, LOCK_TIMEOUT_SECONDS]
      );
      lockAcquired = lockRow.acquired === 1;

      if (!lockAcquired) {
        // Whoever holds the lock is settling right now and creates the next match when it
        // is done, so this call must not create one as well.
        console.warn(`[coin-flip] Could not acquire '${LOCK_NAME}' lock within ${LOCK_TIMEOUT_SECONDS}s -- another settlement is likely still running. Skipping this attempt.`);
        return null;
      }

      // ONE clock reading for the whole call. The "is this match due?" question and the
      // "is the newest match still waiting?" question inside createGame() both use it, so
      // a match can never fall between the two (on 22 Dec 2026 a match with 5.0 seconds
      // to go was "not due" and, a few milliseconds later, "not waiting" -- it was skipped
      // and its bet was never settled).
      const now = this._nowIst();

      // Settling runs as its own piece of work so the next match is never held back
      // longer than SETTLE_WAIT_SECONDS: the game must keep creating a match every
      // 30 seconds even when one settlement is slow.
      const work = this._settleOpenMatches(connection, now);
      let timer;
      const timedOut = await Promise.race([
        work.then(() => false, () => false),
        new Promise((resolve) => { timer = setTimeout(() => resolve(true), SETTLE_WAIT_SECONDS * 1000); }),
      ]);
      clearTimeout(timer);

      if (timedOut) {
        const message = `[coin-flip] Settling took longer than ${SETTLE_WAIT_SECONDS}s -- creating the next match now; the settlement carries on.`;
        console.warn(message);
        logger.warn(message);
      }

      // The next match is created after settling (or after the wait above), still under
      // the lock, so "settle" and "create" can never interleave between two overlapping
      // calls.
      if (thenCreateNext) {
        await this._createNextMatchSafely(now);
      }

      // Hold the lock until the settlement has really finished, then report its outcome.
      return await work;
    } catch (error) {
      throw new Error('Error in settleEligibleMatch: ' + error.message);
    } finally {
      if (lockAcquired) {
        await connection.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]).catch(() => {});
      }
      connection.release();
    }
  }

  // Settles every open match that is due, oldest first, so a match that missed its turn
  // (an error, a slow run) is picked up again by the next run instead of being forgotten.
  // A match that still cannot be settled FAILED_MATCH_REFUND_AFTER_SECONDS after its time
  // is refunded and closed. Returns the newest { match, result } settled, or null.
  static async _settleOpenMatches(connection, now) {
    const sinceDate = now.clone().subtract(1, 'day').format('YYYY-MM-DD');
    const openMatches = await coinFlipModel.getOpenMatchesSince(sinceDate);

    let lastSettled = null;
    let firstError = null;

    for (const match of openMatches) {
      // Not due yet (the match players are betting on right now): leave it. Matches that
      // are more than OVERDUE_LOOKBACK_SECONDS late are old leftovers: leave them too.
      const secondsToGo = this._secondsUntilMatch(match, now);
      if (!Number.isFinite(secondsToGo) || secondsToGo > 5) continue;
      if (secondsToGo < -OVERDUE_LOOKBACK_SECONDS) continue;

      try {
        if (secondsToGo < -5) {
          const message = `[coin-flip] Retrying match ${match.id}: it is ${Math.round(-secondsToGo)}s past its time and was not settled yet.`;
          console.warn(message);
          logger.warn(message);
        }
        lastSettled = await this._settleMatch(match, connection);
      } catch (error) {
        // _settleMatch has already logged the reason. Remember the first failure and
        // carry on with the other matches.
        if (!firstError) firstError = error;

        if (-secondsToGo >= FAILED_MATCH_REFUND_AFTER_SECONDS) {
          try {
            await this._refundUnsettledMatch(match, connection, now);
          } catch (refundError) {
            const message = `Service: refund of unsettled match ${match.id} failed - ` + refundError.message;
            console.error(message);
            logger.error(message, { stack: refundError.stack });
          }
        }
      }
    }

    await this._removeLowBalanceLoseUntilUsers(connection);

    if (firstError && !lastSettled) throw firstError;
    return lastSettled;
  }

  // Gives every bet on a match that could not be settled its stake back (wallet part to
  // the wallet, bonus part to the bonus), then closes the match. Safe to run again: a bet
  // that already has any credit written for it, or is already closed, is skipped.
  static async _refundUnsettledMatch(match, connection, now) {
    // Only a match that never got a result is refunded. One with a result is half paid:
    // its losers must not get their stake back, so it stays open for the retry above.
    const fresh = await coinFlipModel.getMatchById(match.id, connection);
    if (!fresh || fresh.status !== 1) return { refunded: 0, total: 0 };
    if (typeof fresh.final_result === 'string' && fresh.final_result.trim() !== '') {
      const message = `[coin-flip] Match ${match.id} has a result (${fresh.final_result}) but paying its winners keeps failing: left open, needs a manual check. Not refunded.`;
      console.error(message);
      logger.error(message);
      return { refunded: 0, total: 0 };
    }
    const bets = await coinFlipModel.getBetsToRefund(match.id, connection);
    let refunded = 0;
    let total = 0;

    for (const bet of bets) {
      const amount = parseFloat(bet.amount) || 0;
      const fromBonus = bet.bet_from_bonus == null ? 0 : parseFloat(bet.bet_from_bonus) || 0;
      // No report row: the whole stake came from the wallet.
      const fromWallet = bet.bet_from_wallet == null ? amount : parseFloat(bet.bet_from_wallet) || 0;

      await connection.beginTransaction();
      try {
        // Same per-user lock a new bet takes, so a refund cannot interleave with this
        // user placing a bet and read a stale balance.
        await coinFlipModel.lockUserForBetting(connection, bet.user_id);

        if (fromWallet > 0) {
          const wallet = await coinFlipModel.getLatestWalletForUpdate(connection, bet.user_id);
          await coinFlipModel.insertRefundTransaction({
            betId: bet.bet_id, matchId: match.id, userId: bet.user_id,
            amount: fromWallet, totalAmount: wallet.amount + fromWallet,
          }, connection);
        }
        if (fromBonus > 0) {
          const bonus = await coinFlipModel.getLatestBonusForUpdate(connection, bet.user_id);
          await coinFlipModel.insertRefundBonus({
            betId: bet.bet_id, matchId: match.id, userId: bet.user_id,
            amount: fromBonus, totalBonus: bonus + fromBonus,
          }, connection);
        }
        await coinFlipModel.closeRefundedBet(bet.bet_id, connection);
        await connection.commit();
      } catch (error) {
        try { await connection.rollback(); } catch { /* connection may be broken */ }
        throw error;
      }
      refunded += 1;
      total += amount;
    }

    await coinFlipModel.closeRefundedMatch(match.id, connection);

    const message = `[coin-flip] Match ${match.id} could not be settled within ${FAILED_MATCH_REFUND_AFTER_SECONDS}s of its time: refunded ${refunded} bet(s), total ${total}, and closed the match.`;
    console.warn(message);
    logger.warn(message);
    return { refunded, total };
  }

  // Decides the result of one finished match and pays its winners. Called with the
  // settlement lock held; rolls back and rethrows on failure.
  static async _settleMatch(match, connection) {
    let resultSaved = false;
    try {
      await connection.beginTransaction();

      // A match that already has a result (an earlier run saved it, then paying stopped
      // partway) keeps that result: drawing a second one could pay both sides.
      const savedResult = typeof match.final_result === 'string' ? match.final_result.trim() : '';
      let result = savedResult || match.result;
      // { userId, mode, newCount } when a forced loss was applied this
      // round -- used after payout to decide whether to auto-deactivate.
      let forcedLossInfo = null;

      if (!savedResult && result === 'Automatic') {
        const highestBidder = await coinFlipModel.getHighestBidder(match.id, connection);

        // highestBidder.mode is only non-null when the LEFT JOIN matched
        // an ACTIVE row in tbl_coin_selected_users for this user -- i.e.
        // exactly the same fact the old code re-confirmed with a second
        // getSelectedUser() call. One query, one snapshot, taken while
        // holding the settlement lock -- no separate read that could
        // observe a different state.
        if (highestBidder && highestBidder.mode) {
          result = highestBidder.prediction === 'Head' ? 'Tail' : 'Head';

          const newCount = await coinFlipModel.incrementForcedLoss(highestBidder.user_id, connection);
          forcedLossInfo = {
            userId: highestBidder.user_id,
            mode: highestBidder.mode,
            newCount,
          };
        } else {
          result = Math.random() < 0.5 ? 'Head' : 'Tail';
        }
      }

      await coinFlipModel.updateMatchResult(match.id, result, connection);
      resultSaved = true;
      await this.giveWinnings(match, result, connection);

      if (forcedLossInfo) {
        await this._applyForcedLossStopCondition(forcedLossInfo, connection);
      }

      await connection.commit();
      return { match, result };
    } catch (error) {
      try { await connection.rollback(); } catch { /* connection may already be broken */ }
      if (resultSaved) {
        // Paying stopped partway and the money tables cannot roll back: open the match
        // again, result kept, so the next run pays the winners that are still unpaid.
        try { await coinFlipModel.reopenMatchForRetry(match.id); } catch { /* logged below */ }
      }
      const message = `Service: settleEligibleMatch (match ${match.id}) - ` + error.message;
      console.error(message);
      logger.error(message, { stack: error.stack });
      throw error;
    }
  }

  /*
  | _applyForcedLossStopCondition({ userId, mode, newCount }, connection)
  |
  | lose_8_games:    unchanged from the original behavior -- deactivate
  |                   once newCount reaches 8.
  | lose_until_zero: (shown in the admin panel as "Lose Until Balance 100 or
  |                   Less"; the key is unchanged so no database change is
  |                   needed) deactivate once the user's current wallet+bonus
  |                   balance is LOSE_UNTIL_BALANCE_LIMIT (100) or less, or
  |                   below the current minimum bet.
  |                   Bet placement already debits the stake at the time
  |                   the bet is placed (see CoinFlipController.saveCoinBet
  |                   step 9) and a forced LOSS credits nothing back --
  |                   so calculateWalletAmount/calculateBonus, read here
  |                   right after the loss, already reflect the post-loss
  |                   balance with no extra arithmetic needed.
  */
  static async _applyForcedLossStopCondition({ userId, mode, newCount }, connection) {
    if (mode === 'lose_8_games') {
      if (newCount !== null && newCount >= 8) {
        await coinFlipModel.softRemoveSelectedUser(userId, connection);
      }
      return;
    }

    // lose_until_zero: stops at a balance of 100 or less
    const [wallet, bonus, minBet] = await Promise.all([
      this.calculateWalletAmount(userId, connection),
      this.calculateBonus(userId, connection),
      coinFlipModel.fetchMinBetAmount(connection),
    ]);

    const balance = parseFloat(wallet) + parseFloat(bonus);
    const minimumBet = parseFloat(minBet) || 0;

    if (balance <= LOSE_UNTIL_BALANCE_LIMIT || balance < minimumBet) {
      await coinFlipModel.softRemoveSelectedUser(userId, connection);
    }
  }

  /*
  | _removeLowBalanceLoseUntilUsers(connection)
  |
  | "Lose Until Balance 100 or Less" users were only checked right after a forced loss
  | on their own bet. A user whose balance fell to 100 or less any other way (a
  | withdrawal, losing a normal round, or a balance too low to bet again) never got
  | another forced loss, so they stayed in the list for good. After every settled match
  | all active users of this mode are checked once, so they leave the list as soon as
  | they are at or below the limit. Never throws: the next match must not be affected.
  */
  static async _removeLowBalanceLoseUntilUsers(connection) {
    try {
      const userIds = await coinFlipModel.getActiveLoseUntilUserIds(connection);
      if (!userIds.length) return;

      const minBet = parseFloat(await coinFlipModel.fetchMinBetAmount(connection)) || 0;

      for (const userId of userIds) {
        const [wallet, bonus] = await Promise.all([
          this.calculateWalletAmount(userId, connection),
          this.calculateBonus(userId, connection),
        ]);
        const balance = parseFloat(wallet) + parseFloat(bonus);
        if (balance <= LOSE_UNTIL_BALANCE_LIMIT || balance < minBet) {
          await coinFlipModel.softRemoveSelectedUser(userId, connection);
        }
      }
    } catch (error) {
      console.error('[coin-flip] low-balance sweep failed: ' + error.message);
    }
  }

  static async giveWinnings(match, result, connection) {
    try {
      const { id: matchId, win_ratio } = match;

      const winUsers = await coinFlipModel.getWinningUsers(matchId, result, connection);

      if (winUsers && winUsers.length > 0) {
        for (const bet of winUsers) {
          const userId = bet.user_id;
          const amount = parseFloat(bet.amount);

          const winAmount = (win_ratio / 100) * amount;
          const totalUserAmount = amount + winAmount;

          const currentWallet = parseFloat(await this.calculateWalletAmount(userId, connection));
          const newWallet = currentWallet + totalUserAmount;

          const winnerData = {
            win_ratio,
            match_id: matchId,
            userBy: userId,
          };
          const winId = await coinFlipModel.insertCoinWinner(winnerData, connection);

          const txnData = {
            bet_id: bet.bet_id,
            match_id: matchId,
            coin_match_id: matchId,
            win_id: winId,
            user_id: userId,
            credit_amount: totalUserAmount,
            total_amount: newWallet,
            type: 'Credit',
            t_status: 'Win',
          };
          await coinFlipModel.insertTransaction(txnData, connection);
          await coinFlipModel.updateCoinReport(bet.bet_id, totalUserAmount, connection);
        }
      } else {
        console.log(`No winners for match ${matchId} with result ${result}.`);
      }
    } catch (error) {
      const message = 'Service: giveWinnings - ' + error.message;
      console.error(message);
      logger.error(message, { stack: error.stack });

      throw new Error('Error in giveWinnings: ' + error.message);
    }
    // finally {
    //   try {
    //     await this.createGame();
    //   } catch (createGameError) {
    //     console.error('Error in createGame (from giveWinnings):', createGameError.message);
    //   }
    // }
  }

  /*
  | A match is "due" once its time (match_date + match_time, IST) is within 5 seconds --
  | the same rule createWinner() used before settling. Kept in one place so the check
  | made before settling and the guard made before creating cannot drift apart.
  */
  static _nowIst() {
    return moment.tz('Asia/Kolkata');
  }

  // `now` is the one clock reading a whole settle-and-create call works from. Without it
  // each call reads the clock itself (callers outside the settlement path).
  static _secondsUntilMatch(match, now = null) {
    const matchDateTime = moment.tz(
      `${moment(match.match_date).format('YYYY-MM-DD')} ${match.match_time}`,
      'YYYY-MM-DD HH:mm:ss',
      'Asia/Kolkata'
    );
    if (!matchDateTime.isValid()) return NaN;
    return matchDateTime.diff(now || this._nowIst(), 'seconds', true);
  }

  static _isMatchDue(match, bufferSeconds = 5, now = null) {
    return this._secondsUntilMatch(match, now) <= bufferSeconds;
  }

  // "Waiting" = the match players are betting on right now: its time has not come yet.
  // Only the clock decides, never whether the match was settled, so a match that failed
  // to settle can never hold up the next one; a match with an unreadable time, or one so
  // far ahead that it cannot be a 30-second match, does not count either.
  // With the same `now` as _isMatchDue, a match is always exactly one of "due" or
  // "waiting": the two checks share the same 5-second line and cannot disagree.
  static _isMatchWaiting(match, bufferSeconds = 5, now = null) {
    if (!match) return false;
    const secondsToGo = this._secondsUntilMatch(match, now);
    return secondsToGo > bufferSeconds && secondsToGo <= WAITING_MATCH_MAX_SECONDS;
  }

  // createGame() for use from the settlement path: a failure to create must never turn
  // a finished settlement into an error response (same as the old controller code).
  static async _createNextMatchSafely(now = null) {
    try {
      await this.createGame(now);
    } catch (err) {
      console.error('❌ createGame failed:', err.message);
    }
  }

  // Create games based on repeatable matches. `now` is the clock reading shared with the
  // settlement check (see settleEligibleMatch).
  static async createGame(now = null) {
    try {
      // Fetch repeatable matches
      const repeatableMatches = await coinFlipModel.getRepeatableMatches();

      // Iterate over each match and create new games
      for (const row of repeatableMatches) {
        // The admin's off switch: a repeatable match that is not live and active is not
        // repeated (its copies would never show up as the current match anyway).
        if (Number(row.isLive) !== 1 || Number(row.cancel) !== 1) continue;

        // Get the last copy of the match
        const latest = await coinFlipModel.getLastCopyOfMatch(row.id);

        // A new match is created once the newest one has reached its time, whether or not
        // it was settled -- the game keeps going every 30 seconds whatever happened to the
        // previous match. The only thing that holds a creation back is the newest match
        // still counting down: a burst of overlapping calls would otherwise create one
        // match per call.
        if (this._isMatchWaiting(latest, 5, now)) {
          console.log(`[coin-flip] Not creating a new match: match ${latest.id} has not reached its time yet.`);
          continue;
        }

        const newGameData = {
          match_name: row.match_name,
          isHomePage: row.isHomePage,
          match_title: row.match_title,
          match_sub_title: row.match_sub_title,
          match_address: row.match_address,
          win_ratio: latest?.win_ratio || row.win_ratio,
          status: 1,
          isLive: row.isLive,
          cancel: row.cancel,
          result: row.result,
          final_result: "",
          repeat: row.repeat,
          userBy: row.userBy,
          modified: row.modified,
          archive: row.archive,
          copyof: row.id,
        };

        // Create new game with the retrieved data
        await coinFlipModel.createNewGame(newGameData);
      }
    } catch (error) {
      const message = 'Service: createGame - ' + error.message;
      console.error(message);
      logger.error(message, { stack: error.stack });

      throw error;
    }
  }

  static async coinFlipList(page, perPage, user_id) {
    try {
      const start = (page - 1) * perPage;
      const coinFlipHistory = await coinFlipModel.getCoinFlipHistory(start, perPage, user_id);
      const totalCount = await coinFlipModel.getCoinFlipHistoryCount(user_id); // Fetch count

      return { coinFlipHistory, totalCount };
    } catch (error) {
      console.error('Error in fetching coin flip history service:', error.message);
      throw new Error('Failed to fetch coin flip history');
    }
  }

  //function to get current server time
  async getServerTime() {
    const moment1 = require('moment-timezone');
    return moment1().tz('Asia/Kolkata').format('YYYY-MM-DD HH:mm:ss');
  }
  // function ends here
}

module.exports = CoinFlipService;
