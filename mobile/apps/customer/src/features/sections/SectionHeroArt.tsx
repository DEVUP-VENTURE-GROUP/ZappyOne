/**
 * The art on the right of each section's hero, each composed for its section
 * rather than one frame reused four times:
 *
 *   cleaning  an arched window onto a real cleaning photo, a second photo tucked in front
 *   wash      a real car-wash (Car) or bike-workshop (Bike) photo, water lapping its foot
 *   repair    the animated technician on a blueprint sheet with orange corner marks
 *   beauty    a fan of real salon photos edged in gold, Women or Men
 *
 * Only real photographs and ZappyOne's own animated characters appear here.
 */
import { Image, StyleSheet, View, type ImageSourcePropType } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';
import Svg, { Path } from 'react-native-svg';
import { artSource } from '../../lib/art';
import { CharacterClip } from './CharacterClip';
import { CLIPS, PHOTOS } from './characters';
import type { SectionKey } from './sectionCatalog';

export const ART_W = 148;
export const ART_H = 188;

const photo = (path: string) => artSource(path) as ImageSourcePropType;

function Corners({ color }: { color: string }) {
  const c = (pos: object, edges: object) => <View style={[styles.corner, pos, edges, { borderColor: color }]} />;
  return (
    <>
      {c({ top: -6, left: -6 }, { borderTopWidth: 2, borderLeftWidth: 2 })}
      {c({ top: -6, right: -6 }, { borderTopWidth: 2, borderRightWidth: 2 })}
      {c({ bottom: -6, left: -6 }, { borderBottomWidth: 2, borderLeftWidth: 2 })}
      {c({ bottom: -6, right: -6 }, { borderBottomWidth: 2, borderRightWidth: 2 })}
    </>
  );
}

export function SectionHeroArt({ section, choice, active, accent }: { section: SectionKey; choice: string; active: boolean; accent: string }) {
  if (section === 'cleaning') {
    return (
      <View style={styles.box} accessibilityRole="image" accessibilityLabel="A cleaning professional mopping a living room">
        <View style={styles.arch}><Image source={photo('/services/daily_cleaning.jpg')} style={styles.fill} resizeMode="cover" /></View>
        <View style={styles.tuck}><Image source={photo('/services/bathroom_balcony.jpg')} style={styles.fill} resizeMode="cover" /></View>
      </View>
    );
  }
  if (section === 'wash') {
    const bike = choice === 'bike';
    return (
      <View style={styles.box} accessibilityRole="image" accessibilityLabel={bike ? 'A two-wheeler workshop' : 'A professional washing a car'}>
        <View style={styles.washFrame}>
          <Animated.View key={choice} entering={FadeIn.duration(260)} exiting={FadeOut.duration(200)} style={StyleSheet.absoluteFill}>
            <Image source={bike ? PHOTOS.bikeWorkshop : PHOTOS.carWash} style={styles.fill} resizeMode="cover" />
          </Animated.View>
          <Svg width={ART_W} height={34} viewBox={`0 0 ${ART_W} 34`} style={styles.wave}>
            <Path d={`M0 16 Q ${ART_W * 0.25} 4 ${ART_W * 0.5} 16 T ${ART_W} 16 L ${ART_W} 34 L 0 34 Z`} fill="rgba(10,61,145,0.55)" />
            <Path d={`M0 24 Q ${ART_W * 0.25} 14 ${ART_W * 0.5} 24 T ${ART_W} 24 L ${ART_W} 34 L 0 34 Z`} fill="rgba(7,85,217,0.85)" />
          </Svg>
        </View>
      </View>
    );
  }
  if (section === 'repair') {
    return (
      <View style={styles.box}>
        <View style={styles.sheet}>
          <CharacterClip clip="technician" active={active} style={styles.fill} label={CLIPS.technician.who} />
        </View>
        <Corners color={accent} />
      </View>
    );
  }
  const shots = choice === 'men'
    ? ['/services/mens_grooming.jpg', '/services/massage_wellness.jpg']
    : ['/services/salon_home.jpg', '/services/makeup_mehndi.jpg', '/services/massage_wellness.jpg'];
  const back = shots.slice(1);
  return (
    <Animated.View key={choice} entering={FadeIn.duration(260)} style={styles.box} accessibilityRole="image"
      accessibilityLabel={choice === 'men' ? 'A barber cutting a man’s hair' : 'A stylist cutting hair, with makeup and massage behind'}>
      {back.map((p, i) => (
        <View key={p} style={[styles.fanCard, { transform: [{ translateX: i === 0 ? -24 : 14 }, { translateY: 6 }, { rotate: i === 0 ? '-10deg' : '8deg' }] }]}>
          <Image source={photo(p)} style={styles.fill} resizeMode="cover" />
        </View>
      ))}
      <View style={[styles.fanCard, styles.fanFront]}><Image source={photo(shots[0])} style={styles.fill} resizeMode="cover" /></View>
    </Animated.View>
  );
}

const GOLD = '#C9A35A';
const styles = StyleSheet.create({
  box: { width: ART_W, height: ART_H, alignItems: 'center', justifyContent: 'center' },
  fill: { width: '100%', height: '100%' },
  arch: { position: 'absolute', right: 0, top: 0, width: ART_W - 14, height: ART_H - 10, borderTopLeftRadius: (ART_W - 14) / 2, borderTopRightRadius: (ART_W - 14) / 2, borderBottomLeftRadius: 20, borderBottomRightRadius: 20, overflow: 'hidden', borderWidth: 3, borderColor: '#FFFFFF' },
  tuck: { position: 'absolute', left: 0, bottom: 0, width: 66, height: 66, borderRadius: 16, overflow: 'hidden', borderWidth: 3, borderColor: '#FFFFFF', backgroundColor: '#fff' },
  washFrame: { width: ART_W, height: ART_H, borderRadius: 22, overflow: 'hidden', backgroundColor: '#0A3D91' },
  wave: { position: 'absolute', left: 0, bottom: 0 },
  sheet: { width: ART_W - 8, height: ART_H - 8, borderRadius: 6, overflow: 'hidden', borderWidth: 1, borderColor: 'rgba(255,255,255,0.45)' },
  corner: { position: 'absolute', width: 16, height: 16 },
  fanCard: { position: 'absolute', width: 112, height: 150, borderRadius: 16, overflow: 'hidden', borderWidth: 2, borderColor: GOLD, backgroundColor: '#E6CFB3' },
  fanFront: { width: 120, height: 162 },
});
