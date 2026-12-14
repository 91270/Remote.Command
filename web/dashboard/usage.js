import { FREE_QUOTA, tierLabels, state } from './state.js';
import { byId, node, api, formatTime, nextMonthResetLabel, formatDuration, formatPercent } from './core.js';

export function syncSessionPlanBadges(planQuota) {
  if (!state.currentSession || !planQuota) return;
  state.currentSession.plan = planQuota.plan;
  state.currentSession.planExpiresAt = planQuota.planExpiresAt || null;
  byId('sidebar-role').textContent = (planQuota.plan === 'pro' ? 'Pro' : 'Free') + (state.currentSession.role === 'admin' ? ' · 管理员' : '');
  const planDesc = planQuota.plan === 'pro'
    ? (planQuota.planExpiresAt ? `Pro（有效期至 ${formatTime(planQuota.planExpiresAt)}）` : 'Pro（不限次数）')
    : `Free（${(planQuota.limit || FREE_QUOTA).toLocaleString()} 次/月）`;
  byId('settings-meta').textContent = `角色：${state.currentSession.role === 'admin' ? '管理员' : '普通用户'} · 当前套餐：${planDesc}`;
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
  byId('sidebar-quota-pct').textContent = useSoftForPrimary ? `${softPct}%` : (isPro ? 'Pro' : `${planPct}%`);
  const sFill = byId('sidebar-quota-fill');
  sFill.style.width = barWidth;
  sFill.className = barClass;
  byId('sidebar-quota-text').textContent = useSoftForPrimary
    ? `${softQuota.used.toLocaleString()} / ${softQuota.limit.toLocaleString()} 本月`
    : isPro
      ? `${monthlyCalls.toLocaleString()} 次 · 不限次数`
      : `${freeUsed.toLocaleString()} / ${freeLimit.toLocaleString()} 本月`;
  const softSummarySuffix = !isPro && hasSoft
    ? ` · 软配额 ${softQuota.used.toLocaleString()}/${softQuota.limit.toLocaleString()}（${softPct}%）`
    : '';
  byId('sidebar-quota-reset').textContent = useSoftForPrimary
    ? `软配额提醒（不限制调用）· ${resetLabel} 重置`
    : isPro
      ? (planQuota?.planExpiresAt ? `有效期至 ${formatTime(planQuota.planExpiresAt)}` : '本月不限调用次数')
      : `将于 ${resetLabel} 00:00 UTC 重置${softSummarySuffix}`;
  byId('sidebar-upgrade-btn').hidden = isPro;

  // Global top banner
  const banner = byId('quota-banner');
  const softBannerNote = hasSoft && softQuota.warning
    ? (softQuota.status === 'exceeded'
      ? `（同时已达软配额 ${softPct}%：${softQuota.used.toLocaleString()} / ${softQuota.limit.toLocaleString()}，仅告警不阻断调用）`
      : `（同时已达软配额 80% 提醒线：${softQuota.used.toLocaleString()} / ${softQuota.limit.toLocaleString()}，${softPct}%）`)
    : '';
  if (planExceeded) {
    banner.hidden = false;
    banner.className = 'quota-banner full';
    byId('quota-banner-text').textContent = `本月 Free 套餐 ${freeLimit.toLocaleString()} 次设备调用额度已用完（${freeUsed.toLocaleString()} / ${freeLimit.toLocaleString()}）。已配对设备仍保持在线，将于 ${resetLabel} 00:00 UTC 重置，或使用兑换码升级 Pro 立即恢复。`;
  } else if (planWarning) {
    banner.hidden = false;
    banner.className = 'quota-banner';
    byId('quota-banner-text').textContent = `本月 Free 套餐调用额度已使用 ${planPct}%（${freeUsed.toLocaleString()} / ${freeLimit.toLocaleString()}），将于 ${resetLabel} 00:00 UTC 重置。${softBannerNote}`;
  } else if (hasSoft && softQuota.warning) {
    banner.hidden = false;
    banner.className = 'quota-banner' + (softQuota.status === 'exceeded' ? ' full' : '');
    byId('quota-banner-text').textContent = softQuota.status === 'exceeded'
      ? `本月工具调用已达软配额 ${softPct}%（${softQuota.used.toLocaleString()} / ${softQuota.limit.toLocaleString()}，仅告警不阻断调用），将于 ${resetLabel} 重置。`
      : `本月工具调用已达软配额 80% 提醒线（${softQuota.used.toLocaleString()} / ${softQuota.limit.toLocaleString()}，${softPct}%，仅告警不阻断调用），将于 ${resetLabel} 重置。`;
  } else {
    banner.hidden = true;
  }

  // Usage primary KPI card
  const monthValEl = byId('usage-month-value');
  if (monthValEl) {
    if (useSoftForPrimary) {
      monthValEl.replaceChildren(
        document.createTextNode(softQuota.used.toLocaleString()),
        node('span', 'kpi-unit', ` / ${softQuota.limit.toLocaleString()}`)
      );
    } else if (isPro) {
      monthValEl.textContent = monthlyCalls.toLocaleString();
    } else {
      monthValEl.replaceChildren(
        document.createTextNode(freeUsed.toLocaleString()),
        node('span', 'kpi-unit', ` / ${freeLimit.toLocaleString()}`)
      );
    }
  }
  const uFill = byId('usage-quota-fill');
  uFill.style.width = barWidth;
  uFill.className = barClass;
  byId('usage-month-sub').textContent = useSoftForPrimary
    ? `已用 ${softPct}%（不限制调用）· ${resetLabel} 重置`
    : isPro
      ? '当前为 Pro 套餐，不限制月度调用次数'
      : `已使用 ${planPct}% · ${resetLabel} 重置（剩余 ${daysLeft} 天）${softSummarySuffix}`;

  if (!state.usageData) {
    const dayOfMonth = Math.max(1, new Date().getUTCDate());
    byId('usage-daily-avg-sub').textContent = `本月日均 ${Math.round(monthlyCalls / dayOfMonth).toLocaleString()} 次/天`;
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
      ? `本月已调用：${freeUsed.toLocaleString()} / ${freeLimit.toLocaleString()} 次（${planPct}%）`
      : `基础版包含每月 ${freeLimit.toLocaleString()} 次调用`;
  }
  const proExpiryEl = byId('plan-pro-expiry');
  if (proExpiryEl) {
    if (isPro) {
      proExpiryEl.hidden = false;
      proExpiryEl.textContent = planQuota?.planExpiresAt
        ? `当前有效期至 ${formatTime(planQuota.planExpiresAt)}`
        : '永久 Pro，不限时长与调用次数';
    } else {
      proExpiryEl.hidden = true;
      proExpiryEl.textContent = '';
    }
  }
  const planBtn = byId('plan-upgrade-btn');
  if (planBtn) {
    planBtn.textContent = isPro ? '使用兑换码延长有效期' : '使用兑换码启用 Pro';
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
      node('span', 'pill online', tierLabels[item.tier] || item.tier)
    );
    info.appendChild(title);
    const expiryLabel = item.newExpiresAt ? `有效期至 ${formatTime(item.newExpiresAt)}` : '永久有效';
    info.appendChild(node('div', 'device-meta', `兑换于 ${formatTime(item.redeemedAt)} · ${expiryLabel}`));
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

export function renderUsageChart(points) {
  const wrap = byId('usage-chart');
  if (!wrap) return;
  wrap.replaceChildren();

  let items = Array.isArray(points) ? points : [];
  if (!items.length) {
    const now = new Date();
    items = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      items.push({ label: `${d.getUTCMonth() + 1}月`, calls: 0, succeeded: 0, failed: 0 });
    }
  }

  const maxVal = Math.max(10, ...items.map(m => Number(m.calls ?? m.value ?? 0)));
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'usage-svg');
  svg.setAttribute('viewBox', '0 0 680 210');

  const padL = 44, padB = 28, padT = 16, padR = 16;
  const chartH = 210 - padT - padB;
  const chartW = 680 - padL - padR;

  for (let i = 0; i <= 2; i++) {
    const y = padT + (chartH / 2) * i;
    const line = document.createElementNS(ns, 'line');
    line.setAttribute('x1', String(padL));
    line.setAttribute('x2', String(680 - padR));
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
  const barW = Math.max(6, Math.min(46, slotW * 0.54));
  const showEvery = items.length > 14 ? 5 : 1;

  const tooltip = node('div', 'usage-chart-tooltip');
  tooltip.hidden = true;

  items.forEach((m, idx) => {
    const count = Number(m.calls ?? m.value ?? 0);
    const h = count > 0 ? Math.max(5, (count / maxVal) * chartH) : 2;
    const x = padL + idx * slotW + (slotW - barW) / 2;
    const y = padT + chartH - h;
    const periodLabel = m.date || m.month || m.label;
    const tipText = `${periodLabel} · ${count.toLocaleString()} 次调用（成功 ${m.succeeded ?? 0} / 失败 ${m.failed ?? 0}）`;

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
    hit.setAttribute('tabindex', '0');
    hit.setAttribute('aria-label', tipText);

    const showTip = () => {
      rect.classList.add('is-active');
      tooltip.textContent = tipText;
      tooltip.hidden = false;
      const centerPct = ((padL + idx * slotW + slotW / 2) / 680) * 100;
      tooltip.style.left = `${Math.max(14, Math.min(86, centerPct))}%`;
    };
    const hideTip = () => {
      rect.classList.remove('is-active');
      tooltip.hidden = true;
    };
    hit.addEventListener('mouseenter', showTip);
    hit.addEventListener('focus', showTip);
    hit.addEventListener('mouseleave', hideTip);
    hit.addEventListener('blur', hideTip);

    const title = document.createElementNS(ns, 'title');
    title.textContent = tipText;
    hit.appendChild(title);
    svg.appendChild(rect);
    svg.appendChild(hit);

    if (idx % showEvery === 0 || idx === items.length - 1) {
      const xText = document.createElementNS(ns, 'text');
      xText.setAttribute('x', String(x + barW / 2));
      xText.setAttribute('y', String(210 - 8));
      xText.setAttribute('text-anchor', 'middle');
      xText.textContent = m.label;
      svg.appendChild(xText);
    }
  });

  wrap.append(svg, tooltip);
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

  byId('usage-30d-value').textContent = Number(s.last30dCalls ?? 0).toLocaleString();
  byId('usage-daily-avg-sub').textContent = `本月日均 ${Number(s.dailyAverageMonth ?? 0).toLocaleString()} 次/天`;
  byId('usage-success-rate').textContent = formatPercent(s.successRate30d);
  byId('usage-success-sub').textContent = s.terminalCalls30d > 0
    ? `成功 ${s.succeededCalls30d.toLocaleString()} / 已结束 ${s.terminalCalls30d.toLocaleString()}`
    : '暂无已结束调用';
  byId('usage-avg-duration').textContent = formatDuration(s.avgDurationMs30d);
  byId('usage-duration-sub').textContent = s.activeTasks > 0
    ? `当前有 ${s.activeTasks} 个任务运行中 · 仅记录调用元数据`
    : '仅记录调用元数据';

  const subtitle = byId('usage-trend-subtitle');
  if (state.usageRange === '6m') {
    if (subtitle) subtitle.textContent = '近 6 个月按月统计，不包含参数明细与返回结果';
    renderUsageChart(data.monthlyTrend || []);
  } else {
    if (subtitle) subtitle.textContent = '近 30 天按日统计，不包含参数明细与返回结果';
    renderUsageChart(data.dailyTrend || []);
  }

  renderUsageRankList('usage-top-tools', data.topTools || [], '近 30 天暂无工具调用记录。', (item, maxCalls) => {
    const row = node('div', 'usage-rank-item');
    const head = node('div', 'usage-rank-head');
    const nameWrap = node('div', 'usage-rank-name');
    nameWrap.appendChild(node('code', '', item.toolName));
    head.append(nameWrap, node('span', 'usage-rank-count tabular', `${item.calls.toLocaleString()} 次`));

    const bar = node('div', 'usage-rank-bar');
    const fill = node('div', 'usage-rank-fill');
    fill.style.width = `${Math.max(4, Math.round((item.calls / maxCalls) * 100))}%`;
    bar.appendChild(fill);

    const meta = node(
      'div',
      'usage-rank-meta',
      `成功率 ${formatPercent(item.successRate)} · 平均耗时 ${formatDuration(item.avgDurationMs)}`
    );
    row.append(head, bar, meta);
    return row;
  });

  renderUsageRankList('usage-devices', data.deviceDistribution || [], '近 30 天暂无设备调用记录。', (item, maxCalls) => {
    const row = node('div', 'usage-rank-item');
    const head = node('div', 'usage-rank-head');
    const nameWrap = node('div', 'usage-rank-name');
    const label = item.deviceName || `已移除设备 (${String(item.deviceId || '').slice(0, 8)})`;
    nameWrap.appendChild(node('strong', '', label));
    if (item.deleted) nameWrap.appendChild(node('span', 'pill', '已删除'));
    else if (item.revoked) nameWrap.appendChild(node('span', 'pill revoked', '已停用'));
    head.append(nameWrap, node('span', 'usage-rank-count tabular', `${item.calls.toLocaleString()} 次 · ${item.sharePercent}%`));

    const bar = node('div', 'usage-rank-bar');
    const fill = node('div', 'usage-rank-fill');
    fill.style.width = `${Math.max(4, Math.round((item.calls / maxCalls) * 100))}%`;
    bar.appendChild(fill);

    const meta = node(
      'div',
      'usage-rank-meta',
      `成功率 ${formatPercent(item.successRate)} · 平均耗时 ${formatDuration(item.avgDurationMs)}`
    );
    row.append(head, bar, meta);
    return row;
  });
}

export async function refreshUsage() {
  state.usageData = await api('usage');
  renderUsagePanel(state.usageData);
}
