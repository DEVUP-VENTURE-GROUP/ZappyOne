/**
 * Stage 4: where the pro will come to, under the map. "Serving at" small and
 * green, the place large and white, its address small and grey, each line
 * fading up after the one before. With no remembered place it says so plainly
 * and asks for one; it never names a place it doesn't have.
 */
import { StyleSheet, Text, View } from 'react-native';
import { isLoaded } from 'expo-font';
import Animated, { useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import { TIMELINE, easings, introInk, type IntroMetrics } from './animationConfig';
import type { LaunchPlace } from './launchPlace';
import { progress } from './timeline';

function useLine(clock: SharedValue<number>, index: number) {
  return useAnimatedStyle(() => {
    const p = easings.out(progress(clock.value, TIMELINE.label.start + index * TIMELINE.label.stagger, TIMELINE.label.duration));
    return { opacity: p, transform: [{ translateY: (1 - p) * 8 }] };
  });
}

// Figtree once the app has loaded it (it has by stage 4 on every normal launch); the system face otherwise, never a missing-font warning.
const face = (name: string, weight: '400' | '600' | '700') => (isLoaded(name) ? { fontFamily: name } : { fontWeight: weight });

export function LaunchLocationLabel({ clock, m, place, width }: { clock: SharedValue<number>; m: IntroMetrics; place: LaunchPlace; width: number }) {
  const first = useLine(clock, 0);
  const second = useLine(clock, 1);
  const third = useLine(clock, 2);
  const u = m.u;
  const lines = place.kind === 'place'
    ? [
      { key: 'eyebrow', text: place.eyebrow, style: [styles.eyebrow, { fontSize: 15 * u }, face('Figtree-SemiBold', '600')] },
      { key: 'title', text: place.title, style: [styles.title, { fontSize: 27 * u }, face('Figtree-Bold', '700')] },
      { key: 'detail', text: place.detail, style: [styles.detail, { fontSize: 15.5 * u }, face('Figtree-Regular', '400')] },
    ]
    : [
      { key: 'title', text: place.title, style: [styles.title, { fontSize: 24 * u }, face('Figtree-Bold', '700')] },
      { key: 'detail', text: place.detail, style: [styles.detail, { fontSize: 15.5 * u }, face('Figtree-Regular', '400')] },
    ];
  const anim = [first, second, third];
  return (
    <View
      pointerEvents="none"
      accessible
      accessibilityLiveRegion="polite"
      accessibilityLabel={lines.map((l) => l.text).filter(Boolean).join('. ')}
      style={[styles.wrap, { top: m.labelTop, width, left: (m.cx * 2 - width) / 2 }]}
    >
      {lines.map((l, i) => (l.text ? (
        <Animated.View key={l.key} style={anim[i]}>
          <Text style={l.style} numberOfLines={l.key === 'detail' ? 2 : 1} maxFontSizeMultiplier={1.3}>{l.text}</Text>
        </Animated.View>
      ) : null))}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', alignItems: 'center', gap: 6 },
  eyebrow: { color: introInk.eyebrow, textAlign: 'center' },
  title: { color: introInk.title, textAlign: 'center', letterSpacing: -0.3 },
  detail: { color: introInk.detail, textAlign: 'center' },
});
