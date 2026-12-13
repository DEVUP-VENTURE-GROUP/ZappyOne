/**
 * One service, as every section shows it: its real photo, its name, the
 * catalog's starting price when there is one, and a badge when it cannot be
 * booked straight away. The whole card is the button.
 */
import { memo } from 'react';
import { Image, Pressable, StyleSheet, View } from 'react-native';
import Animated, { FadeInDown, useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from 'react-native-reanimated';
import { ChevronRight } from 'lucide-react-native';
import { servicePhoto } from '@zappy/core/shared/serviceArt';
import { serviceIcon } from '@zappy/ui/components/home/serviceIcons';
import { Gradient } from '@zappy/ui/components';
import { Text } from '@zappy/ui/components';
import { ink, slate } from '@zappy/ui/theme/colors';
import { spacing } from '@zappy/ui/theme/spacing';
import { artSource } from '../../lib/art';
import { BADGE, rupees, type Availability } from './availability';
import type { CatalogService } from './useServiceAvailability';

function ServiceCardBase({ service, state, accent, index = 0, onPress, wide = false }: {
  service: CatalogService; state: Availability; accent: string; index?: number; onPress: (s: CatalogService) => void;
  /** Alone in its group: the full width, with a wider photo. */
  wide?: boolean;
}) {
  const reduced = useReducedMotion();
  const press = useSharedValue(1);
  const pressStyle = useAnimatedStyle(() => ({ transform: [{ scale: press.value }] }));
  const photo = artSource(servicePhoto(service));
  const badge = BADGE[state];
  const muted = state !== 'AVAILABLE';
  const price = typeof service.fromPaise === 'number' && service.fromPaise > 0 ? `From ₹${rupees(service.fromPaise)}` : null;
  // One real line about it: the catalog's tagline, else its first listed job.
  const blurb = service.tagline || service.highlights?.[0]?.name || '';
  const Icon = serviceIcon(service.icon);
  const label = [service.name, blurb, price, badge, service.isPopular ? 'Popular' : null].filter(Boolean).join(', ');

  return (
    <Animated.View entering={reduced ? undefined : FadeInDown.delay(Math.min(index, 8) * 45).duration(320)} style={wide ? styles.wideCell : styles.cell}>
      <Animated.View style={pressStyle}>
        <Pressable onPress={() => onPress(service)} onPressIn={() => { press.value = withSpring(0.97, { damping: 18 }); }} onPressOut={() => { press.value = withSpring(1, { damping: 14 }); }}
          accessibilityRole="button" accessibilityLabel={label} accessibilityHint={muted ? 'Shows why it can’t be booked yet' : 'Opens the service'} style={styles.card}>
          <View style={[styles.photoBox, wide && styles.widePhoto]}>
            {photo ? <Image source={photo} style={[styles.photo, muted && styles.mutedPhoto]} resizeMode="cover" />
              : <Gradient colors={['#08265F', '#0755D9']} style={[styles.photo, styles.noPhoto]}><Icon size={34} color="#fff" strokeWidth={1.6} /></Gradient>}
            {service.isPopular && !badge ? <View style={[styles.badge, styles.popular]}><Text variant="caption" weight="bold" color="#fff" style={styles.badgeText}>Popular</Text></View> : null}
            {badge ? <View style={styles.badge}><Text variant="caption" weight="bold" color={ink[900]} style={styles.badgeText}>{badge}</Text></View> : null}
          </View>
          <View style={styles.body}>
            <View style={styles.texts}>
              <Text variant="bodySmall" weight="bold" color={ink[900]} numberOfLines={2} style={styles.name}>{service.name}</Text>
              {blurb ? <Text variant="caption" color={ink[500]} numberOfLines={1}>{blurb}</Text> : null}
            </View>
            <View style={styles.foot}>
              {price ? <Text variant="caption" weight="bold" color={muted ? ink[500] : accent}>{price}</Text> : <Text variant="caption" color={ink[500]}>{muted ? 'Tap to learn more' : 'See options'}</Text>}
              <ChevronRight size={14} color={ink[400]} />
            </View>
          </View>
        </Pressable>
      </Animated.View>
    </Animated.View>
  );
}

export const ServiceCard = memo(ServiceCardBase);

const styles = StyleSheet.create({
  cell: { width: '48.5%' },
  wideCell: { width: '100%' },
  widePhoto: { aspectRatio: 2.4 },
  card: { borderRadius: 18, backgroundColor: '#fff', overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth, borderColor: slate[200], shadowColor: '#0A1F44', shadowOpacity: 0.06, shadowRadius: 10, shadowOffset: { width: 0, height: 4 }, elevation: 2 },
  photoBox: { aspectRatio: 1.25, backgroundColor: slate[100] },
  photo: { width: '100%' as const, height: '100%' as const },
  mutedPhoto: { opacity: 0.55 },
  noPhoto: { alignItems: 'center', justifyContent: 'center' },
  popular: { backgroundColor: '#FF8A00' },
  texts: { gap: 2 },
  badge: { position: 'absolute', left: 8, top: 8, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.94)' },
  badgeText: { fontSize: 11 },
  body: { padding: spacing.md, gap: 6, minHeight: 92, justifyContent: 'space-between' },
  name: { lineHeight: 18 },
  foot: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
});
