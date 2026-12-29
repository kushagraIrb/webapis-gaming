const { logger } = require('../logger');
const bankAssignmentService = require('../services/bankAssignmentService');
const db = require('../config/database');
const impsAssignmentService = require('../services/impsAssignmentService');
const { METHODS, IMPS_BONUS_PERCENT, IMPS_MIN_AMOUNT } = require('../helpers/depositMethod');
const bankAssignmentModel = require('../models/bankAssignmentModel');

// Deposit page, Step 1 and Step 2: which bank account the user is shown, switching it, picking an earlier one.
// Errors with a statusCode/code come from the service on purpose (the page reacts to `code`); anything else is a 500.
function sendError(res, error, what) {
    if (error.statusCode) {
        return res.status(error.statusCode).send({ status: false, code: error.code, message: error.message });
    }
    logger.error(`Bank assignment ${what} failed: ${error.message}`, { stack: error.stack });
    return res.status(500).send({ status: false, message: 'Something went wrong, please try again.' });
}

// Switching and picking an earlier account work by the rules of the assignment's own payment method
async function serviceFor(assignmentId, userId) {
    const method = await bankAssignmentModel.getAssignmentMethod(db.promise(), assignmentId, userId);
    return method === METHODS.IMPS ? impsAssignmentService : bankAssignmentService;
}

class BankAssignmentController {
    // GET /deposit/payment-methods   (which choices the deposit page shows)
    async methods(req, res) {
        try {
            const imps = await impsAssignmentService.offered(req.user_id);
            const bonus_percent = imps ? IMPS_BONUS_PERCENT : 0;
            const min_amount = imps ? IMPS_MIN_AMOUNT : 0;
            return res.status(200).send({ status: true, data: { imps, bonus_percent, min_amount } });
        } catch (error) {
            return sendError(res, error, 'methods');
        }
    }

    // POST /deposit/bank-account/assign   { amount, method? }   (method: 'upi', the default, or 'imps')
    async assign(req, res) {
        try {
            const method = (req.body && req.body.method) || METHODS.UPI;
            if (!Object.values(METHODS).includes(method)) {
                return res.status(400).send({ status: false, code: 'INVALID_METHOD', message: 'Unknown payment method' });
            }
            if (method === METHODS.IMPS) {
                const data = await impsAssignmentService.assign(req.user_id, req.body.amount);
                return res.status(200).send({ status: true, message: 'Bank account fetched successfully', data });
            }
            const result = await bankAssignmentService.assign(req.user_id, req.body && req.body.amount);
            if (!result.configured) {
                // not set up yet: same answer the old call gives, no assignment
                const bank = await bankAssignmentService.legacyAccount(req.body.amount);
                return res.status(200).send({
                    status: true,
                    message: 'Bank account fetched successfully',
                    data: { assignment_id: null, bank, previous: [], is_universal: false, can_switch: false },
                });
            }
            const { configured, ...data } = result;
            return res.status(200).send({ status: true, message: 'Bank account fetched successfully', data });
        } catch (error) {
            return sendError(res, error, 'assign');
        }
    }

    // POST /deposit/bank-account/shown   { assignment_id }   (the Step 2 page loaded with the account)
    async shown(req, res) {
        try {
            const data = await bankAssignmentService.shown(req.user_id, Number(req.body && req.body.assignment_id));
            return res.status(200).send({ status: true, data });
        } catch (error) {
            return sendError(res, error, 'shown');
        }
    }

    // POST /deposit/bank-account/select   { assignment_id, bank_id }   (one of the earlier accounts in the dropdown)
    async select(req, res) {
        try {
            const { assignment_id, bank_id } = req.body || {};
            const service = await serviceFor(Number(assignment_id), req.user_id);
            const data = await service.select(req.user_id, Number(assignment_id), bank_id);
            return res.status(200).send({ status: true, message: 'Bank account changed', data });
        } catch (error) {
            return sendError(res, error, 'select');
        }
    }

    // POST /deposit/bank-account/switch   { assignment_id, reason? }   (the "switch account" button)
    async switchAccount(req, res) {
        try {
            const { assignment_id, reason } = req.body || {};
            const service = await serviceFor(Number(assignment_id), req.user_id);
            const data = await service.switchAccount(req.user_id, Number(assignment_id), reason);
            return res.status(200).send({ status: true, message: 'Showing a different account', data });
        } catch (error) {
            return sendError(res, error, 'switch');
        }
    }
}

module.exports = new BankAssignmentController();
