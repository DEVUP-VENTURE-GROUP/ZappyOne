/**
 * Home's hero art: everything ZappyOne does, in one arched window, the same
 * family as the section heroes (Cleaning's arch, Beauty's framed photos).
 *
 * A wide tile under the arch and two below it, each a real catalog category
 * photo. The tiles take turns: every few seconds one crossfades to its next
 * category, so over a few seconds the window walks through cleaning, wash,
 * beauty, repairs, pets, painting, errands, tutors, family care and
 * groceries. The wide tile names what it shows.
 *
 * Still when it is off-screen, its tab isn't focused, or Reduce Motion is on.
 */
import { useEffect, useState } from 'react';
import { Image, StyleSheet, View, type ImageSourcePropType, type StyleProp, type ViewStyle } from 'react-native';
import Animated, { FadeIn, FadeOut, useReducedMotion } from 'react-native-reanimated';
import { useIsFocused } from 'expo-router';
import { Text } from '@zappy/ui/components';
import { artSource } from '../../lib/art';

export const HOME_ART_W = 132;
export const HOME_ART_H = 168;

type Tile = { label: string; path: string };
// Each tile has its own categories, so no photo shows twice at once.
const MAIN: Tile[] = [
  { label: 'Cleaning', path: '/areas/home_daily_help.jpg' },
  { label: 'Car wash', path: '/areas/vehicles.jpg' },
  { label: 'Beauty', path: '/areas/beauty_care.jpg' },
  { label: 'Phone repair', path: '/areas/electronics.jpg' },
];
const LEFT: Tile[] = [
  { label: 'Pet care', path: '/areas/pet_services.jpg' },
  { label: 'Plumbing & fixes', path: '/areas/home_services.jpg' },
  { label: 'Errands', path: '/areas/errands_pickup.jpg' },
];
const RIGHT: Tile[] = [
  { label: 'Painting', path: '/areas/specialist_home.jpg' },
  { label: 'Tutors', path: '/areas/local_pros.jpg' },
  { label: 'Family care', path: '/areas/family_assist.jpg' },
  { label: 'Groceries', path: '/areas/helping_services.jpg' },
];
const TILES = [MAIN, LEFT, RIGHT];
const STEP_MS = 2200; // one tile changes per step, in turn

const src = (path: string) => artSource(path) as ImageSourcePropType;

function Cell({ tiles, index, style, named }: { tiles: Tile[]; index: number; style: StyleProp<ViewStyle>; named?: boolean }) {
  const tile = tiles[index % tiles.length];
  return (
    <View style={[styles.cell, style]}>
      <Animated.View key={tile.path} entering={FadeIn.duration(650)} exiting={FadeOut.duration(650)} style={StyleSheet.absoluteFill}>
        <Image source={src(tile.path)} style={styles.fill} resizeMode="cover" />
        {named ? (
          <View style={styles.chip}>
            <Text variant="caption" weight="extrabold" color="#08265F" style={styles.chipText}>{tile.label}</Text>
          </View>
        ) : null}
      </Animated.View>
    </View>
  );
}

export function HomeHeroArt({ active }: { active: boolean }) {
  const focused = useIsFocused();
  const reduced = useReducedMotion();
  const running = active && focused && !reduced;
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!running) return undefined;
    const id = setInterval(() => setTick((t) => t + 1), STEP_MS);
    return () => clearInterval(id);
  }, [running]);

  // Step n advances tile n % 3; each tile's position is how many turns it has had.
  const turns = (k: number) => Math.floor((tick + (TILES.length - 1 - k)) / TILES.length);

  return (
    <View style={styles.box} accessibilityRole="image"
      accessibilityLabel="Photos of ZappyOne services: cleaning, car wash, beauty, repairs, pet care, painting, errands, tutors, family care and groceries">
      <View style={styles.arch}>
        <Cell tiles={MAIN} index={turns(0)} style={styles.main} named />
        <View style={styles.row}>
          <Cell tiles={LEFT} index={turns(1)} style={[styles.small, styles.smallL]} />
          <Cell tiles={RIGHT} index={turns(2)} style={[styles.small, styles.smallR]} />
        </View>
      </View>
    </View>
  );
}

const GAP = 3;
const styles = StyleSheet.create({
  box: { width: HOME_ART_W, height: HOME_ART_H },
  arch: {
    flex: 1, gap: GAP, padding: GAP, backgroundColor: '#FFFFFF', overflow: 'hidden',
    borderTopLeftRadius: HOME_ART_W / 2, borderTopRightRadius: HOME_ART_W / 2, borderBottomLeftRadius: 20, borderBottomRightRadius: 20,
  },
  cell: { overflow: 'hidden', backgroundColor: '#DCE7FB' },
  main: { flex: 1.45, borderTopLeftRadius: (HOME_ART_W - GAP * 2) / 2, borderTopRightRadius: (HOME_ART_W - GAP * 2) / 2, borderBottomLeftRadius: 6, borderBottomRightRadius: 6 },
  row: { flex: 1, flexDirection: 'row', gap: GAP },
  small: { flex: 1, borderRadius: 6 },
  smallL: { borderBottomLeftRadius: 17 },
  smallR: { borderBottomRightRadius: 17 },
  fill: { width: '100%', height: '100%' },
  chip: { position: 'absolute', left: 6, bottom: 6, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.94)' },
  chipText: { fontSize: 10.5, lineHeight: 13 },
});
