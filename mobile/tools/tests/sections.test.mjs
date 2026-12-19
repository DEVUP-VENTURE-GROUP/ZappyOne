// Customer service sections: the five availability states, and that every section lists only real catalog services.
// Run from mobile/: node --experimental-strip-types --test tools/tests/sections.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { availabilityOf, canProceed, BADGE, interestKey, rupees } from '../../apps/customer/src/features/sections/availability.ts';
import { SECTIONS, SECTION_ORDER, resolveGroups, sectionCodes } from '../../apps/customer/src/features/sections/sectionCatalog.ts';

// Every service code in the live catalog (GET /api/provider/onboarding/catalog, December 2026).
const CATALOG = [
  'mobile_repair', 'laptop_repair', 'bathroom_balcony', 'home_organising', 'dish_kitchen', 'laundry_ironing', 'plant_party', 'daily_cleaning',
  'water_tank_care', 'appliance_repair', 'carpentry', 'locks_mounting', 'ro_service', 'two_wheeler', 'four_wheeler', 'roadside_help',
  'car_detailing', 'vehicle_pickup', 'makeup_mehndi', 'massage_wellness', 'mens_grooming', 'salon_home', 'document_delivery', 'laundry_pickup',
  'shopping_pickup', 'returns_exchange', 'household_help', 'pet_grooming', 'pet_boarding', 'pet_walk', 'pet_home_care', 'pet_transport',
  'pet_vet_assist', 'pet_check', 'appliance_install', 'painting', 'pest_control', 'sofa_mattress', 'fitness_trainer', 'home_tutor',
  'music_teacher', 'photography',
];

const svc = (code, path = `/repair/${code.replace(/_/g, '-')}`, hasProviders = true) => ({ code, path, hasProviders });
const area = (status, codes) => ({ status, liveCodes: new Set(codes) });
const flows = (paths) => new Set(paths);

test('unverified location: checking stays CHECKING, failed/unknown stays COULD_NOT_CHECK, nobody-offers stays COMING_SOON', () => {
  assert.equal(availabilityOf(svc('daily_cleaning'), null, null), 'COULD_NOT_CHECK');
  assert.equal(availabilityOf(svc('daily_cleaning'), null, null, 'failed'), 'COULD_NOT_CHECK');
  assert.equal(availabilityOf(svc('daily_cleaning'), null, null, 'checking'), 'CHECKING');
  assert.equal(availabilityOf(svc('salon_home', '/repair/salon-home', false), null, null), 'COMING_SOON');
  assert.equal(availabilityOf(svc('salon_home', '/repair/salon-home', false), null, null, 'checking'), 'COMING_SOON');
  assert.equal(canProceed('CHECKING'), false);
  assert.equal(canProceed('COULD_NOT_CHECK'), false);
});

test('outside every service area: not available in your area, whatever the service', () => {
  assert.equal(availabilityOf(svc('daily_cleaning'), area('not_here', []), null), 'NOT_AVAILABLE_IN_AREA');
  assert.equal(availabilityOf(svc('salon_home', '/repair/salon-home', false), area('not_here', []), null), 'NOT_AVAILABLE_IN_AREA');
});

test('inside an area: live line is available, anything else is coming soon', () => {
  const here = area('available', ['two_wheeler', 'mobile_repair']);
  assert.equal(availabilityOf(svc('two_wheeler'), here, null), 'AVAILABLE');
  assert.equal(availabilityOf(svc('mobile_repair', '/repair'), here, null), 'AVAILABLE');
  assert.equal(availabilityOf(svc('daily_cleaning'), here, null), 'COMING_SOON');
});

test('pros offline now: a live line is temporarily unavailable but may still be booked for later', () => {
  const closed = area('closed_now', ['two_wheeler']);
  assert.equal(availabilityOf(svc('two_wheeler'), closed, null), 'TEMPORARILY_UNAVAILABLE');
  assert.equal(availabilityOf(svc('daily_cleaning'), closed, null), 'COMING_SOON');
  assert.equal(canProceed('TEMPORARILY_UNAVAILABLE'), true);
  assert.equal(canProceed('COMING_SOON'), false);
});

test('an admin-paused repair flow wins over everything; non-repair flows are not judged by it', () => {
  const live = flows(['/repair', '/repair/two-wheeler']);
  const here = area('available', ['two_wheeler', 'daily_cleaning', 'pet_walk']);
  assert.equal(availabilityOf(svc('daily_cleaning'), here, live), 'DISABLED_BY_ADMIN');
  assert.equal(availabilityOf(svc('two_wheeler'), here, live), 'AVAILABLE');
  assert.equal(availabilityOf(svc('mobile_repair', '/repair'), area('available', ['mobile_repair']), live), 'AVAILABLE');
  assert.equal(availabilityOf(svc('pet_walk', '/pet/book/pet_walk?variant=pw_walk_20'), here, live), 'AVAILABLE');
  assert.equal(availabilityOf(svc('daily_cleaning'), null, live), 'DISABLED_BY_ADMIN');
});

test('only AVAILABLE has no badge; every other state says why', () => {
  assert.equal(BADGE.AVAILABLE, null);
  for (const s of ['COMING_SOON', 'NOT_AVAILABLE_IN_AREA', 'TEMPORARILY_UNAVAILABLE', 'DISABLED_BY_ADMIN', 'CHECKING', 'COULD_NOT_CHECK']) assert.ok(BADGE[s]);
});

test('sections list only real catalog services, in the bottom-bar order', () => {
  assert.deepEqual(SECTION_ORDER, ['cleaning', 'wash', 'repair', 'beauty']);
  for (const key of SECTION_ORDER) {
    const codes = sectionCodes(SECTIONS[key]);
    assert.ok(codes.length, key);
    for (const c of codes) assert.ok(CATALOG.includes(c), `${key} lists ${c}, which is not in the catalog`);
  }
  assert.equal(SECTIONS.cleaning.title, 'Cleaning, made effortless.');
  assert.equal(SECTIONS.wash.title, 'Keep your ride looking its best.');
  assert.equal(SECTIONS.repair.title, 'Repairs & upgrades, made easier.');
  assert.equal(SECTIONS.beauty.title, 'Beauty & Wellness.');
  assert.deepEqual(SECTIONS.wash.choices.map((c) => c.label), ['Car', 'Bike']);
  assert.deepEqual(SECTIONS.beauty.choices.map((c) => c.label), ['Women', 'Men']);
});

test('groups resolve from the catalog: missing codes and empty groups drop, search narrows by name', () => {
  const byCode = new Map([['daily_cleaning', { code: 'daily_cleaning', name: 'Sweeping, mopping & dusting', path: '/x' }], ['pest_control', { code: 'pest_control', name: 'Pest control', path: '/y' }]]);
  const out = resolveGroups(SECTIONS.cleaning.choices[0].groups, byCode);
  assert.deepEqual(out.map((g) => [g.title, g.services.map((s) => s.code)]), [['Everyday cleaning', ['daily_cleaning']], ['Deep cleaning', ['pest_control']]]);
  assert.deepEqual(resolveGroups(SECTIONS.cleaning.choices[0].groups, byCode, 'PEST').map((g) => g.title), ['Deep cleaning']);
  assert.deepEqual(resolveGroups(SECTIONS.cleaning.choices[0].groups, byCode, 'sauna'), []);
});

test('interest key is the ~1 km cell plus the service; prices from paise', () => {
  assert.equal(interestKey(17.38931, 78.35324, 'salon_home'), '17.39:78.35:salon_home');
  assert.equal(interestKey(17.3849, 78.3532, 'salon_home'), '17.38:78.35:salon_home');
  assert.equal(rupees(14900), '149');
  assert.equal(rupees(129900), '1,299');
  assert.equal(rupees(4950), '49.50');
});

test('seeded [DEMO] stores are never listed to customers', async () => {
  const { isDemoStore } = await import('../../apps/customer/src/features/stores/demoStores.ts');
  assert.equal(isDemoStore({ businessName: '[DEMO] PetRide Hyderabad Demo' }), true);
  assert.equal(isDemoStore({ businessName: '  [demo] 2-Wheeler Provider' }), true);
  assert.equal(isDemoStore({ businessName: 'Sai Mobile Care' }), false);
  assert.equal(isDemoStore({ businessName: 'Demo Day Bakery' }), false);
  assert.equal(isDemoStore({}), false);
});
