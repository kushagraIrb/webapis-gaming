const db = require('../config/database');
const fs = require('fs');
const moment = require('moment');

const { logQuery } = require('../helpers/dbLogger');

/*
| Every read/write below that participates in coin-flip settlement takes
| an OPTIONAL trailing `connection` param. Passing nothing (every existing
| caller) preserves today's exact behavior -- a fresh pooled connection per
| call via db.promise(). Passing a connection obtained from
| db.promise().getConnection() (see CoinFlipService.settleEligibleMatch)
| routes the query through that ONE reserved, transaction-bound connection
| instead, so the whole settlement (match-row lock, result decision,
| payout, forced-loss bookkeeping) commits or rolls back together.
*/
const exec = (connection) => connection || db.promise();

class CoinFlipModel {
    static async getUserEligibilityData(userId) {
        const query = `
            SELECT
                DATE_FORMAT(r.created, '%Y-%m-%d %H:%i:%s') AS registered_at,
                COALESCE(SUM(
                    CASE
                        WHEN d.status = 1
                         AND (d.verified = 1 OR d.verified IS NULL)
                         AND (d.fake_deposit = 0 OR d.fake_deposit IS NULL)
                        THEN d.deposit_amount_step1
                        ELSE 0
                    END
                ), 0) AS approved_deposit_total
            FROM tbl_registration r
            LEFT JOIN tbl_deposit_list d ON d.user_id = r.id
            WHERE r.id = ?
            GROUP BY r.id, r.created
            LIMIT 1
        `;

        const [rows] = await db.promise().query(query, [userId]);
        return rows[0] || null;
    }

    static async fetchCurrentMatch() {
        const query = `
            SELECT *
            FROM tbl_upcoming_match_coinflip
            WHERE
                status = 1
                AND cancel = 1
                AND isLive = 1
                AND (
                    final_result IS NULL
                    OR final_result = ''
                    OR TRIM(final_result) = ''
                )
            ORDER BY id DESC
            LIMIT 1;
        `;

        try {
            const [rows] = await db.promise().query(query);
            return rows[0] || null;
        } catch (error) {
            console.error('Error in fetching current coin flip match query:', error.message);
            throw new Error('Failed to fetch current coin flip match.');
        }
    }

    static async fetchMinBetAmount(connection) {
        const query = `
            SELECT bet_amount
            FROM tbl_bet_amount
            ORDER BY id DESC
            LIMIT 1
        `;

        try {
            const [rows] = await exec(connection).query(query);
            return rows[0]?.bet_amount || null;
        } catch (error) {
            console.error('Error in fetching min bet amount:', error.message);
            throw new Error('Failed to fetch min bet amount.');
        }
    }

    static async fetchPastResults(copyof) {
        const query = `
            SELECT final_result, created
            FROM tbl_upcoming_match_coinflip 
            WHERE (copyof = ? OR id = ?) 
            AND status = 2 
            ORDER BY id DESC 
            LIMIT 20
        `;

        try {
            const [rows] = await db.promise().query(query, [copyof, copyof]);
            return rows;
        } catch (error) {
            console.error('Error fetching past results:', error.message);
            throw new Error('Failed to fetch past results.');
        }
    }

    static async fetchUserPastResults(user_id) {
        const query = `
            SELECT bet_amount, win_amount, inserted_date
            FROM tbl_coin_report
            WHERE status = 1 AND user_id = ?
            ORDER BY inserted_date DESC
            LIMIT 10
        `;

        try {
            const [rows] = await db.promise().query(query, [user_id]);
            return rows;
        } catch (error) {
            console.error('Error fetching user past results:', error.message);
            throw new Error('Failed to fetch user past results.');
        }
    }

    static async fetchUserBetHistory(user_id) {
        const query = `
            SELECT 
                b.amount, 
                b.prediction, 
                b.match_id, 
                m.final_result
            FROM tbl_coin_bet b
            JOIN tbl_upcoming_match_coinflip m ON b.match_id = m.id
            WHERE b.user_id = ?
            ORDER BY b.bet_date DESC
            LIMIT 5
        `;

        try {
            const [rows] = await db.promise().query(query, [user_id]);
            return rows;
        } catch (error) {
            console.error('Error fetching user bet history:', error.message);
            throw new Error('Failed to fetch user bet history.');
        }
    }

    static async getBettingStatus() {
        // const query = `SELECT on_off_value FROM tbl_bet_on_off `;
        const query = `SELECT * FROM tbl_website_on_off WHERE id = 1`;
        const [result] = await db.promise().query(query);
        return result[0]?.status || '1';
        // return result[0]?.on_off_value || '1';
    }

    static async getMaxTransactionId(userId, connection) {
        const query = `SELECT MAX(trans_id) AS max_trans_id FROM tbl_transaction_history WHERE user_id = ?`;
        const [result] = await exec(connection).query(query, [userId]);
        return result ? result[0].max_trans_id : null;
    }

    static async getWalletAmountByTransactionId(transId, connection) {
        const query = `SELECT total_amount FROM tbl_transaction_history WHERE trans_id = ?`;
        const [result] = await exec(connection).query(query, [transId]);
        return result ? result[0].total_amount : 0;
    }

    static async getMaxBonusId(userId, connection) {
        const query = `SELECT MAX(bonus_id) AS max_bonus_id FROM tbl_bonus_history WHERE user_id = ?`;
        const [result] = await exec(connection).query(query, [userId]);
        return result ? result[0].max_bonus_id : null;
    }

    static async getBonusAmountByBonusId(bonusId, connection) {
        const query = `SELECT total_bonus FROM tbl_bonus_history WHERE bonus_id = ?`;
        const [result] = await exec(connection).query(query, [bonusId]);
        return result ? result[0].total_bonus : 0;
    }

    static async fetchBetAmount(betId) {
        try {
            const query = `SELECT debit_amount FROM tbl_transaction_history WHERE bet_id = ? AND type = 'Debit'`;
            const [result] = await db.promise().query(query, [betId]);

            if (result.length > 0) {
                return result[0].debit_amount;
            } else {
                console.log("No matching bet found");
                return 0;
            }
        } catch (error) {
            console.error("Error fetching bet amount:", error);
            throw new Error('Database query failed');
        }
    }

    static async fetchNumberOfCancelBet(userId, matchId) {
        try {
            const query = `SELECT COUNT(bet_id) AS totalBets FROM tbl_bet WHERE user_id = ? AND match_id = ?`;
            const [result] = await db.promise().query(query, [userId, matchId]);

            return result[0].totalBets || 0;
        } catch (error) {
            console.error("Error fetching number of cancelled bets:", error.message);
            throw new Error("Failed to fetch cancelled bets count");
        }
    }

    static async checkAlreadyBet(userId, matchId) {
        const query = `
            SELECT COUNT(*) AS total
            FROM tbl_coin_bet
            WHERE user_id = ? AND match_id = ? AND status = 1
        `;

        try {
            const [rows] = await db.promise().query(query, [userId, matchId]);
            return rows[0]?.total > 0; // returns true if bet exists
        } catch (error) {
            console.error('Error in checkAlreadyBet query:', error.message);
            throw new Error('Failed to check if user already placed bet.');
        }
    }

    // static async getMatchTime(userId, matchId) {
    //     try {
    //       const query = `
    //         SELECT 
    //           (SELECT bet_date FROM tbl_coin_bet WHERE user_id = ? ORDER BY bet_id DESC LIMIT 1) AS bet_date,
    //           match_date,
    //           match_time
    //         FROM tbl_upcoming_match_coinflip
    //         WHERE id = ?
    //       `;
    //       const [result] = await db.promise().query(query, [userId, matchId]);
    //       return result || null;
    //     } catch (error) {
    //       throw new Error(`Error retrieving match details: ${error.message}`);
    //     }
    // }

    static async getMatchTime(userId, matchId) {
        try {
            const query = `SELECT match_date, match_time, status, final_result FROM tbl_upcoming_match_coinflip WHERE id = ?`;
            const [result] = await db.promise().query(query, [matchId]);
            return result || null;
        } catch (error) {
            throw new Error(`Error retrieving match details: ${error.message}`);
        }
    }

    static async saveCoinBet(betData, connection) {
        const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");

        const query = `
            INSERT INTO tbl_coin_bet 
            (user_id, match_id, amount, bonus_amount, wallet_amount, prediction, bet_date)

            SELECT ?, ?, ?, ?, ?, ?, ?
            FROM tbl_upcoming_match_coinflip
            WHERE id = ?
            AND status = 1
            AND (final_result IS NULL OR TRIM(final_result) = '')
            AND TIMESTAMPDIFF(SECOND, ?, CONCAT(match_date, ' ', match_time)) >= 3
        `;

        const [result] = await connection.query(query, [
            betData.user_id,
            betData.match_id,
            betData.amount,
            betData.bonusAmount,
            betData.walletAmount,
            betData.prediction,
            istTime,
            betData.match_id,
            istTime
        ]);

        if (result.affectedRows === 0) {
            throw new Error('Betting closed (less than 3 sec left)');
        }

        return { betId: result.insertId };
    }

    // Place a bet and insert the bet data into the tbl_bet table
    // static async saveCoinBet(betData) {
    //     try {
    //         // Get the current time in IST
    //         const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");

    //         const query = `INSERT INTO tbl_coin_bet (user_id, match_id, amount, bonus_amount, wallet_amount, prediction, bet_date) VALUES (?, ?, ?, ?, ?, ?, ?)`;

    //         const [result] = await db.promise().query(query, [
    //             betData.user_id,
    //             betData.match_id,
    //             betData.amount,
    //             betData.bonusAmount,
    //             betData.walletAmount,
    //             betData.prediction,
    //             istTime
    //         ]);
            
    //         return { betId: result.insertId };  // Return the inserted bet ID along with the bet data
    //     } catch (error) {
    //         throw new Error('Error placing bet: ' + error.message);
    //     }
    // }

    // Place a bet and insert the bet data into the tbl_bet table
    static async saveCoinBet(betData, connection) {
        try {
            // Get the current time in IST
            const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");

            const query = `
                INSERT INTO tbl_coin_bet
                (user_id, match_id, amount, bonus_amount, wallet_amount, prediction, bet_date)

                SELECT ?, ?, ?, ?, ?, ?, ?
                FROM tbl_upcoming_match_coinflip
                WHERE id = ?
                AND status = 1
                AND (final_result IS NULL OR TRIM(final_result) = '')
                AND TIMESTAMPDIFF(SECOND, ?, CONCAT(match_date, ' ', match_time)) >= 3
            `;

            const [result] = await exec(connection).query(query, [
                betData.user_id,
                betData.match_id,
                betData.amount,
                betData.bonusAmount,
                betData.walletAmount,
                betData.prediction,
                istTime,
                betData.match_id,
                istTime
            ]);

            if (result.affectedRows === 0) {
                throw new Error('Betting closed');
            }
            
            return { betId: result.insertId };  // Return the inserted bet ID along with the bet data
        } catch (error) {
            throw new Error('Error placing bet: ' + error.message);
        }
    }

    /*
    | Bet placement helpers. They all take the ONE transaction connection that
    | CoinFlipService.placeBetAtomic holds, so the balance check, the bet row and
    | the ledger debit commit (or roll back) together.
    */

    // Per-user mutex: every concurrent bet by the same user queues on this row.
    static async lockUserForBetting(connection, userId) {
        const [rows] = await connection.query(
            `SELECT id, bonus_league_id FROM tbl_registration WHERE id = ? FOR UPDATE`,
            [userId]
        );
        return rows[0] || null;
    }

    static async getLatestWalletForUpdate(connection, userId) {
        const [rows] = await connection.query(
            `SELECT trans_id, total_amount FROM tbl_transaction_history
             WHERE user_id = ? ORDER BY trans_id DESC LIMIT 1 FOR UPDATE`,
            [userId]
        );
        return rows.length
            ? { transId: rows[0].trans_id, amount: parseFloat(rows[0].total_amount) || 0 }
            : { transId: null, amount: 0 };
    }

    static async getLatestBonusForUpdate(connection, userId) {
        const [rows] = await connection.query(
            `SELECT total_bonus FROM tbl_bonus_history
             WHERE user_id = ? ORDER BY bonus_id DESC LIMIT 1 FOR UPDATE`,
            [userId]
        );
        return rows.length ? parseFloat(rows[0].total_bonus) || 0 : 0;
    }

    static async checkAlreadyBetForUpdate(connection, userId, matchId) {
        const [rows] = await connection.query(
            `SELECT bet_id FROM tbl_coin_bet WHERE user_id = ? AND match_id = ? AND status = 1 FOR UPDATE`,
            [userId, matchId]
        );
        return rows.length > 0;
    }

    // The money tables are MyISAM (no rollback), so a failed placement is undone by hand.
    static async deleteBetArtifacts(connection, betId, userId, matchId) {
        await connection.query(`DELETE FROM tbl_coin_bet WHERE bet_id = ? AND user_id = ?`, [betId, userId]);
        await connection.query(`DELETE FROM tbl_coin_report WHERE bet_id = ? AND user_id = ?`, [betId, userId]);
        await connection.query(`DELETE FROM tbl_bonus_history WHERE bet_id = ? AND user_id = ? AND match_id = ? AND bonus_type = 'Debit' AND bonus_status = 'Bet'`, [betId, userId, matchId]);
        await connection.query(`DELETE FROM tbl_transaction_history WHERE bet_id = ? AND user_id = ? AND coin_match_id = ? AND type = 'Debit' AND t_status = 'Bet'`, [betId, userId, matchId]);
    }

    // Compare-and-swap debit: only writes if the ledger's latest row is still exactly
    // the row (and balance) the caller read under lock, otherwise 0 rows are inserted.
    static async insertBetDebitIfUnchanged(connection, data) {
        const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");
        const [result] = await connection.query(
            `INSERT INTO tbl_transaction_history
             (d_w_id, bet_id, match_id, withdrawal_id, win_id, user_id, coin_match_id,
              debit_amount, total_amount, type, t_status, transaction_date, current_bonus_league_id)
             SELECT 0, ?, ?, 0, 0, ?, ?, ?, ?, 'Debit', 'Bet', ?, ?
             FROM tbl_transaction_history
             WHERE trans_id = ? AND user_id = ? AND total_amount = ?`,
            [
                data.bet_id,
                data.match_id,
                data.user_id,
                data.match_id,
                data.debit_amount,
                data.total_amount,
                istTime,
                data.bonus_league_id,
                data.expectedTransId,
                data.user_id,
                data.expectedAmount,
            ]
        );
        if (result.affectedRows === 0) {
            throw new Error('Wallet changed while placing the bet');
        }
    }

    // Find one record by user_id and bet_id
    static async findOne(queryParams) {
        try {
            const query = `SELECT * FROM tbl_coin_bet WHERE user_id = ? AND bet_id = ?`;
            const [result] = await db.promise().query(query, [queryParams.user_id, queryParams.bet_id]);
            return result[0] || null;
        } catch (error) {
            console.error('Error fetching bet by ID and user:', error);
            throw new Error('Error fetching bet');
        }
    }

    static async fetchThresholdAmount() {
        const query = `SELECT threshold_amount FROM tbl_betting_mail ORDER BY id DESC LIMIT 1`;
        const [rows] = await db.promise().query(query);
        return rows.length > 0 ? rows[0].threshold_amount : null;
    }

    static async fetchUserDetails(user_id) {
        const query = `SELECT first_name, last_name, phone FROM tbl_registration WHERE id = ?`;
        const [rows] = await db.promise().query(query, [user_id]);
        return rows.length > 0 ? rows[0] : null;
    }

    // Insert Report Data
    static async insertReportData(reportData, connection) {
        try {
            // Get the current time in IST
            const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");

            const query = `INSERT INTO tbl_coin_report (bet_id, user_id, bet_amount, bet_from_bonus, bet_from_wallet, inserted_date)VALUES (?, ?, ?, ?, ?, ?)`;
            const [result] = await exec(connection).query(query,
                [
                    reportData.bet_id,
                    reportData.user_id,
                    reportData.bet_amount,
                    reportData.bet_from_bonus,
                    reportData.bet_from_wallet,
                    istTime
                ]);
            return { reportId: result.insertId };
        } catch (error) {
            console.error('Error inserting report data:', error);
            throw new Error('Error inserting report data');
        }
    }

    // Insert Bonus Data
    // static async insertBonusData(bonusHistoryData) {
    //     try {
    //         // Get the current time in IST
    //         const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");

    //         const query = `INSERT INTO tbl_bonus_history (user_id, bet_id, match_id, bonusID, debit_bonus, total_bonus, bonus_type, bonus_status, created_date)VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)`;
    //         const [result] = await db.promise().query(query, [bonusHistoryData.user_id, bonusHistoryData.bet_id, bonusHistoryData.match_id, bonusHistoryData.debit_bonus, bonusHistoryData.total_bonus, bonusHistoryData.bonus_type, bonusHistoryData.bonus_status, istTime]);
    //         return { bonusId: result.insertId };
    //     } catch (error) {
    //         console.error('Error inserting bonus data:', error);
    //         throw new Error('Error inserting bonus data');
    //     }
    // }

    static async insertBonusData(bonusHistoryData, connection) {
        try {
            const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");

            let query, values;

            if (bonusHistoryData.fromElse) {
                query = `
              INSERT INTO tbl_bonus_history 
              (user_id, bet_id, match_id, coin_match_id, bonusID, debit_bonus, total_bonus, bonus_type, bonus_status, created_date)
              VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
            `;
                values = [
                    bonusHistoryData.user_id,
                    bonusHistoryData.bet_id,
                    bonusHistoryData.match_id,
                    bonusHistoryData.match_id,
                    bonusHistoryData.debit_bonus,
                    bonusHistoryData.total_bonus,
                    bonusHistoryData.bonus_type,
                    bonusHistoryData.bonus_status,
                    istTime
                ];
            } else {
                query = `
              INSERT INTO tbl_bonus_history 
              (user_id, bet_id, match_id, bonusID, debit_bonus, total_bonus, bonus_type, bonus_status, created_date)
              VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)
            `;
                values = [
                    bonusHistoryData.user_id,
                    bonusHistoryData.bet_id,
                    bonusHistoryData.match_id,
                    bonusHistoryData.debit_bonus,
                    bonusHistoryData.total_bonus,
                    bonusHistoryData.bonus_type,
                    bonusHistoryData.bonus_status,
                    istTime
                ];
            }

            const [result] = await exec(connection).query(query, values);
            return { bonusId: result.insertId };

        } catch (error) {
            console.error('Error inserting bonus data:', error);
            throw new Error('Error inserting bonus data');
        }
    }

    // Create a transaction record in the tbl_transaction_history
    static async createTransaction(walletHistory) {
        try {
            // Get the current time in IST
            const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");

            const query = `INSERT INTO tbl_transaction_history (d_w_id, bet_id, match_id, withdrawal_id, win_id, user_id, coin_match_id, debit_amount, total_amount, type, t_status, transaction_date, current_bonus_league_id) VALUES (0, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?)`;
            const [result] = await db.promise().query(query, [
                walletHistory.bet_id,
                walletHistory.match_id,
                walletHistory.user_id,
                walletHistory.match_id,
                walletHistory.debit_amount,
                walletHistory.total_amount,
                walletHistory.type,
                walletHistory.t_status,
                istTime,
                walletHistory.bonus_league_id
            ]);
            return { transId: result.insertId };
        } catch (error) {
            throw new Error('Error creating transaction: ' + error.message);
        }
    }

    static async getEligibleMatch_old() {
        try {
            const istTime = moment().tz("Asia/Kolkata");
            const currentDate = istTime.format("YYYY-MM-DD");
            const currentTime = istTime.format("HH:mm:ss");

            const query = `
              SELECT * FROM tbl_upcoming_match_coinflip
              WHERE status = 1
              AND match_date = ?
              AND match_time <= ?
              ORDER BY id DESC
              LIMIT 1
            `;
            
            // Full query string for debugging
            // const debugQuery = query
            //     .replace('?', `'${currentDate}'`)
            //     .replace('?', `'${currentTime}'`);
    
            // console.log("FULL SQL QUERY:");
            // console.log(debugQuery);

            const [rows] = await db.promise().query(query, [currentDate, currentTime]);
            
              // ✅ SAME SIMPLE LOG STYLE AS BEFORE
                // fs.appendFileSync(
                //     'model_logs.log',
                //     `${currentDate} ${currentTime}\n${JSON.stringify(rows, null, 2)}\n-------------------------\n`
                // );
            return rows.length ? rows[0] : null;

        } catch (error) {
            console.error("Error in getEligibleMatch:", error.message);
            throw error;
        }
    }
    
    static async getEligibleMatch_new() {
        try {
            const istTime = moment().tz("Asia/Kolkata");
            const currentDate = istTime.format("YYYY-MM-DD");
            const minus6 = istTime.clone().subtract(6, 'seconds').format("HH:mm:ss");
            const plus6  = istTime.clone().add(6, 'seconds').format("HH:mm:ss");
            
            const query = `
                SELECT * FROM tbl_upcoming_match_coinflip
                WHERE status = 1
                AND match_date = ?
                AND match_time BETWEEN ? AND ?
                ORDER BY id DESC
                LIMIT 1
            `;
            
            // console.log(`
            //     SELECT * FROM tbl_upcoming_match_coinflip
            //     WHERE status = 1
            //     AND match_date = '${currentDate}'
            //     AND match_time BETWEEN '${minus6}' AND '${plus6}'
            //     ORDER BY id DESC
            //     LIMIT 1
            // `);
            
            const [rows] = await db.promise().query(query, [
              currentDate,
              minus6,
              plus6
            ]);
    
            return rows.length ? rows[0] : null;
    
        } catch (error) {
            console.error("Error in getEligibleMatch:", error.message);
            throw error;
        }
    }
    
    static async getEligibleMatch() {
        try {
            const query = `
                SELECT * FROM tbl_upcoming_match_coinflip
                WHERE status = 1
                ORDER BY id DESC
                LIMIT 1
            `;

            const [rows] = await logQuery(
                'getEligibleMatch',
                query,
                [],
                () => db.promise().query(query)
            );

            return rows.length ? rows[0] : null;

        } catch (error) {
            console.error("Error in getEligibleMatch:", error.message);
            throw error;
        }
    }

    // Every still-open match from the last two calendar days, oldest first. The caller
    // decides from ONE clock reading which of them are due, so nothing is picked by two
    // different readings. Matches older than that are left alone on purpose: they are
    // old leftovers that someone has to look at by hand, not something to refund blindly.
    static async getOpenMatchesSince(sinceDate) {
        const query = `
            SELECT * FROM tbl_upcoming_match_coinflip
            WHERE status = 1 AND match_date >= ?
            ORDER BY id ASC
        `;
        const [rows] = await logQuery(
            'getOpenMatchesSince',
            query,
            [sinceDate],
            () => db.promise().query(query, [sinceDate])
        );
        return rows;
    }

    static async getMatchById(matchId, connection) {
        const [rows] = await exec(connection).query(
            `SELECT * FROM tbl_upcoming_match_coinflip WHERE id = ? LIMIT 1`,
            [matchId]
        );
        return rows[0] || null;
    }

    // The money tables cannot roll back, so when paying stops partway the match is put
    // back to open WITH its result kept: the next run pays only the winners not paid yet
    // (every payout row is guarded against repeats) and never draws a second result.
    static async reopenMatchForRetry(matchId, connection) {
        await exec(connection).query(
            `UPDATE tbl_upcoming_match_coinflip SET status = 1 WHERE id = ? AND status = 2`,
            [matchId]
        );
    }

    // Bets on a match that still have to be given back: active, and with no credit of
    // any kind (win or refund) already written for that bet, so a repeat run can never
    // pay one bet twice. The wallet and bonus parts come from the bet's own report row.
    static async getBetsToRefund(matchId, connection) {
        const query = `
            SELECT b.bet_id, b.user_id, b.amount,
                   r.bet_from_wallet, r.bet_from_bonus
            FROM tbl_coin_bet b
            LEFT JOIN tbl_coin_report r ON r.bet_id = b.bet_id
            WHERE b.match_id = ? AND b.status = 1
              AND NOT EXISTS (
                  SELECT 1 FROM tbl_transaction_history t
                  WHERE t.bet_id = b.bet_id AND t.coin_match_id = b.match_id AND t.type = 'Credit'
              )
            ORDER BY b.bet_id ASC
        `;
        const [rows] = await logQuery(
            'getBetsToRefund',
            query,
            [matchId],
            () => exec(connection).query(query, [matchId])
        );
        return rows;
    }

    static async insertRefundTransaction({ betId, matchId, userId, amount, totalAmount }, connection) {
        const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");
        await exec(connection).query(
            `INSERT INTO tbl_transaction_history
             (bet_id, match_id, coin_match_id, user_id, credit_amount, total_amount, type, t_status, transaction_date)
             VALUES (?, ?, ?, ?, ?, ?, 'Credit', 'Refund', ?)`,
            [betId, matchId, matchId, userId, amount, totalAmount, istTime]
        );
    }

    static async insertRefundBonus({ betId, matchId, userId, amount, totalBonus }, connection) {
        const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");
        await exec(connection).query(
            // match_id only: some databases have no coin_match_id column on this table
            // (the admin panel's own match-cancel refund writes it the same way).
            `INSERT INTO tbl_bonus_history
             (user_id, bet_id, match_id, bonusID, credit_bonus, total_bonus, bonus_type, bonus_status, created_date)
             VALUES (?, ?, ?, 0, ?, ?, 'Credit', 'Refund', ?)`,
            [userId, betId, matchId, amount, totalBonus, istTime]
        );
    }

    static async closeRefundedBet(betId, connection) {
        await exec(connection).query(
            `UPDATE tbl_coin_bet SET status = 0 WHERE bet_id = ? AND status = 1`,
            [betId]
        );
    }

    // status 0 (not 2): the match has no result, so it must not appear among the settled
    // matches, and the admin's cancel button only shows for open (status 1) matches.
    static async closeRefundedMatch(matchId, connection) {
        const [res] = await exec(connection).query(
            `UPDATE tbl_upcoming_match_coinflip SET status = 0 WHERE id = ? AND status = 1`,
            [matchId]
        );
        return res.affectedRows > 0;
    }

    static async updateMatchResult(matchId, result, connection) {
        const query = `
            UPDATE tbl_upcoming_match_coinflip
            SET status = 2, final_result = ?
            WHERE id = ?
        `;
        const params = [result, matchId];

        const [res] = await logQuery(
            'updateMatchResult',
            query,
            params,
            () => exec(connection).query(query, params)
        );

        return res.affectedRows > 0;
    }

    static async getWinningUsers(matchId, result, connection) {
        const query = `
            SELECT user_id, amount, bet_id, prediction
            FROM tbl_coin_bet
            WHERE match_id = ? AND status = 1 AND prediction = ?
            GROUP BY user_id
        `;
        const params = [matchId, result];

        const [rows] = await logQuery(
            'getWinningUsers',
            query,
            params,
            () => exec(connection).query(query, params)
        );

        return rows;
    }

    static async insertCoinWinner(data, connection) {
        const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");
        const runner = exec(connection);

        const checkQuery = `
            SELECT COUNT(*) AS count
            FROM tbl_coin_winner
            WHERE match_id = ? AND userBy = ?
        `;
        const checkParams = [data.match_id, data.userBy];

        const [existingWinner] = await logQuery(
            'insertCoinWinner-CHECK',
            checkQuery,
            checkParams,
            () => runner.query(checkQuery, checkParams)
        );

        if (existingWinner[0].count > 0) return false;

        const insertQuery = `
            INSERT INTO tbl_coin_winner (win_ratio, match_id, team_id, userBy, win_date)
            VALUES (?, ?, 0, ?, ?)
        `;
        const insertParams = [
            data.win_ratio,
            data.match_id,
            data.userBy,
            istTime
        ];

        const [res] = await logQuery(
            'insertCoinWinner-INSERT',
            insertQuery,
            insertParams,
            () => runner.query(insertQuery, insertParams)
        );

        return res.insertId;
    }

    static async insertTransaction(data, connection) {
        const istTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");
        const runner = exec(connection);

        const checkQuery = `
            SELECT COUNT(*) AS count
            FROM tbl_transaction_history
            WHERE user_id = ? AND coin_match_id = ? AND t_status = 'Win'
        `;
        const checkParams = [data.user_id, data.coin_match_id];

        const [existingWin] = await logQuery(
            'insertTransaction-CHECK',
            checkQuery,
            checkParams,
            () => runner.query(checkQuery, checkParams)
        );

        if (existingWin[0].count > 0) return;

        const insertQuery = `
            INSERT INTO tbl_transaction_history
            (bet_id, match_id, coin_match_id, win_id, user_id, credit_amount, total_amount, type, t_status, transaction_date)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;

        const insertParams = [
            data.bet_id,
            data.match_id,
            data.coin_match_id,
            data.win_id,
            data.user_id,
            data.credit_amount,
            data.total_amount,
            data.type,
            data.t_status,
            istTime
        ];

        await logQuery(
            'insertTransaction-INSERT',
            insertQuery,
            insertParams,
            () => runner.query(insertQuery, insertParams)
        );
    }

    static async updateCoinReport(betId, winAmount, connection) {
        const query = `
            UPDATE tbl_coin_report
            SET win_amount = ?
            WHERE bet_id = ?
        `;
        const params = [winAmount, betId];

        await logQuery(
            'updateCoinReport',
            query,
            params,
            () => exec(connection).query(query, params)
        );
    }

    // Fetch repeatable matches
    static async getRepeatableMatches() {
        const query = `
            SELECT * FROM tbl_upcoming_match_coinflip
            WHERE \`repeat\` > 0 AND copyof = 0
            ORDER BY id DESC
            LIMIT 1
        `;
    
        const [rows] = await logQuery(
            'getRepeatableMatches',
            query,
            [],
            () => db.promise().query(query)
        );
    
        return rows;
    }

    // Fetch the last copy of a match by ID
    static async getLastCopyOfMatch(copyofId) {
        const query = `
            SELECT * FROM tbl_upcoming_match_coinflip 
            WHERE copyof = ? 
            ORDER BY id DESC 
            LIMIT 1
        `;
        const params = [copyofId];
    
        const [rows] = await logQuery(
            'getLastCopyOfMatch',
            query,
            params,
            () => db.promise().query(query, params)
        );
    
        return rows[0] || null;
    }

    // Create a new game from the repeatable match data
    static async createNewGame(newGameData) {
        const istTime = moment().tz("Asia/Kolkata");
        const futureTime = istTime.clone().add(30, 'seconds');
    
        const matchDate = futureTime.format("YYYY-MM-DD");
        const matchTime = futureTime.format("HH:mm:ss");
    
        const checkQuery = `
            SELECT COUNT(*) as count
            FROM tbl_upcoming_match_coinflip
            WHERE match_date = ? AND match_time = ?
        `;
        const checkParams = [matchDate, matchTime];
    
        const [existingMatch] = await logQuery(
            'createNewGame-CHECK',
            checkQuery,
            checkParams,
            () => db.promise().query(checkQuery, checkParams)
        );
    
        if (existingMatch[0].count > 0) return;
    
        const insertQuery = `
            INSERT INTO tbl_upcoming_match_coinflip 
            (match_name, match_date, match_time, isHomePage, match_title, match_sub_title, 
            match_address, win_ratio, status, isLive, cancel, result, final_result, \`repeat\`, 
            userBy, modified, archive, copyof, created)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
    
        const insertParams = [
            newGameData.match_name,
            matchDate,
            matchTime,
            newGameData.isHomePage,
            newGameData.match_title,
            newGameData.match_sub_title,
            newGameData.match_address,
            newGameData.win_ratio,
            newGameData.status,
            newGameData.isLive,
            newGameData.cancel,
            newGameData.result,
            newGameData.final_result,
            newGameData.repeat,
            newGameData.userBy,
            newGameData.modified,
            newGameData.archive,
            newGameData.copyof,
            istTime.format("YYYY-MM-DD HH:mm:ss")
        ];
    
        await logQuery(
            'createNewGame-INSERT',
            insertQuery,
            insertParams,
            () => db.promise().query(insertQuery, insertParams)
        );
    }
    
    static async getHighestBidder(matchId, connection) {
        const query = `
            SELECT
                b.user_id,
                b.prediction,
                SUM(b.amount) AS total_amount,
                su.mode,
                su.forced_loss_count,
                su.is_active
            FROM tbl_coin_bet b
            LEFT JOIN tbl_coin_selected_users su
                ON su.user_id = b.user_id
                AND su.is_active = 1
            WHERE b.match_id = ?
              AND b.status = 1
            GROUP BY b.user_id, b.prediction, su.mode, su.forced_loss_count, su.is_active
            HAVING total_amount = (
                SELECT MAX(total)
                FROM (
                    SELECT SUM(amount) AS total
                    FROM tbl_coin_bet
                    WHERE match_id = ?
                      AND status = 1
                    GROUP BY user_id
                ) x
            )
            ORDER BY
                -- Prefer selected users
                CASE WHEN su.user_id IS NOT NULL THEN 0 ELSE 1 END,
                -- Among selected users, lowest forced_loss_count first
                su.forced_loss_count ASC,
                -- If tie → random
                RAND()
            LIMIT 1
        `;

        const [rows] = await logQuery(
                'getHighestBidder',
                query,
                [matchId, matchId],
                () => exec(connection).query(query, [matchId, matchId])
            );
        return rows.length ? rows[0] : null;
    }

    static async getSelectedUser(userId) {
        const query = `SELECT * FROM tbl_coin_selected_users WHERE user_id = ? AND is_active = 1`;

        const [rows] = await logQuery(
            'getSelectedUser',
            query,
            [userId],
            () => db.promise().query(query, [userId])
        );

        return rows.length ? rows[0] : null;
    }

    /*
    | incrementForcedLoss(userId, connection)
    |
    | Returns the row's forced_loss_count AFTER the increment (via
    | UPDATE ... then a follow-up SELECT in the same connection/
    | transaction) so callers can make the stop-condition decision off an
    | authoritative post-increment value instead of computing
    | "count-we-read-earlier + 1" -- the previous version of this settle
    | path did the latter, which is correct only when nothing else could
    | have incremented the same row between the read and the write. Now
    | that this runs inside a transaction with the match row locked, only
    | one settlement can be touching a given user's forced_loss_count at
    | a time, so reading it back is both safe and the more defensive
    | choice if that assumption ever changes.
    */
    static async incrementForcedLoss(userId, connection) {
        const runner = exec(connection);
        const updateQuery = `
            UPDATE tbl_coin_selected_users
            SET forced_loss_count = forced_loss_count + 1
            WHERE user_id = ? AND is_active = 1
       `;

        await logQuery(
            'incrementForcedLoss',
            updateQuery,
            [userId],
            () => runner.query(updateQuery, [userId])
        );

        const readQuery = `
            SELECT forced_loss_count FROM tbl_coin_selected_users
            WHERE user_id = ? AND is_active = 1
        `;
        const [rows] = await logQuery(
            'incrementForcedLoss-READBACK',
            readQuery,
            [userId],
            () => runner.query(readQuery, [userId])
        );
        return rows.length ? rows[0].forced_loss_count : null;
    }

    static async getActiveLoseUntilUserIds(connection) {
        const [rows] = await exec(connection).query(
            `SELECT user_id FROM tbl_coin_selected_users WHERE is_active = 1 AND mode = 'lose_until_zero'`
        );
        return rows.map((r) => r.user_id);
    }

    static async softRemoveSelectedUser(userId, connection) {
        const query = `
            UPDATE tbl_coin_selected_users
            SET is_active = 0, removed_at = NOW()
            WHERE user_id = ?
        `;

        await logQuery(
            'softRemoveSelectedUser',
            query,
            [userId],
            () => exec(connection).query(query, [userId])
        );
    }

    static async getCoinFlipHistory(start = 0, perPage = 5, user_id) {
        try {
            const query = `
                SELECT 
                    m.match_title, m.match_date, m.match_time,
                    CASE 
                        WHEN m.final_result = b.prediction THEN 'Win'
                        ELSE 'Loss'
                    END AS bet_status,
                    m.final_result,
                    b.amount,
                    b.prediction,
                    b.bet_date
                FROM tbl_coin_bet b
                JOIN tbl_upcoming_match_coinflip m ON b.match_id = m.id
                WHERE b.user_id = ?
                AND b.bet_date >= DATE_SUB(NOW(), INTERVAL 3 DAY)
                ORDER BY m.id DESC
                LIMIT ?, ?
            `;

            const [results] = await db.promise().query(query, [user_id, start, perPage]);
            return results;
        } catch (error) {
            console.error('Error fetching coin flip history from database:', error.message);
            throw new Error('Database query failed');
        }
    }

    static async getCoinFlipHistoryCount(user_id) {
        try {
            const query = `SELECT COUNT(*) as total FROM tbl_coin_bet b JOIN tbl_upcoming_match_coinflip m ON b.match_id = m.id WHERE b.user_id = ? AND b.bet_date >= DATE_SUB(NOW(), INTERVAL 3 DAY)`;
            const [[result]] = await db.promise().query(query, [user_id]);
            return result.total;
        } catch (error) {
            console.error('Error fetching coin flip history count:', error.message);
            throw new Error('Database query failed');
        }
    }
}

module.exports = CoinFlipModel;
