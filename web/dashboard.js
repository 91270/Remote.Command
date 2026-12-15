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
  applyOverviewDevicesState, setClientGuide
} from './dashboard/devices.js';
import {
  refreshTasks, renderAudit, openTask, updateTask, closeTaskDetail, syncOpenTaskDetail,
  openRemoteApproval, closeRemoteApproval, submitRemoteApprovalDecision
} from './dashboard/tasks.js';
import {
  setAdminRefreshHandler, handlePolicyInputChange, resetAdminPolicyDraft,
  submitAdminPolicy, submitAdminPlan, updateAdminPlanFields, resetAdminFormStates,
  refreshAdminOverview, refreshAdminUsers, refreshAdminCodes,
  refreshAdminFleet, refreshAdminPolicy
} from './dashboard/admin.js';

const narrowScreen = matchMedia('(max-width: 860px)');

function setMobileSidebarOpen(open) {
  const sidebar = byId('app-sidebar');
  const toggle = byId('mobile-menu-toggle');
  const wasOpen = sidebar.classList.contains('is-mobile-open');
  sidebar.classList.toggle('is-mobile-open', open);
  byId('sidebar-backdrop').hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
  byId('console-main').inert = open;
  toggle.parentElement.inert = open;
  if (open) requestAnimationFrame(() => {
    if (sidebar.classList.contains('is-mobile-open')) sidebar.querySelector('[aria-current]')?.focus();
  });
  else if (wasOpen && narrowScreen.matches) toggle.focus();
}

function positionRefreshButton() {
  setMobileSidebarOpen(false);
  byId(narrowScreen.matches ? 'mobile-tools' : 'desktop-tools').append(byId('refresh-now'));
}
positionRefreshButton();
narrowScreen.addEventListener('change', positionRefreshButton);

function showLogin() {
  setMobileSidebarOpen(false);
  stopOnlineWatch();
  clearNoticeTimer();
  closeTaskDetail();
  resetAdminFormStates();
  clearOnboardingMemory();
  state.expandedPolicyDevices.clear();
  state.clientConnectUserToggled = false;
  byId('refresh-error').hidden = true;
  byId('last-refresh').textContent = '';
  state.csrf = '';
  state.activePanel = 'devices';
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

  switchPanel('devices');
  updateDeviceStartCommands();
  const mcpUrl = session.mcpUrl || location.origin + '/mcp';
  byId('mcp-url').textContent = mcpUrl;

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
  const heading = byId('page-title');
  heading.textContent = panels[name][0];
  document.title = panels[name][0] + ' · Remote.Command';
  window.scrollTo(0, 0);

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
    container.appendChild(node('div', 'empty-state', '尚未授权任何 AI 客户端。'));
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
    title.appendChild(node('span', 'pill online', `${client.activeSessions || 1} 个活跃会话`));
    info.appendChild(title);

    const origins = Array.isArray(client.redirectOrigins) ? client.redirectOrigins : [];
    const hostLabels = origins.slice(0, 2).map(origin => {
      try { return new URL(origin).host || origin; } catch { return origin; }
    });
    if (origins.length > 2) hostLabels.push(`+${origins.length - 2} 个域名`);
    const authLabel = client.authorizedAt ? formatTime(client.authorizedAt) : '未知';
    const activeLabel = relativeActivityTime(client.lastActiveAt);
    const metaParts = [...hostLabels, `首次授权 ${authLabel}`, `最近活跃 ${activeLabel}`];
    const meta = node('div', 'device-meta', metaParts.join(' · '));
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
    foot.appendChild(button('复制', 'secondary', () => copyText(item.prompt, `已复制「${item.title}」。`)));
    card.append(head, text, foot);
    container.appendChild(card);
  }
}

// --- Main Refresh ---
let refreshQueued = false;
async function refresh() {
  if (!state.csrf) return;
  if (state.refreshing) { refreshQueued = true; return; }
  const refreshButton = byId('refresh-now');
  byId('refresh-retry').disabled = true;
  refreshButton.setAttribute('aria-busy', 'true');
  state.refreshing = true;
  try {
    const overview = await api('overview');
    state.gatewayVersion = typeof overview.gatewayVersion === 'string' ? overview.gatewayVersion : null;
    applyOverviewDevicesState(overview, { notifyOnline: !byId('start-device-dialog')?.open });
    renderQuotaAndUsage(overview.monthlyCalls ?? overview.totalCalls ?? 0, overview.softQuota ?? null, overview.planQuota ?? null);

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
    byId('last-refresh').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
    byId('refresh-error').hidden = true;
  } catch (error) {
    if (!state.csrf) return;
    if (error instanceof TypeError || error instanceof ReferenceError) throw error;
    byId('refresh-reason').textContent = byId('last-refresh').textContent
      ? '更新失败，当前显示的是上次加载的数据。'
      : '暂时无法加载数据，请检查网络连接。';
    byId('refresh-error').hidden = false;
    if (!byId('last-refresh').textContent) byId('device-count').textContent = '设备列表暂不可用';
  } finally {
    state.refreshing = false;
    byId('refresh-retry').disabled = false;
    refreshButton.removeAttribute('aria-busy');
    if (refreshQueued) { refreshQueued = false; act(refresh); }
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
byId('close-sidebar').addEventListener('click', () => setMobileSidebarOpen(false));
document.addEventListener('keydown', event => {
  if (event.key !== 'Tab' || !byId('app-sidebar').classList.contains('is-mobile-open')) return;
  const links = [...byId('app-sidebar').querySelectorAll('a,button,[tabindex="0"]')].filter(el => el.getClientRects().length);
  const edge = event.shiftKey ? links[0] : links.at(-1);
  if (document.activeElement === edge) {
    event.preventDefault();
    (event.shiftKey ? links.at(-1) : links[0]).focus();
  }
});
document.addEventListener('close', event => {
  if (event.target.contains(byId('notice'))) {
    byId('notice').hidden = true;
    byId('console-main').append(byId('notice'));
  }
}, true);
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
    try { localStorage.setItem(THEME_KEY, mode); } catch { notice('当前浏览器无法保存主题设置。', true); }
    applyTheme(mode);
  });
});

const clientTabs = [...document.querySelectorAll('.client-tab')];
clientTabs.forEach(tab => {
  tab.addEventListener('click', () => {
    const activeName = tab.dataset.clientTab;
    clientTabs.forEach(btn => {
      const active = btn.dataset.clientTab === activeName;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      const panel = byId('client-panel-' + btn.dataset.clientTab);
      if (panel) panel.hidden = !active;
    });
  });
});

byId('quick-copy-mcp')?.addEventListener('click', () => act(() => copyElement('mcp-url', '已复制连接地址。')));
byId('toggle-client-connect')?.addEventListener('click', () => {
  setClientGuide(byId('client-connect-body').hidden);
});
byId('toggle-prompt-library')?.addEventListener('click', () => {
  const body = byId('prompt-library-body');
  const btn = byId('toggle-prompt-library');
  if (!body || !btn) return;
  body.hidden = !body.hidden;
  btn.textContent = body.hidden ? '展开模板' : '收起模板';
  btn.setAttribute('aria-expanded', body.hidden ? 'false' : 'true');
});

document.querySelectorAll('.copy-prompt').forEach(btn => {
  btn.addEventListener('click', () => act(() => copyElement(
    btn.dataset.source,
    btn.dataset.source === 'chatgpt-custom-instructions' ? '已复制推荐自定义指令。' : '已复制指令示例。'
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
  submitOnce(event.target, async () => {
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
  if (!code || submitBtn.disabled) return;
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
byId('refresh-retry').addEventListener('click', () => act(refresh));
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

byId('admin-plan-select').addEventListener('change', updateAdminPlanFields);

byId('admin-plan-form').addEventListener('submit', event => {
  event.preventDefault();
  submitAdminPlan();
});

function submitOnce(form, action) {
  if (form.getAttribute('aria-busy') === 'true') return;
  const submit = form.querySelector('[type="submit"]');
  form.setAttribute('aria-busy', 'true');
  submit.disabled = true;
  return act(action).finally(() => {
    form.removeAttribute('aria-busy');
    submit.disabled = false;
  });
}

byId('admin-invite-form').addEventListener('submit', event => {
  event.preventDefault();
  submitOnce(event.target, async () => {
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
  submitOnce(event.target, async () => {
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
    notice(`已生成 ${codes.length} 个 Pro 兑换码。`);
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

// Keep tab keyboard and selection behaviour identical across views.
for (const group of document.querySelectorAll('[role="tablist"]')) {
  const tabs = [...group.querySelectorAll('.seg-btn')];
  const sync = () => {
    for (const tab of tabs) {
      const selected = tab.classList.contains('active');
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
  };
  sync();
  group.addEventListener('click', sync);
  group.addEventListener('keydown', event => {
    const index = tabs.indexOf(event.target);
    const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
      Home: 0, End: tabs.length - 1 }[event.key];
    if (index < 0 || next === undefined) return;
    event.preventDefault();
    tabs[next].click();
    tabs[next].focus();
  });
}

renderPromptLibrary();

act(async () => {
  try {
    const res = await fetch('/manage/api/session', { credentials: 'same-origin' });
    if (res.status === 401) { showLogin(); return; }
    if (!res.ok) throw new Error('无法加载账号。');
    await showApp(await res.json());
  } catch (error) {
    if (state.csrf) throw error;
    showLogin();
    byId('login-error').textContent = '暂时无法连接服务，请检查网络后刷新页面。';
  }
});

setInterval(() => { if (state.csrf && !document.hidden) act(refresh); }, 5000);
