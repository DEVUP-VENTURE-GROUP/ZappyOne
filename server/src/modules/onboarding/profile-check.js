// What a ServicePro partner must fill in before their dashboard opens: one rule per kind of account, decided here so every app shows the same list. Each missing item says where in ServicePro it is filled.
const SUBMITTED = (s) => !!s && s !== 'not_submitted' && s !== 'rejected';
// Customers pay partners directly (jobs/pay-direct): without a valid UPI ID they can only pay cash, so it is asked for but never blocks the dashboard.
const hasUpi = (p) => (p.savedUpiIds || []).some((u) => /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,64}$/.test(String(u.upiId || '').trim()));
const filled = (v, min = 1) => typeof v === 'string' ? v.trim().length >= min : v != null && v !== '';

const RULES = {
  shop: (p) => [
    ['businessName', 'Business name', filled(p.businessName, 2), '/shop/profile'],
    ['ownerName', 'Owner name', filled(p.ownerName, 2), '/shop/account'],
    ['email', 'Email for receipts and notices', filled(p.email, 5), '/shop/profile'],
    ['address', 'Address and map pin', filled(p.address?.text, 5) && p.address?.location?.coordinates?.length === 2, '/shop/profile'],
    ['photo', 'Storefront or work photo', filled(p.coverImageUrl), '/shop/profile'],
    ['hours', 'Working hours', (p.hours || []).length > 0, '/shop/profile'],
    ['bio', 'About your work (30 letters or more)', filled(p.bio, 30), '/shop/profile'],
    ['years', 'Years in this work', Number.isFinite(p.yearsActive) && p.yearsActive >= 0, '/shop/profile'],
    ['kyc', 'Identity documents sent for verification', SUBMITTED(p.kyc?.status), '/shop/kyc'],
    ['upi', 'UPI ID where customers pay you (optional)', hasUpi(p), '/shop/bank', true],
  ],
  event_partner: (p) => [
    ['businessName', 'Business name', filled(p.businessName, 2), '/partner/profile'],
    ['ownerName', 'Owner name', filled(p.ownerName, 2), '/partner/profile'],
    ['cities', 'Cities you serve', (p.cities || []).length > 0, '/partner/profile'],
    ['photo', 'Business photo', filled(p.profilePhotoKey), '/partner/profile'],
    ['bio', 'About your work (30 letters or more)', filled(p.bio, 30), '/partner/profile'],
    ['years', 'Years of experience', Number.isFinite(p.yearsExperience) && p.yearsExperience >= 0, '/partner/profile'],
    ['kyc', 'Identity documents sent for verification', SUBMITTED(p.kyc?.status), '/partner/profile'],
  ],
  worker: (p) => [
    ['name', 'Your name', filled(p.name, 2), '/worker/profile'],
    ['photo', 'Your photo', filled(p.profilePhotoKey), '/worker/profile'],
    ['kyc', 'Identity documents sent for verification', SUBMITTED(p.kyc?.status), '/worker/kyc'],
    // Independent pros are paid by the customer; a shop's technician (paid through the shop) and ZappyOne staff are not.
    ...(p.shopId || p.employment?.type === 'staff' ? [] : [['upi', 'UPI ID where customers pay you (optional)', hasUpi(p), '/worker/bank', true]]),
  ],
};

const FIELDS = {
  shop: 'businessName ownerName email address hours coverImageUrl bio yearsActive kyc.status savedUpiIds',
  event_partner: 'businessName ownerName cities profilePhotoKey bio yearsExperience kyc.status',
  worker: 'name profilePhotoKey kyc.status savedUpiIds shopId employment.type',
};

async function profileStatus(role, id) {
  const Model = role === 'shop' ? require('../shop/shop.model') : role === 'event_partner' ? require('../events/event-partner.model') : require('../worker/worker.model');
  if (!RULES[role]) return { complete: true, missing: [], total: 0 };
  const doc = await Model.findById(id).select(FIELDS[role]).lean();
  const items = RULES[role](doc || {});
  // Every step in order with its state, so the gate can show what is done as well as what is left; `missing` stays for older apps. Optional steps never block or count.
  const all = items.map(([key, label, done, path, optional = false]) => ({ key, label, path, done: !!done, optional }));
  const missing = all.filter((i) => !i.done && !i.optional).map(({ key, label, path }) => ({ key, label, path }));
  return { complete: missing.length === 0, missing, items: all, total: all.filter((i) => !i.optional).length };
}

// A shop's road from sign-up to taking work, so the home can say what is done, what waits on ZappyOne and what to do next. Each step reads the same records the matching gate reads.
async function setupJourney(shopId) {
  const { ProviderEnrolment } = require('./onboarding.model');
  const { ProviderPricing } = require('../repair/models/pricing.model');
  const { ProviderServiceArea } = require('../repair/models/config.model');
  const Shop = require('../shop/shop.model');
  const { isLive, LIVE_FIELDS } = require('../shop/shop.service');
  const [profile, enrolments, priced, area, shop] = await Promise.all([
    profileStatus('shop', shopId),
    ProviderEnrolment.find({ shopId }).select('status').lean(),
    ProviderPricing.exists({ shopId, isActive: { $ne: false } }),
    ProviderServiceArea.exists({ shopId }),
    Shop.findById(shopId).select(`${LIVE_FIELDS} kyc.status`).lean(),
  ]);
  const has = (st) => enrolments.some((e) => st.includes(e.status));
  const kyc = shop?.kyc?.status;
  // In the order each step depends on the last: a service is refused until the details are in, and the ID given once is carried into every service.
  const details = profile.items.filter((i) => !i.optional && i.key !== 'kyc');
  const detailsLeft = details.filter((i) => !i.done);
  const upi = profile.items.find((i) => i.key === 'upi');
  const steps = [
    { key: 'profile', label: 'Your details', hint: 'Shop name, address, photo and timings', done: !detailsLeft.length, path: detailsLeft[0]?.path || '/shop/profile', items: details },
    { key: 'id', label: 'Verify your ID', hint: kyc === 'rejected' ? 'Sent back: open it to see why and send again' : 'Aadhaar, PAN and a selfie, only once', done: kyc === 'approved', waiting: kyc === 'pending_review', path: '/shop/kyc' },
    { key: 'services', label: 'Pick your work', hint: has(['approved', 'pending_review']) ? 'The services you do' : has(['rejected']) ? 'Sent back: open it to see why and send again' : has(['draft']) ? 'Started: finish and send it' : 'The services you do', done: has(['approved']), waiting: !has(['approved']) && has(['pending_review']), path: '/provider/onboarding' },
    { key: 'prices', label: 'Set your prices', hint: 'Suggested prices are filled in for you', done: !!priced, path: '/provider/services' },
    { key: 'area', label: 'Where you work', hint: 'Your area on the map', done: !!area, path: '/provider/services' },
  ];
  const live = isLive(shop);
  const next = steps.find((st) => !st.done && !st.waiting) || null;
  const done = steps.filter((st) => st.done).length;
  const pay = upi ? { key: 'upi', label: 'Add your UPI ID', hint: 'Customers pay you here; without it, cash only', done: upi.done, path: upi.path, optional: true } : null;
  return { live, complete: done === steps.length, steps, next, done, total: steps.length, pay };
}

module.exports = { profileStatus, setupJourney, RULES };
