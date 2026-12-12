/**
 * The launch intro's timeline, colours and proportions, in one place.
 * ----------------------------------------------------------------------------
 * Every stage reads its start and length from TIMELINE, against one clock in
 * milliseconds, so stages never drift apart and the whole intro can be retimed
 * here without touching a component.
 *
 *   0     → 650    the app icon fades and scales in, centred, on black
 *   650   → 1300   the icon's tile shrinks and becomes the location pin
 *   1300  → 2100   the map fades in and the pin drops onto it, with one settle
 *   2100  → 2800   "Serving at", the place, its address, one after another
 *   2800  → 3600   the intro shrinks away, the wordmark flies to the Home
 *                  header and Home fades in underneath
 *
 * Stage 5 runs on its own 0 → 1 clock because it waits for the app beneath to
 * be ready (session restored, Home laid out); on a normal launch it follows
 * stage 4 without a pause.
 * ----------------------------------------------------------------------------
 */
import { Easing } from 'react-native-reanimated';

export const TIMELINE = {
  /** Stage 1: the icon appears. */
  iconIn: { start: 0, duration: 650 },
  /** Stage 2: the tile shrinks (and lifts to where the pin will hang). */
  morph: { start: 650, duration: 520 },
  /** Stage 2: the icon inside the tile fades out first… */
  iconOut: { start: 650, duration: 260 },
  /** …then the shrunken tile crossfades into the pin. */
  pinCrossfade: { start: 980, duration: 300 },
  /** Stage 3: the map surface fades and scales in under the pin. */
  mapIn: { start: 1300, duration: 460 },
  /** Stage 3: the pin falls onto the map… */
  pinDrop: { start: 1300, duration: 500 },
  /** …and settles once (a small squash and a 3-4 pt rebound). */
  pinSettle: { start: 1800, duration: 300 },
  /** Stage 4: each line of the place fades up, one after the other. */
  label: { start: 2100, stagger: 130, duration: 380 },
  /** Stage 5 begins here when the app is ready. */
  revealStart: 2800,
  /** Stage 5's length. */
  revealDuration: 800,
} as const;

/** Stage 5, as fractions of its own 0 → 1 clock. */
export const REVEAL = {
  /** The pin, map and place shrink and fade. */
  compositionOut: [0, 0.42],
  /** The wordmark appears at the centre… */
  brandIn: [0.06, 0.34],
  /** …and travels to the header. */
  brandMove: [0.18, 1],
  /** Home shows through as the black lifts. */
  backdropOut: [0.32, 1],
  /** The wordmark starts this much larger than it lands. */
  brandStartScale: 1.55,
} as const;

/** The Home header wordmark's size; the intro's flying copy renders the same. */
export const HEADER_BRAND_SIZE = 28;

/** How long the intro waits, holding stage 4, for the app beneath to be ready. */
export const MAX_HOLD_MS = 6000;
/** How long to wait for Home's header to report where its logo is. */
export const TARGET_WAIT_MS = 250;
/** Quick exit (reduced motion, a deep link, a second mount): one fade. */
export const QUICK_FADE_MS = 280;
/** Whatever happens, the overlay is gone by then. */
export const FAILSAFE_MS = 14000;

export const easings = {
  /** Fades and the icon's arrival. */
  out: Easing.bezierFn(0.23, 1, 0.32, 1),
  /** Size changes and the flight to the header. */
  inOut: Easing.bezierFn(0.65, 0, 0.35, 1),
  /** The fall: picks up speed like something dropped, without slamming. */
  fall: Easing.bezierFn(0.45, 0, 0.8, 0.55),
  /** The settle after landing. */
  settle: Easing.bezierFn(0.33, 0, 0.25, 1),
} as const;

/** ZappyOne brand colours for the intro (from the brand sheet). */
export const brand = {
  blue: '#0755D9',
  navy: '#08265F',
  orange: '#FF8A00',
  white: '#FFFFFF',
  black: '#000000',
} as const;

/** The dark intro's own neutrals: low contrast, no glow. */
export const introInk = {
  eyebrow: '#3DBE73',
  title: '#FFFFFF',
  detail: '#A3A9B3',
  mapFill: '#0E0F11',
  mapEdge: '#25272B',
  mapRoad: '#2F3236',
  mapBlock: '#1A1C1F',
} as const;

/**
 * Sizes, from the width of the screen. The references are a 384 pt-wide phone;
 * everything scales with the screen and is capped so tablets and foldables
 * don't get a giant pin.
 */
export function introMetrics(width: number, height: number) {
  const u = Math.min(Math.max(width, 300), 460) / 384;
  const tile = Math.round(118 * u);
  const mapW = Math.round(128 * u);
  const mapH = Math.round(86 * u);
  const pinW = Math.round(46 * u);
  const pinH = Math.round(58 * u);
  const cx = width / 2;
  const cy = height / 2;
  // The pin's tip lands on the map's centre; pin + map together sit at the screen's centre.
  const mapCy = cy - (mapH / 2 - pinH) / 2;
  const pinRestCy = mapCy - pinH / 2;
  const drop = Math.round(34 * u);
  return {
    u, tile, mapW, mapH, pinW, pinH, cx, cy, mapCy, pinRestCy, drop,
    /** Where the shrunken tile goes, so it turns into the pin in place. */
    tileLift: pinRestCy - drop - cy,
    labelTop: mapCy + mapH / 2 + Math.round(30 * u),
  };
}
export type IntroMetrics = ReturnType<typeof introMetrics>;
