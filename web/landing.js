import { applyI18n, onLocaleChange, resolveLocale, setLocalePreference, t } from '/manage/assets/i18n.js';

const THEME_KEY = 'rcm_theme';
const root = document.documentElement;

function applyTheme(mode) {
  if (mode === 'light' || mode === 'dark') {
    root.setAttribute('data-theme', mode);
  } else {
    root.removeAttribute('data-theme');
  }
}

function currentTheme() {
  let saved;
  try { saved = localStorage.getItem(THEME_KEY); } catch { return 'system'; }
  return saved === 'light' || saved === 'dark' ? saved : 'system';
}

function syncLandingText() {
  applyI18n();
  document.title = t('landing.pageTitle');
}

applyTheme(currentTheme());
syncLandingText();
onLocaleChange(syncLandingText);

const langToggle = document.getElementById('lang-toggle');
if (langToggle) {
  langToggle.addEventListener('click', () => {
    const next = resolveLocale() === 'zh-CN' ? 'en' : 'zh-CN';
    setLocalePreference(next);
  });
}

const toggle = document.getElementById('theme-toggle');
if (toggle) {
  toggle.addEventListener('click', () => {
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const cur = root.dataset.theme || 'system';
    const effectiveDark = cur === 'dark' || (cur === 'system' && prefersDark);
    const next = effectiveDark ? 'light' : 'dark';
    try { localStorage.setItem(THEME_KEY, next); } catch { /* Apply for this page only. */ }
    applyTheme(next);
  });
}

fetch('/manage/api/session', { credentials: 'same-origin' })
  .then(r => (r.ok ? r.json() : null))
  .then(session => {
    if (!session) return;
    const heroCta = document.getElementById('hero-primary-cta');
    const heroLabel = document.getElementById('hero-primary-cta-label');
    if (heroCta && heroLabel) {
      heroCta.href = '/manage';
      heroCta.querySelector('.google-g-icon')?.remove();
      heroLabel.dataset.i18n = 'landing.enterConsole';
      heroLabel.textContent = t('landing.enterConsole');
    }
  })
  .catch(() => {});
