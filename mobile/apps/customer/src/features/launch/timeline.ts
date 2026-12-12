/** Worklet helpers: where a stage is, 0 → 1, on the intro's millisecond clock. */

export function progress(t: number, start: number, duration: number): number {
  'worklet';
  if (t <= start) return 0;
  if (t >= start + duration) return 1;
  return (t - start) / duration;
}

/** Progress inside a [from, to] window of a 0 → 1 clock. */
export function within(r: number, window: readonly [number, number]): number {
  'worklet';
  return progress(r, window[0], window[1] - window[0]);
}

export function mix(from: number, to: number, p: number): number {
  'worklet';
  return from + (to - from) * p;
}
