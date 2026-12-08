import { createContext, useContext, useState, useCallback, useEffect } from 'react';
import { translations, LANGUAGES, labelKey, fillIn } from './translations';
import { spLoaded } from './spStore';

const I18nCtx = createContext(null);
const STORAGE_KEY = 'zappyLang';

// Service Pro text is split into one file per language and loaded only when that language is
// chosen. Outside the Service Pro build the table is empty, so no other app ships these files.
const loaders = import.meta.env.VITE_CLIENT_SURFACE === 'servicepro' ? {
  hi: () => import('./locales/hi.json?url'),
  te: () => import('./locales/te.json?url'),
  ta: () => import('./locales/ta.json?url'),
  mr: () => import('./locales/mr.json?url'),
  bn: () => import('./locales/bn.json?url'),
} : {};

export function I18nProvider({ children }) {
  const [lang, setLangState] = useState(() => {
    try { return localStorage.getItem(STORAGE_KEY) || 'en'; } catch { return 'en'; }
  });

  const [loaded, setLoaded] = useState({ lang: 'en', dict: {} });

  useEffect(() => { document.documentElement.lang = lang; }, [lang]);

  // Load the chosen language's Service Pro file (also on startup for a saved choice). Until it
  // arrives, or if it cannot load, the screens keep showing English.
  useEffect(() => {
    const load = loaders[lang];
    if (!load) return undefined;
    let live = true;
    load()
        .then((m) => fetch(m.default))
        .then((r) => { if (!r.ok) throw new Error('locale'); return r.json(); })
        .then((dict) => {
          if (!live) return;
          spLoaded.lang = lang;
          spLoaded.dict = dict;
          setLoaded({ lang, dict });
        })
        .catch(() => { /* keep English */ });
    return () => { live = false; };
  }, [lang]);

  const setLang = useCallback((l) => {
    if (!LANGUAGES.some((x) => x.code === l)) return;
    try { localStorage.setItem(STORAGE_KEY, l); } catch { /* ignore */ }
    setLangState(l);
  }, []);

  /** t(key, englishFallback): translation for the active language, else English. */
  const t = useCallback((key, fallback) => {
    if (lang === 'en') return fallback ?? key;
    const own = loaded.lang === lang ? loaded.dict[key] : undefined;
    return own ?? translations[lang]?.[key] ?? fallback ?? key;
  }, [lang, loaded]);

  return (
    <I18nCtx.Provider value={{ lang, setLang, t, languages: LANGUAGES }}>
      {children}
    </I18nCtx.Provider>
  );
}

export function useI18n() {
  const ctx = useContext(I18nCtx);
  if (!ctx) {
    // Safe fallback so a component used outside the provider still renders English.
    return { lang: 'en', setLang: () => {}, t: (k, f) => f ?? k, languages: LANGUAGES };
  }
  return ctx;
}

export function useT() {
  return useI18n().t;
}

// A Service Pro label looked up by its English words, with values filled in: tl('Earn {amount}', { amount }).
export function useServiceProTl() {
  const t = useServiceProT();
  return useCallback((text, vars) => fillIn(t(labelKey(text), text), vars), [t]);
}

/** Translates only inside Service Pro; every other app keeps its text exactly as it was. */
export function useServiceProT() {
  const { t } = useI18n();
  return import.meta.env.VITE_CLIENT_SURFACE === 'servicepro' ? t : passthroughT;
}

const passthroughT = (key, fallback) => fallback ?? key;
