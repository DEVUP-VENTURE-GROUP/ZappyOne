/**
 * Home's section selector: a horizontal rail into Cleaning, Wash, Repair,
 * Stores and Beauty, each with its own real art and, for service sections,
 * how many of its services can be booked at this address.
 *
 * A capsule slides to the chosen item (measured positions, shared values; no
 * fixed offsets), then the section opens. The rail remembers where you went,
 * so coming back to Home finds the capsule there and that item in view.
 * One tap opens one screen: further taps are ignored until Home is back in focus.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import Animated, { Easing, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated';
import { Text } from '@zappy/ui/components';
import { ink, slate, zappy } from '@zappy/ui/theme/colors';
import { spacing } from '@zappy/ui/theme/spacing';
import { artSource } from '../../lib/art';
import { availabilityOf, type AreaAnswer } from '../sections/availability';
import { CLIPS, SECTION_THUMB } from '../sections/characters';
import { SECTIONS, sectionCodes, type SectionKey } from '../sections/sectionCatalog';
import { StorefrontArt } from './StorefrontArt';

type RailKey = SectionKey | 'stores';
const ORDER: { key: RailKey; label: string; route: string }[] = [
  { key: 'cleaning', label: 'Cleaning', route: '/cleaning' },
  { key: 'wash', label: 'Wash', route: '/wash' },
  { key: 'repair', label: 'Repair', route: '/repairs' },
  { key: 'stores', label: 'Stores', route: '/stores' },
  { key: 'beauty', label: 'Beauty', route: '/beauty' },
];
const ITEM_W = 84;
const EASE = Easing.bezier(0.22, 1, 0.36, 1);

// Where the customer last went from the rail, for this app session.
let remembered: RailKey = 'cleaning';

interface CatalogDomain { code: string; services: { code: string; path: string; hasProviders?: boolean }[] }

function Thumb({ k }: { k: RailKey }) {
  const t = SECTION_THUMB[k];
  if (k === 'stores') return <View style={[styles.thumb, styles.storeThumb]}><StorefrontArt width={50} /></View>;
  const src = t.clip ? CLIPS[t.clip].poster : t.photo || artSource(t.servicePath);
  return <View style={styles.thumb}>{src ? <Image source={src} style={styles.img} resizeMode="cover" /> : null}</View>;
}

export function SectionRail({ domains, svc }: { domains: CatalogDomain[]; svc?: { status?: 'available' | 'not_here' | 'closed_now'; lines?: { code: string }[] } | null }) {
  const router = useRouter();
  const reduced = useReducedMotion();
  const [active, setActive] = useState<RailKey>(remembered);
  const layouts = useRef<Partial<Record<RailKey, { x: number; w: number }>>>({});
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const viewport = useRef({ w: 0, x: 0 });
  const busy = useRef(false);
  const capX = useSharedValue(0);
  const capW = useSharedValue(0);
  const placed = useRef(false);

  const counts = useMemo(() => {
    const byCode = new Map(domains.flatMap((d) => d.services.map((s) => [s.code, s] as const)));
    const area: AreaAnswer | null = svc?.status ? { status: svc.status, liveCodes: new Set((svc.lines || []).map((l) => l.code)) } : null;
    const out: Partial<Record<RailKey, number>> = {};
    // No catalog (still loading, or it failed): say nothing rather than "Coming soon".
    if (!byCode.size) return out;
    for (const k of ['cleaning', 'wash', 'repair', 'beauty'] as SectionKey[]) {
      out[k] = sectionCodes(SECTIONS[k]).map((c) => byCode.get(c)).filter((s): s is NonNullable<typeof s> => !!s && availabilityOf(s, area, null) === 'AVAILABLE').length;
    }
    return out;
  }, [domains, svc]);

  const moveTo = useCallback((k: RailKey, animate: boolean) => {
    const l = layouts.current[k];
    if (!l) return;
    const cfg = { duration: animate && !reduced ? 320 : 0, easing: EASE };
    capX.value = withTiming(l.x, cfg);
    capW.value = withTiming(l.w, cfg);
    // Keep the chosen item in view.
    const { w, x } = viewport.current;
    if (w && (l.x < x || l.x + l.w > x + w)) scroller.current?.scrollTo({ x: Math.max(0, l.x - (w - l.w) / 2), animated: animate && !reduced });
  }, [capX, capW, reduced]);

  // Back on Home: the rail can be used again, and shows where they went.
  useFocusEffect(useCallback(() => { busy.current = false; setActive(remembered); }, []));
  useEffect(() => { moveTo(active, placed.current); }, [active, moveTo]);

  const onItemLayout = (k: RailKey) => (e: LayoutChangeEvent) => {
    const { x, width } = e.nativeEvent.layout;
    layouts.current[k] = { x, w: width };
    if (k === active && !placed.current) { moveTo(k, false); placed.current = true; }
  };

  function choose(item: (typeof ORDER)[number]) {
    if (busy.current) return;
    busy.current = true;
    remembered = item.key;
    setActive(item.key);
    // The capsule arrives, then the section opens (bottom bar follows the route).
    setTimeout(() => router.navigate(item.route as never), reduced ? 0 : 200);
  }

  const capsule = useAnimatedStyle(() => ({ transform: [{ translateX: capX.value }], width: capW.value }));
  const underline = useAnimatedStyle(() => ({ transform: [{ translateX: capX.value + capW.value / 2 - 12 }] }));

  return (
    <View style={styles.wrap}>
      <Text variant="heading3" weight="extrabold" accessibilityRole="header">Explore ZappyOne</Text>
      <ScrollView ref={scroller} horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.rail}
        onLayout={(e) => { viewport.current.w = e.nativeEvent.layout.width; }}
        onScroll={(e) => { viewport.current.x = e.nativeEvent.contentOffset.x; }} scrollEventThrottle={32}
        accessibilityRole="tablist">
        <Animated.View style={[styles.capsule, capsule]} pointerEvents="none" />
        <Animated.View style={[styles.underline, underline]} pointerEvents="none" />
        {ORDER.map((item) => {
          const on = item.key === active;
          const n = counts[item.key as SectionKey];
          const caption = item.key === 'stores' ? 'Local shops' : n == null ? '' : n ? `${n} open here` : 'Coming soon';
          return (
            <Pressable key={item.key} onLayout={onItemLayout(item.key)} onPress={() => choose(item)}
              accessibilityRole="tab" accessibilityState={{ selected: on }} accessibilityLabel={`${item.label}${caption ? `, ${caption}` : ''}`} accessibilityHint="Opens this section"
              style={styles.item}>
              <Thumb k={item.key} />
              <Text variant="bodySmall" weight={on ? 'extrabold' : 'bold'} color={on ? zappy[700] : ink[900]}>{item.label}</Text>
              <Text variant="caption" color={ink[500]} numberOfLines={1} style={styles.caption}>{caption}</Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: spacing.md },
  rail: { gap: 6, paddingVertical: 6, paddingRight: spacing.base },
  capsule: { position: 'absolute', top: 0, bottom: 0, left: 0, borderRadius: 22, backgroundColor: zappy[50], borderWidth: 1, borderColor: '#C9DBFF' },
  underline: { position: 'absolute', bottom: 0, left: 0, width: 24, height: 3, borderRadius: 2, backgroundColor: '#0755D9' },
  item: { width: ITEM_W, alignItems: 'center', gap: 4, paddingTop: 8, paddingBottom: 12 },
  thumb: { width: 60, height: 60, borderRadius: 18, overflow: 'hidden', backgroundColor: slate[100] },
  storeThumb: { alignItems: 'center', justifyContent: 'center', backgroundColor: '#EAF1FF' },
  img: { width: '100%', height: '100%' },
  caption: { fontSize: 11 },
});
