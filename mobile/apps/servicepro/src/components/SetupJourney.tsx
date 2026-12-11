import { Pressable, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import { ArrowRight, Check, Clock3, Wallet } from 'lucide-react-native';
import { useProviderSetupJourneyQuery } from '@zappy/core/api';
import { Appear, Text } from '@zappy/ui/components';
import { providerPath } from '@zappy/ui/provider/paths';
import { accent, colors, ink, slate, success, zappy } from '@zappy/ui/theme/colors';
import { radius } from '@zappy/ui/theme/radius';
import { spacing } from '@zappy/ui/theme/spacing';

interface Item { key: string; label: string; done: boolean; path: string }
interface Step { key: string; label: string; hint?: string; done: boolean; waiting?: boolean; path: string; items?: Item[] }

// The one road from sign-up to the first job, in order: every step numbered, the next one open with exactly what is left, waits on ZappyOne shown as waits.
export function SetupJourney({ full = false }: { full?: boolean }) {
  const router = useRouter();
  const { data } = useProviderSetupJourneyQuery(undefined);
  if (!data) return null;
  const go = (path: string) => router.push(providerPath(path) as never);
  const pay = data.pay as Step | null | undefined;
  // Set up and approved but no UPI ID: customers can only pay cash, so that one reminder stays on the home.
  if (data.complete && !full) return pay && !pay.done ? <PayNudge pay={pay} onOpen={() => go(pay.path)} /> : null;
  const steps = data.steps as Step[];
  const open = data.next?.key;
  return (
    <Appear>
      <View style={styles.card}>
        <Text variant="caption" weight="bold" color={zappy[700]}>Step {Math.min(data.done + 1, data.total)} of {data.total}</Text>
        <Text variant={full ? 'pageTitle' : 'body'} weight="black">{data.next ? 'Get ready for jobs' : 'ZappyOne is checking your details'}</Text>
        <Text variant="bodySmall" color={ink[500]}>{data.next ? 'Do these in order. It takes about 10 minutes.' : 'We will tell you when you are approved, usually within a day.'}</Text>
        <View style={styles.track}><View style={[styles.fill, { width: `${Math.round((data.done / data.total) * 100)}%` }]} /></View>
        {steps.map((s, i) => {
          const isOpen = s.key === open;
          const left = (s.items || []).filter((x) => !x.done);
          return (
            <View key={s.key} style={[styles.step, isOpen && styles.openStep]}>
              <Pressable onPress={() => go(s.path)} accessibilityRole="button" accessibilityLabel={s.label} style={styles.row}>
                <View style={[styles.dot, s.done ? styles.dotDone : s.waiting ? styles.dotWait : isOpen ? styles.dotOpen : null]}>
                  {s.done ? <Check size={15} color="#fff" strokeWidth={3} /> : s.waiting ? <Clock3 size={14} color={accent[700]} /> : <Text variant="caption" weight="bold" color={isOpen ? '#fff' : ink[500]}>{i + 1}</Text>}
                </View>
                <View style={styles.flex}>
                  <Text variant="body" weight="semibold" color={s.done ? ink[500] : ink[900]}>{s.label}</Text>
                  <Text variant="caption" color={ink[500]}>{s.done ? 'Done' : s.waiting ? 'ZappyOne is checking this' : s.hint || ''}</Text>
                </View>
                {isOpen ? <ArrowRight size={18} color={zappy[600]} /> : null}
              </Pressable>
              {isOpen && left.length ? (
                <View style={styles.items}>
                  {left.map((x) => (
                    <Pressable key={x.key} onPress={() => go(`${x.path}?focus=${x.key}`)} accessibilityRole="button" style={styles.item}>
                      <Text variant="bodySmall" weight="medium" style={styles.flex}>{x.label}</Text>
                      <ArrowRight size={14} color={slate[400]} />
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </View>
          );
        })}
        {pay && !pay.done ? <PayNudge pay={pay} onOpen={() => go(pay.path)} /> : null}
      </View>
    </Appear>
  );
}

function PayNudge({ pay, onOpen }: { pay: Step; onOpen: () => void }) {
  return (
    <Pressable onPress={onOpen} accessibilityRole="button" style={styles.pay}>
      <Wallet size={18} color={slate[500]} />
      <View style={styles.flex}>
        <Text variant="bodySmall" weight="semibold">{pay.label} <Text variant="bodySmall" color={ink[400]}>· optional</Text></Text>
        <Text variant="caption" color={ink[500]}>{pay.hint}</Text>
      </View>
      <ArrowRight size={15} color={slate[400]} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { gap: spacing.sm, padding: spacing.base, borderRadius: radius.large, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  track: { height: 6, borderRadius: 3, overflow: 'hidden', backgroundColor: slate[100] },
  fill: { height: '100%', backgroundColor: zappy[600] },
  step: { borderRadius: radius.medium, borderWidth: 1, borderColor: 'transparent' },
  openStep: { borderColor: zappy[200], backgroundColor: zappy[50] },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, minHeight: 52 },
  dot: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center', backgroundColor: slate[100] },
  dotDone: { backgroundColor: success[600] },
  dotWait: { backgroundColor: accent[100] },
  dotOpen: { backgroundColor: zappy[600] },
  items: { gap: spacing.xs, paddingLeft: 52, paddingRight: spacing.md, paddingBottom: spacing.md },
  item: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.md, minHeight: 44, borderRadius: radius.medium, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  pay: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, padding: spacing.md, borderRadius: radius.medium, borderWidth: 1, borderStyle: 'dashed', borderColor: slate[300] },
  flex: { flex: 1, minWidth: 0 },
});
