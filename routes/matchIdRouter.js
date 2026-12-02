const express = require('express');
const router = express.Router();

const matchIdController = require('../controllers/MatchIdController');
const authenticateToken = require('../helpers/authToken');
const newUserGate = require('../helpers/newUserGate');

router.use(express.json());

// Apply authenticateToken middleware
router.use(authenticateToken);

// New-user gate: Match ID and Transfer are closed for the first 24 hours and until an admin has approved or added a
// deposit (services/newUserGateService.js). Put newUserGate on every route that CREATES a Match ID or Transfer
// request, and only on those: cancelling, history, the site list and support chat stay open to a locked user.
// tests/newUserGate.test.js fails if another route starts creating these requests without the gate.
router.get('/access', matchIdController.matchIdAccess);

// Demo Page
router.get('/demo-sites', matchIdController.demoSitesListing);
router.post('/get-id', newUserGate, matchIdController.createMatchIdRequest);

// My ID Page
router.get('/my-ids', matchIdController.myMatchIds);
router.post('/transfer-req', newUserGate, matchIdController.createTransferReq);

// Support Chat Page
router.get('/support-chats', matchIdController.supportChatsListing);
router.post('/send-chat', matchIdController.sendSupportMessage);

// TRANSFER HISTORY
router.get('/transfer-history', matchIdController.transferHistory);

// Cancel Match ID & Transfer Request
router.post('/cancel-req', matchIdController.cancelTransferRequest);

// Match ID Password Change Request
// - create: user opens a pending request for one of their own Match IDs
// - ack:    user browser confirms it displayed the updated password so the
//           blinking "NEW" badge doesn't reappear on subsequent visits
router.post('/change-password-req', matchIdController.createPasswordChangeReq);
router.post('/mark-password-seen', matchIdController.markPasswordSeen);

module.exports = router;