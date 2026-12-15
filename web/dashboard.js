import {
  applyI18n, currentIntlLocale, getLocalePreference, onLocaleChange,
  resolveLocale, setLocalePreference, t
} from './i18n.js';
import { THEME_KEY, getPanelMeta, getPromptTemplates, getTierLabel, state } from './dashboard/state.js';
import {
  byId, applyTheme, getTheme, node, button, clearNoticeTimer, notice,
  setUnauthorizedHandler, api, act, formatTime, relativeActivityTime,
  clientInitials, copyText, copyElement, copyIconButton, flashCopied, confirmAction
} from './dashboard/core.js';
import { renderQuotaAndUsage, renderRedemptions, refreshPlan, renderUsagePanel, refreshUsage } from './dashboard/usage.js';
import {
  renderDevices, renderOnboardingCard, updateDeviceStartCommands, setDialogOS, setDialogStep,
  stopOnlineWatch, openDeviceDialog, getCodeSlots, normalizeUserCode,
  syncCodeValue, fillCodeSlots, resetVerificationPreview, openVerification,
  lookupDeviceCode, submitDeviceDecision, setDevicesRefreshHandler,
  setDevicesTaskHandlers, loadOnboardingTracker, clearOnboardingMemory,
  applyOverviewDevicesState, setClientGuide, syncVerifyCodeSlotLabels
} from './dashboard/devices.js';
import {
  refreshTasks, renderAudit, openTask, updateTask, closeTaskDetail, syncOpenTaskDetail,
  openRemoteApproval, closeRemoteApproval, submitRemoteApprovalDecision
} from './dashboard/tasks.js';
import {
  setAdminRefreshHandler, handlePolicyInputChange, resetAdminPolicyDraft,
  submitAdminPolicy, submitAdminPlan, updateAdminPlanFields, resetAdminFormStates,
  refreshAdminOverview, refreshAdminUsers, refreshAdminCodes,
  refreshAdminFleet, refreshAdminPolicy, rerenderAdminHealthIfLoaded, updatePolicyLocaleUi
} from './dashboard/admin.js';

const narrowScreen = matchMedia('(max-width: 860px)');
let loginHintKey = 'console.loginHintDefault';
let bootErrorKey = null;
let lastRefreshAt = null;
let lastRefreshErrorKind = null;

function syncLangButtons() {
  const pref = getLocalePreference();
  document.querySelectorAll('[data-lang-choice]').forEach(btn => {
    const active = btn.dataset.langChoice === pref;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

function renderLastRefresh() {
  const el = byId('last-refresh');
  if (!el) return;
  el.textContent = lastRefreshAt
    ? t('console.updatedAt', { time: lastRefreshAt.toLocaleTimeString(currentIntlLocale(), { hour12: false }) })
    : '';
}

function renderPanelChrome(name) {
  const meta = getPanelMeta(name);
  if (!meta) return;
  const heading = byId('page-title');
  if (heading) heading.textContent = meta[0];
  document.title = t('console.docTitle', { title: meta[0] });
  const desc = byId('page-description');
  if (desc) desc.textContent = meta[1];
  const mobileTitle = byId('mobile-page-title');
  if (mobileTitle) mobileTitle.textContent = meta[0];
}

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
  lastRefreshAt = null;
  lastRefreshErrorKind = null;
  renderLastRefresh();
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
  bootErrorKey = null;
  byId('login-error').textContent = '';
  const boot = byId('auth-boot');
  if (boot) boot.hidden = true;
  byId('app-view').hidden = true;
  byId('login-view').hidden = false;
  document.title = t('console.pageTitle');
  document.querySelectorAll('dialog[open]').forEach(d => d.close());
  const googleBtn = byId('google-login-btn');
  const loginHint = byId('login-hint');
  loginHintKey = 'console.loginHintDefault';
  if (loginHint) loginHint.textContent = t(loginHintKey);
  if (googleBtn) {
    const returnTo = location.pathname + (location.search || '');
    googleBtn.href = '/auth/google/start?return_to=' + encodeURIComponent(returnTo);
  }
  fetch('/manage/api/auth-config', { credentials: 'same-origin' })
    .then(r => (r.ok ? r.json() : null))
    .then(cfg => {
      if (!cfg || !loginHint) return;
      if (!cfg.initialized) {
        loginHintKey = 'console.loginHintFirstAdmin';
      } else if (cfg.registrationMode === 'closed') {
        loginHintKey = 'console.loginHintClosed';
      } else if (cfg.registrationMode === 'invite_only') {
        loginHintKey = 'console.loginHintInvite';
      } else {
        loginHintKey = 'console.loginHintOpen';
      }
      loginHint.textContent = t(loginHintKey);
    })
    .catch(() => {});
}

function renderSessionLabels(session) {
  if (!session) return;
  byId('sidebar-role').textContent = (session.plan === 'pro' ? 'Pro' : 'Free') + (session.role === 'admin' ? ` · ${t('settings.roleAdmin')}` : '');
  const planDesc = session.plan === 'pro'
    ? t('settings.planProUnlimited')
    : t('settings.planFreeLimit', { limit: Number(10000).toLocaleString(currentIntlLocale()) });
  byId('settings-meta').textContent = t('settings.metaLine', {
    role: session.role === 'admin' ? t('settings.roleAdmin') : t('settings.roleUser'),
    plan: planDesc
  });
}

async function showApp(session) {
  state.csrf = session.csrf;
  state.currentSession = session;
  bootErrorKey = null;
  const boot = byId('auth-boot');
  if (boot) boot.hidden = true;
  byId('login-view').hidden = true;
  byId('app-view').hidden = false;

  const displayName = session.displayName || session.email || session.username || 'User';
  const initials = displayName.replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '').slice(0, 2).toUpperCase() || 'U';
  byId('sidebar-avatar').textContent = initials;
  byId('sidebar-user').textContent = session.email || session.username || displayName;
  byId('settings-avatar').textContent = initials;
  byId('settings-email').textContent = session.email || session.username || displayName;
  renderSessionLabels(session);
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
  if (!getPanelMeta(name)) return;
  if (name.startsWith('admin-') && state.currentSession?.role !== 'admin') return;
  state.activePanel = name;
  setMobileSidebarOpen(false);
  renderPanelChrome(name);
  window.scrollTo(0, 0);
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
    container.appendChild(node('div', 'empty-state', t('settings.oauthEmpty')));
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
    title.appendChild(node('span', 'pill online', t('settings.activeSessions', { count: client.activeSessions || 1 })));
    info.appendChild(title);

    const origins = Array.isArray(client.redirectOrigins) ? client.redirectOrigins : [];
    const hostLabels = origins.slice(0, 2).map(origin => {
      try { return new URL(origin).host || origin; } catch { return origin; }
    });
    if (origins.length > 2) hostLabels.push(t('settings.extraOrigins', { count: origins.length - 2 }));
    const authLabel = client.authorizedAt ? formatTime(client.authorizedAt) : t('common.unknown');
    const activeLabel = relativeActivityTime(client.lastActiveAt);
    const metaText = hostLabels.length
      ? t('settings.oauthMetaWithHosts', { hosts: hostLabels.join(' · '), auth: authLabel, active: activeLabel })
      : t('settings.oauthMeta', { auth: authLabel, active: activeLabel });
    const meta = node('div', 'device-meta', metaText);
    if (client.lastActiveAt) {
      meta.title = t('settings.lastActiveTitle', { time: formatTime(client.lastActiveAt) });
    }
    info.appendChild(meta);
    main.appendChild(info);

    const actions = node('div', 'device-actions');
    actions.appendChild(button(t('settings.revokeClient'), 'danger', async () => {
      if (!await confirmAction(t('settings.revokeClientTitle'), t('settings.revokeClientDesc', { label }))) return;
      await api('oauth/clients/' + encodeURIComponent(client.clientId) + '/revoke', {});
      notice(t('settings.revokeClientDone', { label }));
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

  const items = getPromptTemplates(state.activePromptCat);
  for (const item of items) {
    const card = node('article', 'prompt-card');
    const head = node('div', 'prompt-card-head');
    head.append(
      node('strong', '', item.title),
      node('span', 'pill' + (item.readOnly ? ' online' : ''), item.safety)
    );
    const text = node('p', 'prompt-card-text', item.prompt);
    const foot = node('div', 'prompt-card-foot');
    foot.appendChild(copyIconButton(t('common.copy'), () => copyText(item.prompt, t('devices.promptCopied', { title: item.title }))));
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
    lastRefreshAt = new Date();
    lastRefreshErrorKind = null;
    renderLastRefresh();
    byId('refresh-error').hidden = true;
  } catch (error) {
    if (!state.csrf) return;
    if (error instanceof TypeError || error instanceof ReferenceError) throw error;
    lastRefreshErrorKind = lastRefreshAt ? 'stale' : 'empty';
    byId('refresh-reason').textContent = t(lastRefreshAt ? 'console.refreshFailedStale' : 'console.refreshFailedEmpty');
    byId('refresh-error').hidden = false;
    if (!lastRefreshAt) byId('device-count').textContent = t('console.devicesUnavailable');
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
    try { localStorage.setItem(THEME_KEY, mode); } catch { notice(t('settings.themeSaveError'), true); }
    applyTheme(mode);
  });
});

document.querySelectorAll('[data-lang-choice]').forEach(btn => {
  btn.addEventListener('click', () => {
    setLocalePreference(btn.dataset.langChoice || 'system');
  });
});

byId('login-lang-toggle')?.addEventListener('click', () => {
  setLocalePreference(resolveLocale() === 'zh-CN' ? 'en' : 'zh-CN');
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

byId('quick-copy-mcp')?.addEventListener('click', () => act(() => copyElement('mcp-url', t('devices.mcpUrlCopied'))));
byId('toggle-client-connect')?.addEventListener('click', () => {
  setClientGuide(byId('client-connect-body').hidden);
});
byId('toggle-prompt-library')?.addEventListener('click', () => {
  const body = byId('prompt-library-body');
  const btn = byId('toggle-prompt-library');
  if (!body || !btn) return;
  body.hidden = !body.hidden;
  btn.textContent = t(body.hidden ? 'devices.expandTemplates' : 'devices.collapseTemplates');
  btn.setAttribute('aria-expanded', body.hidden ? 'false' : 'true');
});

document.querySelectorAll('.copy-prompt').forEach(btn => {
  btn.addEventListener('click', () => act(async () => {
    await copyElement(
      btn.dataset.source,
      t(btn.dataset.source === 'chatgpt-custom-instructions' ? 'devices.customInstrCopied' : 'devices.sampleCopied')
    );
    flashCopied(btn);
  }));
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
  await copyElement('device-start-sh', t('dlg.start.unixCopied'));
  flashCopied(byId('copy-device-sh'));
  setDialogStep(2);
}));
byId('device-install-service')?.addEventListener('change', updateDeviceStartCommands);
byId('download-device-cmd')?.addEventListener('click', () => {
  notice(t('dlg.start.winDownloaded'));
  setDialogStep(2);
});
byId('copy-device-ps').addEventListener('click', () => act(async () => {
  await copyElement('device-start-ps', t('dlg.start.winPsCopied'));
  flashCopied(byId('copy-device-ps'));
  setDialogStep(2);
}));
byId('copy-pair-cmd')?.addEventListener('click', () => act(async () => {
  await copyElement('pair-agent-cmd', t('dlg.start.unixCopied'));
  flashCopied(byId('copy-pair-cmd'));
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
    byId('pair-expiry').textContent = t('dlg.pair.expiry', { time: formatTime(reply.expiresAt) });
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

byId('copy-token').addEventListener('click', () => act(async () => {
  await copyElement('pair-token', t('dlg.pair.tokenCopied'));
  flashCopied(byId('copy-token'));
}));
byId('copy-task-id').addEventListener('click', () => act(async () => {
  await copyElement('task-id', t('task.idCopied'));
  flashCopied(byId('copy-task-id'));
}));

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
    feedback.textContent = t('plan.redeemChecking');
    try {
      const res = await api('plan/redeem', { code });
      if (input) input.value = '';
      if (res.planQuota) renderQuotaAndUsage(res.planQuota.used ?? 0, null, res.planQuota);
      renderRedemptions(res.redemptions || []);
      const tierText = getTierLabel(res.tier) || 'Pro';
      const msg = res.planQuota?.planExpiresAt
        ? t('plan.redeemSuccessExpiry', { tier: tierText, time: formatTime(res.planQuota.planExpiresAt) })
        : t('plan.redeemSuccessUnlimited', { tier: tierText });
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
  if (!await confirmAction(t('settings.revokeAllTitle'), t('settings.revokeAllDesc'))) return;
  await api('oauth/revoke', {});
  notice(t('settings.revokeAllDone'));
  await refreshOAuthClients();
}));

byId('clear-revoked-devices').addEventListener('click', () => act(async () => {
  if (!await confirmAction(t('devices.clearRevokedTitle'), t('devices.clearRevokedDesc'))) return;
  const { deletedDevices } = await api('devices/clear-revoked', {});
  notice(t('devices.clearRevokedDone', { count: deletedDevices }));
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
    notice(t('admin.inviteCreatedNotice'));
    await refreshAdminCodes();
  });
});
byId('copy-admin-invite').addEventListener('click', () => act(async () => {
  await copyElement('admin-invite-code-value', t('admin.inviteCopied'));
  flashCopied(byId('copy-admin-invite'));
}));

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
    notice(t('admin.redeemCreatedNotice', { count: codes.length }));
    await refreshAdminCodes();
  });
});
byId('copy-admin-redeem-codes').addEventListener('click', () => act(() => copyElement('admin-redeem-codes-output', t('admin.redeemAllCopied'))));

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

applyI18n(document);
syncLangButtons();
syncVerifyCodeSlotLabels();
renderPromptLibrary();

onLocaleChange(() => {
  applyI18n(document);
  syncLangButtons();
  syncVerifyCodeSlotLabels();
  if (!state.csrf) {
    document.title = t('console.pageTitle');
    const hint = byId('login-hint');
    if (hint) hint.textContent = t(loginHintKey);
    const err = byId('login-error');
    if (err && bootErrorKey) err.textContent = t(bootErrorKey);
    return;
  }

  renderPanelChrome(state.activePanel);
  renderLastRefresh();
  if (!byId('refresh-error').hidden && lastRefreshErrorKind) {
    byId('refresh-reason').textContent = t(lastRefreshErrorKind === 'stale' ? 'console.refreshFailedStale' : 'console.refreshFailedEmpty');
  }
  const clientBody = byId('client-connect-body');
  const clientToggle = byId('toggle-client-connect');
  if (clientBody && clientToggle) {
    clientToggle.textContent = t(clientBody.hidden ? 'devices.expandGuide' : 'devices.collapseGuide');
  }
  const promptBody = byId('prompt-library-body');
  const promptToggle = byId('toggle-prompt-library');
  if (promptBody && promptToggle) {
    promptToggle.textContent = t(promptBody.hidden ? 'devices.expandTemplates' : 'devices.collapseTemplates');
  }
  updateDeviceStartCommands();
  renderDevices();
  renderOnboardingCard();
  renderPromptLibrary();
  renderOAuthClients();
  renderAudit();
  rerenderAdminHealthIfLoaded();
  updatePolicyLocaleUi();
  if (state.currentPlanQuota) {
    renderQuotaAndUsage(state.currentPlanQuota.used ?? 0, null, state.currentPlanQuota);
  } else {
    renderSessionLabels(state.currentSession);
  }
  if (state.activePanel === 'usage') {
    if (state.usageData) renderUsagePanel(state.usageData);
    else act(refreshUsage);
  } else if (state.activePanel === 'plan') {
    act(refreshPlan);
  } else if (state.activePanel === 'activity' && state.activeActivity === 'tasks') {
    act(refreshTasks);
  } else if (['admin-overview', 'admin-users', 'admin-codes', 'admin-fleet'].includes(state.activePanel)) {
    act(refresh);
  }
});

act(async () => {
  try {
    const res = await fetch('/manage/api/session', { credentials: 'same-origin' });
    if (res.status === 401) { showLogin(); return; }
    if (!res.ok) throw new Error(t('core.errBadResponse'));
    await showApp(await res.json());
  } catch (error) {
    if (state.csrf) throw error;
    showLogin();
    bootErrorKey = 'console.loginNetError';
    byId('login-error').textContent = t(bootErrorKey);
  }
});

setInterval(() => { if (state.csrf && !document.hidden) act(refresh); }, 5000);
