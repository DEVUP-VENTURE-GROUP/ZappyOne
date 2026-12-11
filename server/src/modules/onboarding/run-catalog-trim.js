// Hides the heavy services (trucks, renovation, events, office work) so the list holds only quick doorstep jobs; nothing is deleted and admin can show any again.
// Usage: NODE_ENV=development node src/modules/onboarding/run-catalog-trim.js [--apply] [--undo] [--yes-production]
const { ServiceDomain, ServiceLine, ProviderEnrolment } = require('./onboarding.model');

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

async function trimCatalog({ apply = false, undo = false } = {}) {
  const lines = await ServiceLine.find({ code: { $in: HEAVY_CODES } }).select('code name domainCode status isActive').lean();
  const approved = await ProviderEnrolment.aggregate([
    { $match: { lineCode: { $in: HEAVY_CODES }, status: 'approved' } },
    { $group: { _id: '$lineCode', n: { $sum: 1 } } },
  ]);
  const partners = Object.fromEntries(approved.map((a) => [a._id, a.n]));
  const rows = lines.map((l) => ({ code: l.code, name: l.name, domain: l.domainCode, status: l.status, visible: l.isActive !== false, approvedPartners: partners[l.code] || 0 }));
  if (undo) {
    if (apply) {
      await ServiceLine.updateMany({ code: { $in: HEAVY_CODES }, isArchived: { $ne: true } }, { $set: { isActive: true } });
      await ServiceDomain.updateMany({ code: { $in: Object.keys(HEAVY) }, isArchived: { $ne: true } }, { $set: { isActive: true } });
    }
    return { rows, hidden: [], kept: [], domainsHidden: [] };
  }
  // A service live partners already work in stays until admin moves them; hiding it would cut their bookings off.
  const kept = rows.filter((r) => r.visible && r.approvedPartners > 0).map((r) => r.code);
  const hidden = rows.filter((r) => r.visible && !r.approvedPartners).map((r) => r.code);
  const domainsHidden = [];
  if (apply && hidden.length) await ServiceLine.updateMany({ code: { $in: hidden } }, { $set: { isActive: false } });
  for (const domain of Object.keys(HEAVY)) {
    const stillShown = await ServiceLine.countDocuments({ domainCode: domain, isActive: { $ne: false }, isArchived: { $ne: true }, ...(apply ? {} : { code: { $nin: hidden } }) });
    if (stillShown || !(await ServiceLine.exists({ domainCode: domain }))) continue;
    domainsHidden.push(domain);
    if (apply) await ServiceDomain.updateOne({ code: domain }, { $set: { isActive: false } });
  }
  return { rows, hidden, kept, domainsHidden };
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
  mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 20000 })
    .then(() => trimCatalog({ apply, undo }))
    .then((r) => {
      console.table(r.rows);
      if (undo) console.log(apply ? 'Shown again: every service and category in the heavy list.' : 'Preview only. Add --apply to show them again.');
      else {
        console.log(`${apply ? 'Hidden' : 'Would hide'} (${r.hidden.length}):`, r.hidden.join(', ') || 'none');
        if (r.kept.length) console.log('Left visible, partners are approved in them:', r.kept.join(', '));
        if (r.domainsHidden.length) console.log(`${apply ? 'Categories hidden' : 'Categories that would hide'}:`, r.domainsHidden.join(', '));
        if (!apply) console.log('Preview only. Add --apply to make the change.');
      }
      return mongoose.disconnect();
    })
    .then(() => process.exit(0))
    .catch((e) => { console.error('[catalog-trim] failed:', e.message); process.exit(1); });
}

module.exports = { trimCatalog, HEAVY, HEAVY_CODES };
