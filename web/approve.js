import { applyI18n, isZh, onLocaleChange, resolveLocale, setLocalePreference, t } from './i18n.js';

const THEME_KEY = 'rcm_theme';
const byId = id => document.getElementById(id);

const capKeys = {
  read: 'approve.capRead',
  write: 'approve.capWrite',
  exec: 'approve.capExec'
};

const statusSpecs = {
  unknown: { key: 'approve.statusUnknown', cls: 'pill warn' },
  checking: { key: 'approve.statusChecking', cls: 'pill' },
  awaiting_approval: { key: 'approve.statusAwaiting', cls: 'pill warn' },
  queued: { key: 'approve.statusQueued', cls: 'pill accent' },
  dispatched: { key: 'approve.statusRunning', cls: 'pill accent' },
  running: { key: 'approve.statusRunning', cls: 'pill accent' },
  succeeded: { key: 'approve.statusSucceeded', cls: 'pill ok' },
  failed: { key: 'approve.statusFailed', cls: 'pill danger' },
  denied: { key: 'approve.statusDenied', cls: 'pill danger' },
  cancelled: { key: 'approve.statusCancelled', cls: 'pill' },
  timed_out: { key: 'approve.statusTimedOut', cls: 'pill danger' },
  interrupted: { key: 'approve.statusInterrupted', cls: 'pill danger' }
};

const themeKeys = {
  system: 'settings.themeSystem',
  light: 'settings.themeLight',
  dark: 'settings.themeDark'
};

let fatalErrorState = null;
let actionErrorState = null;
let lastRenderedUnknown = false;

function getStatusLabel(status) {
  const spec = statusSpecs[status];
  return spec ? t(spec.key) : (status || t('common.unknown'));
}

function getTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  } catch {
    return 'system';
  }
}

function applyTheme(mode) {
  if (mode === 'light' || mode === 'dark') {
    document.documentElement.setAttribute('data-theme', mode);
  } else {
    document.documentElement.removeAttribute('data-theme');
  }
  const toggle = byId('approve-theme-toggle');
  if (toggle) {
    const label = t(themeKeys[mode] || themeKeys.system);
    const labelEl = byId('approve-theme-label');
    if (labelEl) labelEl.textContent = label;
    else toggle.textContent = label;
    toggle.setAttribute('aria-label', t('approve.themeAria', { theme: label }));
  }
}

function initThemeToggle() {
  applyTheme(getTheme());
  byId('approve-theme-toggle')?.addEventListener('click', () => {
    const order = ['system', 'light', 'dark'];
    const current = getTheme();
    const next = order[(order.indexOf(current) + 1) % order.length];
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch { /* ignore storage restrictions */ }
    applyTheme(next);
  });
}

function formatCountdown(expiresIso) {
  if (!expiresIso) return '';
  const diffMs = Date.parse(expiresIso) - Date.now();
  if (!Number.isFinite(diffMs)) return '';
  if (diffMs <= 0) return '';
  const totalSec = Math.ceil(diffMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0
    ? t('approve.countdownMin', { min: mins, sec: String(secs).padStart(2, '0') })
    : t('approve.countdownSec', { sec: secs });
}

function showSection(visibleId) {
  for (const id of ['approve-loading', 'approve-login', 'approve-error-card', 'approve-card']) {
    const el = byId(id);
    if (el) el.hidden = id !== visibleId;
  }
}

async function fetchJson(path, options = {}) {
  const res = await fetch('/manage/api/' + path, { credentials: 'same-origin', ...options });
  const body = await res.json().catch(() => ({}));
  return { res, body };
}

let csrfToken = '';
let currentTask = null;
let countdownTimer = null;
let pollTimer = null;

function stopTimers() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function setStatusPill(status) {
  const el = byId('approve-status-pill');
  if (!el) return;
  const spec = statusSpecs[status];
  el.textContent = getStatusLabel(status);
  el.className = spec ? spec.cls : 'pill';
}

function setActionButtonsDisabled(disabled) {
  const denyBtn = byId('approve-deny-btn');
  const confirmBtn = byId('approve-confirm-btn');
  if (denyBtn) denyBtn.disabled = disabled;
  if (confirmBtn) confirmBtn.disabled = disabled;
}

function normalizeTaskStatus(task) {
  const status = task?.status;
  const reason = task?.outcome?.reason ?? task?.outcome_reason ?? null;
  if (status === 'denied' && reason === 'approval_expired') return 'timed_out';
  return status;
}

function updateCountdownUI() {
  const el = byId('approve-countdown');
  if (!el || !currentTask) return;
  if (normalizeTaskStatus(currentTask) !== 'awaiting_approval') {
    el.textContent = '';
    el.classList.remove('expiring');
    return;
  }
  const text = formatCountdown(currentTask.approvalExpiresAt);
  el.textContent = text;
  const remaining = currentTask.approvalExpiresAt ? Date.parse(currentTask.approvalExpiresAt) - Date.now() : Infinity;
  el.classList.toggle('expiring', remaining <= 60_000);
  if (remaining <= 0) void checkOriginalTask();
}

let checking = false;
let submitting = false;

function showUnknownStatus() {
  lastRenderedUnknown = true;
  stopTimers();
  setActionButtonsDisabled(true);
  setStatusPill('unknown');
  byId('approve-countdown').textContent = '';
  byId('approve-check').hidden = false;
  const notice = byId('approve-result-notice');
  notice.textContent = t('approve.unknownNotice');
  notice.className = 'notice warning';
  notice.hidden = false;
}

async function checkOriginalTask() {
  if (checking || submitting || !currentTask?.id) return;
  checking = true;
  stopTimers();
  setActionButtonsDisabled(true);
  byId('approve-check').disabled = true;
  setStatusPill('checking');
  try {
    const { res, body } = await fetchJson(`tasks/${currentTask.id}`);
    if (res.status === 401) { showSection('approve-login'); return; }
    if (!res.ok || body.id !== currentTask.id || !Object.hasOwn(statusSpecs, body.status)) {
      showUnknownStatus();
      return;
    }
    if (body.status === 'awaiting_approval' && Date.parse(body.approvalExpiresAt) <= Date.now()) {
      showUnknownStatus();
      return;
    }
    renderTask(body);
    if (['queued', 'dispatched', 'running'].includes(body.status)) pollPostApproval(body.id);
  } catch {
    showUnknownStatus();
  } finally {
    checking = false;
    byId('approve-check').disabled = false;
  }
}

function renderTask(task) {
  lastRenderedUnknown = false;
  const keepRemember = currentTask?.approvalDigest === task.approvalDigest && byId('approve-remember').checked;
  currentTask = task;
  byId('approve-check').hidden = true;
  const displayStatus = normalizeTaskStatus(task);
  setStatusPill(displayStatus);

  byId('approve-device').textContent = task.deviceName || task.device || t('devices.unknownDevice');
  const wsEl = byId('approve-workspace');
  if (wsEl) {
    const ws = task.deviceWorkspace || '';
    wsEl.hidden = !ws;
    wsEl.textContent = ws ? t('approval.workspace', { path: ws }) : '';
  }

  byId('approve-tool').textContent = task.toolName || task.operation || 'tool';
  const capEl = byId('approve-cap');
  if (capEl) {
    const capKey = capKeys[task.approvalCapability];
    capEl.textContent = capKey ? t(capKey) : (task.approvalCapability || task.operation || '');
    capEl.className = 'pill ' + (task.approvalCapability === 'read' ? 'ok' : 'warn');
  }

  const outsideEl = byId('approve-outside');
  if (outsideEl) {
    if (task.approvalOutsideWorkspace) {
      const paths = Array.isArray(task.approvalPaths) ? task.approvalPaths.filter(Boolean) : [];
      outsideEl.hidden = false;
      outsideEl.textContent = paths.length
        ? t('approval.outsidePaths', { paths: paths.join(isZh() ? '、' : ', ') })
        : t('approval.outsideGeneric');
    } else {
      outsideEl.hidden = true;
      outsideEl.textContent = '';
    }
  }

  const rawArgs = task.approvalArgs && typeof task.approvalArgs === 'object' && !Array.isArray(task.approvalArgs)
    ? task.approvalArgs
    : {};
  const args = rawArgs.arguments && typeof rawArgs.arguments === 'object' && !Array.isArray(rawArgs.arguments)
    ? rawArgs.arguments
    : rawArgs;
  const commandText = task.toolName === 'start_process' && typeof args.command === 'string'
    ? args.command.trim()
    : '';
  const serializedArgs = JSON.stringify(args, null, 2);
  const digestText = task.approvalDigest || t('common.none');

  const cmdWrap = byId('approve-command-wrap');
  const argsWrap = byId('approve-args-wrap');
  if (commandText) {
    cmdWrap.hidden = false;
    argsWrap.hidden = true;
    byId('approve-command').textContent = commandText;
    byId('approve-args-detail').textContent = serializedArgs;
    byId('approve-digest-detail').textContent = digestText;
  } else {
    cmdWrap.hidden = true;
    argsWrap.hidden = false;
    byId('approve-args').textContent = serializedArgs;
    byId('approve-digest').textContent = digestText;
  }

  const canAct = displayStatus === 'awaiting_approval' && task.approvalSource === 'remote';
  const rememberWrap = byId('approve-remember-wrap');
  const rememberCheck = byId('approve-remember');
  const rememberLabel = byId('approve-remember-label');
  const candidate = task.approvalRememberCandidate;
  if (rememberWrap && rememberCheck && rememberLabel) {
    if (canAct && !task.approvalOutsideWorkspace && candidate?.label) {
      rememberWrap.hidden = false;
      rememberCheck.checked = Boolean(keepRemember);
      rememberLabel.textContent = t('approval.rememberLabel', { label: candidate.label });
    } else {
      rememberWrap.hidden = true;
      rememberCheck.checked = false;
      rememberLabel.textContent = '';
    }
  }

  setActionButtonsDisabled(!canAct);
  byId('approve-actions').hidden = !canAct;
  byId('approve-hint').hidden = !canAct;
  actionErrorState = null;
  byId('approve-action-error').textContent = '';

  const noticeEl = byId('approve-result-notice');
  const footerNote = byId('approve-footer-note');
  if (!canAct && noticeEl) {
    if (task.outcome?.certainty === 'uncertain') {
      noticeEl.textContent = t('approve.uncertainNotice');
      noticeEl.className = 'notice warning';
    } else if (displayStatus === 'awaiting_approval') {
      noticeEl.textContent = t('approve.localConfirmNotice');
      noticeEl.className = 'notice info';
    } else if (displayStatus === 'denied') {
      noticeEl.textContent = t('approve.deniedNotice');
      noticeEl.className = 'notice warning';
    } else if (displayStatus === 'succeeded') {
      noticeEl.textContent = t('approve.succeededNotice');
      noticeEl.className = 'notice ok';
    } else if (displayStatus === 'failed' || displayStatus === 'interrupted' || displayStatus === 'timed_out') {
      noticeEl.textContent = t('approve.terminalNotice', { status: getStatusLabel(displayStatus) });
      noticeEl.className = 'notice warning';
    } else {
      noticeEl.textContent = t('approve.terminalNotice', { status: getStatusLabel(displayStatus) });
      noticeEl.className = 'notice info';
    }
    noticeEl.hidden = false;
    if (footerNote) footerNote.hidden = false;
  } else if (noticeEl) {
    noticeEl.hidden = true;
    if (footerNote) footerNote.hidden = true;
  }

  if (canAct && !countdownTimer) countdownTimer = setInterval(updateCountdownUI, 1000);
  updateCountdownUI();
}

let checks = 0;
function pollPostApproval(taskId) {
  if (checks >= 8) {
    byId('approve-check').hidden = false;
    return;
  }
  pollTimer = setTimeout(() => {
    if (taskId === currentTask?.id) { checks++; void checkOriginalTask(); }
  }, 2000);
}

async function submitDecision(decision) {
  if (submitting || checking || currentTask?.status !== 'awaiting_approval' || currentTask.approvalSource !== 'remote') return;
  if (Date.parse(currentTask.approvalExpiresAt) <= Date.now()) return checkOriginalTask();
  submitting = true;
  setActionButtonsDisabled(true);
  const errEl = byId('approve-action-error');
  actionErrorState = null;
  errEl.textContent = '';

  const remember = decision === 'approve' && Boolean(byId('approve-remember')?.checked);
  try {
    const { res, body } = await fetchJson(`tasks/${currentTask.id}/${decision}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken
      },
      body: JSON.stringify({
        ...(currentTask.approvalDigest ? { digest: currentTask.approvalDigest } : {}),
        ...(decision === 'approve' ? { remember } : {})
      })
    });
    if (!res.ok) {
      throw new Error(body.error || t('approve.submitError'));
    }
    stopTimers();
    const updated = { ...currentTask, ...body };
    if (updated.status === 'awaiting_approval') {
      submitting = false;
      return checkOriginalTask();
    }
    renderTask(updated);
    if (['queued', 'dispatched', 'running'].includes(updated.status)) pollPostApproval(updated.id);
  } catch {
    submitting = false;
    await checkOriginalTask();
    if (currentTask?.status === 'awaiting_approval' && !byId('approve-confirm-btn').disabled) {
      actionErrorState = 'approve.submitRetryError';
      errEl.textContent = t(actionErrorState);
    }
  } finally {
    submitting = false;
  }
}

function setFatalError(keyOrMessage, isKey = false) {
  fatalErrorState = { keyOrMessage, isKey };
  byId('approve-fatal-error').textContent = isKey ? t(keyOrMessage) : keyOrMessage;
  showSection('approve-error-card');
}

function syncLocaleUI() {
  applyI18n(document);
  document.title = t('approve.pageTitle');
  applyTheme(getTheme());
  if (lastRenderedUnknown) {
    showUnknownStatus();
  } else if (currentTask) {
    renderTask(currentTask);
  }
  if (actionErrorState) {
    byId('approve-action-error').textContent = t(actionErrorState);
  }
  if (fatalErrorState?.isKey) {
    byId('approve-fatal-error').textContent = t(fatalErrorState.keyOrMessage);
  }
}

async function boot() {
  applyI18n(document);
  document.title = t('approve.pageTitle');
  initThemeToggle();
  byId('approve-lang-toggle')?.addEventListener('click', () => {
    setLocalePreference(resolveLocale() === 'zh-CN' ? 'en' : 'zh-CN');
  });
  onLocaleChange(syncLocaleUI);
  const match = /^\/approve\/([0-9a-f-]{36})$/i.exec(window.location.pathname);
  if (!match) {
    setFatalError('approve.invalidLink', true);
    return;
  }
  const taskId = match[1];
  const googleBtn = byId('approve-google-btn');
  if (googleBtn) {
    googleBtn.href = `/auth/google/start?return_to=${encodeURIComponent(window.location.pathname)}`;
  }

  try {
    const { res: sessionRes, body: sessionBody } = await fetchJson('session');
    if (sessionRes.status === 401) {
      showSection('approve-login');
      return;
    }
    if (!sessionRes.ok) {
      throw Object.assign(new Error(sessionBody.error || t('approve.sessionVerifyError')), sessionBody.error ? {} : { i18nKey: 'approve.sessionVerifyError' });
    }
    csrfToken = sessionBody.csrf || '';

    const { res: taskRes, body: taskBody } = await fetchJson(`tasks/${taskId}`);
    if (!taskRes.ok) {
      if (taskRes.status === 404) {
        throw Object.assign(new Error(t('approve.notFound')), { i18nKey: 'approve.notFound' });
      }
      throw Object.assign(new Error(taskBody.error || t('approve.loadError')), taskBody.error ? {} : { i18nKey: 'approve.loadError' });
    }

    renderTask(taskBody);
    if (['queued', 'dispatched', 'running'].includes(taskBody.status)) pollPostApproval(taskId);
    showSection('approve-card');
  } catch (err) {
    if (err && typeof err === 'object' && typeof err.i18nKey === 'string') {
      setFatalError(err.i18nKey, true);
    } else {
      setFatalError(err instanceof Error ? err.message : t('approve.loadError'), !(err instanceof Error));
    }
  }
}

byId('approve-deny-btn')?.addEventListener('click', () => submitDecision('deny'));
byId('approve-confirm-btn')?.addEventListener('click', () => submitDecision('approve'));
byId('approve-check').addEventListener('click', () => { checks = 0; void checkOriginalTask(); });
function resume() {
  if (!document.hidden && ['awaiting_approval', 'queued', 'dispatched', 'running'].includes(currentTask?.status)) {
    checks = 0;
    void checkOriginalTask();
  }
}
document.addEventListener('visibilitychange', resume);
window.addEventListener('pageshow', event => { if (event.persisted) resume(); });
window.addEventListener('pagehide', stopTimers);

void boot();
