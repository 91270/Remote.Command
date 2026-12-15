import type { IncomingMessage } from 'node:http';
import webEn from './locales/web-en.js';
import webZhCN from './locales/web-zh-CN.js';

export const SUPPORTED_WEB_LOCALES = ['en', 'zh-CN'] as const;
export type WebLocale = (typeof SUPPORTED_WEB_LOCALES)[number];
export const WEB_LANG_COOKIE = 'rcm_lang';

/** Normalize an arbitrary language tag or preference into a supported Web locale. */
export function normalizeWebLocale(raw?: unknown): WebLocale | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replaceAll('_', '-').toLowerCase();
  if (!cleaned || cleaned === 'system' || cleaned === 'auto' || cleaned === '*') return undefined;
  if (cleaned === 'zh' || cleaned.startsWith('zh-')) return 'zh-CN';
  if (cleaned === 'en' || cleaned.startsWith('en-')) return 'en';
  return undefined;
}

/** Parse an HTTP Accept-Language header ordered by quality weights and return the first supported locale. */
export function parseAcceptLanguage(header?: string): WebLocale | undefined {
  if (typeof header !== 'string' || !header.trim()) return undefined;
  const items = header
    .split(',')
    .map((part, idx) => {
      const segments = part.trim().split(';');
      const tag = segments[0]?.trim() ?? '';
      let q = 1;
      for (const seg of segments.slice(1)) {
        const match = /^q\s*=\s*([0-9.]+)$/i.exec(seg.trim());
        if (match) {
          const parsed = Number(match[1]);
          if (Number.isFinite(parsed)) q = Math.max(0, Math.min(1, parsed));
        }
      }
      return { tag, q, idx };
    })
    .filter(item => item.tag && item.q > 0)
    .sort((a, b) => (b.q !== a.q ? b.q - a.q : a.idx - b.idx));

  for (const item of items) {
    const matched = normalizeWebLocale(item.tag);
    if (matched) return matched;
  }
  return undefined;
}

/** Read an explicit Web locale preference from the rcm_lang cookie. */
export function readLangCookie(req: IncomingMessage): WebLocale | undefined {
  const entries = (req.headers.cookie ?? '').split(';').map(v => v.trim().split('='));
  for (const [k, v] of entries) {
    if (k === WEB_LANG_COOKIE && v) {
      try {
        const normalized = normalizeWebLocale(decodeURIComponent(v));
        if (normalized) return normalized;
      } catch {
        const normalized = normalizeWebLocale(v);
        if (normalized) return normalized;
      }
    }
  }
  return undefined;
}

/** Resolve Web request locale: ?lang= > rcm_lang cookie > Accept-Language > 'en'. */
export function resolveRequestLocale(req: IncomingMessage, url?: URL): WebLocale {
  const queryLang = normalizeWebLocale(url?.searchParams.get('lang'));
  if (queryLang) return queryLang;

  const cookieLang = readLangCookie(req);
  if (cookieLang) return cookieLang;

  const rawAccept = req.headers['accept-language'];
  const acceptStr = Array.isArray(rawAccept) ? rawAccept.join(',') : rawAccept;
  return parseAcceptLanguage(acceptStr) ?? 'en';
}

export const serverCatalogs = {
  'zh-CN': webZhCN,
  en: webEn
} as const;

export type ServerI18nKey = keyof typeof webZhCN;

export type WebTranslator = (key: ServerI18nKey, params?: Record<string, string | number>) => string;

export function createWebTranslator(locale: WebLocale): WebTranslator {
  const dict = serverCatalogs[locale] ?? serverCatalogs.en;
  return (key, params = {}) => {
    let text: string = dict[key] ?? serverCatalogs.en[key] ?? key;
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
    return text;
  };
}
