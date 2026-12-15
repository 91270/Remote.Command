import { currentIntlLocale, t } from '../i18n.js';
import { FREE_QUOTA, getTierLabel, platformNames, state } from './state.js';
import { byId, node, button, notice, api, formatTime, relativeActivityTime, emptyState, renderAuditRows, formatBytes, formatUptime, confirmAction } from './core.js';
import { evaluateDeviceVersion } from './devices.js';

let refreshHandler = async () => {};
let lastHealthSnapshot = null;

function fmtNum(val) {
  return Number(val ?? 0).toLocaleString(currentIntlLocale());
}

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
    const keyMap = {
      idle: 'admin.policyStateIdle',
      editing: 'admin.policyStateEditing',
      saving: 'admin.policyStateSaving',
      saved: 'admin.policyStateSaved',
      error: 'admin.policyStateError'
    };
    pill.className = 'form-state-pill ' + pf.state;
    pill.textContent = t(keyMap[pf.state] || 'admin.policyStateIdle');
  }
  if (resetBtn) {
    resetBtn.hidden = !(pf.state === 'editing' || pf.state === 'error');
    resetBtn.disabled = pf.state === 'saving';
  }
  if (submitBtn) {
    submitBtn.disabled = pf.state === 'saving';
  }
}

export function updatePolicyLocaleUi() {
  renderPolicyFormState();
  const feedback = byId('admin-policy-feedback');
  if (!feedback) return;
  const pf = state.policyForm;
  if (pf.state === 'editing') {
    feedback.className = 'subtle';
    feedback.textContent = t('admin.policyDraftHint');
  } else if (pf.state === 'saving') {
    feedback.className = 'subtle';
    feedback.textContent = t('admin.policySaving');
  } else if (pf.state === 'saved') {
    feedback.className = 'subtle feedback-success';
    feedback.textContent = t('admin.policySaved');
  } else if (pf.state === 'error' && pf.lastError) {
    feedback.className = 'error feedback-error';
    feedback.textContent = t('admin.policySaveFail', { err: pf.lastError });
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
    feedback.textContent = dirty ? t('admin.policyDraftHint') : '';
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
    feedback.textContent = t('admin.policyRestored');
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
    feedback.textContent = t('admin.policySaving');
  }
  renderPolicyFormState();

  const nextValues = readPolicyFormValues();
  try {
    await api('admin/settings', nextValues);
    pf.baseline = nextValues;
    pf.state = 'saved';
    if (feedback) {
      feedback.className = 'subtle feedback-success';
      feedback.textContent = t('admin.policySaved');
    }
    renderPolicyFormState();
    notice(t('admin.policyUpdatedNotice'));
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
      feedback.textContent = t('admin.policySaveFail', { err: error.message });
    }
    renderPolicyFormState();
    notice(error.message, true);
  }
}

// --- Admin Plan Modal State Machine ---
export function updateAdminPlanFields() {
  const isPro = byId('admin-plan-select').value === 'pro';
  byId('admin-plan-duration-wrap').hidden = !isPro;
  byId('admin-plan-duration').disabled = !isPro;
  byId('admin-plan-quota-wrap').hidden = isPro;
  byId('admin-plan-custom-quota').disabled = isPro;
}

export function openAdminPlanModal(user) {
  state.adminPlanTargetUserId = user.id;
  state.adminPlanForm = { state: 'idle', lastError: '' };
  byId('admin-plan-user-label').textContent = t('admin.planTargetLabel', { user: user.email || user.displayName || user.id });
  const planSel = byId('admin-plan-select');
  planSel.value = user.plan === 'pro' ? 'pro' : 'free';
  // A duration extends an existing subscription. Never preselect an extension.
  byId('admin-plan-duration').value = !user.planExpiresAt && user.plan === 'pro' ? 'permanent' : '';
  updateAdminPlanFields();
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
    feedback.textContent = t('admin.planSaving');
  }

  try {
    const plan = byId('admin-plan-select').value === 'pro' ? 'pro' : 'free';
    const durVal = byId('admin-plan-duration').value;
    const durationDays = plan === 'pro' ? (durVal === 'permanent' ? null : Number(durVal)) : null;
    const customRaw = byId('admin-plan-custom-quota').value.trim();
    const customMonthlyQuota = plan === 'pro' ? undefined : (customRaw ? Number(customRaw) : null);
    await api(`admin/users/${state.adminPlanTargetUserId}/plan`, { plan, durationDays, customMonthlyQuota });
    state.adminPlanForm = { state: 'idle', lastError: '' };
    if (feedback) {
      feedback.hidden = true;
      feedback.textContent = '';
    }
    byId('admin-plan-dialog').close();
    notice(t('admin.planSaved'));
    await refreshHandler();
  } catch (error) {
    state.adminPlanForm = { state: 'error', lastError: error.message };
    if (feedback) {
      feedback.hidden = false;
      feedback.className = 'error feedback-error';
      feedback.textContent = t('admin.planSaveFail', { err: error.message });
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
function renderAdminHealthPanel(health, devSummary = null) {
  lastHealthSnapshot = { health, devSummary };
  const statusEl = byId('admin-health-status');
  const metaEl = byId('admin-health-meta');
  const grid = byId('admin-health-grid');
  const bucketsEl = byId('admin-health-buckets');
  if (!grid || !bucketsEl || !health) return;

  const isHealthy = health.status === 'ok' && health.sqlite?.ok !== false;
  if (statusEl) {
    statusEl.className = 'pill ' + (isHealthy ? 'online' : 'revoked');
    statusEl.textContent = t(isHealthy ? 'admin.healthOk' : 'admin.healthDegraded');
  }
  if (metaEl) {
    metaEl.textContent = t('admin.healthMeta', {
      gw: health.gatewayVersion || t('common.none'),
      node: health.nodeVersion || t('common.none'),
      uptime: formatUptime(health.uptimeSec)
    });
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
  const currentVerCount = Number(devSummary?.currentVersion ?? 0);
  const outdatedCount = Number(devSummary?.outdated ?? 0);
  const unknownVerCount = Number(devSummary?.unknownVersion ?? 0);

  grid.replaceChildren(
    makeTile(
      t('admin.tilePolls'),
      fmtNum(hub.activeLongPolls || 0),
      t('admin.tilePollsSub', { waiters: fmtNum(hub.activeTaskWaiters || 0) })
    ),
    makeTile(
      t('admin.tileVersions'),
      t('admin.tileVersionsVal', { count: currentVerCount }),
      t('admin.tileVersionsSub', { outdated: outdatedCount, unknown: unknownVerCount }),
      outdatedCount > 0 ? 'warn' : ''
    ),
    makeTile(
      t('admin.tileSqlite'),
      formatBytes(Number(sqlite.totalBytes || 0)),
      t('admin.tileSqliteSub', {
        status: t(sqlite.ok ? 'admin.tileSqliteOk' : 'admin.tileSqliteDown'),
        db: formatBytes(Number(sqlite.dbBytes || 0)),
        wal: formatBytes(walBytes),
        mode: sqlite.journalMode || 'wal'
      }),
      dbTone
    ),
    makeTile(
      t('admin.tileLoop'),
      `p99 ${Number(loop.p99Ms || 0)} ms`,
      t('admin.tileLoopSub', { p50: Number(loop.p50Ms || 0), max: Number(loop.maxMs || 0) }),
      loopTone
    ),
    makeTile(
      t('admin.tileMem'),
      formatBytes(Number(mem.rssBytes || 0)),
      t('admin.tileMemSub', { used: formatBytes(Number(mem.heapUsedBytes || 0)), total: formatBytes(Number(mem.heapTotalBytes || 0)) })
    ),
    makeTile(
      t('admin.tileRateLimit'),
      fmtNum(rlHits),
      t('admin.tileRateLimitSub', { active: Number(rl.activeKeys || 0), max: Number(rl.maxKeys || 0) }),
      rlHits > 0 ? 'warn' : ''
    )
  );

  bucketsEl.replaceChildren(node('span', '', t('admin.bucketsLabel')));
  const bucketEntries = Object.entries(rl.buckets || {});
  const nonZero = bucketEntries.filter(([, count]) => Number(count) > 0);
  if (nonZero.length) {
    for (const [name, count] of nonZero) {
      bucketsEl.appendChild(node('span', 'health-bucket-chip has-hits', `${name}: ${fmtNum(count)}`));
    }
  } else {
    bucketsEl.appendChild(node('span', 'health-bucket-chip', t('admin.bucketsEmpty')));
  }
}

export function rerenderAdminHealthIfLoaded() {
  if (lastHealthSnapshot?.health) {
    renderAdminHealthPanel(lastHealthSnapshot.health, lastHealthSnapshot.devSummary);
  }
}

export async function refreshAdminOverview() {
  const ov = await api('admin/overview');
  byId('admin-kpi-users').textContent = fmtNum(ov.users.total || 0);
  byId('admin-kpi-users-sub').textContent = t('admin.kpiUsersSub', {
    pro: ov.users.pro,
    free: ov.users.free,
    disabled: ov.users.disabled
  });
  byId('admin-kpi-devices').textContent = fmtNum(ov.devices.online || 0);
  byId('admin-kpi-devices-sub').textContent = t('admin.kpiDevicesSub', {
    total: ov.devices.total,
    offline: ov.devices.offline,
    revoked: ov.devices.revoked,
    outdated: ov.devices.outdated ?? 0
  });
  byId('admin-kpi-calls').textContent = fmtNum(ov.usage.monthCalls || 0);
  byId('admin-kpi-calls-sub').textContent = t('admin.kpiCallsSub', {
    billable: fmtNum(ov.usage.monthBillableCalls || 0),
    active: ov.usage.activeTasks || 0
  });
  const totalActiveCodes = (ov.codes.activeInvites || 0) + (ov.codes.activeRedeemCodes || 0);
  byId('admin-kpi-codes').textContent = fmtNum(totalActiveCodes);
  byId('admin-kpi-codes-sub').textContent = t('admin.kpiCodesSub', {
    invites: ov.codes.activeInvites,
    redeem: ov.codes.activeRedeemCodes,
    used: ov.codes.totalRedemptions
  });
  renderAdminHealthPanel(ov.health, ov.devices);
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
  if (q !== byId('admin-user-search').value.trim() || status !== byId('admin-user-status').value || plan !== byId('admin-user-plan').value) return;
  const container = byId('admin-users-list');
  container.replaceChildren();
  if (!users.length) {
    container.append(q || status || plan ? emptyState(t('admin.usersEmptyFilter'), () => {
      for (const key of ['search', 'plan', 'status']) byId('admin-user-' + key).value = '';
      return refreshAdminUsers();
    }) : emptyState(t('admin.usersEmpty')));
    return;
  }
  for (const u of users) {
    const row = node('div', 'device-row');
    const main = node('div', 'device-main');
    const info = node('div', 'device-info');
    const title = node('div', 'device-name');
    title.appendChild(node('span', '', u.email || u.displayName || u.id));
    if (u.role === 'admin') title.appendChild(node('span', 'pill', t('admin.userRoleAdmin')));
    if (u.status === 'disabled') title.appendChild(node('span', 'pill revoked', t('devices.statusRevoked')));
    info.appendChild(title);

    const quotaDesc = u.plan === 'pro'
      ? (u.planExpiresAt ? t('admin.userQuotaProExpiry', { time: formatTime(u.planExpiresAt) }) : t('admin.userQuotaProLifetime'))
      : t('admin.userQuotaFree', {
          used: fmtNum(u.billableMonthlyCalls),
          limit: fmtNum(u.effectiveQuota || FREE_QUOTA),
          custom: u.customMonthlyQuota ? t('admin.userCustomQuota') : ''
        });
    const loginText = u.lastLoginAt ? t('admin.lastLogin', { time: relativeActivityTime(u.lastLoginAt) }) : t('admin.neverLoggedIn');
    info.appendChild(node('div', 'device-meta', t('admin.userMeta', {
      quota: quotaDesc,
      online: u.onlineDeviceCount,
      total: u.deviceCount,
      login: loginText
    })));
    main.appendChild(info);

    const actions = node('div', 'device-actions admin-actions');
    actions.appendChild(button(t('admin.btnPlanQuota'), 'secondary', () => openAdminPlanModal(u)));
    actions.appendChild(button(t('admin.btnForceLogout'), 'secondary', async () => {
      if (!await confirmAction(t('admin.forceLogoutTitle'), t('admin.forceLogoutDesc', { user: u.email || u.id }))) return;
      const res = await api(`admin/users/${u.id}/force-logout`, {});
      notice(t('admin.forceLogoutDone', { count: res.revokedSessions }));
      await refreshAdminUsers();
    }));
    if (u.id !== state.currentSession?.userId) {
      const nextStatus = u.status === 'active' ? 'disabled' : 'active';
      actions.appendChild(button(t(u.status === 'active' ? 'admin.btnDisable' : 'admin.btnEnable'), u.status === 'active' ? 'danger' : 'primary', async () => {
        if (!await confirmAction(
          t(u.status === 'active' ? 'admin.disableTitle' : 'admin.enableTitle'),
          t(u.status === 'active' ? 'admin.disableDesc' : 'admin.enableDesc', { user: u.email || u.id })
        )) return;
        await api(`admin/users/${u.id}/status`, { status: nextStatus });
        notice(t('admin.statusChanged', {
          action: nextStatus === 'disabled' ? t('admin.btnDisable') : t('admin.btnEnable'),
          user: u.email || u.id
        }));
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
      list.appendChild(node('div', 'empty-state', t('admin.invitesEmpty')));
      return;
    }
    for (const inv of invites) {
      const row = node('div', 'device-row');
      const main = node('div', 'device-main');
      const info = node('div', 'device-info');
      const title = node('div', 'device-name');
      title.append(
        node('code', '', `${inv.prefix}***`),
        node('span', 'pill' + (inv.active ? ' online' : inv.revoked ? ' revoked' : ''), t(inv.revoked ? 'admin.codeRevoked' : inv.active ? 'admin.codeActive' : 'admin.codeExhausted'))
      );
      if (inv.note) title.appendChild(node('span', 'pill', inv.note));
      info.appendChild(title);
      info.appendChild(node('div', 'device-meta', t('admin.inviteMeta', {
        used: inv.usedCount,
        max: inv.maxUses,
        expiry: inv.expiresAt ? t('admin.expiryAt', { time: formatTime(inv.expiresAt) }) : t('admin.expiryPerm'),
        creator: inv.createdByEmail || t('admin.creatorSystem')
      })));
      main.appendChild(info);
      const actions = node('div', 'device-actions');
      if (!inv.revoked) {
        actions.appendChild(button(t('admin.codeRevokeBtn'), 'danger', async () => {
          await api(`admin/invites/${inv.codeHash}/revoke`, {});
          notice(t('admin.inviteRevokedNotice', { prefix: inv.prefix }));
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
    codeList.appendChild(node('div', 'empty-state', t('admin.redeemEmpty')));
  } else {
    for (const c of codes) {
      const row = node('div', 'device-row');
      const main = node('div', 'device-main');
      const info = node('div', 'device-info');
      const title = node('div', 'device-name');
      title.append(
        node('code', '', `${c.prefix}***`),
        node('span', 'pill', getTierLabel(c.tier) || c.tier),
        node('span', 'pill' + (c.active ? ' online' : c.revoked ? ' revoked' : ''), t(c.revoked ? 'admin.codeRevoked' : c.active ? 'admin.codeActive' : 'admin.codeExhausted'))
      );
      if (c.note) title.appendChild(node('span', 'pill', c.note));
      info.appendChild(title);
      info.appendChild(node('div', 'device-meta', t('admin.redeemMeta', {
        used: c.usedCount,
        max: c.maxUses,
        expiry: c.expiresAt ? t('admin.expiryUntil', { time: formatTime(c.expiresAt) }) : t('admin.expiryLong'),
        creator: c.createdByEmail || t('admin.creatorSystem')
      })));
      main.appendChild(info);
      const actions = node('div', 'device-actions');
      if (!c.revoked) {
        actions.appendChild(button(t('admin.codeRevokeBtn'), 'danger', async () => {
          await api(`admin/redeem-codes/${c.codeHash}/revoke`, {});
          notice(t('admin.redeemRevokedNotice', { prefix: c.prefix }));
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
    redList.appendChild(node('div', 'empty-state', t('admin.redemptionsEmpty')));
  } else {
    for (const r of redemptions) {
      const row = node('div', 'device-row');
      const main = node('div', 'device-main');
      const info = node('div', 'device-info');
      const title = node('div', 'device-name');
      title.append(
        node('code', '', `${r.codePrefix}***`),
        node('span', 'pill online', getTierLabel(r.tier) || r.tier),
        node('span', '', r.userEmail || r.userId)
      );
      info.appendChild(title);
      info.appendChild(node('div', 'device-meta', t('admin.redemptionMeta', {
        time: formatTime(r.redeemedAt),
        expiry: r.newExpiresAt ? t('admin.redemptionNewExpiry', { time: formatTime(r.newExpiresAt) }) : t('admin.expiryPerm')
      })));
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
    if (q !== byId('admin-device-search').value.trim() || status !== byId('admin-device-status').value) return;
    const container = byId('admin-devices-list');
    container.replaceChildren();
    if (!fleet.length) {
      container.append(q || status ? emptyState(t('devices.emptyFilter'), () => {
        byId('admin-device-search').value = '';
        byId('admin-device-status').value = '';
        return refreshAdminFleet();
      }) : emptyState(t('admin.fleetEmpty')));
      return;
    }
    for (const d of fleet) {
      const row = node('div', 'device-row');
      const main = node('div', 'device-main');
      const info = node('div', 'device-info');
      const title = node('div', 'device-name');
      title.appendChild(node('span', '', d.name));
      title.appendChild(node('span', 'pill ' + (d.revoked ? 'revoked' : d.online ? 'online' : ''), t(d.revoked ? 'devices.statusRevoked' : d.online ? 'devices.statusOnline' : 'devices.statusOffline')));
      if (d.platform) title.appendChild(node('span', 'pill', platformNames[d.platform] || d.platform));
      if (d.agentVersion) {
        title.appendChild(node('span', 'pill version-pill', `v${d.agentVersion}`));
      } else if (!d.revoked && d.lastSeen) {
        title.appendChild(node('span', 'pill version-pill', t('admin.fleetVerUnknown')));
      }
      const verStatus = !d.revoked ? evaluateDeviceVersion(d.agentVersion, state.gatewayVersion, Boolean(d.lastSeen)) : { outdated: false, badgeText: '', status: 'unknown' };
      if (verStatus.outdated && verStatus.badgeText) {
        title.appendChild(node('span', 'pill version-outdated', verStatus.badgeText));
      }
      info.appendChild(title);
      const statusText = d.online
        ? t('admin.fleetCurrentOnline')
        : d.lastSeen
          ? t('devices.lastOnline', { time: formatTime(d.lastSeen) })
          : t('devices.neverOnline');
      info.appendChild(node('div', 'device-meta', t('admin.fleetMeta', {
        owner: d.ownerEmail || d.userId || t('common.unknown'),
        id: d.id.slice(0, 8),
        status: statusText
      })));
      main.appendChild(info);
      const actions = node('div', 'device-actions');
      if (!d.revoked) {
        actions.appendChild(button(t('admin.fleetRevokeBtn'), 'danger', async () => {
          if (!await confirmAction(t('drawer.revokeTitle'), t('admin.fleetRevokeDesc', { owner: d.ownerEmail || t('common.unknown'), name: d.name }))) return;
          await api(`admin/devices/${d.id}/revoke`, {});
          notice(t('drawer.revokeDone', { name: d.name }));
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
  if (q !== byId('admin-audit-search').value.trim()) return;
  renderAuditRows(byId('admin-audit-tbody'), records, { query: q, includeActor: true, reset: () => {
    byId('admin-audit-search').value = '';
    return refreshAdminFleet();
  } });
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
