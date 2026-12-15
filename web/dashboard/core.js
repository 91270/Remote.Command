import { currentIntlLocale, isZh, t } from '../i18n.js';
import { THEME_KEY, getAuditDetailKeyLabel, getAuditEventLabel, getAuditValueLabel, getTaskStatusLabel, state } from './state.js';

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

export function emptyState(message, reset, label = t('common.resetFilter')) {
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
    td.append(query ? emptyState(t('activity.auditEmptyFilter'), reset, t('common.clearSearch')) : emptyState(t('activity.auditEmpty')));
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
  closeBtn.setAttribute('aria-label', t('core.closeToastAria'));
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
  catch { throw new Error(t('core.errNetwork')); }
  const result = await response.json().catch(() => null);
  if (!result) throw new Error(t('core.errBadResponse'));
  if (!response.ok) {
    if (response.status === 401) unauthorizedHandler();
    if (response.status === 401) throw new Error(t('core.errSessionExpired'));
    if (typeof result.code === 'string') {
      const codeKey = `api.err.${result.code}`;
      const mapped = t(codeKey, { seconds: result.retryAfterSec ?? '' });
      if (mapped !== codeKey) throw new Error(mapped);
    }
    if (path === 'device-preview' && response.status === 404) throw new Error(t('core.errCodeNotFound'));
    if (path === 'device-verify' && response.status === 400) throw new Error(t('core.errVerifyFailed'));
    if (path.startsWith('tasks/') && response.status === 404) throw new Error(t('core.errTaskNotFound'));
    if (response.status === 429) throw new Error(t('core.errRateLimited'));
    const fallback = response.status === 403 ? t('core.errForbidden') : t('core.errGeneric');
    throw new Error(result.error && (path.startsWith('admin/') || /[\u4e00-\u9fa5]/.test(result.error)) && isZh() ? result.error : (path.startsWith('admin/') && result.error && !isZh() ? result.error : fallback));
  }
  return result;
}

export async function act(action) {
  try { await action(); }
  catch (error) { notice(error.message, true); }
}

export function formatTime(value) {
  return value ? new Date(value).toLocaleString(currentIntlLocale(), { hour12: false }) : t('core.notConnected');
}

export function relativeTime(value) {
  if (!value) return t('core.neverConnected');
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (diffSec < 60) return t('core.justOnline');
  if (diffSec < 3600) return t('core.minsAgo', { n: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t('core.hoursAgo', { n: Math.floor(diffSec / 3600) });
  return t('core.daysAgo', { n: Math.floor(diffSec / 86400) });
}

export function relativeActivityTime(value) {
  if (!value) return t('core.noRecord');
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (diffSec < 60) return t('core.justNow');
  if (diffSec < 3600) return t('core.minsAgo', { n: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t('core.hoursAgo', { n: Math.floor(diffSec / 3600) });
  return t('core.daysAgo', { n: Math.floor(diffSec / 86400) });
}

export function clientInitials(label) {
  return String(label || '').replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '').slice(0, 2).toUpperCase() || 'MC';
}

export function nextMonthResetLabel() {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const daysLeft = Math.max(1, Math.ceil((next.getTime() - now.getTime()) / 86400000));
  const label = isZh()
    ? t('core.monthDay', { m: next.getUTCMonth() + 1, d: 1 })
    : new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(next);
  return { label, daysLeft };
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
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return t('common.none');
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return t('core.sec', { n: s });
  const mins = Math.floor(s / 60);
  if (mins < 60) return t('core.min', { n: mins });
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins ? t('core.hourMin', { h: hours, m: remMins }) : t('core.hour', { n: hours });
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? t('core.dayHour', { d: days, h: remHours }) : t('core.day', { n: days });
}

export function formatPercent(val) {
  if (val === null || val === undefined || !Number.isFinite(val)) return t('common.none');
  return `${val}%`;
}

export function formatAuditEvent(event) {
  return getAuditEventLabel(event) || t('common.none');
}

const auditEnumFields = new Set(['role', 'status', 'registrationMode', 'scope', 'tier', 'plan',
  'remoteApprovalMode', 'remoteMode', 'approvalMode']);

export function formatAuditDetails(details) {
  if (details === null || details === undefined) return t('common.none');
  if (typeof details !== 'object') return String(details);
  if (Array.isArray(details)) return JSON.stringify(details);
  const entries = Object.entries(details).filter(([, val]) => val !== undefined && val !== null && val !== '');
  if (!entries.length) return t('activity.auditNoDetails');
  const sep = t('audit.kvSep');
  return entries
    .map(([key, val]) => {
      const label = getAuditDetailKeyLabel(key);
      let formatted;
      if (typeof val === 'boolean') formatted = t(val ? 'common.yes' : 'common.no');
      else if (key === 'role' && val === 'user') formatted = t('settings.roleUser');
      else if (typeof val === 'string') formatted = auditEnumFields.has(key)
        ? getAuditValueLabel(val) : val;
      else formatted = JSON.stringify(val);
      return `${label}${sep}${formatted}`;
    })
    .join(' · ');
}

export function statePill(stateName) {
  return node('span', 'pill ' + stateName, getTaskStatusLabel(stateName) || stateName);
}

export function detectOS() {
  const ua = (navigator.userAgent || '').toLowerCase();
  if (ua.includes('win')) return 'windows';
  if (ua.includes('mac')) return 'macos';
  return 'linux';
}

export function flashCopied(btn) {
  if (!btn) return;
  if (btn._copiedTimer) clearTimeout(btn._copiedTimer);
  btn.classList.add('is-copied');
  btn._copiedTimer = setTimeout(() => {
    btn.classList.remove('is-copied');
    btn._copiedTimer = null;
  }, 1800);
}

export function copyIconButton(label, onCopy) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'icon-button copy-icon-btn';
  btn.setAttribute('aria-label', label);
  btn.setAttribute('title', label);

  const ns = 'http://www.w3.org/2000/svg';
  const copySvg = document.createElementNS(ns, 'svg');
  copySvg.setAttribute('class', 'icon-copy');
  copySvg.setAttribute('viewBox', '0 0 16 16');
  copySvg.setAttribute('width', '15');
  copySvg.setAttribute('height', '15');
  copySvg.setAttribute('fill', 'none');
  copySvg.setAttribute('aria-hidden', 'true');
  const rect = document.createElementNS(ns, 'rect');
  rect.setAttribute('x', '5.5');
  rect.setAttribute('y', '5.5');
  rect.setAttribute('width', '8');
  rect.setAttribute('height', '8');
  rect.setAttribute('rx', '1.5');
  rect.setAttribute('stroke', 'currentColor');
  rect.setAttribute('stroke-width', '1.4');
  const clipPath = document.createElementNS(ns, 'path');
  clipPath.setAttribute('d', 'M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2');
  clipPath.setAttribute('stroke', 'currentColor');
  clipPath.setAttribute('stroke-width', '1.4');
  clipPath.setAttribute('stroke-linecap', 'round');
  copySvg.append(rect, clipPath);

  const checkSvg = document.createElementNS(ns, 'svg');
  checkSvg.setAttribute('class', 'icon-check');
  checkSvg.setAttribute('viewBox', '0 0 16 16');
  checkSvg.setAttribute('width', '15');
  checkSvg.setAttribute('height', '15');
  checkSvg.setAttribute('fill', 'none');
  checkSvg.setAttribute('aria-hidden', 'true');
  const checkPath = document.createElementNS(ns, 'path');
  checkPath.setAttribute('d', 'M3.5 8.5 6.5 11.5 12.5 4.5');
  checkPath.setAttribute('stroke', 'currentColor');
  checkPath.setAttribute('stroke-width', '1.6');
  checkPath.setAttribute('stroke-linecap', 'round');
  checkPath.setAttribute('stroke-linejoin', 'round');
  checkSvg.appendChild(checkPath);

  btn.append(copySvg, checkSvg);
  btn.addEventListener('click', () => act(async () => {
    await onCopy();
    flashCopied(btn);
  }));
  return btn;
}

export async function copyText(text, label = t('common.copied')) {
  if (!text) return;
  try { await navigator.clipboard.writeText(text); }
  catch { throw new Error(t('common.copyError')); }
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
  byId('confirm-submit').textContent = renameMode ? t('core.saveName') : title;
  dialog.showModal();
  if (renameMode) input.select();
  const result = await new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true }));
  if (result !== 'confirm') return false;
  return renameMode ? input.value.trim() : true;
}
