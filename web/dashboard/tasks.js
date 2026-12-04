import { terminalStates, state } from './state.js';
import { byId, node, button, statePill, api, formatTime, formatAuditDetails } from './core.js';

export function renderTaskStatusCell(t) {
  const frag = document.createDocumentFragment();
  if (t.outcome?.certainty === 'uncertain') {
    frag.appendChild(node('span', 'pill uncertain', '结果未确认'));
    return frag;
  }
  frag.appendChild(statePill(t.status));
  if (t.outcome?.recovered) {
    frag.appendChild(node('span', 'pill recovered', '已恢复'));
  }
  return frag;
}

function summarizeTaskEntry(t) {
  return {
    id: t.id,
    status: t.status,
    updatedAt: t.updatedAt,
    payloadPurged: Boolean(t.payloadPurged),
    outcomeCertainty: t.outcome?.certainty || null,
    outcomeRecovered: Boolean(t.outcome?.recovered)
  };
}

function hasTaskSummaryChanged(prev, nextSummary) {
  if (!prev || !nextSummary) return true;
  return prev.status !== nextSummary.status
    || prev.updatedAt !== nextSummary.updatedAt
    || prev.payloadPurged !== Boolean(nextSummary.payloadPurged)
    || prev.outcomeCertainty !== (nextSummary.outcome?.certainty || null)
    || prev.outcomeRecovered !== Boolean(nextSummary.outcome?.recovered);
}

function syncTaskDeviceOptions() {
  const devSelect = byId('task-device');
  if (!devSelect) return '';
  if (document.activeElement === devSelect) return devSelect.value;

  const prev = devSelect.value;
  const currentOptions = Array.from(devSelect.options).map(o => `${o.value}\u0000${o.textContent}`);
  const desiredOptions = ['\u0000全部设备', ...state.devices.map(d => `${d.id}\u0000${d.name}`)];
  const same = currentOptions.length === desiredOptions.length
    && currentOptions.every((val, idx) => val === desiredOptions[idx]);
  if (!same) {
    devSelect.replaceChildren(node('option', '', '全部设备'));
    devSelect.firstChild.value = '';
    for (const d of state.devices) {
      const opt = node('option', '', d.name);
      opt.value = d.id;
      devSelect.appendChild(opt);
    }
    devSelect.value = state.devices.some(d => d.id === prev) ? prev : '';
  }
  return devSelect.value;
}

export async function refreshTasks() {
  const selectedDevice = syncTaskDeviceOptions();
  const qs = selectedDevice ? '?device=' + encodeURIComponent(selectedDevice) : '';
  const { tasks } = await api('tasks' + qs);
  const statusFilter = byId('task-status').value;
  const filtered = tasks.filter(t => {
    if (!statusFilter) return true;
    if (statusFilter === 'active') return !terminalStates.has(t.status);
    return t.status === statusFilter;
  });

  const tbody = byId('tasks');
  tbody.replaceChildren();
  if (!filtered.length) {
    const tr = document.createElement('tr');
    const td = node('td', 'subtle', '暂无匹配的任务记录。');
    td.colSpan = 5;
    tr.appendChild(td);
    tbody.appendChild(tr);
  } else {
    for (const t of filtered) {
      const tr = document.createElement('tr');
      const devName = state.devices.find(d => d.id === t.device)?.name || t.device.slice(0, 8);
      tr.append(
        node('td', 'task-tool', t.toolName || t.operation),
        node('td', 'task-device', devName),
        (() => { const td = node('td', 'task-status'); td.appendChild(renderTaskStatusCell(t)); return td; })(),
        node('td', 'tabular task-time', formatTime(t.createdAt)),
        (() => { const td = node('td', 'task-action'); td.appendChild(button('查看', 'text-button', () => openTask(t.id))); return td; })()
      );
      tbody.appendChild(tr);
    }
  }

  await syncOpenTaskDetail(tasks);
}

export function renderAudit() {
  const query = byId('audit-search').value.trim().toLowerCase();
  const tbody = byId('audit');
  tbody.replaceChildren();
  const rows = state.auditRecords.filter(r => !query || r.event.toLowerCase().includes(query) || JSON.stringify(r.details).toLowerCase().includes(query));
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = node('td', 'subtle', '暂无审计记录。');
    td.colSpan = 3;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  for (const r of rows) {
    const tr = document.createElement('tr');
    const eventTd = node('td', 'audit-event');
    eventTd.appendChild(node('code', '', r.event));
    const detailsTd = node('td', 'audit-details-cell');
    detailsTd.appendChild(node('code', 'audit-details', formatAuditDetails(r.details)));
    tr.append(
      node('td', 'tabular audit-time', formatTime(r.at)),
      eventTd,
      detailsTd
    );
    tbody.appendChild(tr);
  }
}

export function closeTaskDetail() {
  state.currentTask = '';
  state.openTaskSummary = null;
  state.taskDetailRequestSeq += 1;
  const syncEl = byId('task-detail-sync');
  if (syncEl) syncEl.textContent = '';
}

export async function openTask(id) {
  state.currentTask = id;
  state.openTaskSummary = null;
  const seq = ++state.taskDetailRequestSeq;
  const task = await updateTask(id, { seq });
  if (!task || seq !== state.taskDetailRequestSeq || state.currentTask !== id) return;
  const dialog = byId('task-dialog');
  if (!dialog.open) dialog.showModal();
}

export async function updateTask(id, { seq } = {}) {
  const expectedId = id;
  const t = await api('tasks/' + expectedId);
  if (seq !== undefined && seq !== state.taskDetailRequestSeq) return null;
  if (state.currentTask && state.currentTask !== expectedId) return null;

  state.openTaskSummary = summarizeTaskEntry(t);

  const statusEl = byId('task-detail-status');
  statusEl.replaceChildren(renderTaskStatusCell(t));
  byId('task-meta').textContent = `${t.toolName || t.operation} · 更新于 ${formatTime(t.updatedAt)}`;
  byId('task-id').textContent = t.id;
  byId('task-approval').hidden = t.status !== 'awaiting_approval';

  const outcomeNotice = byId('task-outcome-notice');
  if (outcomeNotice) {
    if (t.outcome?.certainty === 'uncertain') {
      outcomeNotice.hidden = false;
      outcomeNotice.className = 'notice warning';
      outcomeNotice.setAttribute('role', 'alert');
      outcomeNotice.textContent = t.outcome.recoverable
        ? '结果暂未确认：设备断线前尚未回传结果，操作可能已在设备执行且不会自动重试。若本机已保存待回传缓存，设备重连后将自动恢复；否则请先检查目标文件或任务状态，再决定是否重试。'
        : '结果无法确认：设备未能在重启或中断后找回结果，操作可能已在设备执行且系统不会自动重放有副作用的操作。请先检查目标文件、目录或任务状态，确认现场后再决定是否重新执行。';
    } else if (t.outcome?.recovered) {
      outcomeNotice.hidden = false;
      outcomeNotice.className = 'notice info';
      outcomeNotice.removeAttribute('role');
      outcomeNotice.textContent = '结果已恢复：该任务在设备断线或重启后已从本机待回传缓存成功回传并去重，当前显示为确认结果。';
    } else {
      outcomeNotice.hidden = true;
      outcomeNotice.className = 'notice';
      outcomeNotice.removeAttribute('role');
      outcomeNotice.textContent = '';
    }
  }

  const purgedNotice = byId('task-purged-notice');
  if (purgedNotice) {
    purgedNotice.hidden = !t.payloadPurged;
    if (t.payloadPurged) {
      purgedNotice.textContent = t.payloadPurgedAt
        ? `该任务的正文（参数与输出）已按隐私短时保留策略于 ${formatTime(t.payloadPurgedAt)} 自动清理，当前仅保留脱敏元数据。`
        : '该任务的正文（参数与输出）已按隐私短时保留策略自动清理，当前仅保留脱敏元数据。';
    }
  }

  byId('task-output').textContent = t.payloadPurged
    ? '（正文已按隐私保留策略清理，仅保留任务元数据）'
    : (t.output || (t.result ? JSON.stringify(t.result, null, 2) : '（暂无输出）'));
  byId('cancel-task').hidden = terminalStates.has(t.status);

  const syncEl = byId('task-detail-sync');
  if (syncEl) {
    const syncTime = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    syncEl.textContent = terminalStates.has(t.status)
      ? `详情已同步（${syncTime}）`
      : `任务进行中，自动实时同步中（最近同步 ${syncTime}）`;
  }
  return t;
}

export async function syncOpenTaskDetail(summaries = null) {
  const dialog = byId('task-dialog');
  if (!dialog?.open || !state.currentTask) return;
  const openId = state.currentTask;
  const prev = state.openTaskSummary;

  if (Array.isArray(summaries)) {
    const match = summaries.find(item => item.id === openId);
    if (match) {
      const nonTerminal = !terminalStates.has(match.status) || !prev || !terminalStates.has(prev.status);
      if (!nonTerminal && !hasTaskSummaryChanged(prev, match)) return;
    } else if (prev && terminalStates.has(prev.status)) {
      return;
    }
  } else if (prev && terminalStates.has(prev.status)) {
    return;
  }

  const seq = ++state.taskDetailRequestSeq;
  try {
    await updateTask(openId, { seq });
  } catch {
    // Keep existing detail view visible on transient poll errors; manual refresh still reports errors.
  }
}
