/**
 * Cleaning tab icon: a canister vacuum cleaner, drawn on lucide's 24-unit grid
 * with the same 2-unit round stroke, so it sits evenly beside the other tab
 * icons. lucide has only a robot vacuum, which reads as a plain disc at tab size.
 */
import type { ColorValue } from 'react-native';
import Svg, { Circle, Path } from 'react-native-svg';

export function VacuumIcon({ color = 'currentColor', size = 24, strokeWidth = 2 }: { color?: ColorValue; size?: number; strokeWidth?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      {/* canister body and its wheel */}
      <Path d="M2 20v-3a5 5 0 0 1 5-5h1.5a4.5 4.5 0 0 1 4.5 4.5V20z" />
      <Circle cx={7.5} cy={17} r={1.5} />
      {/* hose, wand and floor head */}
      <Path d="M12.5 13.5C14 9 13 4.5 16.5 3" />
      <Path d="M16.5 3l2.5 16.5" />
      <Path d="M15.5 20.5h6" />
    </Svg>
  );
}
