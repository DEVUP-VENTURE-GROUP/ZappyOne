/**
 * Tabs stay mounted, so a query's first answer would otherwise be kept for as
 * long as the app runs: a store an admin approves after that never appears
 * until a pull to refresh or a restart. Refetch when the screen comes back
 * into focus, or the app back to the foreground, and the answer is older than
 * `maxAgeMs`. Quick tab switches reuse the answer they already have.
 */
import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect, useIsFocused } from 'expo-router';

export function useFreshOnFocus({ refetch, fetchedAt, skip, maxAgeMs = 30_000 }: { refetch: () => unknown; fetchedAt?: number; skip?: boolean; maxAgeMs?: number }) {
  const latest = useRef({ refetch, fetchedAt, skip, maxAgeMs });
  latest.current = { refetch, fetchedAt, skip, maxAgeMs };
  const focused = useIsFocused();

  const refreshIfStale = useCallback(() => {
    const { refetch: run, fetchedAt: at, skip: off, maxAgeMs: max } = latest.current;
    if (off || !at || Date.now() - at < max) return;
    try { Promise.resolve(run()).catch(() => {}); } catch { /* the query was skipped or torn down */ }
  }, []);

  useFocusEffect(refreshIfStale);

  useEffect(() => {
    if (!focused) return undefined;
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') refreshIfStale(); });
    return () => sub.remove();
  }, [focused, refreshIfStale]);
}
