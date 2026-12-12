/**
 * Stages 2 and 3: the location pin, in the brand's blue with the logo's orange
 * at its heart. It takes over from the shrunken tile in the same spot, then
 * falls onto the map with one small squash and rebound, and stays put.
 */
import { memo } from 'react';
import { StyleSheet } from 'react-native';
import Svg, { Circle, Path } from 'react-native-svg';
import Animated, { useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import { TIMELINE, brand, easings, type IntroMetrics } from './animationConfig';
import { mix, progress } from './timeline';

// 48 × 60 box; the tip is at (24, 58).
const PinArt = memo(function PinArt({ width, height }: { width: number; height: number }) {
  return (
    <Svg width={width} height={height} viewBox="0 0 48 60">
      <Path d="M24 2C12.4 2 3 11.3 3 22.8 3 38.4 24 58 24 58s21-19.6 21-35.2C45 11.3 35.6 2 24 2Z" fill={brand.blue} />
      <Circle cx={24} cy={22.5} r={8.6} fill={brand.white} />
      <Circle cx={24} cy={22.5} r={4.3} fill={brand.orange} />
    </Svg>
  );
});

export function LocationPinAnimation({ clock, m }: { clock: SharedValue<number>; m: IntroMetrics }) {
  const style = useAnimatedStyle(() => {
    const t = clock.value;
    const appear = easings.out(progress(t, TIMELINE.pinCrossfade.start, TIMELINE.pinCrossfade.duration));
    const fall = easings.fall(progress(t, TIMELINE.pinDrop.start, TIMELINE.pinDrop.duration));
    const s = progress(t, TIMELINE.pinSettle.start, TIMELINE.pinSettle.duration);
    // One settle: a squash on contact that springs back, and a 3-4 pt rebound that comes down again.
    const squash = Math.sin(Math.PI * Math.min(s / 0.35, 1));
    const bump = Math.sin(Math.PI * easings.settle(progress(s, 0.22, 0.78)));
    return {
      opacity: appear,
      transform: [
        { translateY: -m.drop * (1 - fall) - bump * 3.5 * m.u },
        { scaleX: mix(0.7, 1, appear) * (1 + squash * 0.06) },
        { scaleY: mix(0.7, 1, appear) * (1 - squash * 0.08) },
      ],
    };
  });
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        styles.pin,
        // Squash from the tip, so it stays planted on the map.
        { width: m.pinW, height: m.pinH, left: m.cx - m.pinW / 2, top: m.pinRestCy - m.pinH / 2, transformOrigin: 'bottom' },
        style,
      ]}
    >
      <PinArt width={m.pinW} height={m.pinH} />
    </Animated.View>
  );
}

const styles = StyleSheet.create({ pin: { position: 'absolute' } });
