/**
 * What the launch intro and the app beneath it tell each other.
 * ----------------------------------------------------------------------------
 *   played      the intro runs once per cold launch: this module lives as long
 *               as the JavaScript does, so background → foreground, tab
 *               switches and a remounted root never replay it
 *   ready       the session is restored and the first real screen is mounted
 *   anchor      where Home's header logo is, measured live, for the flight
 *   settled     the intro is gone, so Home may ask for GPS (and its permission)
 *               without a system dialog landing on top of the intro
 *   brand       the header's own logo hides while the intro's copy flies to it
 * ----------------------------------------------------------------------------
 */
import { makeMutable } from 'react-native-reanimated';

export interface Rect { x: number; y: number; width: number; height: number }
/** Measures Home's header logo in window coordinates; null when it isn't on screen. */
export type AnchorMeasure = (done: (rect: Rect | null) => void) => void;

let played = false;
let ready = false;
let anchor: AnchorMeasure | null = null;
let settled = false;
const listeners = new Set<() => void>();
const settledWaiters: Array<() => void> = [];

const emit = () => listeners.forEach((fn) => fn());

/** The header logo's opacity (UI thread): 0 while the intro's copy is in flight. */
export const headerBrandOpacity = makeMutable(1);

export const hasIntroPlayed = () => played;
export const markIntroPlayed = () => { played = true; };

export const isAppReady = () => ready;
export function markAppReady() {
  if (ready) return;
  ready = true;
  emit();
}

export const getBrandAnchor = () => anchor;
export function setBrandAnchor(next: AnchorMeasure | null) {
  anchor = next;
  emit();
}

export function subscribeLaunch(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Called once when the overlay is gone (or was never shown). */
export function markLaunchSettled() {
  if (settled) return;
  settled = true;
  headerBrandOpacity.value = 1;
  settledWaiters.splice(0).forEach((fn) => fn());
}

/** Resolves when the intro is out of the way; at once if it already is. */
export function whenLaunchSettled(): Promise<void> {
  return settled ? Promise.resolve() : new Promise((resolve) => settledWaiters.push(resolve));
}
