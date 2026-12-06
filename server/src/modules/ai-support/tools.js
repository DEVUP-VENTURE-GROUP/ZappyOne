/**
 * The only things the assistant can look up, each read-only and each scoped
 * to the signed-in account.
 *
 * Rules every tool follows:
 *  - Who is asking comes from `ctx` (built from the verified token), never
 *    from the model's arguments. No tool accepts an account id.
 *  - A booking reference the person types is a search term inside THEIR OWN
 *    records, not proof of anything: someone else's reference finds nothing.
 *  - Each role sees only the engines where it has an ownership field; an
 *    engine without one for that role is skipped (closed by default).
 *  - Results carry the minimum: status, dates, amounts. No addresses, phone
 *    numbers, names of other people, payout destinations or KYC documents.
 *  - No tool changes anything.
 */
const Joi = require('joi');
const mongoose = require('mongoose');
const { NORMALISERS } = require('../admin-portal/bookings.source');
const { redactDeep } = require('./redact');

const MODELS = {
  order: () => require('../order/order.model'),
  repair: () => require('../repair/models/booking.model').RepairBooking,
  helping: () => require('../helping/models/task.model').HelpingTask,
  pet: () => require('../pet/models/booking.model').PetBooking,
  event: () => require('../events/event-booking.model'),
};

/** Which engines each role may read, and the field that proves the record is theirs. */
const OWNERSHIP = {
  user: { order: 'userId', repair: 'userId', helping: 'userId', pet: 'userId', event: 'userId' },
  worker: { order: 'workerId', repair: 'workerId', helping: 'workerId', pet: 'workerId' },
  shop: { repair: 'shopId', pet: 'shopId' },
  event_partner: { event: 'partnerId' },
};

const rupees = (paise) => (Number.isFinite(paise) ? Math.round(paise) / 100 : null);
const human = (s) => (s ? String(s).replace(/_/g, ' ').toLowerCase() : null);
const day = (d) => (d ? new Date(d).toISOString() : null);

function bookingView(row, role) {
  const provider = role !== 'user';
  return {
    reference: row.reference,
    service: row.serviceName,
    status: human(row.status),
    stage: row.statusBucket,
    bookedAt: day(row.createdAt),
    scheduledFor: day(row.scheduledAt),
    completedAt: day(row.completedAt),
    // A customer sees what they pay; a provider sees what they earn.
    ...(provider
      ? { yourEarningRupees: rupees(row.providerEarningPaise) }
      : { totalRupees: rupees(row.totalPaise), paymentMethod: row.paymentMethod || null, paymentStatus: human(row.paymentStatus) }),
  };
}

async function ownedBookings(ctx, { reference = null, bucket = null, limit = 5 } = {}) {
  const scope = OWNERSHIP[ctx.role];
  if (!scope || !mongoose.isValidObjectId(ctx.sub)) return [];
  const me = new mongoose.Types.ObjectId(ctx.sub);
  const { bucketFor } = require('../admin-portal/bookings.source');
  const ref = reference ? String(reference).trim().toUpperCase() : null;

  const rows = await Promise.all(Object.entries(scope).map(async ([source, field]) => {
    const filter = { [field]: me };
    const docs = await MODELS[source]().find(filter).sort({ createdAt: -1 }).limit(ref ? 200 : 20).lean();
    return docs.map(NORMALISERS[source]);
  }));
  let all = rows.flat();
  if (ref) all = all.filter((r) => String(r.reference || '').toUpperCase() === ref);
  if (bucket) all = all.filter((r) => bucketFor(r.status) === bucket);
  all.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return all.slice(0, limit);
}

const ALL = ['user', 'worker', 'shop', 'event_partner'];
const PROS = ['worker', 'shop', 'event_partner'];
const TOPIC = { payment: 'payment', account: 'account', order: 'booking', kyc: 'verification', app_bug: 'app problem', feature_request: 'feature idea', complaint: 'complaint', other: 'other' };

const TOOLS = {
  list_my_bookings: {
    roles: ALL,
    description: 'The signed-in person\'s most recent bookings (customer) or jobs (pro), up to 5, newest first. Optional "stage": active | completed | cancelled | disputed.',
    args: Joi.object({ stage: Joi.string().valid('active', 'completed', 'cancelled', 'disputed') }),
    async run(ctx, { stage }) {
      const rows = await ownedBookings(ctx, { bucket: stage || null });
      return { bookings: rows.map((r) => bookingView(r, ctx.role)) };
    },
  },
  get_booking: {
    roles: ALL,
    description: 'One of the signed-in person\'s own bookings or jobs by the reference shown in the app (for example RPR-7K2M9Q or ORD-1A2B3C). Returns found:false if it is not theirs.',
    args: Joi.object({ reference: Joi.string().trim().min(4).max(40).pattern(/^[A-Za-z0-9-]+$/).required() }),
    async run(ctx, { reference }) {
      const [row] = await ownedBookings(ctx, { reference, limit: 1 });
      return row ? { found: true, booking: bookingView(row, ctx.role) } : { found: false };
    },
  },
  list_my_tickets: {
    roles: ALL,
    description: 'The signed-in person\'s support tickets with the ZappyOne team, up to 5, most recently updated first.',
    args: Joi.object({}),
    async run(ctx) {
      const SupportTicket = require('../engagement/support-ticket.model');
      const rows = await SupportTicket.find({ 'raisedBy.kind': ctx.role, 'raisedBy.id': ctx.sub })
        .sort({ updatedAt: -1 }).limit(5).select('subject category status updatedAt createdAt').lean();
      return {
        tickets: rows.map((t) => ({
          reference: `#${String(t._id).slice(-8)}`, subject: t.subject, topic: TOPIC[t.category] || t.category,
          status: human(t.status), openedAt: day(t.createdAt), updatedAt: day(t.updatedAt),
        })),
      };
    },
  },
  get_my_payouts: {
    roles: ['worker'],
    description: 'The signed-in pro\'s last 5 payout (withdrawal) requests: amount, status and dates. No bank or UPI details.',
    args: Joi.object({}),
    async run(ctx) {
      const Payout = require('../payout/payout.model');
      const rows = await Payout.find({ workerId: ctx.sub }).sort({ createdAt: -1 }).limit(5)
        .select('amountPaise status method createdAt approvedAt processedAt').lean();
      return {
        payouts: rows.map((p) => ({
          amountRupees: rupees(p.amountPaise), status: p.status, method: p.method,
          requestedAt: day(p.createdAt), approvedAt: day(p.approvedAt), processedAt: day(p.processedAt),
        })),
      };
    },
  },
  get_my_verification_status: {
    roles: PROS,
    description: 'The signed-in pro\'s or partner\'s verification (KYC) status only. Never documents or document numbers.',
    args: Joi.object({}),
    async run(ctx) {
      const Model = {
        worker: () => require('../worker/worker.model'),
        shop: () => require('../shop/shop.model'),
        event_partner: () => require('../events/event-partner.model'),
      }[ctx.role];
      // Only the status field is read: document keys never leave the database for this.
      const doc = Model ? await Model().findById(ctx.sub).select('kyc.status').lean() : null;
      return { status: human(doc?.kyc?.status) || 'unknown' };
    },
  },
};

/** The tools a role may use, for the prompt. */
function toolsFor(role) {
  return Object.entries(TOOLS).filter(([, t]) => t.roles.includes(role)).map(([name, t]) => ({ name, description: t.description }));
}

/**
 * Run a tool the model asked for. Refuses unknown tools, tools the role may
 * not use and bad arguments; returns { ok, result } or { ok:false, error }.
 * Results are redacted again before they go anywhere near the model.
 */
async function runTool(ctx, name, rawArgs) {
  const tool = Object.prototype.hasOwnProperty.call(TOOLS, name) ? TOOLS[name] : null;
  if (!tool || !tool.roles.includes(ctx.role)) return { ok: false, error: 'not_available' };
  const { value, error } = tool.args.validate(rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}, { stripUnknown: true });
  if (error) return { ok: false, error: 'bad_arguments' };
  try {
    return { ok: true, result: redactDeep(await tool.run(ctx, value)) };
  } catch {
    return { ok: false, error: 'lookup_failed' };
  }
}

module.exports = { TOOLS, OWNERSHIP, toolsFor, runTool, ownedBookings };
