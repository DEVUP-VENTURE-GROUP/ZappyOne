import { translations } from './translations';

// The Service Pro dictionary currently loaded by I18nProvider (one language at a time).
// spText.js reads it, because it runs outside React.
export const spLoaded = { lang: 'en', dict: {} };

// The dictionary built into the app. Servicepro loads its text from JSON files on demand
// and admin has no language choice, so both leave the built-in copy out of their bundle.
export const baseDict = import.meta.env.VITE_CLIENT_SURFACE === 'servicepro' || import.meta.env.VITE_CLIENT_SURFACE === 'admin' ? {} : translations;