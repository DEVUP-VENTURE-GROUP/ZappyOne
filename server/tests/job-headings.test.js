// Generated "Choose your ..." job headings become one plain question; a heading admin wrote stays.
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.setTimeout(120000);
let server;
beforeAll(async () => { server = await MongoMemoryServer.create(); await mongoose.connect(`${server.getUri()}zappyheads`); });
afterAll(async () => { await mongoose.disconnect(); await server.stop(); });

const { fixJobHeadings } = require('../src/modules/repair/seed/run-job-headings');
const { ProblemCategory } = require('../src/modules/repair/models/problem.model');
const { packageVertical } = require('../src/modules/repair/seed/wash.seed');

test('new services ask for the job, not the type', () => {
  const { data } = packageVertical({ vertical: 'x', prefix: 'x', label: 'AC type', types: [{ code: 'a', name: 'A' }], packages: [{ code: 'p', name: 'P', minutes: 30, prices: { a: 1 } }] });
  expect(data.PROBLEM_CATEGORIES[0].name).toBe('What do you need?');
});

test('preview changes nothing; apply renames only generated headings', async () => {
  await ProblemCategory.create([
    { vertical: 'electrician', code: 'el_jobs', name: 'Choose your place' },
    { vertical: 'ac_service', code: 'ac_jobs', name: 'Choose your ac type' },
    { vertical: 'mobile', code: 'display', name: 'Display' },
  ]);
  expect(await fixJobHeadings()).toHaveLength(2);
  expect((await ProblemCategory.findOne({ code: 'el_jobs' }).lean()).name).toBe('Choose your place');
  await fixJobHeadings({ apply: true });
  expect((await ProblemCategory.findOne({ code: 'el_jobs' }).lean()).name).toBe('What do you need?');
  expect((await ProblemCategory.findOne({ code: 'ac_jobs' }).lean()).name).toBe('What do you need?');
  expect((await ProblemCategory.findOne({ code: 'display' }).lean()).name).toBe('Display');
  expect(await fixJobHeadings()).toHaveLength(0);
});
