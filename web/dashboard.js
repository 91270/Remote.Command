import { THEME_KEY, panels, tierLabels, promptTemplates, state } from './dashboard/state.js';
import {
  byId, applyTheme, getTheme, node, button, clearNoticeTimer, notice,
  setUnauthorizedHandler, api, act, formatTime, relativeActivityTime,
  clientInitials, copyText, copyElement, confirmAction
} from './dashboard/core.js';
import { renderQuotaAndUsage, renderRedemptions, refreshPlan, renderUsagePanel, refreshUsage } from './dashboard/usage.js';
import {
  renderDevices, updateDeviceStartCommands, setDialogOS, setDialogStep,
  stopOnlineWatch, openDeviceDialog, getCodeSlots, normalizeUserCode,
  syncCodeValue, fillCodeSlots, resetVerificationPreview, openVerification,
  lookupDeviceCode, submitDeviceDecision, setDevicesRefreshHandler,
  setDevicesTaskHandlers, loadOnboardingTracker, clearOnboardingMemory,
  applyOverviewDevicesState
} from './dashboard/devices.js';
import {
  refreshTasks, renderAudit, openTask, updateTask, closeTaskDetail, syncOpenTaskDetail,
  openRemoteApproval, closeRemoteApproval, submitRemoteApprovalDecision
} from './dashboard/tasks.js';
import {
  setAdminRefreshHandler, handlePolicyInputChange, resetAdminPolicyDraft,
  submitAdminPolicy, submitAdminPlan, resetAdminFormStates,
  refreshAdminOverview, refreshAdminUsers, refreshAdminCodes,
  refreshAdminFleet, refreshAdminPolicy
} from './dashboard/admin.js';

function setMobileSidebarOpen(open) {
  const sidebar = byId('app-sidebar');
  const backdrop = byId('sidebar-backdrop');
  const toggle = byId('mobile-menu-toggle');
  if (sidebar) sidebar.classList.toggle('is-mobile-open', Boolean(open));
  if (backdrop) backdrop.hidden = !open;
  if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function showLogin() {
  setMobileSidebarOpen(false);
  stopOnlineWatch();
  clearNoticeTimer();
  closeTaskDetail();
  resetAdminFormStates();
  clearOnboardingMemory();
  state.expandedPolicyDevices.clear();
  state.clientConnectUserToggled = false;
  state.csrf = '';
  state.currentSession = null;
  state.currentPlanQuota = null;
  state.usageData = null;
  state.adminPlanTargetUserId = '';
  const invCreated = byId('admin-invite-created');
  if (invCreated) invCreated.hidden = true;
  const redCreated = byId('admin-redeem-created');
  if (redCreated) redCreated.hidden = true;
  byId('notice').hidden = true;
  byId('login-error').textContent = '';
  const boot = byId('auth-boot');
  if (boot) boot.hidden = true;
  byId('app-view').hidden = true;
  byId('login-view').hidden = false;
  document.querySelectorAll('dialog[open]').forEach(d => d.close());
  const googleBtn = byId('google-login-btn');
  const loginHint = byId('login-hint');
  if (googleBtn) {
    const returnTo = location.pathname + (location.search || '');
    googleBtn.href = '/auth/google/start?return_to=' + encodeURIComponent(returnTo);
  }
  fetch('/manage/api/auth-config', { credentials: 'same-origin' })
    .then(r => (r.ok ? r.json() : null))
    .then(cfg => {
      if (!cfg || !loginHint) return;
      if (!cfg.initialized) {
        loginHint.textContent = '使用 Google 账号登录，全新部署的首个登录账号将自动设为管理员。';
      } else if (cfg.registrationMode === 'closed') {
        loginHint.textContent = '请使用已授权的 Google 账号登录（当前暂停新用户注册）。';
      } else if (cfg.registrationMode === 'invite_only') {
        loginHint.textContent = '使用 Google 账号登录，新用户需凭邀请码完成注册。';
      } else {
        loginHint.textContent = '使用 Google 账号登录或创建账号。';
      }
    })
    .catch(() => {});
}

async function showApp(session) {
  state.csrf = session.csrf;
  state.currentSession = session;
  const boot = byId('auth-boot');
  if (boot) boot.hidden = true;
  byId('login-view').hidden = true;
  byId('app-view').hidden = false;

  const displayName = session.displayName || session.email || session.username || 'User';
  const initials = displayName.replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '').slice(0, 2).toUpperCase() || 'U';
  byId('sidebar-avatar').textContent = initials;
  byId('sidebar-user').textContent = session.email || session.username || displayName;
  byId('sidebar-role').textContent = (session.plan === 'pro' ? 'Pro' : 'Free') + (session.role === 'admin' ? ' · 管理员' : '');
  byId('settings-avatar').textContent = initials;
  byId('settings-email').textContent = session.email || session.username || displayName;
  byId('settings-meta').textContent = `角色：${session.role === 'admin' ? '管理员' : '普通用户'} · 当前套餐：${session.plan === 'pro' ? 'Pro（不限次数）' : 'Free（10,000 次/月）'}`;
  byId('admin-nav-group').hidden = session.role !== 'admin';

  updateDeviceStartCommands();
  const mcpUrl = session.mcpUrl || location.origin + '/mcp';
  byId('mcp-url').textContent = mcpUrl;
  byId('overview-mcp-url').textContent = mcpUrl;
  const pluginGitUrl = byId('plugin-git-url');
  if (pluginGitUrl) {
    try {
      pluginGitUrl.textContent = new URL(mcpUrl).origin + '/plugin.git';
    } catch {
      pluginGitUrl.textContent = location.origin + '/plugin.git';
    }
  }

  applyTheme(getTheme());
  loadOnboardingTracker(session.userId);
  renderPromptLibrary();
  await refresh();

  const query = new URLSearchParams(location.search);
  const code = query.get('user_code');
  const approveTaskId = query.get('approve');
  let searchChanged = false;
  if (code && /^[A-Za-z0-9-]{4,32}$/.test(code)) {
    openVerification(code);
    query.delete('user_code');
    searchChanged = true;
  }
  if (approveTaskId && /^[0-9a-f-]{36}$/i.test(approveTaskId)) {
    query.delete('approve');
    searchChanged = true;
    await act(() => openRemoteApproval(approveTaskId));
  }
  if (searchChanged) {
    history.replaceState(null, '', location.pathname + (query.size ? '?' + query.toString() : ''));
  }
}

function switchPanel(name) {
  if (!panels[name]) return;
  if (name.startsWith('admin-') && state.currentSession?.role !== 'admin') return;
  state.activePanel = name;
  setMobileSidebarOpen(false);
  byId('page-title').textContent = panels[name][0];
  byId('page-description').textContent = panels[name][1];
  const mobileTitle = byId('mobile-page-title');
  if (mobileTitle) mobileTitle.textContent = panels[name][0];
  document.querySelectorAll('.panel').forEach(panel => {
    panel.hidden = panel.id !== 'panel-' + name;
  });
  document.querySelectorAll('.nav-link').forEach(link => {
    const active = link.dataset.panel === name;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}

function renderOAuthClients() {
  const container = byId('oauth-clients');
  if (!container) return;
  container.replaceChildren();

  if (!state.oauthClients.length) {
    container.appendChild(node('div', 'empty-state', '当前没有活跃的已授权 OAuth 客户端。'));
    return;
  }

  for (const client of state.oauthClients) {
    const row = node('div', 'device-row');
    const main = node('div', 'device-main');
    const label = client.clientName || client.clientId;
    main.appendChild(node('span', 'client-icon', clientInitials(label)));

    const info = node('div', 'device-info');
    const title = node('div', 'device-name');
    title.appendChild(node('span', '', label));

    const origins = Array.isArray(client.redirectOrigins) ? client.redirectOrigins : [];
    for (const origin of origins.slice(0, 2)) {
      let hostLabel = origin;
      try { hostLabel = new URL(origin).host || origin; } catch { /* keep raw origin */ }
      title.appendChild(node('span', 'pill', hostLabel));
    }
    if (origins.length > 2) {
      title.appendChild(node('span', 'pill', `+${origins.length - 2}`));
    }
    title.appendChild(node('span', 'pill online', `${client.activeSessions || 1} 个活跃会话`));
    info.appendChild(title);

    const authLabel = client.authorizedAt ? formatTime(client.authorizedAt) : '未知';
    const activeLabel = relativeActivityTime(client.lastActiveAt);
    const meta = node('div', 'device-meta', `ID: ${client.clientId} · 首次授权 ${authLabel} · 最近活跃 ${activeLabel}`);
    if (client.lastActiveAt) {
      meta.title = '最近活跃时间：' + formatTime(client.lastActiveAt);
    }
    info.appendChild(meta);
    main.appendChild(info);

    const actions = node('div', 'device-actions');
    actions.appendChild(button('取消授权', 'danger', async () => {
      if (!await confirmAction('取消客户端授权', `确认取消「${label}」的授权？取消后该客户端需要重新完成 OAuth 登录，不会影响其他客户端。`)) return;
      await api('oauth/clients/' + encodeURIComponent(client.clientId) + '/revoke', {});
      notice(`已取消「${label}」的授权。`);
      await refreshOAuthClients();
    }));

    row.append(main, actions);
    container.appendChild(row);
  }
}

async function refreshOAuthClients() {
  const res = await api('oauth/clients');
  state.oauthClients = res.clients || [];
  renderOAuthClients();
}

function renderPromptLibrary() {
  const container = byId('prompt-library');
  if (!container) return;
  container.replaceChildren();

  const items = promptTemplates[state.activePromptCat] || [];
  for (const item of items) {
    const card = node('article', 'prompt-card');
    const head = node('div', 'prompt-card-head');
    head.append(
      node('strong', '', item.title),
      node('span', 'pill' + (item.readOnly ? ' online' : ''), item.safety)
    );
    const text = node('p', 'prompt-card-text', item.prompt);
    const foot = node('div', 'prompt-card-foot');
    foot.appendChild(button('复制', 'secondary', () => copyText(item.prompt, `已复制「${item.title}」Prompt。`)));
    card.append(head, text, foot);
    container.appendChild(card);
  }
}

// --- Main Refresh ---
async function refresh() {
  if (!state.csrf || state.refreshing) return;
  state.refreshing = true;
  try {
    const overview = await api('overview');
    state.gatewayVersion = typeof overview.gatewayVersion === 'string' ? overview.gatewayVersion : null;
    applyOverviewDevicesState(overview, { notifyOnline: !byId('start-device-dialog')?.open });
    renderQuotaAndUsage(overview.monthlyCalls ?? overview.totalCalls ?? 0, overview.softQuota ?? null, overview.planQuota ?? null);
    byId('last-refresh').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });

    let syncedTaskDialog = false;
    if (state.activePanel === 'usage') {
      await refreshUsage();
    } else if (state.activePanel === 'plan') {
      await refreshPlan();
    } else if (state.activePanel === 'activity') {
      if (state.activeActivity === 'tasks') {
        await refreshTasks();
        syncedTaskDialog = true;
      } else {
        const res = await api('audit');
        state.auditRecords = res.records;
        renderAudit();
      }
    } else if (state.activePanel === 'settings') {
      await refreshOAuthClients();
    } else if (state.activePanel === 'admin-overview' && state.currentSession?.role === 'admin') {
      await refreshAdminOverview();
    } else if (state.activePanel === 'admin-users' && state.currentSession?.role === 'admin') {
      await refreshAdminUsers();
    } else if (state.activePanel === 'admin-codes' && state.currentSession?.role === 'admin') {
      await refreshAdminCodes();
    } else if (state.activePanel === 'admin-fleet' && state.currentSession?.role === 'admin') {
      await refreshAdminFleet();
    } else if (state.activePanel === 'admin-policy' && state.currentSession?.role === 'admin') {
      await refreshAdminPolicy();
    }

    if (!syncedTaskDialog && byId('task-dialog')?.open && state.currentTask) {
      await syncOpenTaskDetail();
    }
  } finally {
    state.refreshing = false;
  }
}

setUnauthorizedHandler(showLogin);
setDevicesRefreshHandler(refresh);
setDevicesTaskHandlers({ openTask, openRemoteApproval });
setAdminRefreshHandler(refresh);

// --- Event Bindings ---
async function handleLogout() {
  await api('logout', {});
  showLogin();
}
byId('logout').addEventListener('click', () => act(handleLogout));
byId('settings-logout').addEventListener('click', () => act(handleLogout));
byId('profile-trigger').addEventListener('click', () => {
  switchPanel('settings');
  act(refresh);
});
byId('profile-trigger').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    switchPanel('settings');
    act(refresh);
  }
});

byId('mobile-menu-toggle')?.addEventListener('click', () => {
  const isOpen = byId('app-sidebar')?.classList.contains('is-mobile-open');
  setMobileSidebarOpen(!isOpen);
});
byId('sidebar-backdrop')?.addEventListener('click', () => setMobileSidebarOpen(false));
byId('mobile-add-device')?.addEventListener('click', () => openDeviceDialog({ mode: 'add' }));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && byId('app-sidebar')?.classList.contains('is-mobile-open')) {
    setMobileSidebarOpen(false);
  }
});

document.querySelectorAll('.nav-link').forEach(link => {
  link.addEventListener('click', () => {
    switchPanel(link.dataset.panel);
    act(refresh);
  });
});

document.querySelectorAll('.theme-opt').forEach(btn => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.themeChoice;
    localStorage.setItem(THEME_KEY, mode);
    applyTheme(mode);
  });
});

document.querySelectorAll('.client-toggle').forEach(btn => {
  btn.addEventListener('click', () => {
    const target = byId(btn.dataset.target);
    if (!target) return;
    target.hidden = !target.hidden;
    btn.textContent = target.hidden ? '展开' : '收起';
  });
});

byId('quick-copy-mcp')?.addEventListener('click', () => act(() => copyElement('mcp-url', '已复制连接地址。')));
byId('toggle-client-connect')?.addEventListener('click', () => {
  const body = byId('client-connect-body');
  const btn = byId('toggle-client-connect');
  if (!body || !btn) return;
  state.clientConnectUserToggled = true;
  body.hidden = !body.hidden;
  btn.textContent = body.hidden ? '展开教程' : '收起';
  btn.setAttribute('aria-expanded', body.hidden ? 'false' : 'true');
});
byId('toggle-prompt-library')?.addEventListener('click', () => {
  const body = byId('prompt-library-body');
  const btn = byId('toggle-prompt-library');
  if (!body || !btn) return;
  body.hidden = !body.hidden;
  btn.textContent = body.hidden ? '展开模板' : '收起';
  btn.setAttribute('aria-expanded', body.hidden ? 'false' : 'true');
});

document.querySelectorAll('.copy-prompt').forEach(btn => {
  btn.addEventListener('click', () => act(() => copyElement(
    btn.dataset.source,
    btn.dataset.source === 'chatgpt-custom-instructions' ? '已复制推荐自定义指令。' : '已复制 Prompt 示例。'
  )));
});

document.querySelectorAll('.prompt-cat').forEach(btn => {
  btn.addEventListener('click', () => {
    state.activePromptCat = btn.dataset.promptCat || 'inspect';
    document.querySelectorAll('.prompt-cat').forEach(tab => {
      const selected = tab === btn;
      tab.classList.toggle('active', selected);
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    });
    renderPromptLibrary();
  });
});

document.querySelectorAll('.usage-range-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.usageRange = btn.dataset.usageRange === '6m' ? '6m' : '30d';
    document.querySelectorAll('.usage-range-btn').forEach(tab => {
      const selected = tab === btn;
      tab.classList.toggle('active', selected);
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    });
    if (state.usageData) renderUsagePanel(state.usageData);
    else act(refreshUsage);
  });
});

document.querySelectorAll('.os-tab').forEach(btn => {
  btn.addEventListener('click', () => setDialogOS(btn.dataset.os));
});

document.querySelectorAll('[data-activity]').forEach(btn => {
  btn.addEventListener('click', () => {
    state.activeActivity = btn.dataset.activity;
    document.querySelectorAll('[data-activity]').forEach(b => b.classList.toggle('active', b === btn));
    byId('activity-tasks-view').hidden = state.activeActivity !== 'tasks';
    byId('activity-task-filters').hidden = state.activeActivity !== 'tasks';
    byId('activity-audit-view').hidden = state.activeActivity !== 'audit';
    byId('activity-audit-filters').hidden = state.activeActivity !== 'audit';
    act(refresh);
  });
});

byId('new-device').addEventListener('click', () => openDeviceDialog({ mode: 'add' }));
byId('start-device-dialog').addEventListener('close', stopOnlineWatch);
byId('verify-device').addEventListener('click', () => openVerification(''));
byId('start-enter-code').addEventListener('click', () => { byId('start-device-dialog').close(); openVerification(''); });
byId('copy-device-sh').addEventListener('click', () => act(async () => {
  await copyElement('device-start-sh', '已复制 macOS / Linux 安装启动命令。');
  setDialogStep(2);
}));
byId('device-install-service')?.addEventListener('change', updateDeviceStartCommands);
byId('download-device-cmd')?.addEventListener('click', () => {
  notice('已开始下载 remote-windows.cmd，双击运行即可自动安装并连接。');
  setDialogStep(2);
});
byId('copy-device-ps').addEventListener('click', () => act(async () => {
  await copyElement('device-start-ps', '已复制 Windows PowerShell 安装启动命令。');
  setDialogStep(2);
}));

byId('pair-with-invite').addEventListener('click', () => {
  byId('start-device-dialog').close();
  byId('pair-form').hidden = false;
  byId('pair-result').hidden = true;
  byId('pair-form').reset();
  byId('pair-token').textContent = '';
  byId('pair-dialog').showModal();
});

byId('pair-form').addEventListener('submit', event => {
  event.preventDefault();
  act(async () => {
    const data = new FormData(event.target);
    const remoteMode = (data.get('remoteApprovalMode') || 'full').toString();
    const reply = await api('invites', {
      name: data.get('name'),
      approvalMode: 'client',
      remoteApprovalMode: ['full', 'smart', 'ask'].includes(remoteMode) ? remoteMode : 'full'
    });
    byId('pair-token').textContent = reply.token;
    byId('pair-expiry').textContent = '有效期至 ' + formatTime(reply.expiresAt);
    byId('pair-form').hidden = true;
    byId('pair-result').hidden = false;
  });
});

byId('pair-done').addEventListener('click', () => { byId('pair-dialog').close(); act(refresh); });
byId('pair-dialog').addEventListener('close', () => { byId('pair-token').textContent = ''; });
byId('lookup-device').addEventListener('click', () => act(lookupDeviceCode));
getCodeSlots().forEach((slot, idx, slots) => {
  slot.addEventListener('focus', () => slot.select());
  slot.addEventListener('input', () => {
    const cleaned = normalizeUserCode(slot.value);
    if (cleaned.length > 1) {
      const merged = slots.map((s, i) => (i === idx ? cleaned : normalizeUserCode(s.value))).join('');
      const { raw } = fillCodeSlots(merged);
      const nextIdx = Math.min(idx + cleaned.length, slots.length - 1);
      slots[nextIdx].focus();
      if (raw.length === 10) act(lookupDeviceCode);
      else resetVerificationPreview();
      return;
    }
    slot.value = cleaned;
    slot.classList.toggle('filled', !!cleaned);
    byId('verify-error').textContent = '';
    const { raw } = syncCodeValue();
    if (cleaned && idx < slots.length - 1) {
      slots[idx + 1].focus();
    }
    if (raw.length === 10) act(lookupDeviceCode);
    else resetVerificationPreview();
  });
  slot.addEventListener('keydown', event => {
    if (event.key === 'Backspace' && !slot.value && idx > 0) {
      event.preventDefault();
      slots[idx - 1].value = '';
      slots[idx - 1].classList.remove('filled');
      slots[idx - 1].focus();
      syncCodeValue();
      resetVerificationPreview();
    } else if (event.key === 'ArrowLeft' && idx > 0) {
      event.preventDefault();
      slots[idx - 1].focus();
    } else if (event.key === 'ArrowRight' && idx < slots.length - 1) {
      event.preventDefault();
      slots[idx + 1].focus();
    }
  });
  slot.addEventListener('paste', event => {
    const pasted = (event.clipboardData || window.clipboardData)?.getData('text') || '';
    const cleaned = normalizeUserCode(pasted);
    if (!cleaned) return;
    event.preventDefault();
    const { raw } = fillCodeSlots(cleaned);
    const focusIdx = Math.min(raw.length, slots.length - 1);
    slots[focusIdx].focus();
    if (raw.length === 10) act(lookupDeviceCode);
    else resetVerificationPreview();
  });
});
byId('verify-form').addEventListener('submit', event => { event.preventDefault(); act(() => submitDeviceDecision(true)); });
byId('deny-device').addEventListener('click', () => act(() => submitDeviceDecision(false)));

byId('copy-token').addEventListener('click', () => act(() => copyElement('pair-token', '已复制一次性令牌。')));
byId('copy-mcp').addEventListener('click', () => act(() => copyElement('mcp-url', '已复制连接地址。')));
byId('copy-overview-mcp').addEventListener('click', () => act(() => copyElement('overview-mcp-url', '已复制连接地址。')));
byId('copy-plugin-git')?.addEventListener('click', () => act(() => copyElement('plugin-git-url', '已复制插件市场地址。')));
byId('copy-task-id').addEventListener('click', () => act(() => copyElement('task-id', '已复制任务 ID。')));

byId('sidebar-upgrade-btn').addEventListener('click', () => { switchPanel('plan'); act(refresh); });
byId('banner-upgrade-btn').addEventListener('click', () => { switchPanel('plan'); act(refresh); });
byId('plan-upgrade-btn').addEventListener('click', () => {
  const input = byId('redeem-code-input');
  if (input) {
    input.scrollIntoView({ behavior: 'smooth', block: 'center' });
    input.focus();
  }
});
byId('redeem-form').addEventListener('submit', event => {
  event.preventDefault();
  const feedback = byId('redeem-feedback');
  const input = byId('redeem-code-input');
  const submitBtn = byId('redeem-submit-btn');
  const code = (input?.value || '').trim();
  if (!code) return;
  act(async () => {
    submitBtn.disabled = true;
    feedback.className = 'subtle';
    feedback.textContent = '正在验证兑换码…';
    try {
      const res = await api('plan/redeem', { code });
      if (input) input.value = '';
      if (res.planQuota) renderQuotaAndUsage(res.planQuota.used ?? 0, null, res.planQuota);
      renderRedemptions(res.redemptions || []);
      const tierText = tierLabels[res.tier] || 'Pro';
      const msg = res.planQuota?.planExpiresAt
        ? `已启用 ${tierText}，有效期至 ${formatTime(res.planQuota.planExpiresAt)}。`
        : `已启用 ${tierText}，已解除月度调用次数限制。`;
      feedback.className = 'subtle';
      feedback.textContent = msg;
      notice(msg);
      await refresh();
    } catch (err) {
      feedback.className = 'error';
      feedback.textContent = err.message;
    } finally {
      submitBtn.disabled = false;
    }
  });
});

byId('task-dialog').addEventListener('close', closeTaskDetail);
byId('open-task-approval')?.addEventListener('click', () => act(async () => {
  const id = state.currentTask;
  if (!id) return;
  byId('task-dialog').close();
  await openRemoteApproval(id);
}));
byId('remote-approval-dialog')?.addEventListener('close', closeRemoteApproval);
byId('remote-approval-approve')?.addEventListener('click', () => submitRemoteApprovalDecision('approve', refresh));
byId('remote-approval-deny')?.addEventListener('click', () => submitRemoteApprovalDecision('deny', refresh));
byId('refresh-task-detail')?.addEventListener('click', () => act(async () => {
  if (!state.currentTask) return;
  const seq = ++state.taskDetailRequestSeq;
  await updateTask(state.currentTask, { seq });
}));
byId('cancel-task').addEventListener('click', () => act(async () => {
  if (!state.currentTask) return;
  await api('tasks/' + state.currentTask + '/cancel', {});
  const seq = ++state.taskDetailRequestSeq;
  await updateTask(state.currentTask, { seq });
}));

byId('revoke-oauth').addEventListener('click', () => act(async () => {
  if (!await confirmAction('取消全部授权', '所有已授权的 ChatGPT 及其他远程连接都需要重新授权才能继续访问。')) return;
  await api('oauth/revoke', {});
  notice('已取消全部授权。');
  await refreshOAuthClients();
}));

byId('clear-revoked-devices').addEventListener('click', () => act(async () => {
  if (!await confirmAction('清理已停用设备', '确认清理列表中的所有已停用设备记录？在线或离线设备与历史记录不会受影响。')) return;
  const { deletedDevices } = await api('devices/clear-revoked', {});
  notice(`已清理 ${deletedDevices} 条已停用设备记录。`);
  await refresh();
}));

byId('task-device').addEventListener('change', () => act(refreshTasks));
byId('task-status').addEventListener('change', () => act(refreshTasks));
byId('device-search').addEventListener('input', () => renderDevices());
byId('device-status').addEventListener('change', () => renderDevices());
byId('audit-search').addEventListener('input', renderAudit);
byId('refresh-now').addEventListener('click', () => act(refresh));
document.querySelectorAll('[data-close]').forEach(close => close.addEventListener('click', () => close.closest('dialog').close()));

// --- Admin Console Event Bindings ---
document.querySelectorAll('[data-admin-codes]').forEach(btn => {
  btn.addEventListener('click', () => {
    state.activeAdminCodes = btn.dataset.adminCodes === 'redeem' ? 'redeem' : 'invites';
    document.querySelectorAll('[data-admin-codes]').forEach(b => b.classList.toggle('active', b === btn));
    byId('admin-invites-view').hidden = state.activeAdminCodes !== 'invites';
    byId('admin-redeem-view').hidden = state.activeAdminCodes !== 'redeem';
    act(refreshAdminCodes);
  });
});

document.querySelectorAll('[data-admin-fleet]').forEach(btn => {
  btn.addEventListener('click', () => {
    state.activeAdminFleet = btn.dataset.adminFleet === 'audit' ? 'audit' : 'devices';
    document.querySelectorAll('[data-admin-fleet]').forEach(b => b.classList.toggle('active', b === btn));
    byId('admin-fleet-devices-view').hidden = state.activeAdminFleet !== 'devices';
    byId('admin-fleet-device-filters').hidden = state.activeAdminFleet !== 'devices';
    byId('admin-fleet-audit-view').hidden = state.activeAdminFleet !== 'audit';
    byId('admin-fleet-audit-filters').hidden = state.activeAdminFleet !== 'audit';
    act(refreshAdminFleet);
  });
});

byId('admin-user-search').addEventListener('input', () => act(refreshAdminUsers));
byId('admin-user-plan').addEventListener('change', () => act(refreshAdminUsers));
byId('admin-user-status').addEventListener('change', () => act(refreshAdminUsers));
byId('admin-device-search').addEventListener('input', () => act(refreshAdminFleet));
byId('admin-device-status').addEventListener('change', () => act(refreshAdminFleet));
byId('admin-audit-search').addEventListener('input', () => act(refreshAdminFleet));

byId('admin-plan-select').addEventListener('change', () => {
  byId('admin-plan-duration-wrap').hidden = byId('admin-plan-select').value !== 'pro';
});

byId('admin-plan-form').addEventListener('submit', event => {
  event.preventDefault();
  submitAdminPlan();
});

byId('admin-invite-form').addEventListener('submit', event => {
  event.preventDefault();
  act(async () => {
    const note = byId('admin-invite-note').value.trim();
    const maxUses = Number(byId('admin-invite-uses').value || 1);
    const daysRaw = byId('admin-invite-days').value.trim();
    const expiresInDays = daysRaw ? Number(daysRaw) : null;
    const { invite } = await api('admin/invites', { ...(note ? { note } : {}), maxUses, expiresInDays });
    byId('admin-invite-code-value').textContent = invite.code;
    byId('admin-invite-created').hidden = false;
    byId('admin-invite-form').reset();
    byId('admin-invite-uses').value = '1';
    notice('已生成新的注册邀请码。');
    await refreshAdminCodes();
  });
});
byId('copy-admin-invite').addEventListener('click', () => act(() => copyElement('admin-invite-code-value', '已复制注册邀请码。')));

byId('admin-redeem-form').addEventListener('submit', event => {
  event.preventDefault();
  act(async () => {
    const tier = byId('admin-redeem-tier').value;
    const count = Number(byId('admin-redeem-count').value || 1);
    const maxUses = Number(byId('admin-redeem-uses').value || 1);
    const daysRaw = byId('admin-redeem-days').value.trim();
    const expiresInDays = daysRaw ? Number(daysRaw) : null;
    const note = byId('admin-redeem-note').value.trim();
    const { codes } = await api('admin/redeem-codes', {
      tier,
      count,
      maxUses,
      expiresInDays,
      ...(note ? { note } : {})
    });
    byId('admin-redeem-codes-output').textContent = codes.map(c => c.code).join('\n');
    byId('admin-redeem-created').hidden = false;
    byId('admin-redeem-form').reset();
    byId('admin-redeem-count').value = '1';
    byId('admin-redeem-uses').value = '1';
    notice(`已成功生成 ${codes.length} 枚 Pro 兑换码。`);
    await refreshAdminCodes();
  });
});
byId('copy-admin-redeem-codes').addEventListener('click', () => act(() => copyElement('admin-redeem-codes-output', '已复制全部 Pro 兑换码。')));

for (const id of ['policy-reg-mode', 'policy-free-quota', 'policy-result-ttl']) {
  const el = byId(id);
  if (!el) continue;
  el.addEventListener('input', handlePolicyInputChange);
  el.addEventListener('change', handlePolicyInputChange);
}
byId('admin-policy-reset')?.addEventListener('click', resetAdminPolicyDraft);
byId('admin-policy-form').addEventListener('submit', event => {
  event.preventDefault();
  submitAdminPolicy();
});

renderPromptLibrary();

act(async () => {
  try {
    const res = await fetch('/manage/api/session', { credentials: 'same-origin' });
    if (!res.ok) { showLogin(); return; }
    await showApp(await res.json());
  } catch {
    showLogin();
  }
});

setInterval(() => { if (state.csrf && !document.hidden) act(refresh); }, 5000);
