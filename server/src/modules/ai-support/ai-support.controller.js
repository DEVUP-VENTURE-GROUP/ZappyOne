// ZappyOne Assistant endpoints: who is asking always comes from the token (req.auth), never the body.
const svc = require('./ai-support.service');

const ctxOf = (req) => ({ role: req.auth.role, sub: String(req.auth.sub) });
const wrap = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (err) { next(err); } };

module.exports = {
  status: wrap(async (req, res) => res.json(svc.status(ctxOf(req)))),
  list: wrap(async (req, res) => res.json({ conversations: await svc.list(ctxOf(req)) })),
  create: wrap(async (req, res) => res.status(201).json({ conversation: await svc.create(ctxOf(req)) })),
  get: wrap(async (req, res) => res.json(await svc.get(ctxOf(req), req.params.id))),
  send: wrap(async (req, res) => res.json(await svc.send(ctxOf(req), req.params.id, req.body))),
  escalate: wrap(async (req, res) => res.status(201).json(await svc.escalate(ctxOf(req), req.params.id, req.body))),
  // Each read is in the admin audit log: who read which ticket's assistant conversation.
  adminForTicket: wrap(async (req, res) => {
    const out = await svc.adminForTicket(req.params.ticketId);
    await require('../admin/audit.service').fromRequest(req, 'admin.ai_conversation_read', { kind: 'ticket', id: req.params.ticketId }, null, { conversations: out.conversations.length });
    res.json(out);
  }),
};
