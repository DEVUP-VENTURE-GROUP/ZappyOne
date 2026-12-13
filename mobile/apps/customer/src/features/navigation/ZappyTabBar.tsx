/**
 * The bottom bar: six destinations (ZO, Cleaning, Wash, Repair, Stores,
 * Beauty) on one floating bar, the same on iOS and Android.
 *
 * The selected tab sits in a capsule that slides between tabs (positions are
 * measured, never assumed), and its icon lifts slightly. The bar's own size
 * never changes, so nothing jumps. On a route without a tab (Profile,
 * Bookings, All services, Track) the capsule fades out rather than pointing at
 * the wrong tab.
 */
import { useEffect, useRef, type ReactNode } from 'react';
import { Pressable, StyleSheet, View, type LayoutChangeEvent, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { Easing, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import { FROSTED, GlassSurface, LIQUID_GLASS } from '@zappy/ui/components/Glass';
import { colors } from '@zappy/ui/theme/colors';

const EASE = Easing.bezier(0.22, 1, 0.36, 1);
const BAR_RADIUS = 30;

/* The navigator's props, typed only as far as this bar uses them. */
interface TabRoute { key: string; name: string; params?: object }
interface TabOptions {
  title?: string;
  tabBarAccessibilityLabel?: string;
  tabBarIcon?: (p: { focused: boolean; color: string; size: number }) => ReactNode;
}
export interface ZappyTabBarProps {
  state: { index: number; routes: TabRoute[] };
  descriptors: Record<string, { options: TabOptions }>;
  /* expo-router 58's tab view passes an emitter and navigateToTab, not React Navigation's `navigation`. */
  emitter: { emit: (e: { type: string; target: string; canPreventDefault?: boolean }) => { defaultPrevented?: boolean } };
  navigateToTab: (routeKey: string) => void;
}

function Item({ i, active, label, a11y, icon, focused, tint, muted, onPress, onLongPress, onLayout }: {
  i: number; active: SharedValue<number>; label: string; a11y: string; icon?: TabOptions['tabBarIcon']; focused: boolean; tint: string; muted: string;
  onPress: () => void; onLongPress: () => void; onLayout: (e: LayoutChangeEvent) => void;
}) {
  const lift = useAnimatedStyle(() => {
    const on = active.value === i ? 1 : 0;
    return { transform: [{ translateY: withTiming(on ? -1.5 : 0, { duration: 220 }) }, { scale: withTiming(on ? 1.08 : 1, { duration: 220 }) }] };
  });
  const color = focused ? tint : muted;
  return (
    <Pressable onPress={onPress} onLongPress={onLongPress} onLayout={onLayout} style={styles.item}
      accessibilityRole="tab" accessibilityState={{ selected: focused }} accessibilityLabel={a11y}>
      <Animated.View style={lift}>{icon?.({ focused, color, size: 21 })}</Animated.View>
      <Animated.Text style={[styles.label, { color }]} numberOfLines={1} allowFontScaling={false}>{label}</Animated.Text>
    </Pressable>
  );
}

export function ZappyTabBar({ state, descriptors, emitter, navigateToTab, visible, tint = colors.primary, capsuleColor = '#E8F0FF', background }: ZappyTabBarProps & {
  /** Route names that get a tab, in order. */
  visible: string[];
  tint?: string;
  capsuleColor?: string;
  background?: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const routes = visible.map((n) => state.routes.find((r) => r.name === n)).filter((r): r is TabRoute => !!r);
  const current = state.routes[state.index]?.name;
  const activeIdx = routes.findIndex((r) => r.name === current);
  const active = useSharedValue(activeIdx);
  const boxes = useRef<{ x: number; w: number }[]>([]);
  const capX = useSharedValue(0);
  const capW = useSharedValue(0);
  const capOn = useSharedValue(0);
  const placed = useRef(false);

  const place = (idx: number, animate: boolean) => {
    const b = boxes.current[idx];
    if (!b) return;
    const cfg = { duration: animate && !reduced ? 300 : 0, easing: EASE };
    capX.value = withTiming(b.x, cfg);
    capW.value = withTiming(b.w, cfg);
  };

  useEffect(() => {
    active.value = activeIdx;
    capOn.value = withTiming(activeIdx >= 0 ? 1 : 0, { duration: 180 });
    if (activeIdx >= 0) place(activeIdx, placed.current);
  }, [activeIdx]); // eslint-disable-line react-hooks/exhaustive-deps

  const capsule = useAnimatedStyle(() => ({ opacity: capOn.value, width: capW.value, transform: [{ translateX: capX.value }] }));

  const shell = [styles.bar, LIQUID_GLASS && !background ? styles.barGlass : null, { marginBottom: Math.max(insets.bottom, 12) }];
  return (
    <View style={shell} accessibilityRole="tablist">
      {background ?? (LIQUID_GLASS ? <GlassSurface style={styles.fill} /> : null)}
      <View style={styles.row}>
        <Animated.View pointerEvents="none" style={[styles.capsule, { backgroundColor: capsuleColor }, capsule]} />
        {routes.map((route, i) => {
          const { options } = descriptors[route.key];
          const focused = i === activeIdx;
          const label = options.title ?? route.name;
          const onPress = () => {
            const ev = emitter.emit({ type: 'tabPress', target: route.key, canPreventDefault: true });
            if (!focused && !ev.defaultPrevented) navigateToTab(route.key);
          };
          const onLongPress = () => emitter.emit({ type: 'tabLongPress', target: route.key });
          const onLayout = (e: LayoutChangeEvent) => {
            boxes.current[i] = { x: e.nativeEvent.layout.x, w: e.nativeEvent.layout.width };
            if (i === activeIdx && !placed.current) { place(i, false); placed.current = true; }
          };
          return (
            <Item key={route.key} i={i} active={active} label={label} a11y={options.tabBarAccessibilityLabel ?? label} icon={options.tabBarIcon}
              focused={focused} tint={tint} muted={colors.textMuted} onPress={onPress} onLongPress={onLongPress} onLayout={onLayout} />
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { ...FROSTED, marginHorizontal: 10, height: 64, borderRadius: BAR_RADIUS, borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(15,23,42,0.08)', overflow: 'hidden' } as ViewStyle,
  barGlass: { backgroundColor: 'transparent', borderWidth: 0 },
  fill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  row: { flex: 1, flexDirection: 'row', paddingHorizontal: 5, paddingVertical: 6 },
  capsule: { position: 'absolute', top: 6, bottom: 6, left: 0, borderRadius: BAR_RADIUS - 6 },
  item: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 3 },
  label: { fontFamily: 'Figtree-Bold', fontSize: 10.5 },
});
