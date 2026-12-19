/**
 * One service section (Cleaning, Wash, Repair, Beauty): its own hero and
 * colours, its services from the live catalog, and an honest answer for each
 * about whether it can be booked where the customer is.
 *
 *   hero (scene + character + where) → search → choice (Car/Bike, Women/Men)
 *   → groups of services → anything else
 *
 * A bookable service opens its existing page and booking flow; anything else
 * opens the coming-soon sheet. Nothing here is a claim the data doesn't back.
 */
import { useCallback, useMemo, useState } from 'react';
import { Pressable, RefreshControl, StyleSheet, TextInput, View } from 'react-native';
import { useIsFocused, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { FadeIn, interpolate, runOnJS, useAnimatedScrollHandler, useAnimatedStyle, useSharedValue } from 'react-native-reanimated';
import { ChevronDown, LayoutGrid, MapPin, RefreshCw, Search, WifiOff, X } from 'lucide-react-native';
import { getBestPosition } from '@zappy/core/hooks/useBestPosition';
import { tooRough } from '@zappy/core/lib/geoCache';
import { trackSearch } from '@zappy/core/lib/telemetry';
import { Gradient, Skeleton, Text } from '@zappy/ui/components';
import { toast } from '@zappy/ui/components/Toast';
import { describeCoordinates } from '@zappy/ui/location/geocode';
import { useTabBarSpace } from '@zappy/ui/lib/useTabBarSpace';
import { ink, slate } from '@zappy/ui/theme/colors';
import { spacing } from '@zappy/ui/theme/spacing';
import { LocationSheet, type PickedArea } from '../home/LocationSheet';
import { canProceed, type Availability } from './availability';
import { ComingSoonSheet } from './ComingSoonSheet';
import { SectionHeroArt } from './SectionHeroArt';
import { HeroScene } from './HeroScene';
import { SECTIONS, resolveGroups, sectionCodes, type SectionKey } from './sectionCatalog';
import { ServiceCard } from './ServiceCard';
import { useServiceAvailability, useSpot, type CatalogService } from './useServiceAvailability';

const placeOf = (address?: string) => address?.split(',')[0]?.trim() || '';

export function SectionPage({ section }: { section: SectionKey }) {
  const def = SECTIONS[section];
  const { theme } = def;
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const tabSpace = useTabBarSpace();
  const { spot, known, choose } = useSpot();
  const { byCode, stateOf, serviceability, loading, failed, areaFailed, refetch } = useServiceAvailability(spot);
  const [choice, setChoice] = useState(def.choices[0].key);
  const [query, setQuery] = useState('');
  const [hero, setHero] = useState({ w: 0, h: 0 });
  const [refreshing, setRefreshing] = useState(false);
  const [sheet, setSheet] = useState<{ service: CatalogService; state: Availability } | null>(null);
  const [locOpen, setLocOpen] = useState(false);
  const [detecting, setDetecting] = useState(false);

  // The status-bar scrim fades in once the hero starts to slide under the clock.
  const scrollY = useSharedValue(0);
  // The hero's character plays only while the hero is on screen.
  const [heroInView, setHeroInView] = useState(true);
  const focused = useIsFocused();
  const inView = useSharedValue(true);
  const onScroll = useAnimatedScrollHandler((e) => {
    scrollY.value = e.contentOffset.y;
    const seen = e.contentOffset.y < 280;
    if (seen !== inView.value) { inView.value = seen; runOnJS(setHeroInView)(seen); }
  });
  const scrimStyle = useAnimatedStyle(() => ({ opacity: interpolate(scrollY.value, [insets.top + 40, insets.top + 120], [0, 0.96], 'clamp') }));

  const current = def.choices.find((c) => c.key === choice) || def.choices[0];
  const groups = useMemo(() => resolveGroups(current.groups, byCode, query), [current, byCode, query]);
  // How many of this section's services can be booked here: the honest one-line summary.
  const tally = useMemo(() => {
    const list = sectionCodes(def).map((c) => byCode.get(c)).filter((s): s is CatalogService => !!s);
    return { total: list.length, open: list.filter((s) => stateOf(s) === 'AVAILABLE').length };
  }, [def, byCode, stateOf]);

  const open = useCallback((s: CatalogService) => {
    const state = stateOf(s);
    if (state === 'CHECKING') return;
    trackSearch({ category: s.code, lat: spot?.lat, lng: spot?.lng, result: state === 'AVAILABLE' ? 'served' : 'no_service', userType: 'user' });
    if (state === 'AVAILABLE') { router.push(s.path as never); return; }
    setSheet({ service: s, state });
  }, [stateOf, spot, router]);

  async function useCurrent() {
    setDetecting(true);
    try {
      const pos = await getBestPosition();
      if (tooRough(pos.accuracy)) { toast.error('This phone could only guess your location. Search your area instead.', { duration: 6000 }); return; }
      const found = await describeCoordinates(pos.lat, pos.lng);
      choose({ lat: pos.lat, lng: pos.lng, address: [found?.title || 'Your location', found?.subtitle].filter(Boolean).join(', ') });
      setLocOpen(false);
    } catch { toast.error('Couldn’t get your location. Search for it instead.'); }
    finally { setDetecting(false); }
  }
  function pick({ lat, lng, primary, secondary }: PickedArea) {
    choose({ lat, lng, address: [primary, secondary].filter(Boolean).join(', ') });
    setLocOpen(false);
  }
  async function onRefresh() { setRefreshing(true); await refetch(); setRefreshing(false); }

  const place = placeOf(spot?.address);
  const status = serviceability?.status;
  const summary = !known ? '' : !spot ? 'Set your location to see what’s open near you.'
    : loading ? 'Checking what’s open here…'
      : areaFailed ? 'Couldn’t check this address just now. Pull down to try again.'
      : status === 'not_here' ? `ZappyOne doesn’t serve ${place || 'this address'} yet. Every service here is coming soon.`
        : tally.total ? `${tally.open} of ${tally.total} services bookable at ${place || 'your address'}${status === 'closed_now' ? ', for a later slot' : ''}.` : '';

  return (
    <View style={[styles.page, { backgroundColor: theme.page }]}>
      <StatusBar style={theme.dark ? 'light' : 'dark'} />
      <Animated.ScrollView onScroll={onScroll} scrollEventThrottle={16} contentContainerStyle={{ paddingBottom: tabSpace + spacing.xl }} keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={theme.accent} progressViewOffset={insets.top} />}>
        {/* Hero: the section's own scene, words and character. */}
        <Gradient colors={theme.hero} style={styles.hero}>
          <View style={StyleSheet.absoluteFill} onLayout={(e) => setHero({ w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height })}>
            <HeroScene kind={section} width={hero.w} height={hero.h} active={focused && heroInView} />
          </View>
          <View style={{ paddingTop: insets.top + spacing.sm, paddingHorizontal: spacing.base, paddingBottom: spacing.lg }}>
            <Pressable onPress={() => setLocOpen(true)} accessibilityRole="button" accessibilityLabel={spot ? `Service location: ${place}. Change location` : 'Set your location'}
              style={[styles.where, { backgroundColor: theme.dark ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.7)' }]}>
              <MapPin size={14} color={theme.dark ? '#fff' : theme.accent} strokeWidth={2.4} />
              <Text variant="bodySmall" weight="bold" color={theme.ink} numberOfLines={1} style={styles.shrink}>{spot ? place || 'Your location' : 'Set your location'}</Text>
              <ChevronDown size={14} color={theme.sub} strokeWidth={2.6} />
            </Pressable>
            <View style={styles.heroRow}>
              <View style={styles.heroText}>
                <Text variant="caption" weight="extrabold" color={theme.sub} style={styles.eyebrow}>{def.label.toUpperCase()}</Text>
                <Text weight="black" color={theme.ink} style={styles.title} accessibilityRole="header">{def.title}</Text>
                <Text variant="body" color={theme.sub} style={styles.subtitle}>{def.subtitle}</Text>
              </View>
              <SectionHeroArt section={section} choice={choice} active={heroInView && !sheet && !locOpen} accent={section === 'repair' ? '#FF8A00' : theme.accent} />
            </View>
            <View style={styles.search}>
              <Search size={17} color={ink[500]} strokeWidth={2.4} />
              <TextInput value={query} onChangeText={setQuery} placeholder={`Search in ${def.label}`} placeholderTextColor={ink[400]}
                style={styles.input} returnKeyType="search" accessibilityLabel={`Search in ${def.label}`} autoCorrect={false} />
              {query ? <Pressable onPress={() => setQuery('')} hitSlop={8} accessibilityRole="button" accessibilityLabel="Clear search"><X size={16} color={ink[500]} /></Pressable> : null}
            </View>
          </View>
        </Gradient>

        <View style={styles.body}>
          {def.choices.length > 1 ? (
            <View style={styles.choices} accessibilityRole="tablist">
              {def.choices.map((c) => {
                const on = c.key === choice;
                return (
                  <Pressable key={c.key} onPress={() => setChoice(c.key)} accessibilityRole="tab" accessibilityState={{ selected: on }}
                    style={[styles.choice, on && { backgroundColor: theme.accent }]}>
                    <Text variant="bodySmall" weight="bold" color={on ? '#fff' : ink[700]}>{c.label}</Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {summary ? <Text variant="bodySmall" color={ink[500]} accessibilityLiveRegion="polite">{summary}</Text> : null}

          {failed ? (
            <View style={styles.empty} accessibilityLiveRegion="polite">
              <WifiOff size={22} color={ink[500]} />
              <Text variant="body" weight="bold">Couldn’t load {def.label.toLowerCase()} services</Text>
              <Text variant="bodySmall" color={ink[500]}>This is a connection problem, not an empty section. Check your internet and try again.</Text>
              <Pressable onPress={onRefresh} accessibilityRole="button" style={[styles.retry, { borderColor: theme.accent }]}>
                <RefreshCw size={15} color={theme.accent} /><Text variant="bodySmall" weight="bold" color={theme.accent}>Try again</Text>
              </Pressable>
            </View>
          ) : loading && !byCode.size ? (
            <View style={styles.group} accessibilityLabel={`Loading ${def.label} services`}>
              <Skeleton width={150} height={18} borderRadius={6} />
              <View style={styles.grid}>{Array.from({ length: 4 }).map((_, i) => (
                <View key={i} style={styles.skelCard}>
                  <Skeleton height={132} borderRadius={0} />
                  <View style={styles.skelBody}><Skeleton width="80%" height={12} borderRadius={6} /><Skeleton width="45%" height={12} borderRadius={6} /></View>
                </View>
              ))}</View>
            </View>
          ) : groups.length ? groups.map((g) => (
            <Animated.View key={`${current.key}:${g.title}`} entering={FadeIn.duration(220)} style={styles.group}>
              <Text variant="heading3" weight="extrabold" color={ink[900]} accessibilityRole="header">{g.title}</Text>
              <View style={styles.grid}>
                {g.services.map((s, i) => <ServiceCard key={s.code} service={s} state={stateOf(s)} accent={theme.accent} index={i} onPress={open} wide={g.services.length === 1} />)}
              </View>
            </Animated.View>
          )) : (
            <View style={styles.empty}>
              <Text variant="body" weight="bold">{query ? `Nothing in ${def.label} matches “${query.trim()}”` : `No ${def.label.toLowerCase()} services are listed right now`}</Text>
              <Text variant="bodySmall" color={ink[500]}>{query ? 'Try a shorter word, or look through every service.' : 'Browse every service below, or pull down to check again.'}</Text>
            </View>
          )}

          {section === 'wash' && choice === 'bike' && !query ? (
            <Text variant="caption" color={ink[500]}>Bike washing isn’t offered yet; servicing and roadside help are.</Text>
          ) : null}

          <Pressable onPress={() => router.push('/services' as never)} accessibilityRole="button" style={styles.more}>
            <LayoutGrid size={18} color={theme.accent} />
            <View style={styles.shrink}>
              <Text variant="body" weight="bold">Looking for something else?</Text>
              <Text variant="caption" color={ink[500]}>Browse every ZappyOne service</Text>
            </View>
          </Pressable>
        </View>
      </Animated.ScrollView>

      {/* Scrolled content never runs under the clock. */}
      <Animated.View pointerEvents="none" style={[styles.scrim, { height: insets.top, backgroundColor: theme.dark ? theme.hero[0] : theme.page }, scrimStyle]} />

      <ComingSoonSheet service={sheet?.service || null} state={sheet?.state || null} spot={spot}
        nextOpening={(serviceability as { nextOpening?: unknown } | undefined)?.nextOpening}
        onClose={() => setSheet(null)} onProceed={(s) => router.push(s.path as never)} onSetLocation={() => setLocOpen(true)} onRetry={refetch} />
      <LocationSheet open={locOpen} onClose={() => setLocOpen(false)} onUseCurrent={useCurrent} detecting={detecting} onPick={pick} />
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  scrim: { position: 'absolute', top: 0, left: 0, right: 0 },
  hero: { borderBottomLeftRadius: 28, borderBottomRightRadius: 28, overflow: 'hidden' },
  where: { flexDirection: 'row', alignItems: 'center', gap: 5, alignSelf: 'flex-start', maxWidth: '80%', paddingHorizontal: 12, height: 32, borderRadius: 16 },
  shrink: { flexShrink: 1 },
  heroRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.base },
  heroText: { flex: 1, gap: 4 },
  eyebrow: { letterSpacing: 1.4 },
  title: { fontSize: 29, lineHeight: 33, letterSpacing: -0.6 },
  subtitle: { marginTop: 2 },
  search: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, height: 48, marginTop: spacing.base, paddingHorizontal: spacing.md, borderRadius: 16, backgroundColor: '#fff', shadowColor: '#0A1F44', shadowOpacity: 0.1, shadowRadius: 12, shadowOffset: { width: 0, height: 6 }, elevation: 3 },
  input: { flex: 1, height: '100%', fontFamily: 'Figtree-Medium', fontSize: 15, color: ink[900] },
  body: { padding: spacing.base, gap: spacing.lg },
  choices: { flexDirection: 'row', alignSelf: 'flex-start', padding: 4, gap: 4, borderRadius: 999, backgroundColor: '#fff', borderWidth: StyleSheet.hairlineWidth, borderColor: slate[200] },
  choice: { paddingHorizontal: 22, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  group: { gap: spacing.md },
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: spacing.md },
  skelCard: { width: '48.5%', borderRadius: 18, overflow: 'hidden', backgroundColor: '#fff' },
  skelBody: { padding: spacing.md, gap: 8, height: 92 },
  retry: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', marginTop: spacing.sm, paddingHorizontal: 14, height: 36, borderRadius: 18, borderWidth: 1.5 },
  empty: { gap: 4, padding: spacing.lg, borderRadius: 18, backgroundColor: '#fff' },
  more: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, padding: spacing.base, borderRadius: 18, backgroundColor: '#fff', borderWidth: StyleSheet.hairlineWidth, borderColor: slate[200] },
});
