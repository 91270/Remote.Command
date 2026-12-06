import { FREE_QUOTA, platformNames, tierLabels, state } from './state.js';
import { byId, node, button, notice, api, formatTime, relativeTime, formatAuditDetails, formatBytes, formatUptime, confirmAction } from './core.js';

let refreshHandler = async () => {};

export function setAdminRefreshHandler(fn) {
  refreshHandler = typeof fn === 'function' ? fn : async () => {};
}

// --- Policy Form State Machine ---
function readPolicyFormValues() {
  return {
    registrationMode: byId('policy-reg-mode').value,
    freeMonthlyQuota: Number(byId('policy-free-quota').value),
    resultTtlMinutes: Number(byId('policy-result-ttl').value)
  };
}

function samePolicyValues(a, b) {
  if (!a || !b) return false;
  return a.registrationMode === b.registrationMode
    && Number(a.freeMonthlyQuota) === Number(b.freeMonthlyQuota)
    && Number(a.resultTtlMinutes) === Number(b.resultTtlMinutes);
}

function clearPolicySavedTimer() {
  if (state.policyForm.savedTimer) {
    clearTimeout(state.policyForm.savedTimer);
    state.policyForm.savedTimer = null;
  }
}

export function renderPolicyFormState() {
  const pill = byId('admin-policy-state');
  const resetBtn = byId('admin-policy-reset');
  const submitBtn = byId('admin-policy-submit');
  const pf = state.policyForm;

  if (pill) {
    const labelMap = {
      idle: '已同步',
      editing: '未保存修改（自动刷新不覆盖）',
      saving: '正在保存…',
      saved: '已保存并同步',
      error: '保存失败（已保留编辑内容）'
    };
    pill.className = 'form-state-pill ' + pf.state;
    pill.textContent = labelMap[pf.state] || '已同步';
  }
  if (resetBtn) {
    resetBtn.hidden = !(pf.state === 'editing' || pf.state === 'error');
    resetBtn.disabled = pf.state === 'saving';
  }
  if (submitBtn) {
    submitBtn.disabled = pf.state === 'saving';
  }
}

export function handlePolicyInputChange() {
  clearPolicySavedTimer();
  const pf = state.policyForm;
  if (pf.state === 'saving') return;
  const dirty = !pf.baseline || !samePolicyValues(readPolicyFormValues(), pf.baseline);
  pf.state = dirty ? 'editing' : 'idle';
  pf.lastError = '';
  const feedback = byId('admin-policy-feedback');
  if (feedback) {
    feedback.className = 'subtle';
    feedback.textContent = dirty ? '有未保存修改；可点击「保存系统策略」提交，或「放弃修改」恢复服务器配置。' : '';
  }
  renderPolicyFormState();
}

export function resetAdminPolicyDraft() {
  clearPolicySavedTimer();
  const pf = state.policyForm;
  if (pf.baseline) {
    byId('policy-reg-mode').value = pf.baseline.registrationMode;
    byId('policy-free-quota').value = String(pf.baseline.freeMonthlyQuota);
    byId('policy-result-ttl').value = String(pf.baseline.resultTtlMinutes);
  }
  pf.state = 'idle';
  pf.lastError = '';
  const feedback = byId('admin-policy-feedback');
  if (feedback) {
    feedback.className = 'subtle';
    feedback.textContent = '已恢复为服务器当前配置。';
  }
  renderPolicyFormState();
}

export async function submitAdminPolicy() {
  clearPolicySavedTimer();
  const pf = state.policyForm;
  if (pf.state === 'saving') return;

  const feedback = byId('admin-policy-feedback');
  pf.state = 'saving';
  pf.lastError = '';
  if (feedback) {
    feedback.className = 'subtle';
    feedback.textContent = '正在保存系统策略…';
  }
  renderPolicyFormState();

  const nextValues = readPolicyFormValues();
  try {
    await api('admin/settings', nextValues);
    pf.baseline = nextValues;
    pf.state = 'saved';
    if (feedback) {
      feedback.className = 'subtle feedback-success';
      feedback.textContent = '系统策略已保存并立即生效。';
    }
    renderPolicyFormState();
    notice('系统策略已更新。');
    await refreshHandler();
    pf.savedTimer = setTimeout(() => {
      if (state.policyForm.state === 'saved') {
        state.policyForm.state = 'idle';
        renderPolicyFormState();
      }
      state.policyForm.savedTimer = null;
    }, 2500);
  } catch (error) {
    pf.state = 'error';
    pf.lastError = error.message;
    if (feedback) {
      feedback.className = 'error feedback-error';
      feedback.textContent = `保存失败：${error.message}（当前输入已保留，可直接修改或重试）`;
    }
    renderPolicyFormState();
    notice(error.message, true);
  }
}

// --- Admin Plan Modal State Machine ---
export function openAdminPlanModal(user) {
  state.adminPlanTargetUserId = user.id;
  state.adminPlanForm = { state: 'idle', lastError: '' };
  byId('admin-plan-user-label').textContent = `目标账号：${user.email || user.displayName || user.id}`;
  const planSel = byId('admin-plan-select');
  planSel.value = user.plan === 'pro' ? 'pro' : 'free';
  byId('admin-plan-duration').value = '30';
  byId('admin-plan-duration-wrap').hidden = planSel.value !== 'pro';
  byId('admin-plan-custom-quota').value = user.customMonthlyQuota ? String(user.customMonthlyQuota) : '';
  const feedback = byId('admin-plan-feedback');
  if (feedback) {
    feedback.hidden = true;
    feedback.className = 'subtle';
    feedback.textContent = '';
  }
  const submitBtn = byId('admin-plan-submit');
  if (submitBtn) submitBtn.disabled = false;
  byId('admin-plan-dialog').showModal();
}

export async function submitAdminPlan() {
  if (!state.adminPlanTargetUserId || state.adminPlanForm.state === 'saving') return;
  const feedback = byId('admin-plan-feedback');
  const submitBtn = byId('admin-plan-submit');
  state.adminPlanForm = { state: 'saving', lastError: '' };
  if (submitBtn) submitBtn.disabled = true;
  if (feedback) {
    feedback.hidden = false;
    feedback.className = 'subtle';
    feedback.textContent = '正在保存更改…';
  }

  try {
    const plan = byId('admin-plan-select').value === 'pro' ? 'pro' : 'free';
    const durVal = byId('admin-plan-duration').value;
    const durationDays = plan === 'pro' ? (durVal === 'permanent' ? null : Number(durVal)) : null;
    const customRaw = byId('admin-plan-custom-quota').value.trim();
    const customMonthlyQuota = customRaw ? Number(customRaw) : null;
    await api(`admin/users/${state.adminPlanTargetUserId}/plan`, { plan, durationDays, customMonthlyQuota });
    state.adminPlanForm = { state: 'idle', lastError: '' };
    if (feedback) {
      feedback.hidden = true;
      feedback.textContent = '';
    }
    byId('admin-plan-dialog').close();
    notice('已更新用户套餐与配额设置。');
    await refreshHandler();
  } catch (error) {
    state.adminPlanForm = { state: 'error', lastError: error.message };
    if (feedback) {
      feedback.hidden = false;
      feedback.className = 'error feedback-error';
      feedback.textContent = `保存失败：${error.message}（输入已保留，请修改后重试）`;
    }
    notice(error.message, true);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

export function resetAdminFormStates() {
  clearPolicySavedTimer();
  state.policyForm = { state: 'idle', baseline: null, lastError: '', savedTimer: null };
  state.adminPlanForm = { state: 'idle', lastError: '' };
  const policyFeedback = byId('admin-policy-feedback');
  if (policyFeedback) {
    policyFeedback.className = 'subtle';
    policyFeedback.textContent = '';
  }
  const planFeedback = byId('admin-plan-feedback');
  if (planFeedback) {
    planFeedback.hidden = true;
    planFeedback.className = 'subtle';
    planFeedback.textContent = '';
  }
  renderPolicyFormState();
}

// --- Admin Console Rendering & Actions ---
function renderAdminHealthPanel(health) {
  const statusEl = byId('admin-health-status');
  const metaEl = byId('admin-health-meta');
  const grid = byId('admin-health-grid');
  const bucketsEl = byId('admin-health-buckets');
  if (!grid || !bucketsEl || !health) return;

  const isHealthy = health.status === 'ok' && health.sqlite?.ok !== false;
  if (statusEl) {
    statusEl.className = 'pill ' + (isHealthy ? 'online' : 'revoked');
    statusEl.textContent = isHealthy ? '健康' : '异常';
  }
  if (metaEl) {
    metaEl.textContent = `Gateway v${health.gatewayVersion || '—'} · Node ${health.nodeVersion || '—'} · 已运行 ${formatUptime(health.uptimeSec)}`;
  }

  const makeTile = (labelText, valueText, subText, tone = '') => {
    const tile = node('article', 'health-tile' + (tone ? ` is-${tone}` : ''));
    tile.append(
      node('span', 'health-tile-label', labelText),
      node('strong', 'health-tile-value', valueText),
      node('span', 'health-tile-sub', subText)
    );
    return tile;
  };

  const sqlite = health.sqlite || { ok: false, dbBytes: 0, walBytes: 0, shmBytes: 0, totalBytes: 0, journalMode: 'unknown' };
  const walBytes = Number(sqlite.walBytes || 0);
  const dbTone = !sqlite.ok ? 'error' : walBytes > 32 * 1024 * 1024 ? 'warn' : '';
  const loop = health.eventLoop || { p50Ms: 0, p99Ms: 0, maxMs: 0 };
  const loopTone = Number(loop.p99Ms || 0) >= 100 ? 'warn' : '';
  const mem = health.memory || { rssBytes: 0, heapUsedBytes: 0, heapTotalBytes: 0 };
  const hub = health.syncHub || { activeLongPolls: 0, activeTaskWaiters: 0 };
  const rl = health.rateLimiter || { totalHits: 0, activeKeys: 0, maxKeys: 0, buckets: {} };
  const rlHits = Number(rl.totalHits || 0);

  grid.replaceChildren(
    makeTile('活跃长轮询连接', Number(hub.activeLongPolls || 0).toLocaleString(), `挂起任务等待者 ${Number(hub.activeTaskWaiters || 0)}`),
    makeTile(
      'SQLite 存储水位',
      formatBytes(Number(sqlite.totalBytes || 0)),
      `${sqlite.ok ? '正常' : '不可用'} · 主库 ${formatBytes(Number(sqlite.dbBytes || 0))} · WAL ${formatBytes(walBytes)} (${sqlite.journalMode || 'wal'})`,
      dbTone
    ),
    makeTile('事件循环延迟', `p99 ${Number(loop.p99Ms || 0)} ms`, `p50 ${Number(loop.p50Ms || 0)} ms · 最大 ${Number(loop.maxMs || 0)} ms`, loopTone),
    makeTile('进程内存（RSS）', formatBytes(Number(mem.rssBytes || 0)), `堆已用 ${formatBytes(Number(mem.heapUsedBytes || 0))} / ${formatBytes(Number(mem.heapTotalBytes || 0))}`),
    makeTile('限流拦截命中', rlHits.toLocaleString(), `活跃窗口键 ${Number(rl.activeKeys || 0)} / ${Number(rl.maxKeys || 0)}`, rlHits > 0 ? 'warn' : '')
  );

  bucketsEl.replaceChildren(node('span', '', '限流分桶拦截：'));
  const bucketEntries = Object.entries(rl.buckets || {});
  const nonZero = bucketEntries.filter(([, count]) => Number(count) > 0);
  if (nonZero.length) {
    for (const [name, count] of nonZero) {
      bucketsEl.appendChild(node('span', 'health-bucket-chip has-hits', `${name}: ${Number(count).toLocaleString()}`));
    }
  } else {
    bucketsEl.appendChild(node('span', 'health-bucket-chip', '全部接口当前 0 拦截'));
  }
}

export async function refreshAdminOverview() {
  const ov = await api('admin/overview');
  byId('admin-kpi-users').textContent = Number(ov.users.total || 0).toLocaleString();
  byId('admin-kpi-users-sub').textContent = `Pro ${ov.users.pro} · Free ${ov.users.free} · 禁用 ${ov.users.disabled}`;
  byId('admin-kpi-devices').textContent = Number(ov.devices.online || 0).toLocaleString();
  byId('admin-kpi-devices-sub').textContent = `已配对 ${ov.devices.total} 台（离线 ${ov.devices.offline} · 已撤销 ${ov.devices.revoked}）`;
  byId('admin-kpi-calls').textContent = Number(ov.usage.monthCalls || 0).toLocaleString();
  byId('admin-kpi-calls-sub').textContent = `有效计费 ${Number(ov.usage.monthBillableCalls || 0).toLocaleString()} · 进行中 ${ov.usage.activeTasks || 0}`;
  const totalActiveCodes = (ov.codes.activeInvites || 0) + (ov.codes.activeRedeemCodes || 0);
  byId('admin-kpi-codes').textContent = totalActiveCodes.toLocaleString();
  byId('admin-kpi-codes-sub').textContent = `邀请码 ${ov.codes.activeInvites} · 兑换码 ${ov.codes.activeRedeemCodes} · 已核销 ${ov.codes.totalRedemptions}`;
  renderAdminHealthPanel(ov.health);
}

export async function refreshAdminUsers() {
  const qs = new URLSearchParams();
  const q = byId('admin-user-search').value.trim();
  const plan = byId('admin-user-plan').value;
  const status = byId('admin-user-status').value;
  if (q) qs.set('q', q);
  if (plan) qs.set('plan', plan);
  if (status) qs.set('status', status);
  const { users } = await api('admin/users' + (qs.size ? '?' + qs.toString() : ''));
  const container = byId('admin-users-list');
  container.replaceChildren();
  if (!users.length) {
    container.appendChild(node('div', 'empty-state', '没有匹配的用户账号。'));
    return;
  }
  for (const u of users) {
    const row = node('div', 'device-row');
    const main = node('div', 'device-main');
    main.appendChild(node('span', 'status-dot' + (u.status === 'active' ? ' online' : '')));
    const info = node('div', 'device-info');
    const title = node('div', 'device-name');
    title.appendChild(node('span', '', u.email || u.displayName || u.id));
    title.appendChild(node('span', 'pill' + (u.role === 'admin' ? ' online' : ''), u.role === 'admin' ? '管理员' : '用户'));
    title.appendChild(node('span', 'pill' + (u.plan === 'pro' ? ' online' : ''), u.plan === 'pro' ? 'Pro' : 'Free'));
    if (u.status === 'disabled') title.appendChild(node('span', 'pill revoked', '已禁用'));
    info.appendChild(title);

    const quotaDesc = u.plan === 'pro'
      ? (u.planExpiresAt ? `到期 ${formatTime(u.planExpiresAt)}` : '永久 Pro')
      : `本月 ${u.billableMonthlyCalls.toLocaleString()} / ${(u.effectiveQuota || FREE_QUOTA).toLocaleString()}${u.customMonthlyQuota ? '（自定义配额）' : ''}`;
    info.appendChild(node('div', 'device-meta', `${quotaDesc} · 设备 ${u.onlineDeviceCount}/${u.deviceCount} · 最近登录 ${u.lastLoginAt ? relativeTime(u.lastLoginAt) : '从未'}`));
    main.appendChild(info);

    const actions = node('div', 'device-actions admin-actions');
    actions.appendChild(button('套餐/配额', 'secondary', () => openAdminPlanModal(u)));
    actions.appendChild(button('踢下线', 'secondary', async () => {
      if (!await confirmAction('强制踢下线', `确认吊销「${u.email || u.id}」的所有控制台与 OAuth 会话？`)) return;
      const res = await api(`admin/users/${u.id}/force-logout`, {});
      notice(`已吊销该用户 ${res.revokedSessions} 个活跃会话。`);
      await refreshAdminUsers();
    }));
    if (u.id !== state.currentSession?.userId) {
      const nextStatus = u.status === 'active' ? 'disabled' : 'active';
      actions.appendChild(button(u.status === 'active' ? '禁用' : '启用', u.status === 'active' ? 'danger' : 'primary', async () => {
        if (!await confirmAction(
          u.status === 'active' ? '禁用用户账号' : '启用用户账号',
          u.status === 'active'
            ? `禁用后「${u.email || u.id}」将无法登录且现有会话立即失效。`
            : `恢复「${u.email || u.id}」的正常登录权限。`
        )) return;
        await api(`admin/users/${u.id}/status`, { status: nextStatus });
        notice(`已${nextStatus === 'disabled' ? '禁用' : '启用'}账号「${u.email || u.id}」。`);
        await refreshAdminUsers();
      }));
    }
    row.append(main, actions);
    container.appendChild(row);
  }
}

export async function refreshAdminCodes() {
  if (state.activeAdminCodes === 'invites') {
    const { invites } = await api('admin/invites');
    const list = byId('admin-invites-list');
    list.replaceChildren();
    if (!invites.length) {
      list.appendChild(node('div', 'empty-state', '暂无注册邀请码。'));
      return;
    }
    for (const inv of invites) {
      const row = node('div', 'device-row');
      const main = node('div', 'device-main');
      const info = node('div', 'device-info');
      const title = node('div', 'device-name');
      title.append(
        node('code', '', `${inv.prefix}***`),
        node('span', 'pill' + (inv.active ? ' online' : inv.revoked ? ' revoked' : ''), inv.revoked ? '已作废' : inv.active ? '有效' : '已用完/过期')
      );
      if (inv.note) title.appendChild(node('span', 'pill', inv.note));
      info.appendChild(title);
      info.appendChild(node('div', 'device-meta', `已用 ${inv.usedCount}/${inv.maxUses} · ${inv.expiresAt ? '到期 ' + formatTime(inv.expiresAt) : '永久有效'} · 创建人 ${inv.createdByEmail || '系统'}`));
      main.appendChild(info);
      const actions = node('div', 'device-actions');
      if (!inv.revoked) {
        actions.appendChild(button('作废', 'danger', async () => {
          await api(`admin/invites/${inv.codeHash}/revoke`, {});
          notice(`已作废邀请码 ${inv.prefix}***。`);
          await refreshAdminCodes();
        }));
      }
      row.append(main, actions);
      list.appendChild(row);
    }
    return;
  }

  const { codes, redemptions } = await api('admin/redeem-codes');
  const codeList = byId('admin-redeem-codes-list');
  codeList.replaceChildren();
  if (!codes.length) {
    codeList.appendChild(node('div', 'empty-state', '暂无 Pro 兑换码。'));
  } else {
    for (const c of codes) {
      const row = node('div', 'device-row');
      const main = node('div', 'device-main');
      const info = node('div', 'device-info');
      const title = node('div', 'device-name');
      title.append(
        node('code', '', `${c.prefix}***`),
        node('span', 'pill', tierLabels[c.tier] || c.tier),
        node('span', 'pill' + (c.active ? ' online' : c.revoked ? ' revoked' : ''), c.revoked ? '已作废' : c.active ? '有效' : '已用完/过期')
      );
      if (c.note) title.appendChild(node('span', 'pill', c.note));
      info.appendChild(title);
      info.appendChild(node('div', 'device-meta', `已用 ${c.usedCount}/${c.maxUses} · ${c.expiresAt ? '到期 ' + formatTime(c.expiresAt) : '码本身永久有效'} · 创建人 ${c.createdByEmail || '系统'}`));
      main.appendChild(info);
      const actions = node('div', 'device-actions');
      if (!c.revoked) {
        actions.appendChild(button('作废', 'danger', async () => {
          await api(`admin/redeem-codes/${c.codeHash}/revoke`, {});
          notice(`已作废兑换码 ${c.prefix}***。`);
          await refreshAdminCodes();
        }));
      }
      row.append(main, actions);
      codeList.appendChild(row);
    }
  }

  const redList = byId('admin-redemptions-list');
  redList.replaceChildren();
  if (!redemptions.length) {
    redList.appendChild(node('div', 'empty-state', '暂无核销记录。'));
  } else {
    for (const r of redemptions) {
      const row = node('div', 'device-row');
      const main = node('div', 'device-main');
      const info = node('div', 'device-info');
      const title = node('div', 'device-name');
      title.append(
        node('code', '', `${r.codePrefix}***`),
        node('span', 'pill online', tierLabels[r.tier] || r.tier),
        node('span', '', r.userEmail || r.userId)
      );
      info.appendChild(title);
      info.appendChild(node('div', 'device-meta', `核销于 ${formatTime(r.redeemedAt)} · ${r.newExpiresAt ? '新到期 ' + formatTime(r.newExpiresAt) : '永久 Pro'}`));
      main.appendChild(info);
      row.appendChild(main);
      redList.appendChild(row);
    }
  }
}

export async function refreshAdminFleet() {
  if (state.activeAdminFleet === 'devices') {
    const qs = new URLSearchParams();
    const q = byId('admin-device-search').value.trim();
    const status = byId('admin-device-status').value;
    if (q) qs.set('q', q);
    if (status) qs.set('status', status);
    const { devices: fleet } = await api('admin/devices' + (qs.size ? '?' + qs.toString() : ''));
    const container = byId('admin-devices-list');
    container.replaceChildren();
    if (!fleet.length) {
      container.appendChild(node('div', 'empty-state', '没有匹配的设备。'));
      return;
    }
    for (const d of fleet) {
      const row = node('div', 'device-row');
      const main = node('div', 'device-main');
      main.appendChild(node('span', 'status-dot' + (d.online ? ' online' : '')));
      const info = node('div', 'device-info');
      const title = node('div', 'device-name');
      title.appendChild(node('span', '', d.name));
      if (d.platform) title.appendChild(node('span', 'pill', platformNames[d.platform] || d.platform));
      title.appendChild(node('span', 'pill ' + (d.revoked ? 'revoked' : d.online ? 'online' : ''), d.revoked ? '已撤销' : d.online ? 'Online' : 'Offline'));
      info.appendChild(title);
      info.appendChild(node('div', 'device-meta', `归属：${d.ownerEmail || d.userId || '未知'} · ID: ${d.id.slice(0, 8)} · ${d.online ? '当前在线' : '最后在线 ' + relativeTime(d.lastSeen)}`));
      main.appendChild(info);
      const actions = node('div', 'device-actions');
      if (!d.revoked) {
        actions.appendChild(button('紧急撤销', 'danger', async () => {
          if (!await confirmAction('紧急撤销设备', `确认跨租户紧急撤销「${d.ownerEmail || '未知用户'}」的设备「${d.name}」？`)) return;
          await api(`admin/devices/${d.id}/revoke`, {});
          notice(`已紧急撤销设备「${d.name}」。`);
          await refreshAdminFleet();
        }));
      }
      row.append(main, actions);
      container.appendChild(row);
    }
    return;
  }

  const q = byId('admin-audit-search').value.trim();
  const qs = q ? '?q=' + encodeURIComponent(q) : '';
  const { records } = await api('admin/audit' + qs);
  const tbody = byId('admin-audit-tbody');
  tbody.replaceChildren();
  if (!records.length) {
    const tr = document.createElement('tr');
    const td = node('td', 'subtle', '暂无审计记录。');
    td.colSpan = 3;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  for (const r of records) {
    const tr = document.createElement('tr');
    const eventTd = node('td', 'audit-event');
    eventTd.appendChild(node('code', '', r.event));
    const detailsObj = r.userEmail ? { actor: r.userEmail, ...r.details } : r.details;
    const detailsTd = node('td', 'audit-details-cell');
    detailsTd.appendChild(node('code', 'audit-details', formatAuditDetails(detailsObj)));
    tr.append(node('td', 'tabular audit-time', formatTime(r.at)), eventTd, detailsTd);
    tbody.appendChild(tr);
  }
}

export async function refreshAdminPolicy({ force = false } = {}) {
  const s = await api('admin/settings');
  const serverValues = {
    registrationMode: s.registrationMode,
    freeMonthlyQuota: Number(s.freeMonthlyQuota),
    resultTtlMinutes: Number(s.resultTtlMinutes)
  };
  const pf = state.policyForm;
  pf.baseline = serverValues;

  if (!force && (pf.state === 'editing' || pf.state === 'saving' || pf.state === 'error')) {
    renderPolicyFormState();
    return;
  }

  byId('policy-reg-mode').value = serverValues.registrationMode;
  byId('policy-free-quota').value = String(serverValues.freeMonthlyQuota);
  byId('policy-result-ttl').value = String(serverValues.resultTtlMinutes);
  if (force) {
    pf.state = 'idle';
    pf.lastError = '';
  }
  renderPolicyFormState();
}
