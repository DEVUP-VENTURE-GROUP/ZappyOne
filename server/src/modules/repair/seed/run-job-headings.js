// Renames the generated "Choose your ..." job-list headings to the one heading new services get; a heading admin wrote is left alone.
// Usage: NODE_ENV=development node src/modules/repair/seed/run-job-headings.js [--apply] [--yes-production]
const { ProblemCategory } = require('../models/problem.model');
const { JOBS_HEADING } = require('./wash.seed');

const GENERATED = /^Choose your /;

async function fixJobHeadings({ apply = false } = {}) {
  const rows = await ProblemCategory.find({ name: GENERATED }).select('vertical name').lean();
  if (apply && rows.length) await ProblemCategory.updateMany({ _id: { $in: rows.map((r) => r._id) } }, { $set: { name: JOBS_HEADING } });
  return rows.map((r) => `${r.vertical}: ${r.name}`);
}

if (require.main === module) {
  const path = require('path');
  const fs = require('fs');
  const mongoose = require('mongoose');
  const root = path.resolve(__dirname, '../../../../');
  require('dotenv').config({ path: path.join(root, '.env') });
  const overlay = path.join(root, `.env.${process.env.NODE_ENV || 'development'}`);
  if (fs.existsSync(overlay)) require('dotenv').config({ path: overlay, override: true });
  const apply = process.argv.includes('--apply');
  if (apply && process.env.NODE_ENV === 'production' && !process.argv.includes('--yes-production')) { console.error('Refusing to change production without --yes-production'); process.exit(1); }
  mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 20000 })
    .then(() => fixJobHeadings({ apply }))
    .then((r) => { console.log(`${apply ? 'Renamed' : 'Would rename'} ${r.length} to "${JOBS_HEADING}":\n${r.join('\n')}`); return mongoose.disconnect(); })
    .then(() => process.exit(0))
    .catch((e) => { console.error('[job-headings] failed:', e.message); process.exit(1); });
}

module.exports = { fixJobHeadings };
