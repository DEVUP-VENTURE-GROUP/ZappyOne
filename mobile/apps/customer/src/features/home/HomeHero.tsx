/**
 * Home's welcome: "Every Service. One Place." with the two things ZappyOne
 * does (book a service, shop from local stores) and an arched mosaic of real
 * category photos that walks through every kind of service (HomeHeroArt).
 * Replaces the old two-way switch, whose "Book a service" half did nothing.
 */
import { Pressable, StyleSheet, View } from 'react-native';
import { Store, Wrench } from 'lucide-react-native';
import { Gradient, Text } from '@zappy/ui/components';
import { spacing } from '@zappy/ui/theme/spacing';
import { HomeHeroArt } from './HomeHeroArt';

export function HomeHero({ onBook, onStores, active }: { onBook: () => void; onStores: () => void; active: boolean }) {
  return (
    <Gradient colors={['#08265F', '#0755D9']} style={styles.card}>
      <View style={styles.row}>
        <View style={styles.text}>
          <Text variant="caption" weight="extrabold" color="#9FC0FF" style={styles.eyebrow}>ZAPPYONE</Text>
          <Text weight="black" color="#fff" style={styles.title} accessibilityRole="header">
            Every Service.{'\n'}<Text weight="black" color="#FF8A00" style={styles.title}>One Place.</Text>
          </Text>
          <Text variant="bodySmall" color="#D5E3FF" style={styles.sub}>Book trusted services and discover helpful local businesses.</Text>
        </View>
        <HomeHeroArt active={active} />
      </View>
      <View style={styles.actions}>
        <Pressable onPress={onBook} accessibilityRole="button" style={[styles.btn, styles.primary]}>
          <Wrench size={16} color="#0755D9" /><Text variant="bodySmall" weight="extrabold" color="#0755D9">Book a service</Text>
        </Pressable>
        <Pressable onPress={onStores} accessibilityRole="button" style={[styles.btn, styles.secondary]}>
          <Store size={16} color="#fff" /><Text variant="bodySmall" weight="extrabold" color="#fff">Shop from stores</Text>
        </Pressable>
      </View>
    </Gradient>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 24, padding: spacing.base, gap: spacing.md },
  row: { flexDirection: 'row', gap: spacing.md, alignItems: 'center' },
  text: { flex: 1, gap: 4, justifyContent: 'center' },
  eyebrow: { letterSpacing: 1.6 },
  title: { fontSize: 27, lineHeight: 31, letterSpacing: -0.5 },
  sub: { marginTop: 4, lineHeight: 19 },
  actions: { flexDirection: 'row', gap: spacing.sm },
  btn: { flex: 1, height: 44, borderRadius: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  primary: { backgroundColor: '#fff' },
  secondary: { borderWidth: 1.5, borderColor: 'rgba(255,255,255,0.7)' },
});
