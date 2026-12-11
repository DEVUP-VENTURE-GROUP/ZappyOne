import { createContext, useContext, useState, useCallback, useEffect } from 'react';
import { LANGUAGES, labelKey, fillIn } from './translations';
import { spLoaded, baseDict } from './spStore';
import localeUrl from 'virtual:zappy-locales';

const I18nCtx = createContext(null);
const STORAGE_KEY = 'zappyLang';

// Service Pro text is loaded on demand from one JSON file per language (see zappyLocales
// in shared/vite.locales.js). Every other app gets an empty list, so none ships these files.

export function I18nProvider({ children }) {
  const [lang, setLangState] = useState(() => {
    try { return localStorage.getItem(STORAGE_KEY) || 'en'; } catch { return 'en'; }
  });

  const [loaded, setLoaded] = useState({ lang: 'en', dict: {} });

  useEffect(() => { document.documentElement.lang = lang; }, [lang]);

  // Load the chosen language's Service Pro file (also on startup for a saved choice). Until it
  // arrives, or if it cannot load, the screens keep showing English.
  useEffect(() => {
    const url = lang === 'en' ? '' : localeUrl(lang);
    if (!url) return undefined;
    let live = true;
    fetch(url)
        .then((r) => r.json())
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
    return own ?? baseDict[lang]?.[key] ?? fallback ?? key;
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
