/**
 * ZappyOne Assistant (the AI help chat): /api/ai-support
 * For signed-in customers, pros, partner shops and event partners. Admins read
 * the conversations behind a ticket at /api/<admin>/support/ai/tickets/:ticketId/conversations
 * (support area, behind the admin guard in routes/index.js).
 */
const express = require('express');
const Joi = require('joi');
const ctrl = require('./ai-support.controller');
const { authenticate, requireRole } = require('../../middlewares/auth');
const { validate } = require('../../middlewares/validate');
const { makeLimiter } = require('../../middlewares/rateLimit');
const { CATEGORIES } = require('./prompt');

// Messages that reach the model are limited per minute and per day inside the service
// (ai-support/limiter.js), which FAILS CLOSED when Redis is unavailable. Raising a ticket
// never calls a model, so it keeps the shared limiter, which lets requests through
// when Redis is down: handover must keep working exactly when the assistant cannot.
const escalateLimiter = makeLimiter({ windowMs: 60_000, max: 12, prefix: 'aisupesc' });

const router = express.Router();
router.use(authenticate, requireRole('user', 'worker', 'shop', 'event_partner'));

router.get('/status', ctrl.status);
router.get('/conversations', ctrl.list);
router.post('/conversations', ctrl.create);
router.get('/conversations/:id', ctrl.get);
router.post(
  '/conversations/:id/messages',
  validate(Joi.object({
    text: Joi.string().trim().min(1).max(1000).required(),
    clientMessageId: Joi.string().max(64).pattern(/^[A-Za-z0-9_-]+$/).optional(),
  })),
  ctrl.send,
);
router.post(
  '/conversations/:id/escalate',
  escalateLimiter,
  validate(Joi.object({
    category: Joi.string().valid(...CATEGORIES).optional(),
    note: Joi.string().trim().max(1000).allow('').optional(),
  })),
  ctrl.escalate,
);

const adminRouter = express.Router();
// Only through a ticket: /api/<admin>/support/ai/tickets/:ticketId/conversations
adminRouter.get('/tickets/:ticketId/conversations', ctrl.adminForTicket);
// Take over / hand back the chat behind a ticket (support:write: super_admin, ops, support, city_manager).
adminRouter.post('/tickets/:ticketId/takeover', ctrl.adminTakeover);
adminRouter.post('/tickets/:ticketId/release', ctrl.adminRelease);
// AI usage and cost, and the platform-wide daily budget (support:read). Counts only: no message text.
adminRouter.get('/usage', ctrl.adminUsage);

module.exports = router;
module.exports.adminRouter = adminRouter;
