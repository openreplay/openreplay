import i18n from 'i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import resourcesToBackend from 'i18next-resources-to-backend';
import { initReactI18next } from 'react-i18next';

import ENV from '../env';
import en from './locales/en.json';

// Only `en` is bundled — it is the fallback, so it must be there before the
// first render. The other five were ~190KB gzip on the critical path.
const lazyLocales = {
  es: () => import('./locales/es.json'),
  fr: () => import('./locales/fr.json'),
  ko: () => import('./locales/ko.json'),
  ru: () => import('./locales/ru.json'),
  zh: () => import('./locales/zh.json'),
  uk: () => import('./locales/uk.json'),
  tr: () => import('./locales/tr.json'),
  ja: () => import('./locales/ja.json'),
};

export const i18nReady = i18n
  .use(LanguageDetector)
  .use(
    resourcesToBackend((lng, _ns, cb) => {
      const load = lazyLocales[lng];
      if (!load) {
        // `en` is already in `resources`; an unknown code falls back to it.
        cb(null, {});
        return;
      }
      load()
        .then((mod) => cb(null, mod.default))
        .catch(cb);
    }),
  )
  .use(initReactI18next)
  .init({
    // Without this i18next treats the bundled `en` as "everything is loaded"
    // and never calls the backend for the other languages.
    partialBundledLanguages: true,
    resources: {
      en: { translation: en },
    },
    lng: localStorage.getItem('i18nextLng') || 'en',
    fallbackLng: 'en',
    // Keys are English text; with the default ':' separator "Version:" is
    // read as namespace "Version" + empty key and renders as ''.
    nsSeparator: false,
    // i18next only emits `missingKey` when saveMissing is on. The backend has
    // no `create`, so nothing is sent; the key is cached and warns once.
    saveMissing: ENV.NODE_ENV === 'development',
    interpolation: {
      escapeValue: false,
    },
    detection: {
      order: ['localStorage', 'navigator'],
      caches: ['localStorage'],
    },
    // No Suspense boundary above the router, so a suspending useTranslation
    // would take the whole tree down. initialize.tsx awaits `i18nReady`.
    react: {
      useSuspense: false,
    },
  });

i18n.on('languageChanged', (lng) => {
  localStorage.setItem('i18nextLng', lng);
});

i18n.on('missingKey', (_lngs, ns, key) => {
  console.warn(`⚠️  ${ns}:${key} is missing`);
});

export default i18n;
