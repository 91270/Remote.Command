const THEME_KEY = 'rcm_theme';
const byId = id => document.getElementById(id);

const capLabels = {
  read: '只读',
  write: '写入',
  exec: '执行命令'
};

const statusInfo = {
  awaiting_approval: { label: '等待审批', cls: 'pill warn' },
  queued: { label: '已批准·排队中', cls: 'pill accent' },
  dispatched: { label: '已批准·执行中', cls: 'pill accent' },
  running: { label: '已批准·执行中', cls: 'pill accent' },
  succeeded: { label: '已完成', cls: 'pill ok' },
  failed: { label: '执行失败', cls: 'pill danger' },
  denied: { label: '已拒绝执行', cls: 'pill danger' },
  cancelled: { label: '已取消', cls: 'pill' },
  timed_out: { label: '已过期', cls: 'pill danger' },
  interrupted: { label: '已中断', cls: 'pill danger' }
};

const themeLabels = {
  system: '主题：跟随系统',
  light: '主题：浅色',
  dark: '主题：深色'
};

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
  if (toggle) toggle.textContent = themeLabels[mode] || themeLabels.system;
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
  if (diffMs <= 0) return '审批已过期';
  const totalSec = Math.ceil(diffMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0
    ? `剩余有效期 ${mins} 分 ${String(secs).padStart(2, '0')} 秒`
    : `剩余有效期 ${secs} 秒`;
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
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function setStatusPill(status) {
  const el = byId('approve-status-pill');
  if (!el) return;
  const info = statusInfo[status] || { label: status || '未知状态', cls: 'pill' };
  el.textContent = info.label;
  el.className = info.cls;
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
  if (remaining <= 0) {
    setStatusPill('timed_out');
    setActionButtonsDisabled(true);
    const noticeEl = byId('approve-result-notice');
    if (noticeEl) {
      noticeEl.textContent = '该审批请求已超过有效期，请回到对话重新发起操作。';
      noticeEl.className = 'notice warning';
      noticeEl.hidden = false;
    }
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }
}

function renderTask(task) {
  currentTask = task;
  const displayStatus = normalizeTaskStatus(task);
  setStatusPill(displayStatus);

  byId('approve-device').textContent = task.deviceName || task.device || '未知设备';
  const wsEl = byId('approve-workspace');
  if (wsEl) {
    const ws = task.deviceWorkspace || '';
    wsEl.hidden = !ws;
    wsEl.textContent = ws ? `默认工作目录：${ws}` : '';
  }

  byId('approve-tool').textContent = task.toolName || task.operation || 'tool';
  const capEl = byId('approve-cap');
  if (capEl) {
    capEl.textContent = capLabels[task.approvalCapability] || task.approvalCapability || task.operation || '';
  }

  const outsideEl = byId('approve-outside');
  if (outsideEl) {
    if (task.approvalOutsideWorkspace) {
      const paths = Array.isArray(task.approvalPaths) ? task.approvalPaths.filter(Boolean) : [];
      outsideEl.hidden = false;
      outsideEl.textContent = paths.length
        ? `此操作涉及默认工作区以外的路径（${paths.join('、')}），系统不会记住工作区外放行规则，请核对后再批准。`
        : '此操作将访问默认工作区以外的路径，系统不会记住工作区外放行规则，请核对后再批准。';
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
  const digestText = task.approvalDigest || '—';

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
      rememberCheck.checked = false;
      rememberLabel.textContent = `在「智能审批」模式下记住本设备的「${candidate.label}」`;
    } else {
      rememberWrap.hidden = true;
      rememberCheck.checked = false;
      rememberLabel.textContent = '';
    }
  }

  setActionButtonsDisabled(!canAct);
  byId('approve-action-error').textContent = '';

  const noticeEl = byId('approve-result-notice');
  const footerNote = byId('approve-footer-note');
  if (!canAct && noticeEl) {
    if (displayStatus === 'denied') {
      noticeEl.textContent = '已拒绝执行，该操作未在设备上运行。';
      noticeEl.className = 'notice warning';
    } else if (displayStatus === 'succeeded') {
      noticeEl.textContent = '该操作已批准并执行完成。';
      noticeEl.className = 'notice ok';
    } else if (displayStatus === 'failed' || displayStatus === 'interrupted' || displayStatus === 'timed_out') {
      noticeEl.textContent = `该请求当前状态为「${statusInfo[displayStatus]?.label || displayStatus}」，已无需审批。`;
      noticeEl.className = 'notice warning';
    } else {
      noticeEl.textContent = `该请求当前状态为「${statusInfo[displayStatus]?.label || displayStatus}」，已无需审批。`;
      noticeEl.className = 'notice info';
    }
    noticeEl.hidden = false;
    if (footerNote) footerNote.hidden = false;
  } else if (noticeEl) {
    noticeEl.hidden = true;
    if (footerNote) footerNote.hidden = true;
  }

  updateCountdownUI();
  if (canAct && !countdownTimer) {
    countdownTimer = setInterval(updateCountdownUI, 1000);
  }
}

async function pollPostApproval(taskId) {
  let checks = 0;
  pollTimer = setInterval(async () => {
    checks++;
    if (checks > 8) {
      clearInterval(pollTimer);
      pollTimer = null;
      return;
    }
    try {
      const { res, body } = await fetchJson(`tasks/${taskId}`);
      if (!res.ok) return;
      currentTask = body;
      const nextStatus = normalizeTaskStatus(body);
      setStatusPill(nextStatus);
      if (nextStatus === 'succeeded' || nextStatus === 'failed' || nextStatus === 'denied' || nextStatus === 'cancelled' || nextStatus === 'timed_out' || nextStatus === 'interrupted') {
        clearInterval(pollTimer);
        pollTimer = null;
        const countdownEl = byId('approve-countdown');
        if (countdownEl) {
          countdownEl.textContent = '';
          countdownEl.classList.remove('expiring');
        }
        const noticeEl = byId('approve-result-notice');
        if (noticeEl) {
          noticeEl.textContent = nextStatus === 'succeeded'
            ? '操作已批准并执行完成，可关闭此页面返回对话。'
            : `操作已结束（${statusInfo[nextStatus]?.label || nextStatus}），可关闭此页面返回对话。`;
          noticeEl.className = nextStatus === 'succeeded' ? 'notice ok' : 'notice warning';
          noticeEl.hidden = false;
        }
      }
    } catch { /* ignore transient poll failure */ }
  }, 2000);
}

async function submitDecision(decision) {
  if (!currentTask?.id) return;
  setActionButtonsDisabled(true);
  const errEl = byId('approve-action-error');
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
      throw new Error(body.error || '审批提交失败');
    }
    stopTimers();
    currentTask = { ...currentTask, ...body };
    const decidedStatus = normalizeTaskStatus(currentTask);
    setStatusPill(decidedStatus);
    const countdownEl = byId('approve-countdown');
    if (countdownEl) {
      countdownEl.textContent = '';
      countdownEl.classList.remove('expiring');
    }
    const rememberWrap = byId('approve-remember-wrap');
    if (rememberWrap) rememberWrap.hidden = true;
    const noticeEl = byId('approve-result-notice');
    if (noticeEl) {
      noticeEl.textContent = decision === 'approve'
        ? '已批准执行，设备正在处理，可关闭此页面返回对话。'
        : '已拒绝执行，该操作未在设备上运行，可关闭此页面返回对话。';
      noticeEl.className = decision === 'approve' ? 'notice ok' : 'notice warning';
      noticeEl.hidden = false;
    }
    const footerNote = byId('approve-footer-note');
    if (footerNote) footerNote.hidden = false;
    if (decision === 'approve' && currentTask.status !== 'succeeded' && currentTask.status !== 'failed') {
      void pollPostApproval(currentTask.id);
    }
  } catch (err) {
    errEl.textContent = err instanceof Error ? err.message : '审批提交失败';
    if (currentTask?.status === 'awaiting_approval') {
      setActionButtonsDisabled(false);
    }
  }
}

async function boot() {
  initThemeToggle();
  const match = /^\/approve\/([0-9a-f-]{36})$/i.exec(window.location.pathname);
  if (!match) {
    byId('approve-fatal-error').textContent = '审批链接格式无效，请检查地址后重试。';
    showSection('approve-error-card');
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
      throw new Error(sessionBody.error || '无法验证当前登录会话。');
    }
    csrfToken = sessionBody.csrf || '';

    const { res: taskRes, body: taskBody } = await fetchJson(`tasks/${taskId}`);
    if (!taskRes.ok) {
      throw new Error(taskRes.status === 404 ? '该审批请求不存在或已超过保留期。' : (taskBody.error || '加载审批详情失败。'));
    }

    renderTask(taskBody);
    showSection('approve-card');
  } catch (err) {
    byId('approve-fatal-error').textContent = err instanceof Error ? err.message : '加载审批详情失败。';
    showSection('approve-error-card');
  }
}

byId('approve-deny-btn')?.addEventListener('click', () => submitDecision('deny'));
byId('approve-confirm-btn')?.addEventListener('click', () => submitDecision('approve'));
window.addEventListener('beforeunload', stopTimers);

void boot();
