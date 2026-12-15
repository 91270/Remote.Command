import { currentIntlLocale, t } from '../i18n.js';
import { FREE_QUOTA, getTierLabel, state } from './state.js';
import { byId, node, api, formatTime, nextMonthResetLabel, formatDuration, formatPercent } from './core.js';

function formatNum(value) {
  return Number(value ?? 0).toLocaleString(currentIntlLocale());
}

export function syncSessionPlanBadges(planQuota) {
  if (!state.currentSession || !planQuota) return;
  state.currentSession.plan = planQuota.plan;
  state.currentSession.planExpiresAt = planQuota.planExpiresAt || null;
  byId('sidebar-role').textContent = (planQuota.plan === 'pro' ? 'Pro' : 'Free')
    + (state.currentSession.role === 'admin' ? ` · ${t('settings.roleAdmin')}` : '');
  const planDesc = planQuota.plan === 'pro'
    ? (planQuota.planExpiresAt
      ? t('settings.planProExpiry', { time: formatTime(planQuota.planExpiresAt) })
      : t('settings.planProUnlimited'))
    : t('settings.planFreeLimit', { limit: formatNum(planQuota.limit || FREE_QUOTA) });
  byId('settings-meta').textContent = t('settings.metaLine', {
    role: state.currentSession.role === 'admin' ? t('settings.roleAdmin') : t('settings.roleUser'),
    plan: planDesc
  });
}

export function renderQuotaAndUsage(monthlyCalls, softQuota = null, planQuota = state.currentPlanQuota) {
  if (planQuota) {
    state.currentPlanQuota = planQuota;
    syncSessionPlanBadges(planQuota);
  }
  const effectivePlan = planQuota ? planQuota.plan : state.currentSession?.plan;
  const isPro = effectivePlan === 'pro';
  const freeLimit = planQuota?.limit ?? FREE_QUOTA;
  const freeUsed = planQuota && !isPro ? planQuota.used : monthlyCalls;
  const { label: resetLabel, daysLeft } = nextMonthResetLabel();

  const planExceeded = !isPro && (planQuota ? Boolean(planQuota.exceeded) : (freeLimit <= 0 || freeUsed >= freeLimit));
  const rawPlanPct = isPro
    ? 0
    : (planQuota && typeof planQuota.percent === 'number'
      ? planQuota.percent
      : (freeLimit > 0 ? Math.round((freeUsed / freeLimit) * 100) : 100));
  const planPct = isPro
    ? 0
    : (planExceeded ? Math.max(100, rawPlanPct) : Math.min(99, rawPlanPct));
  const planWarning = !isPro && !planExceeded && Boolean(planQuota?.warning || planPct >= 80);

  const hasSoft = Boolean(softQuota && Number.isFinite(softQuota.limit) && softQuota.limit > 0);
  const softPct = hasSoft
    ? (softQuota.used >= softQuota.limit ? Math.max(100, softQuota.percent) : Math.min(99, softQuota.percent))
    : 0;
  const useSoftForPrimary = isPro && hasSoft;

  const pct = useSoftForPrimary ? softPct : planPct;
  const barWidth = useSoftForPrimary
    ? `${Math.min(100, softPct)}%`
    : isPro
      ? '100%'
      : `${Math.min(100, planPct)}%`;
  const barClass = useSoftForPrimary
    ? 'quota-fill' + (softQuota.status === 'exceeded' ? ' full' : softQuota.status === 'warning' ? ' warn' : '')
    : 'quota-fill' + (planExceeded ? ' full' : planWarning ? ' warn' : '');

  // Sidebar quota card
  byId('sidebar-quota-pct').textContent = useSoftForPrimary ? `${softPct}%` : (isPro ? t('usage.sidebarPro') : `${planPct}%`);
  const sFill = byId('sidebar-quota-fill');
  if (sFill.parentElement) sFill.parentElement.hidden = isPro && !hasSoft;
  sFill.style.width = barWidth;
  sFill.className = barClass;
  byId('sidebar-quota-text').textContent = useSoftForPrimary
    ? t('usage.sidebarSoft', { used: formatNum(softQuota.used), limit: formatNum(softQuota.limit) })
    : isPro
      ? t('usage.sidebarProCalls', { calls: formatNum(monthlyCalls) })
      : t('usage.sidebarSoft', { used: formatNum(freeUsed), limit: formatNum(freeLimit) });
  const softSummarySuffix = !isPro && hasSoft
    ? t('usage.softSuffix', { used: formatNum(softQuota.used), limit: formatNum(softQuota.limit), pct: softPct })
    : '';
  byId('sidebar-quota-reset').textContent = useSoftForPrimary
    ? t('usage.sidebarResetSoft', { date: resetLabel })
    : isPro
      ? (planQuota?.planExpiresAt ? t('usage.sidebarResetProExpiry', { time: formatTime(planQuota.planExpiresAt) }) : t('usage.sidebarResetProUnlimited'))
      : t('usage.sidebarResetFree', { date: resetLabel, suffix: softSummarySuffix });
  byId('sidebar-quota-reset').hidden = isPro && !hasSoft && !planQuota?.planExpiresAt;
  byId('sidebar-upgrade-btn').hidden = isPro;

  // Global top banner
  const banner = byId('quota-banner');
  const softBannerNote = hasSoft && softQuota.warning
    ? t('usage.softBanner', { used: formatNum(softQuota.used), pct: softPct })
    : '';
  if (planExceeded) {
    banner.hidden = false;
    banner.className = 'quota-banner full';
    byId('quota-banner-text').textContent = t('usage.bannerExceeded', {
      limit: formatNum(freeLimit),
      used: formatNum(freeUsed),
      date: resetLabel
    });
  } else if (planWarning) {
    banner.hidden = false;
    banner.className = 'quota-banner';
    byId('quota-banner-text').textContent = t('usage.bannerWarning', {
      pct: planPct,
      used: formatNum(freeUsed),
      limit: formatNum(freeLimit),
      date: resetLabel,
      soft: softBannerNote
    });
  } else if (hasSoft && softQuota.warning) {
    banner.hidden = false;
    banner.className = 'quota-banner';
    byId('quota-banner-text').textContent = softBannerNote;
  } else {
    banner.hidden = true;
  }

  // Usage primary KPI card
  const monthValEl = byId('usage-month-value');
  if (monthValEl) {
    if (useSoftForPrimary) {
      monthValEl.replaceChildren(
        document.createTextNode(formatNum(softQuota.used)),
        node('span', 'kpi-unit', ` / ${formatNum(softQuota.limit)}`)
      );
    } else if (isPro) {
      monthValEl.textContent = formatNum(monthlyCalls);
    } else {
      monthValEl.replaceChildren(
        document.createTextNode(formatNum(freeUsed)),
        node('span', 'kpi-unit', ` / ${formatNum(freeLimit)}`)
      );
    }
  }
  const uFill = byId('usage-quota-fill');
  if (uFill.parentElement) uFill.parentElement.hidden = isPro && !hasSoft;
  uFill.style.width = barWidth;
  uFill.className = barClass;
  byId('usage-month-sub').textContent = useSoftForPrimary
    ? t('usage.monthSubSoft', { pct: softPct, date: resetLabel })
    : isPro
      ? t('usage.monthSubPro')
      : t('usage.monthSubFree', { pct: planPct, date: resetLabel, days: daysLeft, soft: softSummarySuffix });

  if (!state.usageData) {
    const dayOfMonth = Math.max(1, new Date().getUTCDate());
    byId('usage-daily-avg-sub').textContent = t('usage.kpiAvgSub', { avg: formatNum(Math.round(monthlyCalls / dayOfMonth)) });
    renderUsageChart([]);
  }

  // Plan cards active state
  byId('plan-card-free').classList.toggle('active-plan', !isPro);
  byId('plan-card-pro').classList.toggle('active-plan', isPro);
  byId('badge-plan-free').hidden = isPro;
  byId('badge-plan-pro').hidden = !isPro;

  const freeUsageEl = byId('plan-free-usage');
  if (freeUsageEl) {
    freeUsageEl.textContent = !isPro
      ? t('plan.freeUsage', { used: formatNum(freeUsed), limit: formatNum(freeLimit), pct: planPct })
      : t('plan.freeAdminManaged');
  }
  const proExpiryEl = byId('plan-pro-expiry');
  if (proExpiryEl) {
    if (isPro) {
      proExpiryEl.hidden = false;
      proExpiryEl.textContent = planQuota?.planExpiresAt
        ? t('plan.proExpiry', { time: formatTime(planQuota.planExpiresAt) })
        : t('plan.proLifetime');
    } else {
      proExpiryEl.hidden = true;
      proExpiryEl.textContent = '';
    }
  }
  const planBtn = byId('plan-upgrade-btn');
  if (planBtn) {
    planBtn.hidden = isPro && !planQuota?.planExpiresAt;
    planBtn.textContent = isPro ? t('plan.extendPro') : t('plan.enablePro');
  }
}

export function renderRedemptions(items) {
  const wrap = byId('redeem-history-wrap');
  const container = byId('redeem-history');
  if (!wrap || !container) return;
  container.replaceChildren();
  if (!items || !items.length) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  for (const item of items) {
    const row = node('div', 'device-row');
    const main = node('div', 'device-main');
    const info = node('div', 'device-info');
    const title = node('div', 'device-name');
    title.append(
      node('code', '', `${item.codePrefix}***`),
      node('span', 'pill online', getTierLabel(item.tier) || item.tier)
    );
    info.appendChild(title);
    const expiryLabel = item.newExpiresAt ? t('usage.sidebarResetProExpiry', { time: formatTime(item.newExpiresAt) }) : t('plan.permanent');
    info.appendChild(node('div', 'device-meta', t('plan.redeemMeta', { time: formatTime(item.redeemedAt), expiry: expiryLabel })));
    main.appendChild(info);
    row.appendChild(main);
    container.appendChild(row);
  }
}

export async function refreshPlan() {
  const res = await api('plan');
  if (res.planQuota) {
    renderQuotaAndUsage(res.planQuota.used ?? 0, null, res.planQuota);
  }
  renderRedemptions(res.redemptions || []);
}

let chartObserver;

export function renderUsageChart(points) {
  const wrap = byId('usage-chart');
  if (!wrap) return;
  chartObserver?.disconnect();

  const items = Array.isArray(points) ? points : [];
  if (!items.some(point => point.calls || point.value)) {
    wrap.replaceChildren(node('div', 'empty-state', t('usage.chartEmpty')));
    return;
  }

  const focusedIndex = [...wrap.querySelectorAll('.bar-hit')].indexOf(document.activeElement);
  wrap.replaceChildren();
  const width = wrap.clientWidth;
  chartObserver = new ResizeObserver(() => {
    if (wrap.clientWidth && wrap.clientWidth !== width) renderUsageChart(items);
  });
  chartObserver.observe(wrap);
  if (!width) return;

  const maxVal = Math.max(10, ...items.map(m => Number(m.calls ?? m.value ?? 0)));
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'usage-svg');
  svg.setAttribute('viewBox', `0 0 ${width} 210`);

  const padL = Math.max(32, String(maxVal).length * 8 + 10), padB = 28, padT = 16, padR = 20;
  const chartH = 210 - padT - padB;
  const chartW = width - padL - padR;

  for (let i = 0; i <= 2; i++) {
    const y = padT + (chartH / 2) * i;
    const line = document.createElementNS(ns, 'line');
    line.setAttribute('x1', String(padL));
    line.setAttribute('x2', String(width - padR));
    line.setAttribute('y1', String(y));
    line.setAttribute('y2', String(y));
    svg.appendChild(line);

    const lbl = document.createElementNS(ns, 'text');
    lbl.setAttribute('x', String(padL - 8));
    lbl.setAttribute('y', String(y + 4));
    lbl.setAttribute('text-anchor', 'end');
    lbl.textContent = String(Math.round(maxVal * (1 - i / 2)));
    svg.appendChild(lbl);
  }

  const slotW = chartW / items.length;
  const barW = Math.min(36, Math.max(4, slotW * 0.56));
  const showEvery = Math.ceil(48 / slotW);

  const tooltip = node('div', 'usage-chart-tooltip');
  tooltip.hidden = true;

  items.forEach((m, idx) => {
    const count = Number(m.calls ?? m.value ?? 0);
    const h = count > 0 ? Math.max(5, (count / maxVal) * chartH) : 2;
    const x = padL + idx * slotW + (slotW - barW) / 2;
    const y = padT + chartH - h;
    const periodLabel = m.date || m.month || m.label;
    const tipText = t('usage.chartTooltip', {
      period: periodLabel,
      count: formatNum(count),
      ok: m.succeeded ?? 0,
      fail: m.failed ?? 0
    });

    const rect = document.createElementNS(ns, 'rect');
    rect.setAttribute('class', 'bar' + (count === 0 ? ' zero' : ''));
    rect.setAttribute('x', String(x));
    rect.setAttribute('y', String(y));
    rect.setAttribute('width', String(barW));
    rect.setAttribute('height', String(h));

    const hit = document.createElementNS(ns, 'rect');
    hit.setAttribute('class', 'bar-hit');
    hit.setAttribute('x', String(padL + idx * slotW));
    hit.setAttribute('y', String(padT));
    hit.setAttribute('width', String(slotW));
    hit.setAttribute('height', String(chartH));
    hit.setAttribute('tabindex', idx === Math.max(0, Math.min(focusedIndex, items.length - 1)) ? '0' : '-1');
    hit.setAttribute('aria-label', tipText);

    const showTip = () => {
      rect.classList.add('is-active');
      tooltip.textContent = tipText;
      tooltip.hidden = false;
      const topbarBottom = document.querySelector('.mobile-topbar').getBoundingClientRect().bottom;
      const bounds = wrap.getBoundingClientRect();
      const top = Math.min(bounds.height - tooltip.offsetHeight, topbarBottom + 6 - bounds.top);
      tooltip.style.top = Math.max(4, top) + 'px';
      const inset = tooltip.offsetWidth / 2;
      const x = padL + (idx + 0.5) * slotW;
      tooltip.style.left = Math.max(inset, Math.min(wrap.clientWidth - inset, x)) + 'px';
    };
    const hideTip = () => {
      rect.classList.remove('is-active');
      tooltip.hidden = true;
    };
    hit.addEventListener('click', showTip);
    hit.addEventListener('keydown', event => {
      if (event.key === 'Escape') hideTip();
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        svg.querySelectorAll('.bar-hit')[idx + (event.key === 'ArrowRight' ? 1 : -1)]?.focus();
      }
    });
    hit.addEventListener('mouseenter', showTip);
    hit.addEventListener('focus', showTip);
    hit.addEventListener('mouseleave', hideTip);
    hit.addEventListener('blur', hideTip);

    const title = document.createElementNS(ns, 'title');
    title.textContent = tipText;
    hit.appendChild(title);
    svg.appendChild(rect);
    svg.appendChild(hit);

    if ((items.length - 1 - idx) % showEvery === 0) {
      const xText = document.createElementNS(ns, 'text');
      xText.setAttribute('x', String(x + barW / 2));
      xText.setAttribute('y', String(210 - 8));
      xText.setAttribute('text-anchor', 'middle');
      xText.textContent = m.label;
      svg.appendChild(xText);
    }
  });

  wrap.append(svg, tooltip);
  if (focusedIndex >= 0) svg.querySelector('[tabindex="0"]').focus({ preventScroll: true });
}

export function renderUsageRankList(containerId, items, emptyText, renderRow) {
  const container = byId(containerId);
  if (!container) return;
  container.replaceChildren();
  if (!items || !items.length) {
    container.appendChild(node('div', 'empty-state', emptyText));
    return;
  }
  const maxCalls = Math.max(1, ...items.map(i => Number(i.calls || 0)));
  for (const item of items) {
    container.appendChild(renderRow(item, maxCalls));
  }
}

export function renderUsagePanel(data) {
  if (!data || !data.summary) return;
  const s = data.summary;
  renderQuotaAndUsage(s.monthCalls ?? 0, data.softQuota ?? null);

  byId('usage-30d-value').textContent = formatNum(s.last30dCalls ?? 0);
  byId('usage-daily-avg-sub').textContent = t('usage.kpiAvgSub', { avg: formatNum(s.dailyAverageMonth ?? 0) });
  byId('usage-success-rate').textContent = formatPercent(s.successRate30d);
  byId('usage-success-sub').textContent = s.terminalCalls30d > 0
    ? t('usage.kpiSuccessSub', { ok: formatNum(s.succeededCalls30d), total: formatNum(s.terminalCalls30d) })
    : t('usage.kpiSuccessEmpty');
  byId('usage-avg-duration').textContent = formatDuration(s.avgDurationMs30d);
  byId('usage-duration-sub').textContent = s.activeTasks > 0
    ? t('usage.kpiDurationActive', { count: s.activeTasks })
    : t('usage.kpiDurationInit');

  const subtitle = byId('usage-trend-subtitle');
  if (state.usageRange === '6m') {
    if (subtitle) subtitle.textContent = t('usage.trendSub6m');
    renderUsageChart(data.monthlyTrend || []);
  } else {
    if (subtitle) subtitle.textContent = t('usage.trendSub30d');
    renderUsageChart(data.dailyTrend || []);
  }

  renderUsageRankList('usage-top-tools', data.topTools || [], t('usage.topToolsEmpty'), (item, maxCalls) => {
    const row = node('div', 'usage-rank-item');
    const head = node('div', 'usage-rank-head');
    const nameWrap = node('div', 'usage-rank-name');
    nameWrap.appendChild(node('code', '', item.toolName));
    head.append(nameWrap, node('span', 'usage-rank-count tabular', t('usage.callsCount', { count: formatNum(item.calls) })));

    const bar = node('div', 'usage-rank-bar');
    const fill = node('div', 'usage-rank-fill');
    fill.style.width = `${Math.max(4, Math.round((item.calls / maxCalls) * 100))}%`;
    bar.appendChild(fill);

    const meta = node(
      'div',
      'usage-rank-meta',
      t('usage.rankMeta', { rate: formatPercent(item.successRate), duration: formatDuration(item.avgDurationMs) })
    );
    row.append(head, bar, meta);
    return row;
  });

  renderUsageRankList('usage-devices', data.deviceDistribution || [], t('usage.devicesDistEmpty'), (item, maxCalls) => {
    const row = node('div', 'usage-rank-item');
    const head = node('div', 'usage-rank-head');
    const nameWrap = node('div', 'usage-rank-name');
    const label = item.deviceName || t('usage.removedDevice', { id: String(item.deviceId || '').slice(0, 8) });
    nameWrap.appendChild(node('strong', '', label));
    if (item.deleted) nameWrap.appendChild(node('span', 'pill', t('usage.deletedBadge')));
    else if (item.revoked) nameWrap.appendChild(node('span', 'pill revoked', t('devices.statusRevoked')));
    head.append(nameWrap, node('span', 'usage-rank-count tabular', t('usage.callsShare', { count: formatNum(item.calls), share: item.sharePercent })));

    const bar = node('div', 'usage-rank-bar');
    const fill = node('div', 'usage-rank-fill');
    fill.style.width = `${Math.max(4, Math.round((item.calls / maxCalls) * 100))}%`;
    bar.appendChild(fill);

    const meta = node(
      'div',
      'usage-rank-meta',
      t('usage.rankMeta', { rate: formatPercent(item.successRate), duration: formatDuration(item.avgDurationMs) })
    );
    row.append(head, bar, meta);
    return row;
  });
}

export async function refreshUsage() {
  state.usageData = await api('usage');
  renderUsagePanel(state.usageData);
}
