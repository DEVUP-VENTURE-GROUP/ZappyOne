/**
 * Whether this cold launch was opened to go somewhere particular: a deep link
 * to a screen, or a tap on a notification. Then the intro steps aside (one
 * short fade) so the person lands where they asked without waiting on it.
 * The app's own deep-link and notification routing is untouched.
 */
import * as Linking from 'expo-linking';
import * as Notifications from 'expo-notifications';

/** The route a launch URL asks for, '' for the app's home. */
function routeOf(url: string): string | null {
  const { scheme, hostname, path } = Linking.parse(url);
  // The dev client's own launch URL (exp+zappy://…) and Expo Go's (exp://…) are not deep links.
  if (!scheme || scheme.startsWith('exp')) return null;
  const parts = scheme === 'http' || scheme === 'https' ? [path] : [hostname, path];
  return parts.filter(Boolean).join('/').replace(/^\/+|\/+$/g, '');
}

export async function launchedToSomewhere(): Promise<boolean> {
  const [url, response] = await Promise.all([
    Linking.getInitialURL().catch(() => null),
    // The same record the app's cold-start routing reads (core/hooks/usePushNotifications).
    Notifications.getLastNotificationResponseAsync().catch(() => null),
  ]);
  if (response) return true;
  if (!url) return false;
  const route = routeOf(url);
  return route != null && route !== '' && route !== 'home';
}
