const NewUserGateService = require('../services/newUserGateService');
const { logger } = require('../logger');

// Express middleware: stops a new user from creating a Match ID request or a Transfer request.
//
// Mount it on exactly the routes that CREATE those requests (routes/matchIdRouter.js), after the auth middleware. Do
// not mount it on a whole router: cancelling, history, the site list, support chat and, above all, deposits must stay
// open to a locked user.
//
// The answer is HTTP 400 with a `code` (NEW_USER_WAIT or NEW_USER_REVIEW) and a `message` the website shows as it is.
// 401, 403, 423 and 440 are not used: the website logs the user out on some of them.
module.exports = async function newUserGate(req, res, next) {
    try {
        const access = await NewUserGateService.getAccess(req.user_id);
        if (access.state === NewUserGateService.STATE.ALLOWED) return next();

        return res.status(400).json({ status: false, ...NewUserGateService.toPublic(access) });
    } catch (error) {
        logger.error(`New-user gate failed for user ${req.user_id}: ${error.message}`);
        return res.status(500).json({ status: false, message: 'Something went wrong. Please try again in a moment.' });
    }
};
