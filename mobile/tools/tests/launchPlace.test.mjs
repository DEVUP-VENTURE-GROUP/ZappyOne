// Customer launch intro: which place it names, and the timeline maths its stages run on.
// Run from mobile/: node --experimental-strip-types --test tools/tests/launchPlace.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nameLaunchPlace, NO_PLACE, SAME_PLACE_M } from '../../apps/customer/src/features/launch/placeLabel.ts';
import { progress, within, mix } from '../../apps/customer/src/features/launch/timeline.ts';
import { metresBetween } from '../../packages/core/shared/distance.js';

// Narsingi, Hyderabad, and points a known distance north of it (1e-5° latitude ≈ 1.11 m).
const HERE = { lat: 17.3893, lng: 78.3532, address: 'Narsingi, Hyderabad, Telangana 500089, India' };
const north = (m) => HERE.lat + m / 111195;
const geo = (lat, lng) => ({ location: { type: 'Point', coordinates: [lng, lat] } });

test('nothing remembered: asks for a place, never invents one', () => {
  assert.deepEqual(nameLaunchPlace(null, null, metresBetween), NO_PLACE);
  assert.deepEqual(nameLaunchPlace(null, [{ tag: 'home', address: 'Flat 4', ...geo(HERE.lat, HERE.lng) }], metresBetween), NO_PLACE);
  assert.equal(NO_PLACE.title, 'Choose your location');
});

test('a guest, or no saved address here: the area, then the rest, as Home stored them', () => {
  const p = nameLaunchPlace(HERE, null, metresBetween);
  assert.deepEqual(p, { kind: 'place', eyebrow: 'Serving at', title: 'Narsingi', detail: 'Hyderabad, Telangana 500089, India' });
  const far = nameLaunchPlace(HERE, [{ tag: 'home', address: 'Elsewhere', ...geo(north(2000), HERE.lng) }], metresBetween);
  assert.equal(far.title, 'Narsingi');
});

test('the saved Home address at this spot is named Home, with its own address', () => {
  const saved = [{ tag: 'home', address: 'Flat 402, Lakeview Residency, Narsingi', ...geo(north(40), HERE.lng) }];
  assert.deepEqual(nameLaunchPlace(HERE, saved, metresBetween), {
    kind: 'place', eyebrow: 'Serving at', title: 'Home', detail: 'Flat 402, Lakeview Residency, Narsingi',
  });
});

test('a custom label wins over the tag; Work is named; flat lat/lng also match', () => {
  assert.equal(nameLaunchPlace(HERE, [{ tag: 'other', label: "  Mom's place ", address: 'A', ...geo(HERE.lat, HERE.lng) }], metresBetween).title, "Mom's place");
  assert.equal(nameLaunchPlace(HERE, [{ tag: 'work', address: 'B', lat: north(10), lng: HERE.lng }], metresBetween).title, 'Work');
});

test('the nearest named address within range wins; unnamed and out-of-range ones are skipped', () => {
  const saved = [
    { tag: 'other', address: 'Unnamed, right here', ...geo(HERE.lat, HERE.lng) },
    { tag: 'work', address: 'Work, 120 m', ...geo(north(120), HERE.lng) },
    { tag: 'home', address: 'Home, 30 m', ...geo(north(30), HERE.lng) },
    { label: 'Gym', address: 'Gym, just past range', ...geo(north(SAME_PLACE_M + 15), HERE.lng) },
  ];
  assert.equal(nameLaunchPlace(HERE, saved, metresBetween).title, 'Home');
  assert.equal(nameLaunchPlace(HERE, [saved[3]], metresBetween).title, 'Narsingi');
});

test('an address-less spot still shows a true line, not a made-up place', () => {
  assert.deepEqual(nameLaunchPlace({ ...HERE, address: '' }, null, metresBetween), { kind: 'place', eyebrow: 'Serving at', title: 'Your last location', detail: '' });
});

test('timeline maths: clamped progress, windows and mixing', () => {
  assert.equal(progress(0, 650, 520), 0);
  assert.equal(progress(650, 650, 520), 0);
  assert.equal(progress(910, 650, 520), 0.5);
  assert.equal(progress(5000, 650, 520), 1);
  assert.equal(within(0.18, [0.18, 1]), 0);
  assert.ok(Math.abs(within(0.59, [0.18, 1]) - 0.5) < 1e-9);
  assert.equal(within(1, [0.18, 1]), 1);
  assert.equal(mix(1.55, 1, 0), 1.55);
  assert.equal(mix(1.55, 1, 1), 1);
});
