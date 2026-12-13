/**
 * "Notify me" / "Request this service": the customer's launch-interest
 * requests, sent to the server once and remembered on the phone.
 *
 * The server (POST /serviceability/notify) keeps one record per customer per
 * ~1 km cell and adds the service to it, so asking twice is harmless; the
 * phone remembers what was asked so the button shows it and is not sent again.
 *
 * What the server does with it, honestly: when an admin opens a NEW area it
 * sends a push to everyone who asked from inside it. It has no alert for "a
 * pro joined for this one service where you already are", no way to read the
 * requests back and none to cancel one. The copy in ComingSoonSheet says only
 * that, and docs/redesign/REPORT.md lists the contract the server would need.
 */
import { useCallback, useEffect, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useNotifyLaunchMutation } from '@zappy/core/api';
import { interestKey } from './availability';

const KEY = 'zappy:launch-interest:v1';
const MAX = 200;

let cache: Set<string> | null = null;
const listeners = new Set<(s: Set<string>) => void>();

async function read(): Promise<Set<string>> {
  if (cache) return cache;
  try { const raw = await AsyncStorage.getItem(KEY); cache = new Set(raw ? (JSON.parse(raw) as string[]) : []); }
  catch { cache = new Set(); }
  return cache;
}

async function remember(key: string) {
  const s = new Set(await read());
  s.add(key);
  cache = new Set([...s].slice(-MAX));
  listeners.forEach((l) => l(cache as Set<string>));
  try { await AsyncStorage.setItem(KEY, JSON.stringify([...cache])); } catch { /* still sent to the server */ }
}

export function useLaunchInterest() {
  const [asked, setAsked] = useState<Set<string>>(() => cache || new Set());
  const [notify, { isLoading }] = useNotifyLaunchMutation();
  useEffect(() => {
    let live = true;
    read().then((s) => { if (live) setAsked(s); });
    listeners.add(setAsked);
    return () => { live = false; listeners.delete(setAsked); };
  }, []);

  const hasAsked = useCallback((lat: number, lng: number, code: string) => asked.has(interestKey(lat, lng, code)), [asked]);

  /** Sends once; a repeat for the same place and service is answered from the phone. */
  const ask = useCallback(async ({ lat, lng, address, code }: { lat: number; lng: number; address: string; code: string }) => {
    const key = interestKey(lat, lng, code);
    if ((await read()).has(key)) return;
    await notify({ lat, lng, address, lineCode: code }).unwrap();
    await remember(key);
  }, [notify]);

  return { hasAsked, ask, sending: isLoading as boolean };
}
