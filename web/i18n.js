import zhCN from './locales/zh-CN.js';
import en from './locales/en.js';

export const LANG_KEY = 'rcm_lang';
export const SUPPORTED_LOCALES = ['en', 'zh-CN'];

const listeners = new Set();

export function normalizeLocale(raw) {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replaceAll('_', '-').toLowerCase();
  if (!cleaned || cleaned === 'system' || cleaned === 'auto' || cleaned === '*') return undefined;
  if (cleaned === 'zh' || cleaned.startsWith('zh-')) return 'zh-CN';
  if (cleaned === 'en' || cleaned.startsWith('en-')) return 'en';
  return undefined;
}

function readLangCookie() {
  try {
    const entries = String(document.cookie || '').split(';').map(v => v.trim().split('='));
    for (const [k, v] of entries) {
      if (k === LANG_KEY && v) {
        const norm = normalizeLocale(decodeURIComponent(v));
        if (norm) return norm;
      }
    }
  } catch { /* ignore cookie access errors */ }
  return undefined;
}

function writeLangCookie(mode) {
  try {
    const secure = location?.protocol === 'https:' ? '; Secure' : '';
    if (mode === 'zh-CN' || mode === 'en') {
      document.cookie = `${LANG_KEY}=${encodeURIComponent(mode)}; Path=/; SameSite=Lax; Max-Age=31536000${secure}`;
    } else {
      document.cookie = `${LANG_KEY}=; Path=/; SameSite=Lax; Max-Age=0${secure}`;
    }
  } catch { /* ignore cookie write restrictions */ }
}

export function getLocalePreference() {
  try {
    const saved = localStorage.getItem(LANG_KEY);
    return normalizeLocale(saved) || 'system';
  } catch {
    return readLangCookie() || 'system';
  }
}

export function resolveLocale(pref = getLocalePreference()) {
  try {
    const queryLang = normalizeLocale(new URLSearchParams(location.search).get('lang'));
    if (queryLang) return queryLang;
  } catch { /* ignore location access errors */ }

  const explicit = normalizeLocale(pref);
  if (explicit) return explicit;

  const cookieLang = readLangCookie();
  if (cookieLang) return cookieLang;

  const langs = Array.isArray(navigator?.languages) && navigator.languages.length
    ? navigator.languages
    : (navigator?.language ? [navigator.language] : []);
  for (const tag of langs) {
    const norm = normalizeLocale(tag);
    if (norm) return norm;
  }
  return 'en';
}

export function currentIntlLocale() {
  return resolveLocale() === 'zh-CN' ? 'zh-CN' : 'en-US';
}

export function isZh() {
  return resolveLocale() === 'zh-CN';
}

export function syncLangDocumentState(pref = getLocalePreference()) {
  const effective = resolveLocale(pref);
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.setAttribute('lang', effective);
  }
  if (typeof document !== 'undefined' && document.querySelectorAll) {
    document.querySelectorAll('.lang-opt, [data-lang-choice]').forEach(btn => {
      const choice = btn.dataset.langChoice;
      const active = choice === pref;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }
  return effective;
}

export function setLocalePreference(mode) {
  const normalized = mode === 'zh-CN' || mode === 'en' ? mode : 'system';
  try {
    if (normalized === 'system') localStorage.removeItem(LANG_KEY);
    else localStorage.setItem(LANG_KEY, normalized);
  } catch { /* ignore storage restrictions */ }
  writeLangCookie(normalized);
  const effective = syncLangDocumentState(normalized);
  applyI18n();
  for (const fn of listeners) {
    try { fn(effective, normalized); } catch { /* keep notifying others */ }
  }
  return effective;
}

export function onLocaleChange(fn) {
  if (typeof fn === 'function') listeners.add(fn);
  return () => listeners.delete(fn);
}

export const catalogs = {
  'zh-CN': zhCN,
  en
};

export function t(key, params = {}, localeOverride) {
  const locale = localeOverride || resolveLocale();
  const dict = catalogs[locale] || catalogs.en;
  let text = dict[key] ?? catalogs.en[key] ?? key;
  for (const [k, v] of Object.entries(params)) {
    text = text.replaceAll(`{${k}}`, String(v));
  }
  return text;
}

export function applyI18n(root = typeof document !== 'undefined' ? document : null) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const pref = getLocalePreference();
  syncLangDocumentState(pref);

  root.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.dataset.i18n;
    if (key) el.textContent = t(key);
  });
  root.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    const key = el.dataset.i18nPlaceholder;
    if (key) el.setAttribute('placeholder', t(key));
  });
  root.querySelectorAll('[data-i18n-aria]').forEach(el => {
    const key = el.dataset.i18nAria;
    if (key) el.setAttribute('aria-label', t(key));
  });
  root.querySelectorAll('[data-i18n-title]').forEach(el => {
    const key = el.dataset.i18nTitle;
    if (key) el.setAttribute('title', t(key));
  });
}
