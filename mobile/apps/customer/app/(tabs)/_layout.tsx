import { Image, StyleSheet, View } from 'react-native';
import { Tabs } from 'expo-router';
import { CalendarCheck, Droplets, Flower2, Wrench } from 'lucide-react-native';
import { ZAPPY_MARK } from '@zappy/ui/components/ZappyLogo';
import { useCurrentSeasonQuery } from '@zappy/core/api';
import useFestiveLook from '@zappy/core/shared/useFestiveLook';
import { useReducedMotion } from '@zappy/core/hooks/useReducedMotion';
import { useT } from '@zappy/ui/lib/i18n';
import { JhalarEdge } from '../../src/features/home/festive/JhalarEdge';
import { SafeSection } from '@zappy/ui/components/common/SafeSection';
import { colors } from '@zappy/ui/theme/colors';
import { ZappyTabBar, type ZappyTabBarProps } from '../../src/features/navigation/ZappyTabBar';
import { VacuumIcon } from '../../src/features/navigation/VacuumIcon';
import { ActiveJobPill } from '../../src/features/home/ActiveJobPill';
import { RateLastJob } from '../../src/features/home/RateLastJob';

// ZO: the ZappyOne mark itself, in full colour when selected and softened when not.
function BrandIcon({ focused, size }: { focused: boolean; size: number }) {
  return <Image source={ZAPPY_MARK} style={{ width: size * 1.3, height: size, opacity: focused ? 1 : 0.55 }} resizeMode="contain" accessibilityIgnoresInvertColors />;
}

/**
 * Six tabs, in this order: ZO (Home), Cleaning, Wash, Repair, Beauty, Bookings.
 * Stores, Profile, All services and Track stay as routes without a button, opened
 * from the Home hero, the Home header and the live-job pill.
 *
 * One bar on every platform (ZappyTabBar): iOS's native tab bar folds a sixth
 * tab into "More" on a phone. On iOS 26 it sits on Liquid Glass. A festival
 * wears it lightly.
 */
export default function CustomerTabs() {
  const t = useT();
  const { data } = useCurrentSeasonQuery(undefined);
  const festive = useFestiveLook(data?.season?.theme, useReducedMotion());
  // A festival dresses the bar in its own wash and bunting.
  const background = festive ? (
    <View style={[styles.festiveBack, { backgroundColor: festive.wash }]}>
      <SafeSection name="festive-tabbar"><JhalarEdge color={festive.dark ? festive.accent : festive.paint[4] || festive.accent} /></SafeSection>
    </View>
  ) : undefined;
  return (
    <View style={{ flex: 1, backgroundColor: festive ? festive.wash : colors.background }}>
      <Tabs backBehavior="history" safeAreaInsets={{ bottom: 0 }} screenOptions={{ headerShown: false }}
        tabBar={(props) => (
          <ZappyTabBar {...(props as unknown as ZappyTabBarProps)} visible={VISIBLE} background={background}
            tint={festive ? festive.accent : colors.primary} capsuleColor={festive ? 'rgba(255,255,255,0.6)' : '#E8F0FF'} />
        )}>
        <Tabs.Screen name="index" options={{ title: 'ZO', tabBarAccessibilityLabel: of(t('nav.home', 'Home'), 1), tabBarIcon: ({ focused }) => <BrandIcon focused={focused} size={20} /> }} />
        <Tabs.Screen name="cleaning" options={{ title: 'Cleaning', tabBarAccessibilityLabel: of('Cleaning', 2), tabBarIcon: ({ color }) => <VacuumIcon color={color} size={21} /> }} />
        <Tabs.Screen name="wash" options={{ title: 'Wash', tabBarAccessibilityLabel: of('Wash', 3), tabBarIcon: ({ color }) => <Droplets color={color} size={21} /> }} />
        <Tabs.Screen name="repairs" options={{ title: 'Repair', tabBarAccessibilityLabel: of('Repair', 4), tabBarIcon: ({ color }) => <Wrench color={color} size={21} /> }} />
        <Tabs.Screen name="beauty" options={{ title: 'Beauty', tabBarAccessibilityLabel: of('Beauty', 5), tabBarIcon: ({ color }) => <Flower2 color={color} size={21} /> }} />
        <Tabs.Screen name="orders" options={{ title: t('nav.bookings', 'Bookings'), tabBarAccessibilityLabel: of(t('nav.bookings', 'Bookings'), 6), tabBarIcon: ({ color }) => <CalendarCheck color={color} size={21} /> }} />
        <Tabs.Screen name="stores" options={HIDDEN} />
        <Tabs.Screen name="services" options={HIDDEN} />
        <Tabs.Screen name="profile" options={HIDDEN} />
        <Tabs.Screen name="track" options={HIDDEN} />
      </Tabs>
      <ActiveJobPill />
      <RateLastJob />
    </View>
  );
}

// A route of this navigator without a button. Not `href: null`: expo-router 58 redirects away from those, so Bookings and Profile could not be opened.
// Screen readers count only the six visible tabs, not the hidden routes.
const of = (label: string, n: number) => `${label}, tab, ${n} of 6`;
const HIDDEN = { tabBarButton: () => null, tabBarItemStyle: { display: 'none' as const } };

const VISIBLE = ['index', 'cleaning', 'wash', 'repairs', 'beauty', 'orders'];

const styles = StyleSheet.create({
  festiveBack: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: 30, overflow: 'hidden' },
});
