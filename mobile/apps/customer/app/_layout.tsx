import '../global.css';
import { useEffect } from 'react';
import * as SplashScreen from 'expo-splash-screen';
import { AppRoot, AppStack } from '@zappy/ui/app/AppRoot';
import { isPublic, resolveRoute } from '../routes';
import { useReferralLink } from '../src/hooks/useReferralLink';
import { setCelebration } from '@zappy/ui/components/common/celebrationSlot';
import { Confetti } from '../src/Confetti';
import { ZappyLaunchAnimation, markAppReady } from '../src/features/launch';

// The launch intro hides the native splash itself, on its first frame, so the two meet without a flash.
SplashScreen.preventAutoHideAsync().catch(() => {});
// Never stuck on the splash: if the intro hasn't taken over by now, the splash goes anyway.
setTimeout(() => { try { SplashScreen.hide(); } catch { /* no splash module */ } }, 4000);

// The confetti on big moments (shared celebrationSlot).
setCelebration(Confetti);

function CustomerHooks() {
  useReferralLink();
  return null;
}

// Mounted only once AppRoot has restored the session and drawn the first screen: the intro may hand over.
function LaunchReady() {
  useEffect(() => { markAppReady(); }, []);
  return null;
}

const ROLES = ['user'] as const;

export default function RootLayout() {
  return (
    <>
      <AppRoot roles={ROLES} home="/" login="/(auth)/login" resolveRoute={resolveRoute} isPublic={isPublic}>
        <CustomerHooks />
        <LaunchReady />
        <AppStack />
      </AppRoot>
      <ZappyLaunchAnimation />
    </>
  );
}

// A crashed screen retries itself instead of taking the app down.
export { ErrorBoundary } from '@zappy/ui/components/common/ErrorBoundary';
