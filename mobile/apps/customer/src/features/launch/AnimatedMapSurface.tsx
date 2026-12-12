/**
 * Stage 3: a small round patch of dark map under the pin. A few roads and
 * blocks at very low contrast, drawn once as vectors: no map tiles, no network,
 * nothing that costs a frame. It fades and grows in as the pin falls.
 */
import { memo } from 'react';
import { StyleSheet } from 'react-native';
import Svg, { ClipPath, Defs, Ellipse, G, Line, Rect } from 'react-native-svg';
import Animated, { useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import { TIMELINE, easings, introInk, type IntroMetrics } from './animationConfig';
import { mix, progress } from './timeline';

// A fixed street pattern in a 200 × 134 box: two crossing avenues, two lanes, a few buildings.
const ROADS: Array<[number, number, number, number, number]> = [
  [6, 72, 196, 112, 5], // x1 y1 x2 y2 width
  [30, 128, 186, 52, 5],
  [118, 0, 96, 134, 3.2],
  [0, 46, 200, 58, 2.4],
];
const BLOCKS: Array<[number, number, number, number]> = [
  [34, 40, 22, 14], [70, 28, 16, 12], [138, 26, 20, 13], [160, 60, 14, 10],
  [42, 88, 18, 12], [132, 84, 16, 12], [150, 98, 20, 13], [66, 104, 14, 10],
  [92, 64, 12, 9], [16, 64, 12, 9],
];

const MapArt = memo(function MapArt({ width, height }: { width: number; height: number }) {
  return (
    <Svg width={width} height={height} viewBox="0 0 200 134">
      <Defs>
        <ClipPath id="launch-map">
          <Ellipse cx={100} cy={67} rx={99} ry={66} />
        </ClipPath>
      </Defs>
      <Ellipse cx={100} cy={67} rx={99} ry={66} fill={introInk.mapFill} />
      <G clipPath="url(#launch-map)">
        {BLOCKS.map(([x, y, w, h], i) => <Rect key={`b${i}`} x={x} y={y} width={w} height={h} rx={1.5} fill={introInk.mapBlock} />)}
        {ROADS.map(([x1, y1, x2, y2, w], i) => <Line key={`r${i}`} x1={x1} y1={y1} x2={x2} y2={y2} stroke={introInk.mapRoad} strokeWidth={w} strokeLinecap="round" />)}
      </G>
      <Ellipse cx={100} cy={67} rx={99} ry={66} fill="none" stroke={introInk.mapEdge} strokeWidth={1.2} />
    </Svg>
  );
});

export function AnimatedMapSurface({ clock, m }: { clock: SharedValue<number>; m: IntroMetrics }) {
  const style = useAnimatedStyle(() => {
    const p = easings.out(progress(clock.value, TIMELINE.mapIn.start, TIMELINE.mapIn.duration));
    return { opacity: p, transform: [{ scale: mix(0.82, 1, p) }] };
  });
  return (
    <Animated.View
      pointerEvents="none"
      style={[styles.map, { width: m.mapW, height: m.mapH, left: m.cx - m.mapW / 2, top: m.mapCy - m.mapH / 2 }, style]}
    >
      <MapArt width={m.mapW} height={m.mapH} />
    </Animated.View>
  );
}

const styles = StyleSheet.create({ map: { position: 'absolute' } });
