import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const {
  WEB_LANG_COOKIE,
  normalizeWebLocale,
  parseAcceptLanguage,
  readLangCookie,
  resolveRequestLocale,
  serverCatalogs,
  createWebTranslator
} = await import('../dist/web-i18n.js');

const { catalogs, normalizeLocale, resolveLocale, t } = await import('../web/i18n.js');

function extractPlaceholders(str) {
  return [...String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1]).sort();
}

function assertCatalogParity(name, zhMap, enMap) {
  const zhKeys = Object.keys(zhMap).sort();
  const enKeys = Object.keys(enMap).sort();
  const missingInEn = zhKeys.filter(k => !Object.hasOwn(enMap, k));
  const missingInZh = enKeys.filter(k => !Object.hasOwn(zhMap, k));
  assert.deepEqual(missingInEn, [], `${name}: keys missing in en: ${missingInEn.join(', ')}`);
  assert.deepEqual(missingInZh, [], `${name}: keys missing in zh-CN: ${missingInZh.join(', ')}`);
  for (const key of zhKeys) {
    assert.equal(typeof zhMap[key], 'string', `${name}: zh-CN.${key} must be a string`);
    assert.equal(typeof enMap[key], 'string', `${name}: en.${key} must be a string`);
    assert.notEqual(zhMap[key].length, 0, `${name}: zh-CN.${key} must be non-empty`);
    assert.notEqual(enMap[key].length, 0, `${name}: en.${key} must be non-empty`);
    assert.deepEqual(
      extractPlaceholders(enMap[key]),
      extractPlaceholders(zhMap[key]),
      `${name}: placeholder mismatch for ${key}`
    );
  }
}

test('serverCatalogs (src/web-i18n.ts) has 100% key and placeholder parity between zh-CN and en', () => {
  assertCatalogParity('serverCatalogs', serverCatalogs['zh-CN'], serverCatalogs.en);
});

test('web catalogs (web/i18n.js) has 100% key and placeholder parity between zh-CN and en', () => {
  assertCatalogParity('webCatalogs', catalogs['zh-CN'], catalogs.en);
});

test('every data-i18n* key in landing.html, index.html, and approve.html exists in both zh-CN and en catalogs', () => {
  for (const file of ['web/landing.html', 'web/index.html', 'web/approve.html']) {
    const html = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    const matches = [...html.matchAll(/data-i18n(?:-[a-z]+)?="([^"]+)"/g)].map(m => m[1]);
    assert.ok(matches.length > 0, `${file} should declare data-i18n attributes`);
    const missing = matches.filter(k => !Object.hasOwn(catalogs['zh-CN'], k) || !Object.hasOwn(catalogs.en, k));
    assert.deepEqual(missing, [], `${file}: undefined i18n keys: ${missing.join(', ')}`);
  }
});

test('every t(...) literal key referenced in web/*.js exists in both zh-CN and en catalogs', () => {
  const files = [
    'web/landing.js',
    'web/approve.js',
    'web/dashboard.js',
    'web/dashboard/state.js',
    'web/dashboard/core.js',
    'web/dashboard/devices.js',
    'web/dashboard/tasks.js',
    'web/dashboard/usage.js',
    'web/dashboard/admin.js'
  ];
  for (const file of files) {
    const src = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    assert.equal(src.includes('innerHTML'), false, `${file} must not use innerHTML`);
    const keys = [...src.matchAll(/\bt\(\s*'([a-zA-Z0-9._-]+)'/g)].map(m => m[1]);
    const missing = keys.filter(k => !Object.hasOwn(catalogs['zh-CN'], k) || !Object.hasOwn(catalogs.en, k));
    assert.deepEqual(missing, [], `${file}: undefined literal t() keys: ${missing.join(', ')}`);
  }
  const i18nSrc = readFileSync(new URL('../web/i18n.js', import.meta.url), 'utf8');
  assert.equal(i18nSrc.includes('innerHTML'), false, 'web/i18n.js must not use innerHTML');
  for (const localeFile of ['web/locales/zh-CN.js', 'web/locales/en.js']) {
    const localeSrc = readFileSync(new URL('../' + localeFile, import.meta.url), 'utf8');
    assert.equal(localeSrc.includes('innerHTML'), false, `${localeFile} must not use innerHTML`);
  }
});

test('dashboard UI modules and localized server handlers avoid hardcoded Chinese copy', () => {
  const checkedFiles = [
    'src/dashboard.ts',
    'src/google-auth.ts',
    'src/admin-api.ts',
    'web/i18n.js',
    'web/landing.js',
    'web/approve.js',
    'web/dashboard.js',
    'web/dashboard/state.js',
    'web/dashboard/core.js',
    'web/dashboard/devices.js',
    'web/dashboard/tasks.js',
    'web/dashboard/usage.js',
    'web/dashboard/admin.js'
  ];
  for (const file of checkedFiles) {
    const src = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    assert.equal(/[\u4e00-\u9fa5]/.test(src), false, `${file} must not hardcode Chinese strings outside locale packs`);
  }
});

test('resolveRequestLocale prioritizes ?lang= query > rcm_lang cookie > Accept-Language > en fallback', () => {
  assert.equal(normalizeWebLocale('zh_TW'), 'zh-CN');
  assert.equal(normalizeWebLocale('en-GB'), 'en');
  assert.equal(normalizeWebLocale('fr-FR'), undefined);

  assert.equal(parseAcceptLanguage('zh-CN,zh;q=0.9,en;q=0.8'), 'zh-CN');
  assert.equal(parseAcceptLanguage('en-US,en;q=0.9,zh-CN;q=0.8'), 'en');
  assert.equal(parseAcceptLanguage('fr-FR,de;q=0.8'), undefined);

  const req = (accept, cookie) => ({
    headers: {
      ...(accept ? { 'accept-language': accept } : {}),
      ...(cookie ? { cookie } : {})
    }
  });

  // Fallback to en when unsupported or absent
  assert.equal(resolveRequestLocale(req('fr-FR,ja;q=0.5')), 'en');
  assert.equal(resolveRequestLocale(req()), 'en');

  // Accept-Language applies when cookie/query absent
  assert.equal(resolveRequestLocale(req('zh-CN,en;q=0.8')), 'zh-CN');
  assert.equal(resolveRequestLocale(req('en-US,zh-CN;q=0.8')), 'en');

  // Cookie overrides Accept-Language
  assert.equal(readLangCookie(req('', `${WEB_LANG_COOKIE}=zh-CN`)), 'zh-CN');
  assert.equal(resolveRequestLocale(req('en-US', `${WEB_LANG_COOKIE}=zh-CN`)), 'zh-CN');
  assert.equal(resolveRequestLocale(req('zh-CN', `${WEB_LANG_COOKIE}=en`)), 'en');

  // Query overrides Cookie & Accept-Language
  assert.equal(
    resolveRequestLocale(req('zh-CN', `${WEB_LANG_COOKIE}=zh-CN`), new URL('https://x.test/oauth/authorize?lang=en')),
    'en'
  );
  assert.equal(
    resolveRequestLocale(req('en-US', `${WEB_LANG_COOKIE}=en`), new URL('https://x.test/oauth/authorize?lang=zh')),
    'zh-CN'
  );

  const trEn = createWebTranslator('en');
  assert.equal(trEn('auth.rateLimitBody', { seconds: 15 }), 'Too many activation attempts. Please try again in 15 seconds.');
  assert.equal(normalizeLocale('zh-Hans'), 'zh-CN');
  assert.equal(resolveLocale('en'), 'en');
  assert.equal(t('console.updatedAt', { time: '12:00:00' }, 'en'), 'Updated 12:00:00');
});
