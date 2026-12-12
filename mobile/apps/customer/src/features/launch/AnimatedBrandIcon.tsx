/**
 * Stages 1 and 2: the official app icon on a white rounded tile, centred.
 * It fades and scales in, then the icon fades out of the tile, and the tile
 * shrinks, rounds and lifts to where the pin will hang, handing over to it.
 * The icon itself is the untouched asset: only the tile around it changes.
 */
import { Image, StyleSheet } from 'react-native';
import Animated, { useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import { TIMELINE, brand, easings, type IntroMetrics } from './animationConfig';
import { mix, progress } from './timeline';

const APP_ICON = require('../../../assets/images/icon.png');

interface Props {
  clock: SharedValue<number>;
  m: IntroMetrics;
  /** Reduced motion: the tile just sits there. */
  still?: boolean;
  onIconLoad?: () => void;
  /** The tile is laid out on screen: the clock can start without skipping its fade. */
  onShown?: () => void;
}

export function AnimatedBrandIcon({ clock, m, still = false, onIconLoad, onShown }: Props) {
  const tileStyle = useAnimatedStyle(() => {
    if (still) return { opacity: 1, transform: [{ scale: 1 }], borderRadius: m.tile * 0.22 };
    const t = clock.value;
    const appear = easings.out(progress(t, TIMELINE.iconIn.start, TIMELINE.iconIn.duration));
    const morph = easings.inOut(progress(t, TIMELINE.morph.start, TIMELINE.morph.duration));
    const handover = progress(t, TIMELINE.pinCrossfade.start, TIMELINE.pinCrossfade.duration);
    return {
      opacity: appear * (1 - handover),
      borderRadius: m.tile * mix(0.22, 0.4, morph),
      transform: [
        { translateY: m.tileLift * morph },
        { scale: mix(0.86, 1, appear) * mix(1, 0.4, morph) },
      ],
    };
  });

  const iconStyle = useAnimatedStyle(() => {
    if (still) return { opacity: 1 };
    const out = progress(clock.value, TIMELINE.iconOut.start, TIMELINE.iconOut.duration);
    return { opacity: 1 - easings.out(out) };
  });

  return (
    <Animated.View
      pointerEvents="none"
      onLayout={onShown}
      style={[
        styles.tile,
        { width: m.tile, height: m.tile, left: m.cx - m.tile / 2, top: m.cy - m.tile / 2 },
        tileStyle,
      ]}
    >
      <Animated.View style={[styles.fill, iconStyle]}>
        <Image
          source={APP_ICON}
          style={{ width: m.tile * 0.8, height: m.tile * 0.8 }}
          resizeMode="contain"
          onLoad={onIconLoad}
          onError={onIconLoad}
          accessibilityIgnoresInvertColors
        />
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  tile: { position: 'absolute', backgroundColor: brand.white, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
  fill: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center' },
});
