/**
 * The intro's three lines for a remembered spot. Pure, so it is tested on its
 * own (mobile/tools/tests/launchPlace.test.mjs); launchPlace.ts feeds it the
 * real cache, profile and distance function.
 */

export type LaunchPlace =
  | { kind: 'place'; eyebrow: string; title: string; detail: string }
  | { kind: 'none'; title: string; detail: string };

export interface Spot { lat: number; lng: number; address: string }

export interface SavedAddressLike {
  label?: string;
  tag?: string;
  address?: string;
  lat?: number;
  lng?: number;
  /** GeoJSON, [lng, lat], as GET /users/me returns it. */
  location?: { coordinates?: number[] };
}

/** Metres between two points, null when either is unusable (core/shared/distance). */
export type MetresBetween = (a: unknown, b: unknown) => number | null;

/** A saved address this close to the remembered spot is that address. */
export const SAME_PLACE_M = 150;

export const NO_PLACE: LaunchPlace = {
  kind: 'none',
  title: 'Choose your location',
  detail: 'Select your location to explore available services.',
};

const EYEBROW = 'Serving at';

export function savedName(a: SavedAddressLike): string | null {
  const label = a.label?.trim();
  if (label) return label;
  if (a.tag === 'home') return 'Home';
  if (a.tag === 'work') return 'Work';
  return null;
}

function nearestNamed(spot: Spot, saved: SavedAddressLike[], metres: MetresBetween): SavedAddressLike | null {
  let best: { a: SavedAddressLike; d: number } | null = null;
  for (const a of saved) {
    if (!savedName(a)) continue;
    const d = distanceTo(metres, spot, a);
    if (d != null && d <= SAME_PLACE_M && (!best || d < best.d)) best = { a, d };
  }
  return best?.a ?? null;
}

function distanceTo(metres: MetresBetween, spot: Spot, a: SavedAddressLike) {
  if (a.location?.coordinates) return metres({ lat: spot.lat, lng: spot.lng }, a.location.coordinates);
  if (typeof a.lat === 'number' && typeof a.lng === 'number') return metres({ lat: spot.lat, lng: spot.lng }, { lat: a.lat, lng: a.lng });
  return null;
}

/**
 * The spot Home is about to open on, named:
 *   one of the customer's saved addresses → its name ("Home", "Work", their label) and its address
 *   anywhere else → the area, then the rest of the address, as Home stored them ("<area>, <rest>")
 *   nothing remembered → ask for a place; never a made-up one
 */
export function nameLaunchPlace(spot: Spot | null, saved: SavedAddressLike[] | null, metres: MetresBetween): LaunchPlace {
  if (!spot) return NO_PLACE;
  const match = saved?.length ? nearestNamed(spot, saved, metres) : null;
  if (match) return { kind: 'place', eyebrow: EYEBROW, title: savedName(match)!, detail: match.address?.trim() || spot.address || '' };
  const [area, ...rest] = (spot.address || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!area) return { kind: 'place', eyebrow: EYEBROW, title: 'Your last location', detail: '' };
  return { kind: 'place', eyebrow: EYEBROW, title: area, detail: rest.join(', ') };
}
