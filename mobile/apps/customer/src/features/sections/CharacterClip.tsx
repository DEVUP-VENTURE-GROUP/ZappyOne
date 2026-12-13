/**
 * A character that really moves: one of ZappyOne's own character animations
 * (assets/web/characters/*.mp4, re-encoded as a silent, seamlessly looping
 * animated WebP, see docs/redesign/ASSET_MANIFEST.md), drawn by Skia.
 *
 * Plays only when it can be seen: its screen is focused, the app is in the
 * foreground, the caller says it is on screen (`active`), and the person has
 * not asked for reduced motion. Otherwise it holds its current frame. Until the
 * first frame is decoded, and if decoding ever fails, the still poster (the
 * clip's own first frame) shows instead, so there is never an empty box.
 */
import { Component, useEffect, useState, type ReactNode } from 'react';
import { AppState, Image, StyleSheet, View, type ImageSourcePropType, type LayoutChangeEvent, type StyleProp, type ViewStyle } from 'react-native';
import { useIsFocused } from 'expo-router';
import { useReducedMotion, useSharedValue } from 'react-native-reanimated';
import { Canvas, Image as SkImage, useAnimatedImageValue } from '@shopify/react-native-skia';
import { CLIPS, type ClipKey } from './characters';

class PosterOnError extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

function Frames({ clip, width, height, play, fit }: { clip: ClipKey; width: number; height: number; play: boolean; fit: 'cover' | 'contain' }) {
  const paused = useSharedValue(!play);
  useEffect(() => { paused.value = !play; }, [play, paused]);
  const frame = useAnimatedImageValue(CLIPS[clip].motion, paused);
  return (
    <Canvas style={{ width, height }} pointerEvents="none">
      <SkImage image={frame} x={0} y={0} width={width} height={height} fit={fit} />
    </Canvas>
  );
}

function useForeground() {
  const [fg, setFg] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => setFg(s === 'active'));
    return () => sub.remove();
  }, []);
  return fg;
}

export function CharacterClip({ clip, style, active = true, fit = 'cover', label }: {
  clip: ClipKey; style?: StyleProp<ViewStyle>; active?: boolean; fit?: 'cover' | 'contain'; label?: string;
}) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  const focused = useIsFocused();
  const foreground = useForeground();
  const reduced = useReducedMotion();
  const play = active && focused && foreground && !reduced;
  const poster: ImageSourcePropType = CLIPS[clip].poster;
  const onLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    setSize((p) => (Math.abs(p.w - width) < 0.5 && Math.abs(p.h - height) < 0.5 ? p : { w: width, h: height }));
  };
  const still = <Image source={poster} style={StyleSheet.absoluteFill} resizeMode={fit} />;
  return (
    <View style={[styles.box, style]} onLayout={onLayout} accessible={!!label} accessibilityRole="image" accessibilityLabel={label}>
      {still}
      {size.w > 0 && size.h > 0 ? (
        <PosterOnError fallback={null}>
          <View style={StyleSheet.absoluteFill}>
            <Frames clip={clip} width={size.w} height={size.h} play={play} fit={fit} />
          </View>
        </PosterOnError>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { overflow: 'hidden', backgroundColor: '#E4E5E7' },
});
