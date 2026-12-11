// Keeps the list to quick doorstep jobs: hides the heavy services (trucks, renovation, events, office work) and shows the built doorstep ones paused by the old cleaning-only plan. Nothing is deleted; admin can switch any back.
// Usage: NODE_ENV=development node src/modules/onboarding/run-catalog-trim.js [--apply] [--undo] [--yes-production]
const { ServiceDomain, ServiceLine, ProviderEnrolment } = require('./onboarding.model');
const AuditLog = require('../admin/audit-log.model');

const HEAVY = {
  moving: ['packers_movers', 'intercity_moving', 'vehicle_shifting', 'office_relocation', 'storage', 'tempo_hire', 'goods_transport', 'single_item_move'],
  specialist_home: ['waterproofing', 'false_ceiling', 'tiling', 'floor_polishing', 'painting', 'solar_care', 'window_film', 'home_inspection'],
  home_services: ['welding'],
  events: ['event_decoration', 'flower_decor', 'tent_furniture', 'dj_sound', 'entertainers', 'event_staff'],
  local_pros: ['tax_filing', 'legal_docs', 'interior_design'],
  vehicles: ['vehicle_paperwork'],
  electronics: ['camera_repair', 'office_networking'],
};
const HEAVY_CODES = Object.values(HEAVY).flat();
// Built and bookable, with jobs and a booking screen; only the cleaning-only plan of 2026-10-17 had them switched off. Family-assist errands stay off: ZappyOne's own staff do them in a later version.
const DOORSTEP = ['electrical', 'plumbing', 'appliance', 'two_wheeler', 'four_wheeler'];
const DOORSTEP_DOMAINS = ['electronics', 'pet_services'];
// Off this version even with partners approved (founder's call 2026-12-12): own-staff errands and care, for the version with ZappyOne's own staff.
const OFF = { family_assist: ['fa_grocery_run', 'fa_doctor_escort', 'fa_elder_checkin', 'fa_party_helper', 'fa_puja_help', 'shopping_pickup', 'household_help'] };
const OFF_CODES = Object.values(OFF).flat();

const audit = (kind, docs, isActive) => AuditLog.insertMany(docs.map((d) => ({
  actor: { kind: 'system' }, action: `onboarding.${kind}.update`, target: { kind: kind === 'line' ? 'ServiceLine' : 'ServiceDomain', id: d._id },
  before: { isActive: d.isActive !== false }, after: { isActive, by: 'catalog-trim' },
})));

async function setLines(codes, isActive, apply) {
  const docs = await ServiceLine.find({ code: { $in: codes }, isArchived: { $ne: true }, isActive: isActive ? false : { $ne: false } }).select('code isActive').lean();
  if (apply && docs.length) {
    await ServiceLine.updateMany({ _id: { $in: docs.map((d) => d._id) } }, { $set: { isActive } });
    await audit('line', docs, isActive);
  }
  return docs.map((d) => d.code);
}

async function setDomains(codes, isActive, apply) {
  const docs = await ServiceDomain.find({ code: { $in: codes }, isArchived: { $ne: true }, isActive: isActive ? false : { $ne: false } }).select('code isActive').lean();
  if (apply && docs.length) {
    await ServiceDomain.updateMany({ _id: { $in: docs.map((d) => d._id) } }, { $set: { isActive } });
    await audit('domain', docs, isActive);
  }
  return docs.map((d) => d.code);
}

async function trimCatalog({ apply = false, undo = false } = {}) {
  const lines = await ServiceLine.find({ code: { $in: HEAVY_CODES } }).select('code name domainCode status isActive').lean();
  const approved = await ProviderEnrolment.aggregate([
    { $match: { lineCode: { $in: HEAVY_CODES }, status: 'approved' } },
    { $group: { _id: '$lineCode', n: { $sum: 1 } } },
  ]);
  const partners = Object.fromEntries(approved.map((a) => [a._id, a.n]));
  const rows = lines.map((l) => ({ code: l.code, name: l.name, domain: l.domainCode, status: l.status, visible: l.isActive !== false, approvedPartners: partners[l.code] || 0 }));
  if (undo) {
    return {
      rows,
      hidden: [...await setLines(DOORSTEP, false, apply), ...await setDomains(DOORSTEP_DOMAINS, false, apply)],
      shown: [...await setLines([...HEAVY_CODES, ...OFF_CODES], true, apply), ...await setDomains([...Object.keys(HEAVY), ...Object.keys(OFF)], true, apply)],
      kept: [],
      domainsHidden: [],
    };
  }
  // A service live partners already work in stays until admin moves them; hiding it would cut their bookings off.
  const kept = rows.filter((r) => r.visible && r.approvedPartners > 0).map((r) => r.code);
  const hidden = await setLines([...rows.filter((r) => r.visible && !r.approvedPartners).map((r) => r.code), ...OFF_CODES], false, apply);
  const shown = [...await setLines(DOORSTEP, true, apply), ...await setDomains(DOORSTEP_DOMAINS, true, apply)];
  const emptied = [];
  for (const domain of [...Object.keys(HEAVY), ...Object.keys(OFF)]) {
    const stillShown = await ServiceLine.countDocuments({ domainCode: domain, isActive: { $ne: false }, isArchived: { $ne: true }, ...(apply ? {} : { code: { $nin: hidden } }) });
    if (!stillShown && await ServiceLine.exists({ domainCode: domain })) emptied.push(domain);
  }
  const domainsHidden = await setDomains(emptied, false, apply);
  return { rows, hidden, shown, kept, domainsHidden };
}

if (require.main === module) {
  const path = require('path');
  const fs = require('fs');
  const mongoose = require('mongoose');
  const root = path.resolve(__dirname, '../../../');
  require('dotenv').config({ path: path.join(root, '.env') });
  const overlay = path.join(root, `.env.${process.env.NODE_ENV || 'development'}`);
  if (fs.existsSync(overlay)) require('dotenv').config({ path: overlay, override: true });
  const apply = process.argv.includes('--apply');
  const undo = process.argv.includes('--undo');
  if (apply && process.env.NODE_ENV === 'production' && !process.argv.includes('--yes-production')) { console.error('Refusing to change production without --yes-production'); process.exit(1); }
  const verb = (done, would) => (apply ? done : would);
  mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 20000 })
    .then(() => trimCatalog({ apply, undo }))
    .then((r) => {
      console.table(r.rows);
      console.log(`${verb('Hidden', 'Would hide')} (${r.hidden.length}):`, r.hidden.join(', ') || 'none');
      console.log(`${verb('Shown', 'Would show')} (${r.shown.length}):`, r.shown.join(', ') || 'none');
      if (r.kept.length) console.log('Left visible, partners are approved in them:', r.kept.join(', '));
      if (r.domainsHidden.length) console.log(`${verb('Categories hidden', 'Categories that would hide')}:`, r.domainsHidden.join(', '));
      if (!apply) console.log('Preview only. Add --apply to make the change.');
      return mongoose.disconnect();
    })
    .then(() => process.exit(0))
    .catch((e) => { console.error('[catalog-trim] failed:', e.message); process.exit(1); });
}

module.exports = { trimCatalog, HEAVY, HEAVY_CODES, DOORSTEP, DOORSTEP_DOMAINS, OFF, OFF_CODES };
