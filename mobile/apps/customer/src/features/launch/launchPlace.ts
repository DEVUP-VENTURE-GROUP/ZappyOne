/**
 * Which place the launch intro names: the same one Home is about to use.
 * ----------------------------------------------------------------------------
 * Home starts from the remembered service location (core/lib/geoCache, kept
 * thirty minutes) and only then asks GPS. The intro reads that same record, so
 * the place it shows is the place Home opens on. It never asks GPS and never
 * waits on the network: when there is no remembered place it says so.
 *
 * A signed-in customer's own saved addresses (on the profile restored at boot)
 * give the place its name, "Home", "Work" or their label, when the remembered
 * spot is one of them. The naming itself is placeLabel.ts.
 * ----------------------------------------------------------------------------
 */
import { loadGeoLocation, type CachedLocation } from '@zappy/core/lib/geoCache';
import { metresBetween } from '@zappy/core/shared/distance';
import { store } from '@zappy/core/store';
import { nameLaunchPlace, type LaunchPlace, type SavedAddressLike } from './placeLabel';

export type { LaunchPlace } from './placeLabel';

function savedAddresses(): SavedAddressLike[] | null {
  const { auth } = store.getState();
  if (!auth.isAuthenticated || auth.role !== 'user') return null;
  const list = (auth.user as { savedAddresses?: SavedAddressLike[] } | null)?.savedAddresses;
  return Array.isArray(list) ? list : null;
}

/** The intro's lines for the remembered spot, named from the profile as it is right now. */
export function describeLaunchPlace(spot: CachedLocation | null): LaunchPlace {
  return nameLaunchPlace(spot, savedAddresses(), metresBetween as (a: unknown, b: unknown) => number | null);
}

/** Reads the remembered spot; never throws, never takes long. */
export async function readLaunchSpot(): Promise<CachedLocation | null> {
  try {
    return await loadGeoLocation();
  } catch {
    return null;
  }
}
