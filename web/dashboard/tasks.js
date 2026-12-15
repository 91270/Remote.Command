import { isZh, t } from '../i18n.js';
import { getCapabilityName, getTaskStatusLabel, terminalStates, state } from './state.js';
import { byId, node, button, emptyState, renderAuditRows, statePill, api, formatTime, formatAuditEvent, formatAuditDetails, notice } from './core.js';

export function renderTaskStatusCell(task) {
  const frag = document.createDocumentFragment();
  if (task.outcome?.certainty === 'uncertain') {
    frag.appendChild(node('span', 'pill uncertain', t('activity.uncertainPill')));
    return frag;
  }
  frag.appendChild(statePill(task.status));
  if (task.outcome?.recovered) {
    frag.appendChild(node('span', 'pill recovered', t('activity.recoveredPill')));
  }
  return frag;
}

function summarizeTaskEntry(task) {
  return {
    id: task.id,
    status: task.status,
    updatedAt: task.updatedAt,
    payloadPurged: Boolean(task.payloadPurged),
    outcomeCertainty: task.outcome?.certainty || null,
    outcomeRecovered: Boolean(task.outcome?.recovered)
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
  const allDevicesLabel = t('activity.allDevices');
  const currentOptions = Array.from(devSelect.options).map(o => `${o.value}\u0000${o.textContent}`);
  const desiredOptions = [`\u0000${allDevicesLabel}`, ...state.devices.map(d => `${d.id}\u0000${d.name}`)];
  const same = currentOptions.length === desiredOptions.length
    && currentOptions.every((val, idx) => val === desiredOptions[idx]);
  if (!same) {
    devSelect.replaceChildren(node('option', '', allDevicesLabel));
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
  const statusFilter = byId('task-status').value;
  const params = new URLSearchParams();
  if (selectedDevice) params.set('device', selectedDevice);
  if (statusFilter) params.set('status', statusFilter);
  const qs = params.toString() ? '?' + params.toString() : '';
  const { tasks } = await api('tasks' + qs);
  if (selectedDevice !== byId('task-device').value || statusFilter !== byId('task-status').value) return;
  const filtered = tasks.filter(task => {
    if (!statusFilter) return true;
    if (statusFilter === 'active') return !terminalStates.has(task.status);
    return task.status === statusFilter;
  });

  const tbody = byId('tasks');
  const focusKey = document.activeElement?.dataset.taskAction;
  tbody.replaceChildren();
  if (!filtered.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.append(selectedDevice || statusFilter
      ? emptyState(t('activity.tasksEmptyFilter'), () => {
          byId('task-device').value = '';
          byId('task-status').value = '';
          return refreshTasks();
        })
      : emptyState(t('activity.tasksEmpty')));
    tr.appendChild(td);
    tbody.appendChild(tr);
  } else {
    // Pending requests are time-sensitive. Keep server order within each group.
    const pending = item => item.status === 'awaiting_approval' && item.approvalSource === 'remote';
    filtered.sort((a, b) => Number(pending(b)) - Number(pending(a)));
    for (const item of filtered) {
      const tr = document.createElement('tr');
      if (pending(item)) tr.classList.add('is-pending-approval');
      const devName = state.devices.find(d => d.id === item.device)?.name || item.device.slice(0, 8);
      const actionTd = node('td', 'task-action');
      if (pending(item)) {
        actionTd.appendChild(button(t('activity.approveBtn'), 'primary btn-sm', () => openRemoteApproval(item.id)));
      }
      actionTd.appendChild(button(t('activity.viewBtn'), 'text-button', () => openTask(item.id)));
      for (const action of actionTd.children) {
        action.dataset.taskAction = item.id + ':' + action.textContent;
        action.setAttribute('aria-label', action.textContent + ' · ' + devName + ' · ' + (item.toolName || item.operation));
      }
      tr.append(
        node('td', 'task-tool', item.toolName || item.operation),
        node('td', 'task-device', devName),
        (() => { const td = node('td', 'task-status'); td.appendChild(renderTaskStatusCell(item)); return td; })(),
        node('td', 'tabular task-time', formatTime(item.createdAt)),
        actionTd
      );
      tbody.appendChild(tr);
    }
  }

  if (focusKey) [...tbody.querySelectorAll('button')].find(btn => btn.dataset.taskAction === focusKey)?.focus({ preventScroll: true });
  await syncOpenTaskDetail(tasks);
}

export function renderAudit() {
  const query = byId('audit-search').value.trim().toLowerCase();
  const tbody = byId('audit');
  const rows = state.auditRecords.filter(r => {
    if (!query) return true;
    const eventLabel = formatAuditEvent(r.event).toLowerCase();
    const detailsText = formatAuditDetails(r.details).toLowerCase();
    return r.event.toLowerCase().includes(query)
      || eventLabel.includes(query)
      || detailsText.includes(query)
      || JSON.stringify(r.details).toLowerCase().includes(query);
  });
  renderAuditRows(tbody, rows, { query, reset: () => {
    byId('audit-search').value = '';
    renderAudit();
  } });
}

export function closeTaskDetail() {
  state.currentTask = '';
  state.openTaskSummary = null;
  state.taskDetailRequestSeq += 1;
  const syncEl = byId('task-detail-sync');
  if (syncEl) syncEl.textContent = '';
}

export async function openTask(id) {
  byId('task-reference').open = false;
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
  const task = await api('tasks/' + expectedId);
  if (seq !== undefined && seq !== state.taskDetailRequestSeq) return null;
  if (state.currentTask && state.currentTask !== expectedId) return null;

  state.openTaskSummary = summarizeTaskEntry(task);

  const statusEl = byId('task-detail-status');
  statusEl.replaceChildren(renderTaskStatusCell(task));
  byId('task-meta').textContent = t('task.metaUpdated', { tool: task.toolName || task.operation, time: formatTime(task.updatedAt) });
  byId('task-id').textContent = task.id;
  const approvalEl = byId('task-approval');
  const openApprovalBtn = byId('open-task-approval');
  if (task.status === 'awaiting_approval') {
    approvalEl.hidden = false;
    const isRemote = task.approvalSource === 'remote';
    approvalEl.textContent = isRemote
      ? t('task.awaitingRemote')
      : t('task.awaitingLocal');
    if (openApprovalBtn) openApprovalBtn.hidden = !isRemote;
  } else {
    approvalEl.hidden = true;
    if (openApprovalBtn) openApprovalBtn.hidden = true;
  }

  const outcomeNotice = byId('task-outcome-notice');
  if (outcomeNotice) {
    if (task.outcome?.certainty === 'uncertain') {
      outcomeNotice.hidden = false;
      outcomeNotice.className = 'notice warning';
      outcomeNotice.setAttribute('role', 'alert');
      outcomeNotice.textContent = task.outcome.recoverable
        ? t('task.outcomeUncertainRecoverable')
        : t('task.outcomeUncertainFatal');
    } else if (task.outcome?.recovered) {
      outcomeNotice.hidden = false;
      outcomeNotice.className = 'notice info';
      outcomeNotice.removeAttribute('role');
      outcomeNotice.textContent = t('task.outcomeRecovered');
    } else {
      outcomeNotice.hidden = true;
      outcomeNotice.className = 'notice';
      outcomeNotice.removeAttribute('role');
      outcomeNotice.textContent = '';
    }
  }

  const purgedNotice = byId('task-purged-notice');
  if (purgedNotice) {
    purgedNotice.hidden = !task.payloadPurged;
    if (task.payloadPurged) {
      purgedNotice.textContent = task.payloadPurgedAt
        ? t('task.purgedAt', { time: formatTime(task.payloadPurgedAt) })
        : t('task.purgedGeneric');
    }
  }

  byId('task-result').hidden = task.payloadPurged || task.status === 'awaiting_approval';
  byId('task-output').textContent = task.payloadPurged
    ? t('task.purgedBody')
    : (task.output || (task.result ? JSON.stringify(task.result, null, 2) : t('task.emptyOutput')));
  byId('cancel-task').hidden = terminalStates.has(task.status);

  const syncEl = byId('task-detail-sync');
  if (syncEl) {
    syncEl.hidden = terminalStates.has(task.status) || task.status === 'awaiting_approval';
    syncEl.textContent = syncEl.hidden ? '' : t('task.syncNote');
  }
  return task;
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

export function closeRemoteApproval() {
  state.pendingApprovalTask = null;
  const errEl = byId('remote-approval-error');
  if (errEl) errEl.textContent = '';
}

export async function openRemoteApproval(taskId) {
  const task = await api('tasks/' + taskId);
  const dialog = byId('remote-approval-dialog');
  if (!dialog) return;

  dialog.querySelector('details').open = false;
  byId('remote-approval-error').textContent = '';
  const deviceObj = state.devices.find(d => d.id === task.device);
  byId('remote-approval-device').textContent = task.deviceName || deviceObj?.name || task.device;

  const wsEl = byId('remote-approval-workspace');
  if (wsEl) {
    const ws = task.deviceWorkspace || deviceObj?.policy?.workspace || '';
    wsEl.hidden = !ws;
    wsEl.textContent = ws ? t('approval.workspace', { path: ws }) : '';
  }

  const outsideEl = byId('remote-approval-outside');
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

  const expiresEl = byId('remote-approval-expires');
  if (expiresEl) {
    expiresEl.textContent = task.approvalExpiresAt ? t('approval.expiresAt', { time: formatTime(task.approvalExpiresAt) }) : '';
  }

  byId('remote-approval-tool').textContent = task.toolName || task.operation;
  const capEl = byId('remote-approval-cap');
  if (capEl) {
    capEl.textContent = getCapabilityName(task.approvalCapability) || task.approvalCapability || task.operation;
    capEl.className = 'pill ' + (task.approvalCapability === 'read' ? 'online' : 'awaiting_approval');
  }
  byId('remote-approval-args').textContent = JSON.stringify(task.approvalArgs || {}, null, 2);
  byId('remote-approval-digest').textContent = task.approvalDigest || t('common.none');

  const rememberWrap = byId('remote-approval-remember-wrap');
  const rememberCheck = byId('remote-approval-remember');
  const rememberLabel = byId('remote-approval-remember-label');
  const candidate = task.approvalRememberCandidate;
  const canAct = task.status === 'awaiting_approval' && task.approvalSource === 'remote';
  if (rememberWrap && rememberCheck && rememberLabel) {
    if (canAct && !task.approvalOutsideWorkspace && candidate && candidate.label) {
      rememberWrap.hidden = false;
      rememberCheck.checked = false;
      rememberLabel.textContent = t('approval.rememberLabel', { label: candidate.label });
    } else {
      rememberWrap.hidden = true;
      rememberCheck.checked = false;
      rememberLabel.textContent = '';
    }
  }

  const approveBtn = byId('remote-approval-approve');
  const denyBtn = byId('remote-approval-deny');
  if (approveBtn) approveBtn.disabled = !canAct;
  if (denyBtn) denyBtn.disabled = !canAct;
  if (!canAct) {
    byId('remote-approval-error').textContent = t('approval.noActionNeeded', {
      status: getTaskStatusLabel(task.status) || t('approval.statusPendingVerify')
    });
  }

  state.pendingApprovalTask = { id: task.id, digest: task.approvalDigest || undefined };
  if (!dialog.open) dialog.showModal();
}

export async function submitRemoteApprovalDecision(decision, onAfter) {
  const target = state.pendingApprovalTask;
  if (!target?.id || target.submitting) return;
  target.submitting = true;
  const approveBtn = byId('remote-approval-approve');
  const denyBtn = byId('remote-approval-deny');
  const errEl = byId('remote-approval-error');
  if (approveBtn) approveBtn.disabled = true;
  if (denyBtn) denyBtn.disabled = true;
  if (errEl) errEl.textContent = '';

  const remember = decision === 'approve' && Boolean(byId('remote-approval-remember')?.checked);
  try {
    await api(`tasks/${target.id}/${decision}`, {
      ...(target.digest ? { digest: target.digest } : {}),
      ...(decision === 'approve' ? { remember } : {})
    });
    byId('remote-approval-dialog')?.close();
    notice(t(decision === 'approve' ? 'approval.approvedNotice' : 'approval.deniedNotice'));
    if (typeof onAfter === 'function') await onAfter();
  } catch (err) {
    if (state.pendingApprovalTask !== target) return;
    try {
      const task = await api('tasks/' + target.id);
      if (state.pendingApprovalTask !== target) return;
      if (task.status === 'awaiting_approval' && task.approvalDigest === target.digest) {
        target.submitting = false;
        errEl.textContent = err.message;
        approveBtn.disabled = false;
        denyBtn.disabled = false;
      } else {
        errEl.textContent = t('approval.updatedStatus', {
          status: getTaskStatusLabel(task.status) || t('approval.viewRecords')
        });
      }
    } catch {
      errEl.textContent = t('approval.unknownConfirm');
    }
  }
}
