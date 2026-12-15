import { THEME_KEY, labels, auditEventLabels, auditDetailKeyLabels, auditValueLabels, state } from './state.js';

export const byId = id => document.getElementById(id);

let unauthorizedHandler = () => {};

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = typeof fn === 'function' ? fn : () => {};
}

// --- Theme Management (Light / Dark / System) ---
export function applyTheme(mode) {
  if (mode === 'light' || mode === 'dark') {
    document.documentElement.setAttribute('data-theme', mode);
  } else {
    document.documentElement.removeAttribute('data-theme');
  }
  document.querySelectorAll('.theme-opt').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.themeChoice === mode);
    btn.setAttribute('aria-pressed', String(btn.dataset.themeChoice === mode));
  });
}

export function getTheme() {
  let saved;
  try { saved = localStorage.getItem(THEME_KEY); } catch { return 'system'; }
  return saved === 'light' || saved === 'dark' ? saved : 'system';
}

applyTheme(getTheme());

// --- DOM Helpers ---
export function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export function button(label, className, action) {
  const el = node('button', className, label);
  el.type = 'button';
  el.addEventListener('click', async () => {
    if (el.getAttribute('aria-busy') === 'true') return;
    el.setAttribute('aria-busy', 'true');
    try { await act(action); }
    finally { el.removeAttribute('aria-busy'); }
  });
  return el;
}

export function emptyState(message, reset, label = '重置筛选') {
  const empty = node('div', 'empty-state', message);
  empty.setAttribute('role', 'status');
  if (reset) empty.append(button(label, 'text-button', reset));
  return empty;
}

export function renderAuditRows(tbody, rows, { query, reset, includeActor = false }) {
  tbody.replaceChildren();
  if (!rows.length) {
    const td = node('td');
    td.colSpan = 3;
    td.append(query ? emptyState('没有匹配的日志。', reset, '清空搜索') : emptyState('暂无安全日志。'));
    const tr = node('tr');
    tr.append(td);
    tbody.append(tr);
    return;
  }
  for (const record of rows) {
    const tr = node('tr');
    const details = includeActor && record.userEmail ? { actor: record.userEmail, ...record.details } : record.details;
    const cell = node('td', 'audit-details-cell');
    cell.append(node('span', 'audit-details', formatAuditDetails(details)));
    tr.append(node('td', 'tabular audit-time', formatTime(record.at)),
      node('td', 'audit-event', formatAuditEvent(record.event)), cell);
    tbody.append(tr);
  }
}

export function clearNoticeTimer() {
  if (state.noticeTimer) {
    clearTimeout(state.noticeTimer);
    state.noticeTimer = null;
  }
}

export function notice(message, failed = false, options = {}) {
  const { persist = false, autoHideMs = 5000 } = options;
  clearNoticeTimer();
  const el = byId('notice');
  // Native modal dialogs sit above the document, including fixed notifications.
  const dialog = document.querySelector('dialog:modal');
  const host = dialog || byId('console-main');
  if (el.parentNode !== host) host.append(el);
  el.setAttribute('role', failed ? 'alert' : 'status');
  const textSpan = node('span', 'toast-text', message);
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('aria-label', '关闭提示');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  svg.appendChild(path);
  closeBtn.appendChild(svg);
  closeBtn.addEventListener('click', () => {
    clearNoticeTimer();
    el.hidden = true;
  });

  el.replaceChildren(textSpan, closeBtn);
  el.className = 'notice toast-floating' + (failed ? ' error' : '');
  el.hidden = false;
  if (!failed && !persist && autoHideMs > 0) {
    state.noticeTimer = setTimeout(() => {
      el.hidden = true;
      state.noticeTimer = null;
    }, autoHideMs);
  }
}

export async function api(path, data) {
  const options = { credentials: 'same-origin', headers: {} };
  if (data !== undefined) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.headers['X-CSRF-Token'] = state.csrf;
    options.body = JSON.stringify(data);
  }
  let response;
  try { response = await fetch('/manage/api/' + path, options); }
  catch { throw new Error('无法连接服务。请检查网络，刷新后核对操作结果。'); }
  const result = await response.json().catch(() => null);
  if (!result) throw new Error('服务暂时无法返回数据，请稍后刷新。');
  if (!response.ok) {
    if (response.status === 401) unauthorizedHandler();
    if (response.status === 401) throw new Error('登录已过期，请重新登录。');
    if (path === 'device-preview' && response.status === 404) throw new Error('找不到有效的配对码，请核对终端中的最新配对码。');
    if (path === 'device-verify' && response.status === 400) throw new Error('配对失败，请核对设备并重新获取配对码。');
    if (path.startsWith('tasks/') && response.status === 404) throw new Error('这条调用记录不存在或已过期，请刷新列表。');
    if (response.status === 429) throw new Error('操作过于频繁，请稍后重试。');
    const fallback = response.status === 403 ? '没有操作权限，请核对当前账号。' : '请求失败，请稍后刷新并核对结果。';
    throw new Error(result.error && (path.startsWith('admin/') || /[一-龥]/.test(result.error)) ? result.error : fallback);
  }
  return result;
}

export async function act(action) {
  try { await action(); }
  catch (error) { notice(error.message, true); }
}

export function formatTime(value) {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '尚未连接';
}

export function relativeTime(value) {
  if (!value) return '从未连接';
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (diffSec < 60) return '刚刚在线';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

export function relativeActivityTime(value) {
  if (!value) return '暂无记录';
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

export function clientInitials(label) {
  return String(label || '').replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '').slice(0, 2).toUpperCase() || 'MC';
}

export function nextMonthResetLabel() {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const daysLeft = Math.max(1, Math.ceil((next.getTime() - now.getTime()) / 86400000));
  return { label: `${next.getUTCMonth() + 1}月1日`, daysLeft };
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  const mins = Math.floor(ms / 60000);
  const secs = Math.round((ms % 60000) / 1000);
  return `${mins}m ${secs}s`;
}

export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatUptime(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—';
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return `${s} 秒`;
  const mins = Math.floor(s / 60);
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins ? `${hours} 小时 ${remMins} 分钟` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

export function formatPercent(val) {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return `${val}%`;
}

export function formatAuditEvent(event) {
  return auditEventLabels[event] || event || '—';
}

const auditEnumFields = new Set(['role', 'status', 'registrationMode', 'scope', 'tier', 'plan',
  'remoteApprovalMode', 'remoteMode', 'approvalMode']);

export function formatAuditDetails(details) {
  if (details === null || details === undefined) return '—';
  if (typeof details !== 'object') return String(details);
  if (Array.isArray(details)) return JSON.stringify(details);
  const entries = Object.entries(details).filter(([, val]) => val !== undefined && val !== null && val !== '');
  if (!entries.length) return '无附加信息';
  return entries
    .map(([key, val]) => {
      const label = auditDetailKeyLabels[key] || key;
      let formatted;
      if (typeof val === 'boolean') formatted = val ? '是' : '否';
      else if (key === 'role' && val === 'user') formatted = '普通用户';
      else if (typeof val === 'string') formatted = auditEnumFields.has(key) && Object.hasOwn(auditValueLabels, val)
        ? auditValueLabels[val] : val;
      else formatted = JSON.stringify(val);
      return `${label}：${formatted}`;
    })
    .join(' · ');
}

export function statePill(stateName) {
  return node('span', 'pill ' + stateName, labels[stateName] || stateName);
}

export function detectOS() {
  const ua = (navigator.userAgent || '').toLowerCase();
  if (ua.includes('win')) return 'windows';
  if (ua.includes('mac')) return 'macos';
  return 'linux';
}

export async function copyText(text, label = '已复制到剪贴板。') {
  if (!text) return;
  try { await navigator.clipboard.writeText(text); }
  catch { throw new Error('无法复制，请允许浏览器访问剪贴板，或手动选择内容复制。'); }
  notice(label);
}

export async function copyElement(id, label) {
  const el = byId(id);
  if (!el) return;
  await copyText(el.textContent, label);
}

// --- Confirm / Rename Dialog ---
export async function confirmAction(title, description, initialName) {
  const dialog = byId('confirm-dialog');
  byId('confirm-title').textContent = title;
  byId('confirm-description').textContent = description;
  const renameMode = initialName !== undefined;
  byId('rename-label').hidden = !renameMode;
  const input = byId('rename-value');
  input.hidden = !renameMode;
  input.value = initialName || '';
  dialog.returnValue = 'cancel';
  byId('confirm-submit').textContent = renameMode ? '保存名称' : title;
  dialog.showModal();
  if (renameMode) input.select();
  const result = await new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true }));
  if (result !== 'confirm') return false;
  return renameMode ? input.value.trim() : true;
}
