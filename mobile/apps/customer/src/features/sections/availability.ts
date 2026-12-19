/**
 * Whether a service can be booked at the customer's address, as one of five
 * states. Every service stays visible; only AVAILABLE goes straight to booking.
 *
 * The answer comes from three real sources and nothing else:
 *   - the catalog (`hasProviders`: anyone anywhere offers it),
 *   - serviceability for this address (`status`, and the lines live here),
 *   - the repair verticals (an admin can switch a booking flow off).
 *
 * Pure, so it is unit-tested (tools/tests/sections.test.mjs).
 */

export type Availability =
  | 'AVAILABLE'
  | 'COMING_SOON'
  | 'NOT_AVAILABLE_IN_AREA'
  | 'TEMPORARILY_UNAVAILABLE'
  | 'DISABLED_BY_ADMIN'
  | 'CHECKING'
  | 'COULD_NOT_CHECK';

export interface AvailabilityService { code: string; path: string; hasProviders?: boolean }

/** What serviceability said for this address; null when the location is unknown or not checked yet. */
export interface AreaAnswer { status: 'available' | 'not_here' | 'closed_now'; liveCodes: Set<string> }

/** Why `area` is null: still loading, lookup failed, or no address selected yet. */
export type AreaCheckState = 'checking' | 'failed' | 'unknown';

/** Paths of the repair flows an admin has live; null until they load. */
export type LiveFlows = Set<string> | null;

// Only /repair flows are switched by admins through the verticals list; pet and helping flows are not in it.
const repairFlow = (path: string) => path === '/repair' || path.startsWith('/repair/');
const basePath = (path: string) => path.split('?')[0];

export function availabilityOf(
  service: AvailabilityService,
  area: AreaAnswer | null,
  liveFlows: LiveFlows,
  checkState: AreaCheckState = 'unknown',
): Availability {
  const path = basePath(service.path || '');
  if (liveFlows && repairFlow(path) && !liveFlows.has(path)) return 'DISABLED_BY_ADMIN';
  if (!area) {
    if (service.hasProviders === false) return 'COMING_SOON';
    return checkState === 'checking' ? 'CHECKING' : 'COULD_NOT_CHECK';
  }
  if (area.status === 'not_here') return 'NOT_AVAILABLE_IN_AREA';
  if (!area.liveCodes.has(service.code)) return 'COMING_SOON';
  if (area.status === 'closed_now') return 'TEMPORARILY_UNAVAILABLE';
  return 'AVAILABLE';
}

/** Whether the tap may go on to the service's own page and booking flow. */
export const canProceed = (a: Availability) => a === 'AVAILABLE' || a === 'TEMPORARILY_UNAVAILABLE';

/** A short card badge; AVAILABLE needs none. */
export const BADGE: Record<Availability, string | null> = {
  AVAILABLE: null,
  COMING_SOON: 'Coming soon',
  NOT_AVAILABLE_IN_AREA: 'Not in your area',
  TEMPORARILY_UNAVAILABLE: 'Pros offline now',
  DISABLED_BY_ADMIN: 'Paused',
  CHECKING: 'Checking…',
  COULD_NOT_CHECK: 'Not checked',
};

/**
 * The key a launch-interest request is remembered under: about a kilometre
 * square (two decimals), the same grain the server de-duplicates on.
 */
export const interestKey = (lat: number, lng: number, code: string) => `${lat.toFixed(2)}:${lng.toFixed(2)}:${code}`;

/** Rupees from paise, whole when it is whole: 14900 → "149", 4950 → "49.50". */
export function rupees(paise: number): string {
  const r = paise / 100;
  return Number.isInteger(r) ? r.toLocaleString('en-IN') : r.toFixed(2);
}
