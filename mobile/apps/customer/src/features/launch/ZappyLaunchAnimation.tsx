/**
 * The customer app's launch intro, over everything, once per cold launch.
 * ----------------------------------------------------------------------------
 *   icon on black → the icon becomes a pin → the pin drops onto a map → where
 *   we're serving → the wordmark flies to Home's header as Home fades in
 *
 * It takes over from the native splash (plain black, so there is no second
 * splash and no white flash), runs on one UI-thread clock (no React render per
 * frame), and only hands over when the app beneath is ready: if the session is
 * still being restored it holds on the place, then lets go after MAX_HOLD_MS
 * whatever happens. A launch from a deep link or a notification, reduced
 * motion, or a second mount gets one short fade instead.
 *
 * Presentation only: the place comes from launchPlace (the same record Home
 * uses), readiness and Home's logo position from launchState.
 * ----------------------------------------------------------------------------
 */
import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import { StyleSheet, View, useWindowDimensions, type LayoutChangeEvent } from 'react-native';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { usePathname } from 'expo-router';
import Animated, {
  Easing, cancelAnimation, runOnJS, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming,
} from 'react-native-reanimated';
import { ZappyWordmark } from '@zappy/ui/components';
import {
  FAILSAFE_MS, HEADER_BRAND_SIZE, MAX_HOLD_MS, QUICK_FADE_MS, REVEAL, TARGET_WAIT_MS, TIMELINE, brand, easings, introMetrics,
} from './animationConfig';
import { AnimatedBrandIcon } from './AnimatedBrandIcon';
import { AnimatedMapSurface } from './AnimatedMapSurface';
import { LaunchLocationLabel } from './LaunchLocationLabel';
import { LocationPinAnimation } from './LocationPinAnimation';
import { describeLaunchPlace, readLaunchSpot, type LaunchPlace } from './launchPlace';
import { launchedToSomewhere } from './launchGate';
import {
  getBrandAnchor, hasIntroPlayed, headerBrandOpacity, isAppReady, markIntroPlayed, markLaunchSettled, subscribeLaunch, type Rect,
} from './launchState';
import { mix, within } from './timeline';

type Mode = 'deciding' | 'play' | 'quick';

const hideSplash = () => { try { SplashScreen.hide(); } catch { /* no splash module on this target */ } };

/** Resolves once `test` holds (checked on every launch-state change), or after `ms`. */
function waitFor(test: () => boolean, ms: number): Promise<boolean> {
  if (test()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => { if (done) return; done = true; unsub(); clearTimeout(timer); resolve(ok); };
    const unsub = subscribeLaunch(() => { if (test()) finish(true); });
    const timer = setTimeout(() => finish(test()), ms);
  });
}

export function ZappyLaunchAnimation() {
  // A remount in the same JavaScript session (Android re-creating the activity) is not a launch.
  const [alive, setAlive] = useState(() => !hasIntroPlayed());
  useEffect(() => {
    if (alive) return;
    hideSplash();
    markLaunchSettled();
  }, [alive]);
  const onDone = useCallback(() => setAlive(false), []);
  return alive ? <LaunchOverlay onDone={onDone} /> : null;
}

function LaunchOverlay({ onDone }: { onDone: () => void }) {
  const reducedMotion = useReducedMotion();
  const pathname = usePathname();
  const path = useRef(pathname);
  path.current = pathname;
  const window = useWindowDimensions();

  const [mode, setMode] = useState<Mode>('deciding');
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const origin = useRef({ x: 0, y: 0 });
  const rootRef = useRef<ComponentRef<typeof View>>(null);
  const [iconReady, setIconReady] = useState(false);
  const [tileShown, setTileShown] = useState(false);
  const [place, setPlace] = useState<LaunchPlace | null>(null);
  const spot = useRef<Awaited<ReturnType<typeof readLaunchSpot>> | undefined>(undefined);
  const [target, setTarget] = useState<Rect | null | undefined>(undefined); // undefined: not yet asked
  const [revealing, setRevealing] = useState(false);
  const finished = useRef(false);
  const started = useRef(false);

  const clock = useSharedValue(0);   // stages 1-4, in ms
  const reveal = useSharedValue(0);  // stage 5, 0 → 1
  const fade = useSharedValue(1);    // the quick exit

  const finish = useCallback(() => {
    if (finished.current) return;
    finished.current = true;
    markLaunchSettled();
    onDone();
  }, [onDone]);

  // Once per launch, from the first frame; and never stuck, whatever goes wrong.
  useEffect(() => {
    markIntroPlayed();
    headerBrandOpacity.value = 0;
    readLaunchSpot().then((s) => { spot.current = s; });
    let cancelled = false;
    const decide = (m: Mode) => { if (!cancelled) setMode((cur) => (cur === 'deciding' ? m : cur)); };
    if (reducedMotion) decide('quick');
    else {
      Promise.race([launchedToSomewhere(), new Promise<boolean>((r) => setTimeout(() => r(false), 250))])
        .then((elsewhere) => decide(elsewhere ? 'quick' : 'play'))
        .catch(() => decide('play'));
    }
    const failsafe = setTimeout(finish, FAILSAFE_MS);
    return () => {
      cancelled = true;
      clearTimeout(failsafe);
      cancelAnimation(clock);
      cancelAnimation(reveal);
      cancelAnimation(fade);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // The black overlay is on screen: now the native splash can go, with nothing between them.
  const onLayout = useCallback((e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    setSize((cur) => (cur && cur.width === width && cur.height === height ? cur : { width, height }));
    rootRef.current?.measureInWindow((x: number, y: number) => { origin.current = { x: x || 0, y: y || 0 }; });
    requestAnimationFrame(hideSplash);
  }, []);

  // A bundled image normally decodes within a frame; once the tile is on screen, never wait on it for long.
  useEffect(() => {
    if (iconReady || !tileShown) return undefined;
    const id = setTimeout(() => setIconReady(true), 150);
    return () => clearTimeout(id);
  }, [iconReady, tileShown]);

  /* ── Quick: hold black (or the still icon) until the app is there, then one fade. ── */
  useEffect(() => {
    if (mode !== 'quick' || !size) return;
    headerBrandOpacity.value = 1;
    let live = true;
    waitFor(isAppReady, MAX_HOLD_MS).then(() => {
      if (!live) return;
      setRevealing(true);
      fade.value = withTiming(0, { duration: QUICK_FADE_MS, easing: Easing.out(Easing.quad) }, (done) => { if (done) runOnJS(finish)(); });
    });
    return () => { live = false; };
  }, [mode, size, fade, finish]);

  /* ── Play: stages 1-4 on one clock, then hand over. ── */
  const onPeak = useCallback(async () => {
    await waitFor(isAppReady, MAX_HOLD_MS);
    // The flight only makes sense onto Home's header; anywhere else (sign-in, a screen opened meanwhile) it fades.
    let rect: Rect | null = null;
    if (path.current === '/' && (await waitFor(() => getBrandAnchor() != null, TARGET_WAIT_MS))) {
      rect = await new Promise<Rect | null>((resolve) => {
        const measure = getBrandAnchor();
        if (!measure) { resolve(null); return; }
        const timer = setTimeout(() => resolve(null), 300);
        measure((r) => { clearTimeout(timer); resolve(r); });
      });
    }
    const w = size?.width ?? window.width;
    const h = size?.height ?? window.height;
    const local = rect ? { ...rect, x: rect.x - origin.current.x, y: rect.y - origin.current.y } : null;
    const onScreen = local && local.width > 0 && local.height > 0 && local.y >= -1 && local.y + local.height <= h && local.x >= -1 && local.x + local.width <= w;
    if (!onScreen) headerBrandOpacity.value = 1;
    setTarget(onScreen ? local : null);
  }, [size, window.width, window.height]);

  useEffect(() => {
    if (mode !== 'play' || !size || !tileShown || !iconReady || started.current) return;
    started.current = true;
    // The next frame: the tile's first, fully transparent frame is already drawn, so stage 1's fade is seen whole.
    requestAnimationFrame(() => {
      clock.value = withTiming(TIMELINE.revealStart, { duration: TIMELINE.revealStart, easing: Easing.linear }, (done) => {
        if (done) runOnJS(onPeak)();
      });
    });
    // The place is read when it is about to show, so a profile restored meanwhile can still name it.
    // (Not cleared on re-render: it must fire exactly once; setState after unmount is a no-op.)
    setTimeout(() => setPlace(describeLaunchPlace(spot.current ?? null)), Math.max(0, TIMELINE.label.start - 80));
  }, [mode, size, tileShown, iconReady]); // eslint-disable-line react-hooks/exhaustive-deps

  // The wordmark is placed (or not) before stage 5 starts, so its first frame is already right.
  useEffect(() => {
    if (target === undefined) return;
    setRevealing(true);
    reveal.value = withTiming(1, { duration: TIMELINE.revealDuration, easing: Easing.linear }, (done) => {
      if (!done) return;
      // Same frame: the header's own logo comes back exactly under the copy.
      headerBrandOpacity.value = 1;
      runOnJS(finish)();
    });
  }, [target, reveal, finish]);

  const m = size ? introMetrics(size.width, size.height) : null;

  const backdrop = useAnimatedStyle(() => ({
    opacity: mode === 'quick' ? fade.value : 1 - easings.inOut(within(reveal.value, REVEAL.backdropOut)),
  }));
  const composition = useAnimatedStyle(() => {
    if (mode === 'quick') return { opacity: fade.value, transform: [{ scale: 1 }] };
    const p = easings.inOut(within(reveal.value, REVEAL.compositionOut));
    return { opacity: 1 - p, transform: [{ scale: mix(1, 0.88, p) }] };
  });
  const flight = useAnimatedStyle(() => {
    if (!target || !m) return { opacity: 0 };
    const r = reveal.value;
    const show = easings.out(within(r, REVEAL.brandIn));
    const move = easings.inOut(within(r, REVEAL.brandMove));
    const dx = m.cx - (target.x + target.width / 2);
    const dy = m.cy - (target.y + target.height / 2);
    return {
      opacity: show,
      transform: [
        { translateX: dx * (1 - move) },
        { translateY: dy * (1 - move) },
        { scale: mix(REVEAL.brandStartScale, 1, move) },
      ],
    };
  });

  const labelWidth = m ? Math.min(m.cx * 2 - 48, 520) : 0;

  return (
    <View
      ref={rootRef}
      onLayout={onLayout}
      style={styles.root}
      pointerEvents={revealing ? 'none' : 'auto'}
      accessibilityLabel="ZappyOne"
      importantForAccessibility={revealing ? 'no-hide-descendants' : 'auto'}
    >
      <StatusBar style={revealing ? 'auto' : 'light'} animated />
      <Animated.View style={[StyleSheet.absoluteFill, styles.black, backdrop]} />
      {m && mode !== 'deciding' ? (
        <Animated.View style={[StyleSheet.absoluteFill, composition]} pointerEvents="none">
          {mode === 'play' ? (
            <>
              <AnimatedMapSurface clock={clock} m={m} />
              <AnimatedBrandIcon clock={clock} m={m} onIconLoad={() => setIconReady(true)} onShown={() => setTileShown(true)} />
              <LocationPinAnimation clock={clock} m={m} />
              {place ? <LaunchLocationLabel clock={clock} m={m} place={place} width={labelWidth} /> : null}
            </>
          ) : reducedMotion ? (
            <AnimatedBrandIcon clock={clock} m={m} still />
          ) : null}
        </Animated.View>
      ) : null}
      {target && m ? (
        <Animated.View pointerEvents="none" style={[styles.brand, { left: target.x, top: target.y, width: target.width, height: target.height }, flight]}>
          <ZappyWordmark size={HEADER_BRAND_SIZE} />
        </Animated.View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { ...StyleSheet.absoluteFill, zIndex: 1000, elevation: 1000 },
  black: { backgroundColor: brand.black },
  brand: { position: 'absolute', justifyContent: 'center' },
});
