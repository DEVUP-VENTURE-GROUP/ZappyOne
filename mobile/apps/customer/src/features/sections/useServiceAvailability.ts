/**
 * The live inputs every section and the coming-soon sheet share: where the
 * customer is, what serviceability says there, the catalog, and which repair
 * flows are on. One place, so each screen asks the same questions the same way.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { useGetServiceabilityQuery, useLiveCatalogQuery, useRepairVerticalsQuery } from '@zappy/core/api';
import { loadGeoLocation, saveGeoLocation, subscribeGeoLocation } from '@zappy/core/lib/geoCache';
import { availabilityOf, type AreaAnswer, type AreaCheckState, type Availability } from './availability';

export interface Spot { lat: number; lng: number; address: string }

export interface CatalogService {
  code: string; name: string; path: string; domainCode: string; tagline?: string; artKey?: string; imageUrl?: string;
  hasProviders?: boolean; isPopular?: boolean; fromPaise?: number | null; icon?: string;
  highlights?: { code: string; name: string }[];
}

/**
 * The service location Home last settled on (geoCache), re-read whenever the
 * screen comes into focus, so a change made on Home shows here too.
 */
export function useSpot() {
  const [spot, setSpot] = useState<Spot | null>(null);
  const [known, setKnown] = useState(false);
  useFocusEffect(useCallback(() => {
    let live = true;
    loadGeoLocation().then((c) => {
      if (!live) return;
      setSpot((prev) => (c ? (prev && prev.lat === c.lat && prev.lng === c.lng && prev.address === c.address ? prev : { lat: c.lat, lng: c.lng, address: c.address }) : null));
      setKnown(true);
    });
    return () => { live = false; };
  }, []));
  useEffect(() => subscribeGeoLocation((next) => {
    setSpot((prev) => (prev && prev.lat === next.lat && prev.lng === next.lng && prev.address === next.address ? prev : { lat: next.lat, lng: next.lng, address: next.address }));
    setKnown(true);
  }), []);
  const choose = useCallback((next: Spot) => {
    saveGeoLocation({ lat: next.lat, lng: next.lng, accuracy: 0, address: next.address });
    setSpot(next);
    setKnown(true);
  }, []);
  return { spot, known, choose };
}

export function useServiceAvailability(spot: Spot | null) {
  const { data: catalog, isLoading: loadingCatalog, isError: catalogFailed, refetch: refetchCatalog } = useLiveCatalogQuery(undefined);
  const { currentData: svc, isFetching: checking, isError: areaFailed, refetch: refetchArea } = useGetServiceabilityQuery({ lat: spot?.lat, lng: spot?.lng }, { skip: !spot });
  const { data: verticals } = useRepairVerticalsQuery(undefined);

  // Back on the screen: bookability may have changed (a pro joined or went offline). At most every 30 s.
  const last = useRef(Date.now());
  useFocusEffect(useCallback(() => {
    if (Date.now() - last.current < 30000) return;
    last.current = Date.now();
    refetchCatalog();
    if (spot) refetchArea();
  }, [spot, refetchArea, refetchCatalog]));

  const byCode = useMemo(() => {
    const m = new Map<string, CatalogService>();
    for (const d of catalog?.domains || []) for (const s of d.services || []) m.set(s.code, { ...s, domainCode: d.code });
    return m;
  }, [catalog]);

  const area: AreaAnswer | null = useMemo(() => (spot && svc?.status
    ? { status: svc.status, liveCodes: new Set<string>((svc.lines || []).map((l: { code: string }) => l.code)) }
    : null), [spot, svc]);

  const liveFlows = useMemo(() => {
    const items: { path: string; status: string }[] | undefined = verticals?.items;
    return items ? new Set(items.filter((v) => v.status === 'live').map((v) => v.path)) : null;
  }, [verticals]);

  const areaCheckState: AreaCheckState = !spot ? 'unknown' : area ? 'unknown' : (areaFailed ? 'failed' : 'checking');
  const stateOf = useCallback((s: CatalogService): Availability => availabilityOf(s, area, liveFlows, areaCheckState), [area, liveFlows, areaCheckState]);

  return {
    byCode,
    stateOf,
    area,
    areaCheckState,
    serviceability: svc as { status?: string; zone?: { name?: string; city?: string }; fastestMin?: number | null; nextOpening?: string } | undefined,
    loading: loadingCatalog || (!!spot && !svc && checking && !areaFailed),
    /** The catalog could not be fetched at all: an error, never an empty section. */
    failed: !!catalogFailed && !catalog,
    /** The address check failed; services never claim bookability until verified for this address. */
    areaFailed: !!areaFailed && !svc,
    refetch: async () => { await Promise.all([refetchCatalog(), spot ? refetchArea() : null]); },
  };
}
