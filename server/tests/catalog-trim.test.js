// Heavy services hide and paused doorstep ones show, without deleting anything; one with approved partners stays, an emptied category hides, every switch is audited, and undo reverses it.
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.setTimeout(120000);
let server;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(`${server.getUri()}zappytrim`);
});
afterAll(async () => { await mongoose.disconnect(); await server.stop(); });

const { trimCatalog } = require('../src/modules/onboarding/run-catalog-trim');
const { ServiceDomain, ServiceLine, ProviderEnrolment } = require('../src/modules/onboarding/onboarding.model');
const AuditLog = require('../src/modules/admin/audit-log.model');

const shown = async (code) => (await ServiceLine.findOne({ code }).lean()).isActive !== false;

beforeEach(async () => {
  await Promise.all([ServiceDomain.deleteMany({}), ServiceLine.deleteMany({}), ProviderEnrolment.deleteMany({}), AuditLog.deleteMany({})]);
  await ServiceDomain.create([{ code: 'moving', name: 'Moving' }, { code: 'specialist_home', name: 'Specialist' }, { code: 'pet_services', name: 'Pet', isActive: false }]);
  await ServiceLine.create([
    { code: 'packers_movers', name: 'Packers', domainCode: 'moving', status: 'live' },
    { code: 'tempo_hire', name: 'Tempo', domainCode: 'moving', status: 'live' },
    { code: 'painting', name: 'Painting', domainCode: 'specialist_home', status: 'live' },
    { code: 'pest_control', name: 'Pest control', domainCode: 'specialist_home', status: 'live' },
    { code: 'electrical', name: 'Electrician', domainCode: 'home_services', status: 'live', isActive: false },
    { code: 'plumbing', name: 'Plumber', domainCode: 'home_services', status: 'live', isActive: false, isArchived: true },
  ]);
  await ServiceLine.create({ code: 'fa_elder_checkin', name: 'Elder check-in', domainCode: 'family_assist', status: 'live' });
  await ServiceDomain.create({ code: 'family_assist', name: 'Family' });
  await ProviderEnrolment.create({ providerKind: 'shop', shopId: new mongoose.Types.ObjectId(), domainCode: 'family_assist', lineCode: 'fa_elder_checkin', status: 'approved' });
  await ProviderEnrolment.create({ providerKind: 'shop', shopId: new mongoose.Types.ObjectId(), domainCode: 'specialist_home', lineCode: 'painting', status: 'approved' });
});

test('a preview changes nothing', async () => {
  const r = await trimCatalog();
  expect(r.hidden.sort()).toEqual(['fa_elder_checkin', 'packers_movers', 'tempo_hire']);
  expect(r.kept).toEqual(['painting']);
  expect(r.domainsHidden.sort()).toEqual(['family_assist', 'moving']);
  expect(r.shown.sort()).toEqual(['electrical', 'pet_services']);
  expect(await shown('packers_movers')).toBe(true);
  expect(await shown('electrical')).toBe(false);
  expect(await AuditLog.countDocuments()).toBe(0);
  expect((await ServiceDomain.findOne({ code: 'moving' }).lean()).isActive).not.toBe(false);
});

test('apply hides only heavy services nobody is approved in, and an emptied category', async () => {
  await trimCatalog({ apply: true });
  expect(await shown('packers_movers')).toBe(false);
  expect(await shown('tempo_hire')).toBe(false);
  expect(await shown('painting')).toBe(true);
  expect(await shown('pest_control')).toBe(true);
  expect((await ServiceDomain.findOne({ code: 'moving' }).lean()).isActive).toBe(false);
  expect((await ServiceDomain.findOne({ code: 'specialist_home' }).lean()).isActive).not.toBe(false);
  expect(await shown('electrical')).toBe(true);
  expect(await shown('plumbing')).toBe(false);
  expect((await ServiceDomain.findOne({ code: 'pet_services' }).lean()).isActive).toBe(true);
  expect(await shown('fa_elder_checkin')).toBe(false);
  expect((await ServiceDomain.findOne({ code: 'family_assist' }).lean()).isActive).toBe(false);
  expect(await ServiceLine.countDocuments()).toBe(7);
  expect(await AuditLog.countDocuments({ 'actor.kind': 'system' })).toBe(7);
});

test('a second run is a no-op and undo shows everything again', async () => {
  await trimCatalog({ apply: true });
  const again = await trimCatalog({ apply: true });
  expect(again).toMatchObject({ hidden: [], shown: [], domainsHidden: [] });
  await trimCatalog({ apply: true, undo: true });
  expect(await shown('packers_movers')).toBe(true);
  expect((await ServiceDomain.findOne({ code: 'moving' }).lean()).isActive).toBe(true);
  expect(await shown('electrical')).toBe(false);
  expect((await ServiceDomain.findOne({ code: 'pet_services' }).lean()).isActive).toBe(false);
});
