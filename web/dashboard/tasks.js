import { capabilityNames, terminalStates, state } from './state.js';
import { byId, node, button, statePill, api, formatTime, formatAuditEvent, formatAuditDetails, notice } from './core.js';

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
  const statusFilter = byId('task-status').value;
  const params = new URLSearchParams();
  if (selectedDevice) params.set('device', selectedDevice);
  if (statusFilter) params.set('status', statusFilter);
  const qs = params.toString() ? '?' + params.toString() : '';
  const { tasks } = await api('tasks' + qs);
  const filtered = tasks.filter(t => {
    if (!statusFilter) return true;
    if (statusFilter === 'active') return !terminalStates.has(t.status);
    return t.status === statusFilter;
  });

  const tbody = byId('tasks');
  tbody.replaceChildren();
  if (!filtered.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.className = 'subtle';
    if (selectedDevice || statusFilter) {
      td.append(
        node('span', '', '没有符合筛选条件的调用记录。 '),
        button('重置筛选', 'text-button', async () => {
          byId('task-device').value = '';
          byId('task-status').value = '';
          await refreshTasks();
        })
      );
    } else {
      td.textContent = '暂无调用记录。';
    }
    tr.appendChild(td);
    tbody.appendChild(tr);
  } else {
    for (const t of filtered) {
      const tr = document.createElement('tr');
      const devName = state.devices.find(d => d.id === t.device)?.name || t.device.slice(0, 8);
      const actionTd = node('td', 'task-action');
      if (t.status === 'awaiting_approval' && t.approvalSource === 'remote') {
        actionTd.appendChild(button('去审批', 'primary btn-sm', () => openRemoteApproval(t.id)));
      }
      actionTd.appendChild(button('查看', 'text-button', () => openTask(t.id)));
      tr.append(
        node('td', 'task-tool', t.toolName || t.operation),
        node('td', 'task-device', devName),
        (() => { const td = node('td', 'task-status'); td.appendChild(renderTaskStatusCell(t)); return td; })(),
        node('td', 'tabular task-time', formatTime(t.createdAt)),
        actionTd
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
  const rows = state.auditRecords.filter(r => {
    if (!query) return true;
    const eventLabel = formatAuditEvent(r.event).toLowerCase();
    const detailsText = formatAuditDetails(r.details).toLowerCase();
    return r.event.toLowerCase().includes(query)
      || eventLabel.includes(query)
      || detailsText.includes(query)
      || JSON.stringify(r.details).toLowerCase().includes(query);
  });
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 3;
    td.className = 'subtle';
    if (query && state.auditRecords.length) {
      td.append(
        node('span', '', '没有匹配的审计记录。 '),
        button('清空搜索', 'text-button', () => {
          byId('audit-search').value = '';
          renderAudit();
        })
      );
    } else {
      td.textContent = '暂无安全日志。';
    }
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  for (const r of rows) {
    const tr = document.createElement('tr');
    const eventTd = node('td', 'audit-event');
    const eventBadge = node('span', 'audit-event-badge', formatAuditEvent(r.event));
    eventBadge.title = r.event;
    eventTd.appendChild(eventBadge);
    const detailsTd = node('td', 'audit-details-cell');
    detailsTd.appendChild(node('span', 'audit-details', formatAuditDetails(r.details)));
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
  const approvalEl = byId('task-approval');
  const openApprovalBtn = byId('open-task-approval');
  if (t.status === 'awaiting_approval') {
    approvalEl.hidden = false;
    const isRemote = t.approvalSource === 'remote';
    approvalEl.textContent = isRemote
      ? '该操作正在等待你在控制台批准，请点击「前往审批」核对参数后确认执行。'
      : '该操作正在等待审批确认。';
    if (openApprovalBtn) openApprovalBtn.hidden = !isRemote;
  } else {
    approvalEl.hidden = true;
    if (openApprovalBtn) openApprovalBtn.hidden = true;
  }

  const outcomeNotice = byId('task-outcome-notice');
  if (outcomeNotice) {
    if (t.outcome?.certainty === 'uncertain') {
      outcomeNotice.hidden = false;
      outcomeNotice.className = 'notice warning';
      outcomeNotice.setAttribute('role', 'alert');
      outcomeNotice.textContent = t.outcome.recoverable
        ? '结果尚未确认：设备断线前未能回传结果，操作可能已执行且不会自动重试。若本机留有缓存，设备重连后将自动补传；否则请先确认本地状态。'
        : '结果无法确认：设备重启或中断前未能回传结果，操作可能已执行且系统不会自动重放。请先检查本地文件或状态再决定是否重新执行。';
    } else if (t.outcome?.recovered) {
      outcomeNotice.hidden = false;
      outcomeNotice.className = 'notice info';
      outcomeNotice.removeAttribute('role');
      outcomeNotice.textContent = '结果已恢复：设备重连后已补传并确认本次执行结果。';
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
        ? `该次调用的结果正文已按保留策略于 ${formatTime(t.payloadPurgedAt)} 自动清理（原始参数在任务结束时已清空），仅保留调用记录摘要。`
        : '该次调用的结果正文已按保留策略自动清理（原始参数在任务结束时已清空），仅保留调用记录摘要。';
    }
  }

  byId('task-output').textContent = t.payloadPurged
    ? '（结果正文已按保留策略清理，仅保留记录摘要）'
    : (t.output || (t.result ? JSON.stringify(t.result, null, 2) : '（暂无输出）'));
  byId('cancel-task').hidden = terminalStates.has(t.status);

  const syncEl = byId('task-detail-sync');
  if (syncEl) {
    const syncTime = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    syncEl.textContent = terminalStates.has(t.status)
      ? `详情已更新（${syncTime}）`
      : `任务运行中，状态会自动刷新（${syncTime}）`;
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

export function closeRemoteApproval() {
  state.pendingApprovalTask = null;
  const errEl = byId('remote-approval-error');
  if (errEl) errEl.textContent = '';
}

export async function openRemoteApproval(taskId) {
  const t = await api('tasks/' + taskId);
  const dialog = byId('remote-approval-dialog');
  if (!dialog) return;

  byId('remote-approval-error').textContent = '';
  const deviceObj = state.devices.find(d => d.id === t.device);
  byId('remote-approval-device').textContent = t.deviceName || deviceObj?.name || t.device;

  const wsEl = byId('remote-approval-workspace');
  if (wsEl) {
    const ws = t.deviceWorkspace || deviceObj?.policy?.workspace || '';
    wsEl.hidden = !ws;
    wsEl.textContent = ws ? '默认工作目录：' + ws : '';
  }

  const outsideEl = byId('remote-approval-outside');
  if (outsideEl) {
    if (t.approvalOutsideWorkspace) {
      const paths = Array.isArray(t.approvalPaths) ? t.approvalPaths.filter(Boolean) : [];
      outsideEl.hidden = false;
      outsideEl.textContent = paths.length
        ? `此操作涉及默认工作区以外的路径（${paths.join('、')}），系统不会记住工作区外放行规则，请核对后再批准。`
        : '此操作将访问默认工作区以外的路径，系统不会记住工作区外放行规则，请核对后再批准。';
    } else {
      outsideEl.hidden = true;
      outsideEl.textContent = '';
    }
  }

  const expiresEl = byId('remote-approval-expires');
  if (expiresEl) {
    expiresEl.textContent = t.approvalExpiresAt ? `审批有效期至 ${formatTime(t.approvalExpiresAt)}` : '';
  }

  byId('remote-approval-tool').textContent = t.toolName || t.operation;
  const capEl = byId('remote-approval-cap');
  if (capEl) {
    capEl.textContent = capabilityNames[t.approvalCapability] || t.approvalCapability || t.operation;
  }
  byId('remote-approval-args').textContent = JSON.stringify(t.approvalArgs || {}, null, 2);
  byId('remote-approval-digest').textContent = t.approvalDigest || '—';

  const rememberWrap = byId('remote-approval-remember-wrap');
  const rememberCheck = byId('remote-approval-remember');
  const rememberLabel = byId('remote-approval-remember-label');
  const candidate = t.approvalRememberCandidate;
  const canAct = t.status === 'awaiting_approval' && t.approvalSource === 'remote';
  if (rememberWrap && rememberCheck && rememberLabel) {
    if (canAct && !t.approvalOutsideWorkspace && candidate && candidate.label) {
      rememberWrap.hidden = false;
      rememberCheck.checked = false;
      rememberLabel.textContent = `在「帮我审批」模式下记住本设备的「${candidate.label}」`;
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
    byId('remote-approval-error').textContent = `该请求当前状态为「${t.status}」，已无需审批。`;
  }

  state.pendingApprovalTask = { id: t.id, digest: t.approvalDigest || undefined };
  if (!dialog.open) dialog.showModal();
}

export async function submitRemoteApprovalDecision(decision, onAfter) {
  const target = state.pendingApprovalTask;
  if (!target?.id) return;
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
    notice(decision === 'approve' ? '已批准操作，正在发送给设备执行。' : '已拒绝该操作。');
    if (typeof onAfter === 'function') await onAfter();
  } catch (err) {
    if (errEl) errEl.textContent = err.message;
    if (approveBtn) approveBtn.disabled = false;
    if (denyBtn) denyBtn.disabled = false;
  }
}
