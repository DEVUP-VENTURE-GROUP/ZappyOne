// ZappyOne Assistant endpoints: who is asking always comes from the token (req.auth), never the body.
const svc = require('./ai-support.service');

const ctxOf = (req) => ({ role: req.auth.role, sub: String(req.auth.sub) });
const wrap = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (err) { next(err); } };

module.exports = {
  status: wrap(async (req, res) => res.json(svc.status(ctxOf(req)))),
  list: wrap(async (req, res) => res.json({ conversations: await svc.list(ctxOf(req)) })),
  create: wrap(async (req, res) => res.status(201).json({ conversation: await svc.create(ctxOf(req)) })),
  // ?before=<cursor> for the page before it, ?limit=1..200 (default 100). No cursor: the latest page.
  get: wrap(async (req, res) => res.json(await svc.get(ctxOf(req), req.params.id, { before: req.query.before, limit: req.query.limit }))),
  send: wrap(async (req, res) => res.json(await svc.send(ctxOf(req), req.params.id, req.body))),
  escalate: wrap(async (req, res) => res.status(201).json(await svc.escalate(ctxOf(req), req.params.id, req.body))),
  // Each read is in the admin audit log: who read which ticket's assistant conversation.
  // No entry, no transcript: the shared audit.service swallows write failures (right for most
  // admin actions), so this writes the entry itself and refuses the read when it cannot.
  adminForTicket: wrap(async (req, res) => {
    const out = await svc.adminForTicket(req.params.ticketId);
    req.audited = true;
    try {
      await require('../admin/audit-log.model').create({
        actor: { kind: req.auth?.role || 'system', id: req.auth?.sub, email: req.auth?.email },
        action: 'admin.ai_conversation_read',
        target: { kind: 'ticket', id: req.params.ticketId },
        before: null,
        after: { conversations: out.conversations.length },
        ip: req.ip, userAgent: req.get('user-agent'), portal: req.get('x-client-type') || null,
      });
    } catch (e) {
      require('../../core/logger').error({ err: e.message }, '[ai-support] transcript read refused: audit write failed');
      return res.status(503).json({ error: 'This conversation cannot be shown right now. Try again in a moment.', code: 'AUDIT_UNAVAILABLE' });
    }
    return res.json(out);
  }),
  // A team member takes over the chat behind a ticket, or hands it back to the assistant (audited like any admin action).
  adminTakeover: wrap(async (req, res) => {
    const out = await svc.adminSetHandover(req.params.ticketId, req.auth.sub, true);
    await require('../admin/audit.service').fromRequest(req, 'admin.ai_conversation_takeover', { kind: 'ticket', id: req.params.ticketId }, null, { changed: out.changed });
    res.json(out);
  }),
  // Token use and estimated cost per day and month, and today's platform budget (support area, read).
  adminUsage: wrap(async (req, res) => {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 31, 1), 400);
    res.json(await require('./usage').summary({ days }));
  }),
  adminRelease: wrap(async (req, res) => {
    const out = await svc.adminSetHandover(req.params.ticketId, req.auth.sub, false);
    await require('../admin/audit.service').fromRequest(req, 'admin.ai_conversation_release', { kind: 'ticket', id: req.params.ticketId }, null, { changed: out.changed });
    res.json(out);
  }),
};
