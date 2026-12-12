/**
 * Wraps Home's header logo so the launch intro can land its own copy exactly
 * on it: it reports where the logo is (measured live, in window coordinates,
 * so every screen size, notch and status bar is accounted for) and hides the
 * logo while the copy is in flight. Outside the intro it is a plain wrapper.
 */
import { useEffect, useRef, type ComponentRef, type ReactNode } from 'react';
import { StyleSheet, type View } from 'react-native';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';
import { headerBrandOpacity, setBrandAnchor, type AnchorMeasure } from './launchState';

export function LaunchBrandAnchor({ children }: { children: ReactNode }) {
  const ref = useRef<ComponentRef<typeof View>>(null);
  useEffect(() => {
    const measure: AnchorMeasure = (done) => {
      const node = ref.current;
      if (!node) { done(null); return; }
      node.measureInWindow((x: number, y: number, width: number, height: number) => done(width > 0 && height > 0 ? { x, y, width, height } : null));
    };
    setBrandAnchor(measure);
    return () => setBrandAnchor(null);
  }, []);
  const style = useAnimatedStyle(() => ({ opacity: headerBrandOpacity.value }));
  return <Animated.View ref={ref} collapsable={false} style={[styles.wrap, style]}>{children}</Animated.View>;
}

const styles = StyleSheet.create({ wrap: { alignSelf: 'flex-start' } });
