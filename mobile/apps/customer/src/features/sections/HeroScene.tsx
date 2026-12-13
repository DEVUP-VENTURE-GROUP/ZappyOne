/**
 * The moving layer behind each section's hero, drawn in code so it costs no
 * download and stays sharp at any size:
 *
 *   cleaning  foam bubbles rising and swaying
 *   wash      two water bands rolling, with falling drops
 *   repair    a blueprint grid with a slowly turning gear
 *   beauty    gold rings turning and sparkles that glint
 *
 * One clock per scene drives every part. It runs only while the scene is
 * `active` (its tab focused and the hero on screen) and freezes where it is
 * otherwise: the four section tabs stay mounted, so idle loops would add up.
 * Reduced motion: a still frame.
 * Decorative only, hidden from screen readers.
 */
import { createContext, useContext, useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, { Easing, cancelAnimation, useAnimatedStyle, useReducedMotion, useSharedValue, withRepeat, withSequence, withTiming, type SharedValue } from 'react-native-reanimated';
import Svg, { Circle, G, Line, Path } from 'react-native-svg';
import type { SectionKey } from './sectionCatalog';

const Running = createContext(true);

function useClock(period: number) {
  const reduced = useReducedMotion();
  const running = useContext(Running);
  const t = useSharedValue(0.35);
  useEffect(() => {
    if (reduced || !running) return undefined;
    // Resume from where it froze: finish this lap, then loop 0 → 1 for ever.
    const from = t.value % 1;
    const lap = withSequence(withTiming(0, { duration: 0 }), withTiming(1, { duration: period, easing: Easing.linear }));
    t.value = withSequence(withTiming(1, { duration: (1 - from) * period, easing: Easing.linear }), withRepeat(lap, -1, false));
    return () => cancelAnimation(t);
  }, [reduced, running, period, t]);
  return t;
}

/* ---------- cleaning ---------- */
const BUBBLES = [
  { x: 0.08, r: 16, o: 0.0 }, { x: 0.2, r: 9, o: 0.55 }, { x: 0.33, r: 22, o: 0.3 }, { x: 0.47, r: 11, o: 0.8 },
  { x: 0.58, r: 7, o: 0.15 }, { x: 0.7, r: 18, o: 0.65 }, { x: 0.86, r: 12, o: 0.4 }, { x: 0.94, r: 26, o: 0.9 },
];
function Bubble({ clock, x, r, o, w, h }: { clock: SharedValue<number>; x: number; r: number; o: number; w: number; h: number }) {
  const style = useAnimatedStyle(() => {
    const p = (clock.value + o) % 1;
    return {
      opacity: p < 0.1 ? p * 10 : p > 0.85 ? (1 - p) / 0.15 : 1,
      transform: [{ translateX: x * w + Math.sin((p + o) * Math.PI * 4) * 8 - r }, { translateY: h + r - p * (h + 2 * r) }],
    };
  });
  return (
    <Animated.View style={[styles.abs, style]}>
      <Svg width={r * 2} height={r * 2}>
        <Circle cx={r} cy={r} r={r - 1} fill="rgba(255,255,255,0.35)" stroke="rgba(255,255,255,0.9)" strokeWidth={1.2} />
        <Circle cx={r * 0.65} cy={r * 0.6} r={r * 0.22} fill="rgba(255,255,255,0.95)" />
      </Svg>
    </Animated.View>
  );
}
function CleaningScene({ w, h }: { w: number; h: number }) {
  const clock = useClock(9000);
  return <>{BUBBLES.map((b, i) => <Bubble key={i} clock={clock} {...b} w={w} h={h} />)}</>;
}

/* ---------- wash ---------- */
const wave = (w: number, amp: number, len: number, y: number, h: number) => {
  let d = `M0 ${y}`;
  for (let x = 0; x <= w * 2; x += len) d += ` q ${len / 4} ${-amp} ${len / 2} 0 t ${len / 2} 0`;
  return `${d} L ${w * 2} ${h} L 0 ${h} Z`;
};
function Band({ clock, w, h, y, amp, color, speed }: { clock: SharedValue<number>; w: number; h: number; y: number; amp: number; color: string; speed: number }) {
  const len = w / 2;
  const style = useAnimatedStyle(() => ({ transform: [{ translateX: -((clock.value * speed) % 1) * len }] }));
  return (
    <Animated.View style={[styles.abs, style]}>
      <Svg width={w * 2} height={h}><Path d={wave(w, amp, len, y, h)} fill={color} /></Svg>
    </Animated.View>
  );
}
const DROPS = [{ x: 0.12, o: 0 }, { x: 0.3, o: 0.45 }, { x: 0.52, o: 0.2 }, { x: 0.74, o: 0.7 }, { x: 0.9, o: 0.35 }];
function Drop({ clock, x, o, w, h }: { clock: SharedValue<number>; x: number; o: number; w: number; h: number }) {
  const style = useAnimatedStyle(() => {
    const p = (clock.value * 2 + o) % 1;
    return { opacity: p < 0.15 ? p / 0.15 : 1 - p, transform: [{ translateX: x * w }, { translateY: -20 + p * h * 0.75 }] };
  });
  return (
    <Animated.View style={[styles.abs, style]}>
      <Svg width={10} height={14}><Path d="M5 0 C5 0 0 7 0 9.5 A5 5 0 0 0 10 9.5 C10 7 5 0 5 0Z" fill="rgba(160,220,255,0.75)" /></Svg>
    </Animated.View>
  );
}
function WashScene({ w, h }: { w: number; h: number }) {
  const clock = useClock(7000);
  return (
    <>
      {DROPS.map((d, i) => <Drop key={i} clock={clock} {...d} w={w} h={h} />)}
      <Band clock={clock} w={w} h={h} y={h - 44} amp={10} color="rgba(95,212,255,0.20)" speed={1} />
      <Band clock={clock} w={w} h={h} y={h - 26} amp={7} color="rgba(255,255,255,0.14)" speed={2} />
    </>
  );
}

/* ---------- repair ---------- */
const gearPath = (r: number, teeth: number) => {
  const pts: string[] = [];
  for (let i = 0; i < teeth * 2; i++) {
    const a0 = (i / (teeth * 2)) * Math.PI * 2;
    const a1 = ((i + 1) / (teeth * 2)) * Math.PI * 2;
    const rr = i % 2 === 0 ? r : r * 0.8;
    pts.push(`${i ? 'L' : 'M'}${(Math.cos(a0) * rr).toFixed(2)} ${(Math.sin(a0) * rr).toFixed(2)} L${(Math.cos(a1) * rr).toFixed(2)} ${(Math.sin(a1) * rr).toFixed(2)}`);
  }
  return `${pts.join(' ')} Z`;
};
function Gear({ clock, size, x, y, teeth, dir }: { clock: SharedValue<number>; size: number; x: number; y: number; teeth: number; dir: 1 | -1 }) {
  const style = useAnimatedStyle(() => ({ transform: [{ translateX: x }, { translateY: y }, { rotate: `${dir * clock.value * 360}deg` }] }));
  const r = size / 2;
  return (
    <Animated.View style={[styles.abs, { width: size, height: size }, style]}>
      <Svg width={size} height={size} viewBox={`${-r} ${-r} ${size} ${size}`}>
        <Path d={gearPath(r - 1, teeth)} fill="none" stroke="rgba(255,255,255,0.28)" strokeWidth={1.4} />
        <Circle r={r * 0.32} fill="none" stroke="rgba(255,255,255,0.28)" strokeWidth={1.4} />
      </Svg>
    </Animated.View>
  );
}
function RepairScene({ w, h }: { w: number; h: number }) {
  const clock = useClock(24000);
  const step = 22;
  const lines = [];
  for (let x = step; x < w; x += step) lines.push(<Line key={`v${x}`} x1={x} y1={0} x2={x} y2={h} stroke="rgba(255,255,255,0.08)" strokeWidth={x % (step * 4) === 0 ? 1.2 : 0.6} />);
  for (let y = step; y < h; y += step) lines.push(<Line key={`h${y}`} x1={0} y1={y} x2={w} y2={y} stroke="rgba(255,255,255,0.08)" strokeWidth={y % (step * 4) === 0 ? 1.2 : 0.6} />);
  return (
    <>
      <Svg width={w} height={h} style={styles.abs}>
        <G>{lines}</G>
        <Line x1={w * 0.06} y1={h - 18} x2={w * 0.44} y2={h - 18} stroke="rgba(255,138,0,0.55)" strokeWidth={1.2} strokeDasharray="4 4" />
      </Svg>
      <Gear clock={clock} size={110} x={w * 0.52} y={-24} teeth={12} dir={1} />
      <Gear clock={clock} size={64} x={w * 0.52 + 92} y={62} teeth={8} dir={-1} />
    </>
  );
}

/* ---------- beauty ---------- */
const SPARKS = [{ x: 0.1, y: 0.3, o: 0 }, { x: 0.42, y: 0.12, o: 0.33 }, { x: 0.6, y: 0.62, o: 0.66 }, { x: 0.88, y: 0.22, o: 0.5 }, { x: 0.25, y: 0.78, o: 0.15 }];
function Spark({ clock, x, y, o, w, h }: { clock: SharedValue<number>; x: number; y: number; o: number; w: number; h: number }) {
  const style = useAnimatedStyle(() => {
    const p = (clock.value * 3 + o) % 1;
    const glint = Math.sin(p * Math.PI);
    return { opacity: 0.2 + glint * 0.8, transform: [{ translateX: x * w }, { translateY: y * h }, { scale: 0.6 + glint * 0.5 }] };
  });
  return (
    <Animated.View style={[styles.abs, style]}>
      <Svg width={14} height={14}><Path d="M7 0 L8.4 5.6 L14 7 L8.4 8.4 L7 14 L5.6 8.4 L0 7 L5.6 5.6 Z" fill="#C9A35A" /></Svg>
    </Animated.View>
  );
}
function Ring({ clock, size, x, y, dir }: { clock: SharedValue<number>; size: number; x: number; y: number; dir: 1 | -1 }) {
  const style = useAnimatedStyle(() => ({ transform: [{ translateX: x }, { translateY: y }, { rotate: `${dir * clock.value * 360}deg` }] }));
  const r = size / 2;
  return (
    <Animated.View style={[styles.abs, style]}>
      <Svg width={size} height={size}>
        <Circle cx={r} cy={r} r={r - 2} fill="none" stroke="rgba(201,163,90,0.45)" strokeWidth={1.5} strokeDasharray="2 7" />
        <Circle cx={r} cy={2} r={3} fill="#C9A35A" />
      </Svg>
    </Animated.View>
  );
}
function BeautyScene({ w, h }: { w: number; h: number }) {
  const clock = useClock(30000);
  return (
    <>
      <Ring clock={clock} size={220} x={w - 190} y={-40} dir={1} />
      <Ring clock={clock} size={150} x={w - 150} y={0} dir={-1} />
      {SPARKS.map((s, i) => <Spark key={i} clock={clock} {...s} w={w} h={h} />)}
    </>
  );
}

export function HeroScene({ kind, width, height, active = true }: { kind: SectionKey; width: number; height: number; active?: boolean }) {
  if (!width || !height) return null;
  return (
    <Running.Provider value={active}>
      <View style={[StyleSheet.absoluteFill, styles.clip]} pointerEvents="none" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
        {kind === 'cleaning' ? <CleaningScene w={width} h={height} />
          : kind === 'wash' ? <WashScene w={width} h={height} />
            : kind === 'repair' ? <RepairScene w={width} h={height} />
              : <BeautyScene w={width} h={height} />}
      </View>
    </Running.Provider>
  );
}

const styles = StyleSheet.create({
  abs: { position: 'absolute', left: 0, top: 0 },
  clip: { overflow: 'hidden' },
});
