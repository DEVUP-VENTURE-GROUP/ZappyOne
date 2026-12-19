/**
 * The Stores tab: the ZappyOne Marketplace. Local stores near the customer,
 * each verified by ZappyOne for at least one service it offers (server
 * findNearbyShops returns only those, nearest first).
 *
 * Every line on a card comes from the store's own record: its picture (or its
 * initials on a ZappyOne tile when it has none), its category and services,
 * today's hours, and the distance from its address to the customer's.
 * Seeded test stores ("[DEMO] …") are never listed (see REPORT.md).
 */
import { useMemo, useState } from 'react';
import { Image, Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { FadeIn } from 'react-native-reanimated';
import { ChevronDown, ChevronRight, MapPin, RefreshCw, ShieldCheck, Star, WifiOff } from 'lucide-react-native';
import { useNearbyShopsQuery } from '@zappy/core/api';
import { getBestPosition } from '@zappy/core/hooks/useBestPosition';
import { tooRough } from '@zappy/core/lib/geoCache';
import { metresBetween } from '@zappy/core/shared/distance';
import { to12h } from '@zappy/core/shared/opening';
import { Gradient, Skeleton, Text } from '@zappy/ui/components';
import { toast } from '@zappy/ui/components/Toast';
import { describeCoordinates } from '@zappy/ui/location/geocode';
import { webAsset } from '@zappy/ui/lib/media';
import { useTabBarSpace } from '@zappy/ui/lib/useTabBarSpace';
import { ink, slate, success } from '@zappy/ui/theme/colors';
import { spacing } from '@zappy/ui/theme/spacing';
import { LocationSheet, type PickedArea } from '../home/LocationSheet';
import { StorefrontArt } from '../home/StorefrontArt';
import { useSpot } from '../sections/useServiceAvailability';
import { isDemoStore } from './demoStores';
import { useFreshOnFocus } from './useFreshOnFocus';

const NAVY = '#08265F';
const BLUE = '#0755D9';
const ORANGE = '#FF8A00';
const RADIUS_KM = 15;

interface Shop {
  _id: string; businessName: string; category?: string; coverImageUrl?: string; services?: { code?: string; name: string }[];
  rating?: number | null; reviewCount?: number; completedJobs?: number; openNow?: boolean | null;
  todayHours?: { opensAt?: string; closesAt?: string } | null; address?: { location?: { coordinates?: [number, number] } };
}


const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase()).join('');
const placeOf = (address?: string) => address?.split(',')[0]?.trim() || '';

function distanceLabel(shop: Shop, at: { lat: number; lng: number } | null) {
  const c = shop.address?.location?.coordinates;
  if (!at || !c) return null;
  const m = metresBetween(at, { lat: c[1], lng: c[0] });
  if (m == null) return null;
  return m < 1000 ? `${Math.max(50, Math.round(m / 50) * 50)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
}

function StoreCard({ shop, at, onOpen, index }: { shop: Shop; at: { lat: number; lng: number } | null; onOpen: () => void; index: number }) {
  const cover = webAsset(shop.coverImageUrl);
  const [broken, setBroken] = useState(false);
  const services = shop.services || [];
  const dist = distanceLabel(shop, at);
  const open = shop.openNow === true ? `Open${shop.todayHours?.closesAt ? ` till ${to12h(shop.todayHours.closesAt)}` : ' now'}` : shop.openNow === false ? 'Closed now' : null;
  const label = [shop.businessName, shop.category, open, dist ? `${dist} away` : null].filter(Boolean).join(', ');
  return (
    <Animated.View entering={FadeIn.delay(Math.min(index, 6) * 50).duration(260)}>
      <Pressable onPress={onOpen} accessibilityRole="button" accessibilityLabel={label} accessibilityHint="Opens the store" style={styles.card}>
        <View style={styles.cover}>
          {cover && !broken ? <Image source={{ uri: cover }} style={styles.fill} resizeMode="cover" onError={() => setBroken(true)} />
            : (
              <Gradient colors={[NAVY, BLUE]} style={[styles.fill, styles.monogramBox]}>
                <Text weight="black" color="#fff" style={styles.monogram}>{initials(shop.businessName)}</Text>
              </Gradient>
            )}
          {open ? (
            <View style={[styles.openPill, shop.openNow ? styles.openOn : styles.openOff]}>
              <View style={[styles.dot, { backgroundColor: shop.openNow ? success[500] : ink[400] }]} />
              <Text variant="caption" weight="bold" color={shop.openNow ? success[700] : ink[700]}>{open}</Text>
            </View>
          ) : null}
        </View>
        <View style={styles.cardBody}>
          <View style={styles.nameRow}>
            <Text variant="body" weight="extrabold" numberOfLines={1} style={styles.shrink}>{shop.businessName}</Text>
            <ShieldCheck size={15} color={success[600]} accessibilityLabel="Verified by ZappyOne" />
          </View>
          <View style={styles.metaRow}>
            {shop.category ? <Text variant="caption" weight="semibold" color={ink[700]}>{shop.category}</Text> : null}
            {dist ? <View style={styles.inline}><MapPin size={11} color={ink[500]} /><Text variant="caption" color={ink[500]}>{dist}</Text></View> : null}
            {shop.reviewCount ? <View style={styles.inline}><Star size={11} color={ORANGE} fill={ORANGE} /><Text variant="caption" weight="bold" color={ink[700]}>{Number(shop.rating).toFixed(1)} ({shop.reviewCount})</Text></View> : null}
          </View>
          {services.length ? (
            <View style={styles.chips}>
              {services.slice(0, 3).map((x) => <View key={x.code || x.name} style={styles.chip}><Text variant="caption" weight="semibold" color={BLUE} numberOfLines={1}>{x.name}</Text></View>)}
              {services.length > 3 ? <View style={styles.chip}><Text variant="caption" weight="semibold" color={ink[500]}>+{services.length - 3}</Text></View> : null}
            </View>
          ) : null}
        </View>
        <ChevronRight size={18} color={slate[300]} style={styles.chev} />
      </Pressable>
    </Animated.View>
  );
}

export function StoresPage() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const tabSpace = useTabBarSpace();
  const { spot, known, choose } = useSpot();
  const [service, setService] = useState('');
  const [locOpen, setLocOpen] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const { currentData: data, isLoading, isFetching, isError, refetch, fulfilledTimeStamp } = useNearbyShopsQuery({ lat: spot?.lat, lng: spot?.lng, service: service || undefined, radiusKm: RADIUS_KM }, { skip: !spot });
  // Newly approved stores show up when you come back to the tab, not only after a restart.
  useFreshOnFocus({ refetch, fetchedAt: fulfilledTimeStamp, skip: !spot });
  const shops: Shop[] = useMemo(() => ((data?.shops || []) as Shop[]).filter((s) => !isDemoStore(s)), [data]);
  // Chips only for services a listed (real) store offers; the server's list also counts seeded test stores.
  const filters: { code: string; name: string }[] = useMemo(() => {
    const offered = new Set(((data?.shops || []) as Shop[]).filter((s) => !isDemoStore(s)).flatMap((s) => (s.services || []).map((x) => x.code || x.name)));
    return [{ code: '', name: 'All' }, ...((data?.services || []) as { code: string; name: string }[]).filter((f) => offered.has(f.code) || offered.has(f.name) || f.code === service)];
  }, [data, service]);
  const at = spot ? { lat: spot.lat, lng: spot.lng } : null;
  const place = placeOf(spot?.address);

  async function useCurrent() {
    setDetecting(true);
    try {
      const pos = await getBestPosition();
      if (tooRough(pos.accuracy)) { toast.error('This phone could only guess your location. Search your area instead.', { duration: 6000 }); return; }
      const found = await describeCoordinates(pos.lat, pos.lng);
      choose({ lat: pos.lat, lng: pos.lng, address: [found?.title || 'Your location', found?.subtitle].filter(Boolean).join(', ') });
      setLocOpen(false);
    } catch { toast.error('Couldn’t get your location. Search for it instead.'); } finally { setDetecting(false); }
  }
  function pick({ lat, lng, primary, secondary }: PickedArea) { choose({ lat, lng, address: [primary, secondary].filter(Boolean).join(', ') }); setLocOpen(false); }
  async function onRefresh() { setRefreshing(true); await refetch().catch(() => {}); setRefreshing(false); }

  let body;
  if (!known || (spot && (isLoading || (isFetching && !data)))) {
    body = <View style={styles.list} accessibilityLabel="Loading stores">{[0, 1, 2].map((i) => (
      <View key={i} style={styles.card}><Skeleton height={140} borderRadius={0} /><View style={styles.cardBody}><Skeleton width="60%" height={14} borderRadius={6} /><Skeleton width="40%" height={11} borderRadius={6} /></View></View>
    ))}</View>;
  } else if (!spot) {
    body = (
      <View style={styles.state}>
        <MapPin size={26} color={BLUE} />
        <Text variant="body" weight="extrabold">Set your location</Text>
        <Text variant="bodySmall" color={ink[500]} style={styles.center}>Stores are listed by distance, so we need to know where you are.</Text>
        <Pressable onPress={() => setLocOpen(true)} accessibilityRole="button" style={styles.cta}><Text variant="bodySmall" weight="extrabold" color="#fff">Choose location</Text></Pressable>
      </View>
    );
  } else if (isError && !data) {
    body = (
      <View style={styles.state}>
        <WifiOff size={26} color={ink[500]} />
        <Text variant="body" weight="extrabold">Couldn’t load stores</Text>
        <Text variant="bodySmall" color={ink[500]} style={styles.center}>This is a connection problem, not an empty marketplace. Check your internet and try again.</Text>
        <Pressable onPress={onRefresh} accessibilityRole="button" style={styles.cta}><RefreshCw size={15} color="#fff" /><Text variant="bodySmall" weight="extrabold" color="#fff">Try again</Text></Pressable>
      </View>
    );
  } else if (!shops.length) {
    body = (
      <View style={styles.state}>
        <StorefrontArt width={150} />
        <Text variant="heading3" weight="extrabold" style={styles.center}>{service ? 'No store here offers that yet' : 'Stores are expanding in your area.'}</Text>
        <Text variant="bodySmall" color={ink[500]} style={styles.center}>
          {service ? 'Try another service, or see every store near you.' : `No verified store within ${RADIUS_KM} km of ${place || 'this address'} has joined yet. Every ZappyOne service can still be booked from Home.`}
        </Text>
        <Pressable onPress={() => (service ? setService('') : router.navigate('/' as never))} accessibilityRole="button" style={styles.cta}>
          <Text variant="bodySmall" weight="extrabold" color="#fff">{service ? 'Show all stores' : 'Book a service'}</Text>
        </Pressable>
      </View>
    );
  } else {
    body = (
      <View style={[styles.list, isFetching && !refreshing && styles.dim]}>
        <Text variant="bodySmall" color={ink[500]} accessibilityLiveRegion="polite">
          {shops.length} verified {shops.length === 1 ? 'store' : 'stores'} within {RADIUS_KM} km of {place || 'you'}, nearest first.
        </Text>
        {shops.map((s, i) => <StoreCard key={s._id} shop={s} at={at} index={i} onOpen={() => router.push(`/shops/${s._id}` as never)} />)}
      </View>
    );
  }

  return (
    <View style={styles.page}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={{ paddingBottom: tabSpace + spacing.xl }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#fff" progressViewOffset={insets.top} />}>
        <Gradient colors={[NAVY, BLUE]} style={styles.hero}>
          <View style={{ paddingTop: insets.top + spacing.sm, paddingHorizontal: spacing.base, paddingBottom: spacing.lg, gap: spacing.base }}>
            <Pressable onPress={() => setLocOpen(true)} accessibilityRole="button" accessibilityLabel={spot ? `Stores near ${place}. Change location` : 'Set your location'} style={styles.where}>
              <MapPin size={14} color="#fff" strokeWidth={2.4} />
              <Text variant="bodySmall" weight="bold" color="#fff" numberOfLines={1} style={styles.shrink}>{spot ? place || 'Your location' : 'Set your location'}</Text>
              <ChevronDown size={14} color="#CFE0FF" strokeWidth={2.6} />
            </Pressable>
            <View style={styles.heroRow}>
              <View style={styles.heroText}>
                <Text variant="caption" weight="extrabold" color="#FFB766" style={styles.eyebrow}>STORES</Text>
                <Text weight="black" color="#fff" style={styles.title} accessibilityRole="header">ZappyOne Marketplace.</Text>
                <Text variant="body" color="#CFE0FF">Discover local stores and the products they offer.</Text>
              </View>
              <View style={styles.art} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden><StorefrontArt width={124} /></View>
            </View>
          </View>
        </Gradient>
        <View style={styles.body}>
          {spot && filters.length > 1 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filters} accessibilityRole="tablist">
              {filters.map((f) => {
                const on = service === f.code;
                return (
                  <Pressable key={f.code || 'all'} onPress={() => setService(f.code)} accessibilityRole="tab" accessibilityState={{ selected: on }} style={[styles.filter, on && styles.filterOn]}>
                    <Text variant="bodySmall" weight="bold" color={on ? '#fff' : ink[700]}>{f.name}</Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}
          {body}
        </View>
      </ScrollView>
      <LocationSheet open={locOpen} onClose={() => setLocOpen(false)} onUseCurrent={useCurrent} detecting={detecting} onPick={pick} />
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: '#F3F6FC' },
  hero: { borderBottomLeftRadius: 28, borderBottomRightRadius: 28 },
  where: { flexDirection: 'row', alignItems: 'center', gap: 5, alignSelf: 'flex-start', maxWidth: '80%', paddingHorizontal: 12, height: 32, borderRadius: 16, backgroundColor: 'rgba(255,255,255,0.14)' },
  heroRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  heroText: { flex: 1, gap: 4 },
  eyebrow: { letterSpacing: 1.4 },
  title: { fontSize: 29, lineHeight: 33, letterSpacing: -0.6 },
  art: { width: 132, height: 120, borderRadius: 22, backgroundColor: 'rgba(255,255,255,0.95)', alignItems: 'center', justifyContent: 'center' },
  body: { padding: spacing.base, gap: spacing.md },
  filters: { gap: spacing.sm },
  filter: { paddingHorizontal: 14, height: 36, borderRadius: 18, justifyContent: 'center', backgroundColor: '#fff', borderWidth: StyleSheet.hairlineWidth, borderColor: slate[200] },
  filterOn: { backgroundColor: BLUE, borderColor: BLUE },
  list: { gap: spacing.md },
  dim: { opacity: 0.6 },
  card: { borderRadius: 20, backgroundColor: '#fff', overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth, borderColor: slate[200] },
  cover: { height: 140, backgroundColor: slate[100] },
  fill: { width: '100%' as const, height: '100%' as const },
  monogramBox: { alignItems: 'center', justifyContent: 'center' },
  monogram: { fontSize: 40, lineHeight: 50, letterSpacing: 1, opacity: 0.95 },
  openPill: { position: 'absolute', left: 10, top: 10, flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 9, height: 24, borderRadius: 12 },
  openOn: { backgroundColor: 'rgba(236,253,243,0.96)' },
  openOff: { backgroundColor: 'rgba(255,255,255,0.94)' },
  dot: { width: 6, height: 6, borderRadius: 3 },
  cardBody: { padding: spacing.md, gap: 6, paddingRight: 36 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 10, rowGap: 2 },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 2 },
  chip: { paddingHorizontal: 8, height: 24, borderRadius: 12, justifyContent: 'center', backgroundColor: '#EDF3FF', maxWidth: 160 },
  chev: { position: 'absolute', right: 12, bottom: 18 },
  shrink: { flexShrink: 1 },
  center: { textAlign: 'center' },
  state: { alignItems: 'center', gap: spacing.sm, padding: spacing.lg, borderRadius: 24, backgroundColor: '#fff', marginTop: spacing.sm },
  cta: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: spacing.sm, paddingHorizontal: 20, height: 44, borderRadius: 14, backgroundColor: BLUE },
});
