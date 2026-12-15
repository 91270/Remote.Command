import test from 'node:test';
import assert from 'node:assert/strict';

const elements = new Map();
class FakeEl {
  constructor(id) {
    this.id = id;
    this.textContent = '';
    this.className = '';
    this.hidden = false;
    this.style = {};
    this.children = [];
    this.attributes = {};
    this.classes = new Set();
    this.classList = {
      toggle: (cls, force) => {
        if (force) this.classes.add(cls);
        else this.classes.delete(cls);
      },
      contains: cls => this.classes.has(cls)
    };
  }
  setAttribute(k, v) { this.attributes[k] = v; }
  removeAttribute(k) { delete this.attributes[k]; }
  replaceChildren(...nodes) {
    this.children = nodes;
    this.textContent = nodes.map(n => n.textContent ?? '').join('');
  }
}

const neededIds = [
  'sidebar-role', 'settings-meta', 'sidebar-quota-pct', 'sidebar-quota-fill',
  'sidebar-quota-text', 'sidebar-quota-reset', 'sidebar-upgrade-btn',
  'quota-banner', 'quota-banner-text', 'usage-month-value', 'usage-quota-fill',
  'usage-month-sub', 'usage-daily-avg-sub', 'usage-chart', 'plan-card-free',
  'plan-card-pro', 'badge-plan-free', 'badge-plan-pro', 'plan-free-usage',
  'plan-pro-expiry', 'plan-upgrade-btn'
];
for (const id of neededIds) elements.set(id, new FakeEl(id));

const store = new Map([['rcm_lang', 'zh-CN']]);
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); }
};
globalThis.document = {
  documentElement: new FakeEl('html'),
  getElementById: id => elements.get(id) ?? null,
  querySelectorAll: () => [],
  createElement: tag => new FakeEl(tag),
  createTextNode: text => ({ textContent: String(text) })
};

const { setLocalePreference } = await import('../web/i18n.js');
const { state } = await import('../web/dashboard/state.js');
const { renderQuotaAndUsage } = await import('../web/dashboard/usage.js');

const el = id => elements.get(id);

test('usage.js prevents premature exhaustion banner at 9,950/10,000 and keeps Free plan separate from softQuota (#71)', () => {
  state.currentSession = { role: 'user', plan: 'free', planExpiresAt: null };
  state.usageData = { summary: { monthCalls: 9950 } };

  // 1. 9,950 / 10,000 Free plan: 99% warning, NOT exhausted
  renderQuotaAndUsage(9950, null, {
    plan: 'free',
    planExpiresAt: null,
    used: 9950,
    limit: 10000,
    remaining: 50,
    percent: 99,
    status: 'warning',
    warning: true,
    exceeded: false
  });
  assert.equal(el('sidebar-quota-pct').textContent, '99%');
  assert.equal(el('quota-banner').hidden, false);
  assert.equal(el('quota-banner').className, 'quota-banner');
  assert.match(el('quota-banner-text').textContent, /99%/);
  assert.doesNotMatch(el('quota-banner-text').textContent, /已用完/);
  assert.match(el('plan-free-usage').textContent, /99%/);

  // 2. 8,000 / 10,000 Free plan alongside softQuota 20,000 (40%): Free plan stays at 80%, not overwritten by 40%
  renderQuotaAndUsage(8000, {
    limit: 20000,
    used: 8000,
    percent: 40,
    status: 'ok',
    warning: false,
    blocking: false,
    resetAt: new Date(Date.now() + 86_400_000).toISOString()
  }, {
    plan: 'free',
    planExpiresAt: null,
    used: 8000,
    limit: 10000,
    remaining: 2000,
    percent: 80,
    status: 'warning',
    warning: true,
    exceeded: false
  });
  assert.equal(el('sidebar-quota-pct').textContent, '80%');
  assert.equal(el('sidebar-quota-text').textContent, '8,000 / 10,000 本月');
  assert.match(el('sidebar-quota-reset').textContent, /用量提醒 8,000\/20,000（40%）/);
  assert.equal(el('usage-month-value').textContent, '8,000 / 10,000');
  assert.match(el('usage-month-sub').textContent, /已使用 80%/);
  assert.match(el('quota-banner-text').textContent, /80%（8,000 \/ 10,000）/);
  assert.match(el('plan-free-usage').textContent, /8,000 \/ 10,000 次（80%）/);

  // 3. 10,000 / 10,000 (exceeded=true): shows exhausted banner
  renderQuotaAndUsage(10000, null, {
    plan: 'free',
    planExpiresAt: null,
    used: 10000,
    limit: 10000,
    remaining: 0,
    percent: 100,
    status: 'exceeded',
    warning: false,
    exceeded: true
  });
  assert.equal(el('quota-banner').className, 'quota-banner full');
  assert.match(el('quota-banner-text').textContent, /已用完/);
});

test('usage.js renders localized English quota labels when locale switches to en', () => {
  setLocalePreference('en');
  state.currentSession = { role: 'admin', plan: 'free', planExpiresAt: null };
  state.usageData = { summary: { monthCalls: 8000 } };

  renderQuotaAndUsage(8000, null, {
    plan: 'free',
    planExpiresAt: null,
    used: 8000,
    limit: 10000,
    remaining: 2000,
    percent: 80,
    status: 'warning',
    warning: true,
    exceeded: false
  });
  assert.equal(el('sidebar-role').textContent, 'Free · Administrator');
  assert.equal(el('sidebar-quota-text').textContent, '8,000 / 10,000 mo');
  assert.match(el('usage-month-sub').textContent, /80% used/);
  assert.match(el('quota-banner-text').textContent, /Monthly Free quota is at 80% \(8,000 \/ 10,000\)/);
  assert.match(el('plan-free-usage').textContent, /Used this month: 8,000 \/ 10,000 \(80%\)/);

  setLocalePreference('zh-CN');
});
