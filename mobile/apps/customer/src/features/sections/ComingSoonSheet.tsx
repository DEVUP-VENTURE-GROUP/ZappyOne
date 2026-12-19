/**
 * The sheet a service opens when it cannot be booked straight away. It says
 * which of the four reasons applies, in words that promise nothing the server
 * does not do (see useLaunchInterest), and offers the one useful next step.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import { BellRing, Check, Clock, MapPin, PauseCircle, RefreshCw } from 'lucide-react-native';
import { useAppSelector } from '@zappy/core/store/hooks';
import { servicePhoto } from '@zappy/core/shared/serviceArt';
import { backAt } from '@zappy/core/shared/opening';
import { BottomSheet, Button, Text } from '@zappy/ui/components';
import { toast } from '@zappy/ui/components/Toast';
import { errText } from '@zappy/ui/lib/feedback';
import { ink, slate, zappy } from '@zappy/ui/theme/colors';
import { radius } from '@zappy/ui/theme/radius';
import { spacing } from '@zappy/ui/theme/spacing';
import { artSource } from '../../lib/art';
import type { Availability } from './availability';
import { CharacterClip } from './CharacterClip';
import { CLIPS, SERVICE_CLIP, SERVICE_PHOTO } from './characters';
import { useLaunchInterest } from './useLaunchInterest';
import type { CatalogService, Spot } from './useServiceAvailability';

const firstPart = (address: string) => address.split(',')[0]?.trim() || 'your area';

export function ComingSoonSheet({ service, state, spot, nextOpening, onClose, onProceed, onSetLocation, onRetry }: {
  service: CatalogService | null; state: Availability | null; spot: Spot | null; nextOpening?: unknown;
  onClose: () => void; onProceed: (s: CatalogService) => void; onSetLocation: () => void; onRetry?: () => void;
}) {
  const router = useRouter();
  const signedIn = useAppSelector((s) => s.auth.isAuthenticated && s.auth.role === 'user');
  const { hasAsked, ask, sending } = useLaunchInterest();
  // Kept while the sheet slides away, so its words don't vanish mid-animation.
  const [shown, setShown] = useState<{ service: CatalogService; state: Availability } | null>(null);
  useEffect(() => { if (service && state) setShown({ service, state }); }, [service, state]);
  const open = !!service && !!state;
  if (!shown) return null;
  const s = shown.service;
  const st = shown.state;
  const place = spot ? firstPart(spot.address) : 'your area';
  const done = !!spot && hasAsked(spot.lat, spot.lng, s.code);
  // The character who really does this job, else its own photo.
  const clip = SERVICE_CLIP[s.code];
  const photo = clip ? null : SERVICE_PHOTO[s.code] || artSource(servicePhoto(s));

  async function request() {
    if (!spot) { onClose(); onSetLocation(); return; }
    if (!signedIn) { onClose(); router.push('/(auth)/login' as never); return; }
    try {
      await ask({ lat: spot.lat, lng: spot.lng, address: spot.address, code: s.code });
      toast.success(st === 'NOT_AVAILABLE_IN_AREA' ? 'You’re on the list' : 'Request saved');
    } catch (err) { toast.error(errText(err, 'Could not save that. Try again.')); }
  }

  const art = clip ? <CharacterClip clip={clip} active={open} style={styles.panel} label={CLIPS[clip].who} />
    : photo ? <Image source={photo} style={styles.panel} resizeMode="cover" accessibilityIgnoresInvertColors accessibilityLabel={s.name} /> : null;

  let title = 'Coming soon in your area';
  let body = 'We’re working to bring this service closer to you.';
  let detail = '';
  let primary: { label: string; icon: ReactNode; onPress: () => void; disabled?: boolean; loading?: boolean } | null = null;
  let secondary: { label: string; onPress: () => void } | null = { label: 'Change location', onPress: () => { onClose(); onSetLocation(); } };

  if (st === 'NOT_AVAILABLE_IN_AREA') {
    detail = `ZappyOne doesn’t serve ${place} yet.`;
    primary = done
      ? { label: 'You’re on the list', icon: <Check size={16} color="#fff" />, onPress: () => {}, disabled: true }
      : { label: signedIn ? 'Notify me' : 'Sign in to get notified', icon: <BellRing size={16} color="#fff" />, onPress: request, loading: sending };
  } else if (st === 'COMING_SOON') {
    detail = spot ? `No verified pro offers ${s.name.toLowerCase()} at ${place} yet.` : `No verified pro offers ${s.name.toLowerCase()} yet. Set your location to see what’s open near you.`;
    primary = !spot
      ? { label: 'Set your location', icon: <MapPin size={16} color="#fff" />, onPress: request }
      : done
        ? { label: 'Request saved', icon: <Check size={16} color="#fff" />, onPress: () => {}, disabled: true }
        : { label: signedIn ? 'Request this service' : 'Sign in to request it', icon: <BellRing size={16} color="#fff" />, onPress: request, loading: sending };
    if (!spot) secondary = null;
  } else if (st === 'TEMPORARILY_UNAVAILABLE') {
    title = 'Pros are offline right now';
    body = `${backAt(nextOpening)}. You can still book a later slot.`;
    primary = { label: 'Book for later', icon: <Clock size={16} color="#fff" />, onPress: () => { onClose(); onProceed(s); } };
    secondary = null;
  } else if (st === 'DISABLED_BY_ADMIN') {
    title = 'Paused for now';
    body = `Bookings for ${s.name.toLowerCase()} are paused. Other services are open as usual.`;
    primary = { label: 'Browse all services', icon: <PauseCircle size={16} color="#fff" />, onPress: () => { onClose(); router.push('/services' as never); } };
    secondary = null;
  } else if (st === 'CHECKING') {
    title = 'Checking your area';
    body = `Confirming whether ${s.name.toLowerCase()} is open at ${place}.`;
    primary = null;
    secondary = null;
  } else if (st === 'COULD_NOT_CHECK') {
    title = spot ? 'Couldn’t check this address' : 'Set your location first';
    body = spot
      ? `We couldn’t verify whether ${s.name.toLowerCase()} is bookable at ${place} right now.`
      : `Choose your address so we can check if ${s.name.toLowerCase()} is available near you.`;
    primary = spot && onRetry
      ? { label: 'Try again', icon: <RefreshCw size={16} color="#fff" />, onPress: () => { onClose(); onRetry(); } }
      : { label: 'Set your location', icon: <MapPin size={16} color="#fff" />, onPress: () => { onClose(); onSetLocation(); } };
    secondary = spot ? { label: 'Change location', onPress: () => { onClose(); onSetLocation(); } } : null;
  }

  // Said only after a request is saved, and only what the server really does with it.
  const after = !done ? '' : st === 'NOT_AVAILABLE_IN_AREA'
    ? 'When ZappyOne opens at this address, we’ll send you a notification.'
    : 'Requests from your area decide which pros we bring on next. There’s no alert for a single service yet, so check back here.';

  return (
    <BottomSheet visible={open} onClose={onClose}>
      <View style={styles.wrap} accessibilityViewIsModal>
        <View style={styles.art}>{art}</View>
        <Text variant="caption" weight="bold" color={zappy[700]} style={styles.center}>{s.name.toUpperCase()}</Text>
        <Text variant="heading2" weight="extrabold" style={styles.center} accessibilityRole="header">{title}</Text>
        <Text variant="body" color={ink[500]} style={styles.center}>{body}</Text>
        {detail ? <Text variant="bodySmall" color={ink[500]} style={styles.center}>{detail}</Text> : null}
        {after ? <View style={styles.note}><Text variant="bodySmall" color={ink[700]} style={styles.center}>{after}</Text></View> : null}
        <View style={styles.actions}>
          {primary ? <Button label={primary.label} icon={primary.icon} onPress={primary.onPress} disabled={primary.disabled} loading={primary.loading} fullWidth size="large" /> : null}
          {secondary ? <Button label={secondary.label} variant="outline" icon={<MapPin size={16} color={ink[700]} />} onPress={secondary.onPress} fullWidth size="large" /> : null}
        </View>
      </View>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: spacing.sm, paddingHorizontal: spacing.base, paddingBottom: spacing.lg },
  art: { alignItems: 'center', marginBottom: spacing.sm },
  panel: { width: 132, height: 156, borderRadius: 20, overflow: 'hidden', backgroundColor: slate[100] },
  center: { textAlign: 'center' },
  note: { padding: spacing.md, borderRadius: radius.large, backgroundColor: zappy[50], marginTop: spacing.xs },
  actions: { gap: spacing.sm, marginTop: spacing.md },
});
