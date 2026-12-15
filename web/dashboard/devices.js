import {
  ONBOARDING_STORAGE_KEY,
  remoteApprovalModeOptions,
  remoteApprovalModeLabels,
  platformNames,
  labels,
  state
} from './state.js';
import { byId, node, button, emptyState, notice, api, act, formatTime, relativeTime, detectOS, copyText, confirmAction } from './core.js';

let refreshHandler = async () => {};
let taskHandlers = {
  openTask: async () => {},
  openRemoteApproval: async () => {}
};

let activeApprovalDropdown = null;
let approvalDropdownGlobalBound = false;

function createOsIcon(platform, online) {
  const ns = 'http://www.w3.org/2000/svg';
  const wrap = node('span', 'device-os-icon' + (online ? ' is-online' : ''));
  wrap.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 18 18');
  svg.setAttribute('fill', 'none');
  const addPath = (d) => {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    p.setAttribute('stroke', 'currentColor');
    p.setAttribute('stroke-width', '1.45');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(p);
  };
  if (platform === 'darwin') {
    addPath('M2.5 4.25A1.25 1.25 0 0 1 3.75 3h10.5a1.25 1.25 0 0 1 1.25 1.25v7.5A1.25 1.25 0 0 1 14.25 13H3.75A1.25 1.25 0 0 1 2.5 11.75v-7.5Z');
    addPath('M1.5 14.75h15');
  } else if (platform === 'win32') {
    addPath('M3 4.25 8.25 3.5v4.75H3V4.25ZM9.75 3.3 15 2.5v5.75H9.75V3.3ZM3 9.75h5.25v4.75L3 13.75v-4ZM9.75 9.75H15v5.75l-5.25-.8V9.75Z');
  } else {
    addPath('M2.5 3.5A1.25 1.25 0 0 1 3.75 2.25h10.5A1.25 1.25 0 0 1 15.5 3.5v11a1.25 1.25 0 0 1-1.25 1.25H3.75A1.25 1.25 0 0 1 2.5 14.5v-11Z');
    addPath('M5.5 6.75 8 9l-2.5 2.25M9.5 11.25h3');
  }
  wrap.appendChild(svg);
  return wrap;
}

function createSvgIcon(kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  if (kind === 'chevron') {
    svg.setAttribute('class', 'approval-chevron');
    path.setAttribute('d', 'M4.5 6.25 8 9.75l3.5-3.5');
  } else {
    svg.setAttribute('class', 'approval-check');
    path.setAttribute('d', 'M3.5 8.5 6.5 11.5 12.5 4.5');
  }
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

function closeActiveApprovalDropdown({ restoreFocus = false } = {}) {
  if (!activeApprovalDropdown) return;
  const { wrap, trigger, menu } = activeApprovalDropdown;
  wrap.classList.remove('is-open', 'drop-up');
  menu.hidden = true;
  trigger.setAttribute('aria-expanded', 'false');
  activeApprovalDropdown = null;
  if (restoreFocus && trigger.isConnected) {
    trigger.focus();
  }
  if (state.deferredDeviceRender && !byId('devices')?.querySelector('.approval-dropdown.is-open, .approval-dropdown[data-saving="1"]')) {
    renderDevices();
  }
}

function ensureApprovalDropdownGlobalListeners() {
  if (approvalDropdownGlobalBound) return;
  approvalDropdownGlobalBound = true;
  document.addEventListener('click', (event) => {
    if (!activeApprovalDropdown) return;
    if (!activeApprovalDropdown.wrap.contains(event.target)) {
      closeActiveApprovalDropdown();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && activeApprovalDropdown) {
      event.preventDefault();
      closeActiveApprovalDropdown({ restoreFocus: true });
    }
  });
}

function buildApprovalDropdown(device) {
  ensureApprovalDropdownGlobalListeners();
  const currentMode = remoteApprovalModeLabels[device.remoteApprovalMode] ? device.remoteApprovalMode : 'full';
  const currentLabel = remoteApprovalModeLabels[currentMode] || '完全访问';

  const wrap = node('div', 'approval-dropdown');
  wrap.dataset.mode = currentMode;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'approval-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', `${device.name} 审批方式：${currentLabel}`);

  const dot = node('span', 'approval-dot');
  dot.dataset.mode = currentMode;
  dot.setAttribute('aria-hidden', 'true');
  const labelSpan = node('span', 'approval-trigger-label', currentLabel);
  trigger.append(dot, labelSpan, createSvgIcon('chevron'));

  const menu = node('div', 'approval-menu');
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', `${device.name} 审批方式选项`);
  menu.hidden = true;

  const optionButtons = [];

  const openMenu = (focusTarget = 'selected') => {
    if (wrap.dataset.saving === '1') return;
    if (activeApprovalDropdown && activeApprovalDropdown.wrap !== wrap) {
      closeActiveApprovalDropdown();
    }
    wrap.classList.add('is-open');
    menu.hidden = false;
    const rect = trigger.getBoundingClientRect();
    menu.style.left = '';
    const menuRect = menu.getBoundingClientRect();
    if (menuRect.left < 12 || menuRect.right > window.innerWidth - 12) {
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - menuRect.width - 12));
      menu.style.left = (left - rect.left) + 'px';
    }
    const menuH = menu.offsetHeight || 190;
    const spaceBelow = window.innerHeight - rect.bottom;
    wrap.classList.toggle('drop-up', spaceBelow < menuH + 16 && rect.top > menuH + 16);
    trigger.setAttribute('aria-expanded', 'true');
    activeApprovalDropdown = { wrap, trigger, menu };
    const selectedBtn = optionButtons.find(b => b.dataset.mode === wrap.dataset.mode) || optionButtons[0];
    const target = focusTarget === 'first'
      ? optionButtons[0]
      : focusTarget === 'last'
        ? optionButtons[optionButtons.length - 1]
        : selectedBtn;
    if (target) target.focus();
  };

  const selectMode = async (nextMode) => {
    const prevMode = wrap.dataset.mode || currentMode;
    const nextOption = remoteApprovalModeOptions.find(opt => opt.value === nextMode);
    if (!nextOption) return;
    closeActiveApprovalDropdown({ restoreFocus: true });
    if (nextMode === prevMode) return;

    wrap.dataset.saving = '1';
    wrap.dataset.mode = nextMode;
    dot.dataset.mode = nextMode;
    labelSpan.textContent = nextOption.label;
    trigger.setAttribute('aria-label', `${device.name} 审批方式：${nextOption.label}`);
    trigger.disabled = true;
    for (const btn of optionButtons) {
      const selected = btn.dataset.mode === nextMode;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    }

    try {
      await api(`devices/${device.id}/remote-approval-mode`, {
        remoteApprovalMode: nextMode
      });
      notice(`已将「${device.name}」的审批方式切换为「${nextOption.label}」。`);
      delete wrap.dataset.saving;
      trigger.disabled = false;
      await refreshHandler();
    } catch (err) {
      delete wrap.dataset.saving;
      trigger.disabled = false;
      wrap.dataset.mode = prevMode;
      dot.dataset.mode = prevMode;
      labelSpan.textContent = remoteApprovalModeLabels[prevMode] || prevMode;
      trigger.setAttribute('aria-label', `${device.name} 审批方式：${remoteApprovalModeLabels[prevMode] || prevMode}`);
      for (const btn of optionButtons) {
        const selected = btn.dataset.mode === prevMode;
        btn.classList.toggle('is-selected', selected);
        btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      }
      notice(err.message, true);
    }
  };

  for (const item of remoteApprovalModeOptions) {
    const optBtn = document.createElement('button');
    optBtn.type = 'button';
    optBtn.className = 'approval-option' + (item.value === currentMode ? ' is-selected' : '');
    optBtn.setAttribute('role', 'option');
    optBtn.dataset.mode = item.value;
    optBtn.setAttribute('aria-selected', item.value === currentMode ? 'true' : 'false');

    const optDot = node('span', 'approval-dot');
    optDot.dataset.mode = item.value;
    optDot.setAttribute('aria-hidden', 'true');

    const textBox = node('span', 'approval-option-text');
    textBox.append(
      node('strong', '', item.label),
      node('small', 'approval-option-desc', item.description)
    );

    optBtn.append(optDot, textBox, createSvgIcon('check'));
    optBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      act(() => selectMode(item.value));
    });
    optBtn.addEventListener('keydown', (event) => {
      const idx = optionButtons.indexOf(optBtn);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        optionButtons[(idx + 1) % optionButtons.length]?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        optionButtons[(idx - 1 + optionButtons.length) % optionButtons.length]?.focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closeActiveApprovalDropdown({ restoreFocus: true });
      }
    });
    optionButtons.push(optBtn);
    menu.appendChild(optBtn);
  }

  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    if (wrap.classList.contains('is-open')) {
      closeActiveApprovalDropdown();
    } else {
      openMenu('selected');
    }
  });

  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      openMenu('first');
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      openMenu('last');
    }
  });

  wrap.append(trigger, menu);
  return wrap;
}

export function setDevicesRefreshHandler(fn) {
  refreshHandler = typeof fn === 'function' ? fn : async () => {};
}

export function setDevicesTaskHandlers(handlers = {}) {
  taskHandlers = {
    openTask: typeof handlers.openTask === 'function' ? handlers.openTask : async () => {},
    openRemoteApproval: typeof handlers.openRemoteApproval === 'function' ? handlers.openRemoteApproval : async () => {}
  };
}

export function parseSemverParts(version) {
  if (typeof version !== 'string') return null;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] || null };
}

export function compareSemverStrings(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

export function evaluateDeviceVersion(agentVersion, gwVersion, hasSynced) {
  if (!gwVersion) return { outdated: false, badgeText: '', status: 'unknown' };
  if (!agentVersion) {
    if (!hasSynced) return { outdated: false, badgeText: '', status: 'unknown' };
    return { outdated: true, badgeText: `建议更新 · 最新 v${gwVersion}`, status: 'legacy' };
  }
  const pa = parseSemverParts(agentVersion);
  const pb = parseSemverParts(gwVersion);
  const cmp = compareSemverStrings(agentVersion, gwVersion);
  if (!pa || !pb || cmp === null) return { outdated: false, badgeText: '', status: 'unknown' };
  if (cmp >= 0) return { outdated: false, badgeText: '', status: cmp === 0 ? 'current' : 'ahead' };
  if (pa.major !== pb.major || pa.minor !== pb.minor) {
    return { outdated: true, badgeText: `需要更新 · 最新 v${gwVersion}`, status: 'minor_or_major_behind' };
  }
  return { outdated: true, badgeText: `可更新 · v${gwVersion}`, status: 'patch_behind' };
}

export function buildDeviceUpgradeCommand(device) {
  if (device.agentVersion) return 'remote-command upgrade';
  const origin = state.currentSession?.origin || window.location.origin;
  if (device.platform === 'win32') return `irm ${origin}/install.ps1 | iex`;
  return `curl -fsSL ${origin}/install.sh | bash`;
}

export function renderDevicePolicyDrawer(device) {
  const drawer = node('div', 'device-policy-drawer');

  const head = node('div', 'policy-drawer-head');
  const titleWrap = node('div', 'policy-drawer-title');
  titleWrap.appendChild(node('strong', '', '设备设置'));
  head.appendChild(titleWrap);
  if (device.policy?.updatedAt) {
    head.appendChild(node('span', 'subtle', `已同步 · ${formatTime(device.policy.updatedAt)}`));
  }
  drawer.appendChild(head);

  const policy = device.policy;
  const wsSec = node('div', 'policy-section');
  wsSec.appendChild(node('div', 'policy-section-label', '默认工作目录'));
  if (policy?.workspace) {
    const wsRow = node('div', 'policy-path-row');
    wsRow.appendChild(node('code', 'policy-path-code', policy.workspace));
    wsRow.appendChild(button('复制', 'text-button', () => copyText(policy.workspace, '已复制默认工作目录。')));
    wsSec.appendChild(wsRow);
    wsSec.appendChild(node('p', 'subtle', 'AI 工具默认从这个目录开始工作；访问工作区以外的路径会按审批方式处理。'));
  } else {
    wsSec.appendChild(node('p', 'subtle', '设备首次上线并完成同步后，将在此显示默认工作目录。'));
  }
  drawer.appendChild(wsSec);

  if (!device.revoked) {
    const rulesWrap = node('div', 'policy-section');
    const rules = Array.isArray(device.approvalRules) ? device.approvalRules : [];
    rulesWrap.appendChild(node('div', 'policy-section-label', `已记住的放行规则（${rules.length}）`));
    if (rules.length) {
      const list = node('div', 'approval-rules-list');
      for (const rule of rules) {
        const ruleRow = node('div', 'approval-rule-row');
        const desc = node('span', '', `${rule.kind === 'tool' ? '工具' : '命令前缀'}：`);
        desc.appendChild(node('code', '', rule.pattern));
        const removeBtn = button('移除', 'text-button', async () => {
          await api(`devices/${device.id}/approval-rules/${rule.id}/delete`, {});
          notice(`已移除放行规则「${rule.pattern}」。`);
          await refreshHandler();
        });
        ruleRow.append(desc, removeBtn);
        list.appendChild(ruleRow);
      }
      rulesWrap.appendChild(list);
    } else {
      rulesWrap.appendChild(node('p', 'subtle', '暂无规则。「帮我审批」可记住工作区和信任目录内的部分批准规则。'));
    }
    drawer.appendChild(rulesWrap);
  }

  const advDetails = node('details', 'advanced-settings-box');
  advDetails.appendChild(node('summary', '', '高级设置'));
  const restrictions = [];
  if (Array.isArray(device.capabilities)) {
    const allowed = [['read', '读取'], ['write', '写入'], ['exec', '执行命令']]
      .filter(([key]) => device.capabilities.includes(key));
    if (allowed.length < 3) restrictions.push('允许的操作：' + (allowed.map(([, label]) => label).join('、') || '无'));
  }
  if (device.approvalMode === 'exec-only') restrictions.push('执行命令前还需在设备终端确认');
  if (device.approvalMode === 'strict') restrictions.push('写入和执行命令前还需在设备终端确认');
  if (restrictions.length) {
    advDetails.append(node('strong', '', '原有配对限制'), node('p', 'subtle', restrictions.join('。') +
      '。切换审批方式不会解除这些限制。需要变更时，请核对设备后重新配对。'));
  }

  if (policy) {
    const trustedDirs = Array.isArray(policy.allowedDirectories) ? policy.allowedDirectories : [];
    const dirSec = node('div', 'policy-section');
    dirSec.appendChild(node('div', 'policy-section-label', `信任目录（${trustedDirs.length}）`));
    if (trustedDirs.length) {
      const dirList = node('div', 'policy-dir-list');
      for (const dir of trustedDirs) {
        dirList.appendChild(node('code', 'policy-path-code', dir));
      }
      dirSec.appendChild(dirList);
    } else {
      dirSec.appendChild(node('p', 'subtle', '未额外配置信任目录，默认仅信任工作区目录。'));
    }
    dirSec.appendChild(node('p', 'subtle', '在「帮我审批」模式下，信任目录适用工作区内同等级的风险判断；工作区外且未加入信任的目录每次都需要确认。'));
    advDetails.appendChild(dirSec);

    const totalBlocked = Number(policy.blockedCommandsCount ?? 0);
    const preview = Array.isArray(policy.blockedCommandsPreview) ? policy.blockedCommandsPreview : [];
    const cmdSec = node('div', 'policy-section');
    cmdSec.appendChild(node('div', 'policy-section-label', `拦截命令（${totalBlocked}）`));
    if (preview.length) {
      const cmdList = node('div', 'policy-cmd-list');
      for (const cmd of preview) {
        cmdList.appendChild(node('code', 'policy-cmd-chip', cmd));
      }
      if (totalBlocked > preview.length) {
        cmdList.appendChild(node('span', 'pill', `另有 ${totalBlocked - preview.length} 项`));
      }
      cmdSec.appendChild(cmdList);
    } else {
      cmdSec.appendChild(node('p', 'subtle', '暂未配置拦截命令，可在本机 core/config.json 中设置。'));
    }
    advDetails.appendChild(cmdSec);
  }

  const runtimeSec = node('div', 'policy-section');
  runtimeSec.appendChild(node('div', 'policy-section-label', '客户端与诊断信息'));
  const verStatus = !device.revoked ? evaluateDeviceVersion(device.agentVersion, state.gatewayVersion, Boolean(device.lastSeen)) : { outdated: false, badgeText: '', status: 'unknown' };
  const versionText = device.agentVersion
    ? `客户端版本：v${device.agentVersion}${verStatus.outdated && state.gatewayVersion ? `（最新 v${state.gatewayVersion}）` : ''}`
    : device.lastSeen
      ? '客户端版本：未上报（建议更新至最新版本）'
      : '客户端版本：待首次连接同步';
  runtimeSec.appendChild(node('p', 'subtle', versionText));

  if (verStatus.outdated && state.gatewayVersion) {
    const upgradeCmd = buildDeviceUpgradeCommand(device);
    const upgradeRow = node('div', 'policy-path-row');
    upgradeRow.append(
      node('code', 'policy-path-code', upgradeCmd),
      button('复制升级命令', 'text-button', () => copyText(upgradeCmd, '已复制升级命令。'))
    );
    runtimeSec.appendChild(upgradeRow);
  }

  if (!device.revoked && !device.online) {
    const diagRow = node('div', 'policy-path-row');
    diagRow.append(
      node('code', 'policy-path-code', 'remote-command remote --report'),
      button('复制诊断命令', 'text-button', () => copyText('remote-command remote --report', '已复制诊断命令。'))
    );
    runtimeSec.appendChild(diagRow);
  }

  runtimeSec.appendChild(node('p', 'subtle', '如需修改默认工作目录、信任目录或拦截命令，请编辑本机 ~/.remote-command/agent.json 或 <stateDir>/core/config.json。'));
  advDetails.appendChild(runtimeSec);

  drawer.appendChild(advDetails);

  if (!device.revoked) {
    const footer = node('div', 'policy-drawer-footer');
    footer.appendChild(node('span', 'subtle', '设备管理'));
    const footerActions = node('div', 'policy-drawer-footer-actions');
    footerActions.appendChild(button('重命名', 'secondary btn-sm', async () => {
      const renamed = await confirmAction('重命名设备', `修改「${device.name}」的显示名称。`, device.name);
      if (!renamed) return;
      await api(`devices/${device.id}/rename`, { name: renamed });
      notice('设备名称已更新。');
      await refreshHandler();
    }));
    footerActions.appendChild(button('停用', 'danger btn-sm', async () => {
      if (!await confirmAction('停用设备', `确认停用「${device.name}」？停用后该设备无法继续接收调用，需要重新配对。`)) return;
      await api(`devices/${device.id}/revoke`, {});
      notice(`已停用设备「${device.name}」。`);
      await refreshHandler();
    }));
    footer.appendChild(footerActions);
    drawer.appendChild(footer);
  }
  return drawer;
}

export function renderDevices({ preserveEditing = false } = {}) {
  const container = byId('devices');
  const focused = document.activeElement;
  const focusedItem = focused?.closest('#devices .device-item');
  const focusedIndex = focusedItem ? [...focusedItem.querySelectorAll('button,summary')].indexOf(focused) : -1;
  const openSettings = new Set([...container.querySelectorAll('details[open]')].map(el => el.closest('.device-item').dataset.device));
  if (preserveEditing && container.querySelector('.approval-dropdown.is-open, .approval-dropdown[data-saving="1"]')) {
    state.deferredDeviceRender = true;
    return;
  }
  activeApprovalDropdown = null;
  state.deferredDeviceRender = false;
  container.replaceChildren();

  const knownIds = new Set(state.devices.map(d => d.id));
  for (const id of state.expandedPolicyDevices) {
    if (!knownIds.has(id)) state.expandedPolicyDevices.delete(id);
  }
  const activeCount = state.devices.filter(d => !d.revoked).length;
  const onlineCount = state.devices.filter(d => d.online).length;
  const revokedCount = state.devices.filter(d => d.revoked).length;
  const clearRevokedBtn = byId('clear-revoked-devices');
  if (clearRevokedBtn) clearRevokedBtn.hidden = revokedCount === 0;
  byId('device-count').textContent = activeCount
    ? `${onlineCount} 台在线 · 共 ${activeCount} 台设备`
    : revokedCount ? '仅有已停用的设备' : '连接第一台设备';


  const query = byId('device-search').value.trim().toLowerCase();
  const statusFilter = byId('device-status').value;
  byId('device-filters').hidden = state.devices.length < 4 && !query && !statusFilter;
  const visible = state.devices.filter(d => {
    if (statusFilter === 'online' && !d.online) return false;
    if (statusFilter === 'offline' && (d.online || d.revoked)) return false;
    if (statusFilter === 'revoked' && !d.revoked) return false;
    if (query && !d.name.toLowerCase().includes(query) && !d.id.toLowerCase().includes(query)) return false;
    return true;
  });

  if (!visible.length) {
    if (state.devices.length && (query || statusFilter)) {
      container.append(emptyState('没有符合筛选条件的设备。', () => {
        byId('device-search').value = '';
        byId('device-status').value = '';
        renderDevices();
      }));
    } else {
      container.appendChild(node('div', 'empty-state', state.devices.length ? '没有匹配的设备。' : '在电脑上运行安装命令，然后核对配对码并授权。已有配对码可直接输入。'));
    }
    return;
  }

  for (const device of visible) {
    const item = node('div', 'device-item');
    item.dataset.device = device.id;
    const row = node('div', 'device-row');
    const main = node('div', 'device-main');


    const info = node('div', 'device-info');
    const title = node('div', 'device-name');
    title.appendChild(node('span', '', device.name));
    title.appendChild(node(
      'span',
      'pill ' + (device.revoked ? 'revoked' : device.online ? 'online' : ''),
      device.revoked ? '已停用' : device.online ? '在线' : '离线'
    ));
    info.appendChild(title);
    const meta = [platformNames[device.platform] || device.platform];
    if (!device.revoked) {
      if (!device.online) meta.push(device.lastSeen ? '上次在线：' + formatTime(device.lastSeen) : '尚未上线');
      if (device.policy?.workspace && device.policy.workspace.length <= 64) meta.push(device.policy.workspace);
      else if (device.policy?.workspace) meta.push('工作目录见设置');
      if (device.policySyncStatus === 'pending') title.appendChild(node('span', 'sync-pill-pending', '同步中'));
    }
    info.appendChild(node('div', 'device-meta', meta.filter(Boolean).join(' · ')));
    main.append(createOsIcon(device.platform, Boolean(device.online && !device.revoked)), info);

    const actions = node('div', 'device-actions');
    const expanded = state.expandedPolicyDevices.has(device.id);
    if (!device.revoked) {
      actions.appendChild(buildApprovalDropdown(device));
    }
    if (!device.revoked || device.policy) {
      const settingsBtn = button(expanded ? '收起' : '设置', 'secondary device-settings-btn', () => {
        if (state.expandedPolicyDevices.has(device.id)) state.expandedPolicyDevices.delete(device.id);
        else state.expandedPolicyDevices.add(device.id);
        renderDevices();
      });
      settingsBtn.setAttribute('aria-label', device.name + (expanded ? ' · 收起设置' : ' · 设置'));
      settingsBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      actions.appendChild(settingsBtn);
    }
    if (!device.revoked) {
      const reconnectBtn = button('重连', 'secondary device-reconnect-btn', () => openDeviceDialog({ mode: 'reconnect', device }));
      reconnectBtn.disabled = Boolean(device.online);
      if (device.online) reconnectBtn.title = '设备当前在线';
      actions.appendChild(reconnectBtn);
    } else {
      actions.appendChild(button('删除记录', 'secondary', async () => {
        if (!await confirmAction('删除设备记录', `确认删除「${device.name}」的记录？历史调用与安全日志会继续保留。`)) return;
        await api(`devices/${device.id}/delete`, {});
        notice(`已删除设备记录「${device.name}」。`);
        await refreshHandler();
      }));
    }
    row.append(main, actions);
    item.appendChild(row);
    if (expanded) {
      item.appendChild(renderDevicePolicyDrawer(device));
    }
    container.appendChild(item);
    if (expanded && openSettings.has(device.id)) item.querySelector('details').open = true;
    if (focusedItem?.dataset.device === device.id && focusedIndex >= 0) {
      item.querySelectorAll('button,summary')[focusedIndex]?.focus({ preventScroll: true });
    }
  }
}

// --- 3-Step Add Device & 2-Step Reconnect Dialog (with Auto Online Detection) ---
export function updateDeviceStartCommands() {
  const gateway = state.currentSession?.origin || location.origin;
  const installService = Boolean(byId('device-install-service')?.checked);
  const cmdDownload = byId('download-device-cmd');
  if (cmdDownload) {
    cmdDownload.setAttribute('href', gateway + '/install/remote-windows.cmd' + (installService ? '?service=1' : ''));
  }
  byId('device-start-ps').textContent = installService
    ? "irm '" + gateway + "/install.ps1?service=1' | iex"
    : 'irm ' + gateway + '/install.ps1 | iex';
  byId('device-start-sh').textContent = installService
    ? 'curl -fsSL ' + gateway + '/install.sh | bash -s -- --install-service'
    : 'curl -fsSL ' + gateway + '/install.sh | bash';
  const hint = byId('step-2-hint');
  if (hint) {
    hint.textContent = installService
      ? '命令已复制。请在目标电脑终端或 PowerShell 中粘贴运行并完成配对，之后会自动安装为后台服务。'
      : '命令已复制。请在目标电脑终端或 PowerShell 中粘贴并运行，完成后保持窗口开启。';
  }
}

export function setDialogOS(os) {
  document.querySelectorAll('.os-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.os === os);
    btn.setAttribute('aria-pressed', String(btn.dataset.os === os));
  });
  byId('os-panel-windows').hidden = os !== 'windows';
  byId('os-panel-unix').hidden = os === 'windows';
}

export function setDialogStep(stepNum) {
  byId('step-1').classList.toggle('active', stepNum === 1);
  byId('step-2').classList.toggle('active', stepNum === 2);
  byId('step-3').classList.toggle('active', stepNum === 3);
  byId('step-2-hint').hidden = stepNum < 2;
}

export function saveOnboardingTracker(tracker) {
  state.onboardingTracker = tracker;
  try {
    if (tracker) {
      localStorage.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify(tracker));
    } else {
      localStorage.removeItem(ONBOARDING_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function loadOnboardingTracker(userId) {
  state.onboardingTracker = null;
  if (!userId) return null;
  try {
    const raw = localStorage.getItem(ONBOARDING_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.userId !== userId || typeof parsed.deviceId !== 'string' || !parsed.deviceId) return null;
    state.onboardingTracker = {
      userId,
      deviceId: parsed.deviceId,
      deviceName: typeof parsed.deviceName === 'string' && parsed.deviceName ? parsed.deviceName : '新设备',
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : new Date().toISOString(),
      dismissed: Boolean(parsed.dismissed),
      onlineNotified: Boolean(parsed.onlineNotified)
    };
    return state.onboardingTracker;
  } catch {
    return null;
  }
}

export function clearOnboardingMemory() {
  state.onboardingTracker = null;
  state.oauthClientCount = 0;
  state.pendingEnrollments = [];
  state.deviceOnboarding = {};
  state.gatewayHealth = null;
  state.watchOnlineBaselineIds = new Set();
  state.expandedTroubleshootDevices.clear();
  const card = byId('device-onboarding-card');
  if (card) {
    card.hidden = true;
    card.replaceChildren();
  }
}

export function beginDeviceOnboarding(deviceId, deviceName, { onlineNotified = false } = {}) {
  const userId = state.currentSession?.userId;
  if (!userId || !deviceId) return null;
  const existing = state.onboardingTracker;
  const tracker = {
    userId,
    deviceId,
    deviceName: deviceName || (existing?.deviceId === deviceId ? existing.deviceName : '新设备'),
    startedAt: existing?.deviceId === deviceId ? existing.startedAt : new Date().toISOString(),
    dismissed: false,
    onlineNotified: existing?.deviceId === deviceId ? Boolean(existing.onlineNotified || onlineNotified) : Boolean(onlineNotified)
  };
  saveOnboardingTracker(tracker);
  renderOnboardingCard();
  return tracker;
}

export function dismissDeviceOnboarding() {
  if (state.onboardingTracker) {
    saveOnboardingTracker({ ...state.onboardingTracker, dismissed: true });
  }
  renderOnboardingCard();
}

export function setClientGuide(open, userAction = true) {
  if (userAction) state.clientConnectUserToggled = true;
  byId('client-connect-body').hidden = !open;
  const toggle = byId('toggle-client-connect');
  toggle.textContent = open ? '收起教程' : '展开教程';
  toggle.setAttribute('aria-expanded', String(open));
}

export function applyOverviewDevicesState(overview, { notifyOnline = true } = {}) {
  state.devices = Array.isArray(overview.devices) ? overview.devices : [];
  state.oauthClientCount = Number(overview.oauthClientCount ?? 0);
  state.pendingEnrollments = Array.isArray(overview.pendingEnrollments) ? overview.pendingEnrollments : [];
  state.deviceOnboarding = overview.deviceOnboarding && typeof overview.deviceOnboarding === 'object' ? overview.deviceOnboarding : {};
  state.gatewayHealth = overview.gatewayHealth && typeof overview.gatewayHealth === 'object' ? overview.gatewayHealth : null;
  renderDevices({ preserveEditing: true });

  const hasDevices = state.devices.some(d => !d.revoked);
  byId('client-connect-card').classList.toggle('needs-connection',
    state.devices.some(d => d.online) && !state.oauthClientCount);
  if (!state.clientConnectUserToggled) setClientGuide(false, false);
  byId('prompt-library-card').hidden = !hasDevices && !state.oauthClientCount;
  byId('device-count').classList.toggle('first-device', !hasDevices);

  const tracker = state.onboardingTracker;
  if (tracker && !tracker.dismissed && tracker.userId === state.currentSession?.userId) {
    const trackedDevice = state.devices.find(d => d.id === tracker.deviceId);
    if (trackedDevice?.name && trackedDevice.name !== tracker.deviceName) {
      saveOnboardingTracker({ ...tracker, deviceName: trackedDevice.name });
    }
    if (notifyOnline && trackedDevice && !trackedDevice.revoked && trackedDevice.online && !tracker.onlineNotified) {
      saveOnboardingTracker({ ...state.onboardingTracker, onlineNotified: true });
      notice(`设备「${trackedDevice.name}」已上线，可以在上方卡片中验证首次调用。`, false, { autoHideMs: 5000 });
    }
  }
  renderOnboardingCard();
}

export function renderOnboardingCard() {
  const card = byId('device-onboarding-card');
  if (!card) return;
  const tracker = state.onboardingTracker;
  const userId = state.currentSession?.userId;
  if (!tracker || tracker.dismissed || !userId || tracker.userId !== userId) {
    card.hidden = true;
    card.replaceChildren();
    return;
  }

  const device = state.devices.find(d => d.id === tracker.deviceId) || null;
  const pending = state.pendingEnrollments.find(e => e.deviceId === tracker.deviceId) || null;
  const summary = state.deviceOnboarding?.[tracker.deviceId] || { firstSucceededAt: null, firstSucceededTool: null, lastCall: null };
  const displayName = device?.name || pending?.deviceName || tracker.deviceName || '新设备';
  const readOnlyPrompt = `请使用 Remote.Command 在设备「${displayName}」上只读列出工作区根目录文件，不要修改任何文件或执行命令。`;
  const mcpUrl = state.currentSession?.mcpUrl || location.origin + '/mcp';

  const makeStep = (indexLabel, title, stateKind, badgeText, detailText) => {
    const step = node('div', `onboarding-step is-${stateKind}`);
    const titleRow = node('div', 'onboarding-step-title');
    titleRow.append(
      node('span', '', `${indexLabel}. ${title}`),
      node('span', 'pill ' + (stateKind === 'done' ? 'online' : stateKind === 'error' ? 'revoked' : ''), badgeText)
    );
    step.append(titleRow, node('div', 'onboarding-step-detail', detailText));
    return step;
  };

  let step1;
  if (device?.revoked) {
    step1 = makeStep('1', '已完成配对', 'error', '已停用', '该设备已被停用，需重新添加并配对。');
  } else if (device || pending) {
    step1 = makeStep('1', '已完成配对', 'done', '已完成', `设备「${displayName}」已完成配对授权。`);
  } else {
    step1 = makeStep('1', '已完成配对', 'error', '未找到', '配对已过期或设备记录不存在。');
  }

  let step2;
  if (device?.revoked) {
    step2 = makeStep('2', '设备上线', 'error', '已停用', '设备已停用，无法接收调用。');
  } else if (device && device.online) {
    step2 = makeStep('2', '设备上线', 'done', '在线', `设备「${displayName}」已连接并保持在线。`);
  } else if (!device && pending) {
    step2 = makeStep('2', '设备上线', 'active', '连接中', '等待设备客户端完成初始化并上线。');
  } else if (device && !device.online) {
    step2 = makeStep('2', '设备上线', 'error', '离线', '设备当前离线，请检查本机客户端或点击重连。');
  } else {
    step2 = makeStep('2', '设备上线', 'pending', '待上线', '等待设备完成配对并上线。');
  }

  let step3;
  const lastCall = summary.lastCall;
  const failureStates = new Set(['failed', 'denied', 'timed_out', 'interrupted', 'cancelled']);
  if (summary.firstSucceededAt) {
    step3 = makeStep(
      '3',
      '验证首次调用',
      'done',
      '已完成',
      `已于 ${formatTime(summary.firstSucceededAt)} 通过 ${summary.firstSucceededTool || 'MCP'} 完成首次调用。`
    );
  } else if (lastCall?.status === 'awaiting_approval') {
    step3 = makeStep('3', '验证首次调用', 'error', '待审批', `调用「${lastCall.tool}」正在等待确认。`);
  } else if (lastCall && failureStates.has(lastCall.status)) {
    const statusLabel = labels[lastCall.status] || lastCall.status;
    step3 = makeStep('3', '验证首次调用', 'error', statusLabel, `最近一次调用（${lastCall.tool}）状态为「${statusLabel}」。`);
  } else if (device && !device.revoked && device.online && state.oauthClientCount === 0) {
    step3 = makeStep('3', '验证首次调用', 'active', '待连接', '尚未检测到已授权的 AI 客户端，请先完成 OAuth 连接。');
  } else if (device && !device.revoked && device.online) {
    step3 = makeStep('3', '验证首次调用', 'active', '待验证', '在 ChatGPT 中发送下方只读指令即可完成首次验证。');
  } else {
    step3 = makeStep('3', '验证首次调用', 'pending', '等待中', '设备上线后可在 ChatGPT 中验证首次调用。');
  }

  const head = node('div', 'onboarding-head');
  const titleWrap = node('div', '');
  titleWrap.append(
    node('h2', '', `设备接入引导：${displayName}`),
    node('p', '', '跟踪这台设备的上线与首次调用状态。')
  );
  const dismissLabel = summary.firstSucceededAt ? '完成并收起' : '跳过引导';
  const dismissBtn = button(dismissLabel, 'secondary', () => dismissDeviceOnboarding());
  dismissBtn.id = 'onboarding-dismiss-btn';
  head.append(titleWrap, dismissBtn);

  const stepsRow = node('div', 'onboarding-steps');
  stepsRow.append(step1, step2, step3);

  const diag = node('div', 'onboarding-diagnostic');
  const diagActions = node('div', 'onboarding-actions');

  if (!device && !pending) {
    diag.classList.add('is-error');
    diag.append(
      node('strong', '', '配对已失效或设备不存在'),
      node('p', '', '请重新添加设备并运行配对命令，或在原设备恢复后重试。')
    );
    diagActions.append(
      button('重新添加设备', 'primary', () => openDeviceDialog({ mode: 'add' })),
      button('关闭提示', 'secondary', () => dismissDeviceOnboarding())
    );
  } else if (device?.revoked) {
    diag.classList.add('is-error');
    diag.append(
      node('strong', '', '该设备已停用'),
      node('p', '', '已停用的设备需要重新配对才能使用。')
    );
    diagActions.append(
      button('重新添加设备', 'primary', () => openDeviceDialog({ mode: 'add' })),
      button('关闭提示', 'secondary', () => dismissDeviceOnboarding())
    );
  } else if (!device && pending) {
    diag.append(
      node('strong', '', '正在等待设备上线'),
      node('p', '', `已授权「${displayName}」，请保持终端窗口运行（有效期至 ${formatTime(pending.expiresAt)}），页面会自动刷新状态。`)
    );
    diagActions.append(button('刷新状态', 'secondary', () => act(refreshHandler)));
  } else if (device && !device.online) {
    diag.classList.add('is-error');
    diag.append(
      node('strong', '', `设备「${displayName}」当前离线`),
      node('p', '', '请确认这台设备上的 Remote.Command 客户端正在运行。')
    );
    diagActions.append(button('重连设备', 'primary', () => openDeviceDialog({ mode: 'reconnect', device })));
  } else if (summary.firstSucceededAt) {
    diag.classList.add('is-success');
    diag.append(
      node('strong', '', `设备「${displayName}」已就绪`),
      node('p', '', `已完成首次工具调用验证（${summary.firstSucceededTool || 'MCP'}），现在可以在 ChatGPT 中正常使用。`)
    );
    diagActions.append(button('完成并收起', 'primary', () => dismissDeviceOnboarding()));
  } else if (lastCall?.status === 'awaiting_approval') {
    diag.classList.add('is-warn');
    diag.append(
      node('strong', '', `调用「${lastCall.tool}」等待确认`),
      node('p', '', lastCall.errorSummary
        ? `当前审批方式需要确认后才可继续：${lastCall.errorSummary}`
        : '当前审批方式需要确认后才可继续执行。')
    );
    diagActions.append(
      button('前往审批', 'primary', () => act(() => taskHandlers.openRemoteApproval(lastCall.taskId))),
      button('复制只读测试指令', 'secondary', () => copyText(readOnlyPrompt, '已复制测试指令。'))
    );
  } else if (lastCall && failureStates.has(lastCall.status)) {
    const statusLabel = labels[lastCall.status] || lastCall.status;
    diag.classList.add('is-error');
    diag.append(
      node('strong', '', `首次调用未成功（${statusLabel}）`),
      node('p', '', lastCall.errorSummary
        ? `工具 ${lastCall.tool} 返回：${lastCall.errorSummary}`
        : `工具 ${lastCall.tool} 状态为「${statusLabel}」，可查看详情核对目录与权限设置。`)
    );
    diagActions.append(
      button('查看调用详情', 'primary', () => act(() => taskHandlers.openTask(lastCall.taskId))),
      button('复制只读测试指令', 'secondary', () => copyText(readOnlyPrompt, '已复制测试指令。'))
    );
  } else if (state.oauthClientCount === 0) {
    diag.classList.add('is-warn');
    diag.append(
      node('strong', '', '尚未连接 AI 客户端'),
      node('p', '', '设备已在线，请在 ChatGPT、Claude 或 Gemini 中添加下方 MCP 地址并完成 OAuth 授权。')
    );
    diagActions.append(
      button('复制 MCP 地址', 'primary', () => copyText(mcpUrl, '已复制 MCP 地址。')),
      button('查看连接步骤', 'secondary', () => {
        setClientGuide(true);
        byId('toggle-client-connect').focus({ preventScroll: true });
        document.querySelector('.client-tab[data-client-tab="chatgpt"]')?.click();
        byId('client-connect-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      })
    );
  } else {
    diag.append(
      node('strong', '', '在 ChatGPT 中发起首次只读测试'),
      node('p', '', `可复制下方指令发送给 ChatGPT：「${readOnlyPrompt}」`)
    );
    diagActions.append(
      button('复制只读测试指令', 'primary', () => copyText(readOnlyPrompt, '已复制测试指令。')),
      button('刷新状态', 'secondary', () => act(refreshHandler))
    );
  }

  diag.appendChild(diagActions);
  card.replaceChildren(head, stepsRow, diag);
  card.hidden = false;
}

export function stopOnlineWatch() {
  if (state.watchOnlineTimer) {
    clearInterval(state.watchOnlineTimer);
    state.watchOnlineTimer = null;
  }
  state.watchOnlineDeviceId = '';
  state.watchOnlineBaselineIds = new Set();
  const watchStatus = byId('add-device-watch-status');
  if (watchStatus) {
    watchStatus.hidden = true;
    watchStatus.textContent = '';
  }
}

export function startOnlineWatch(targetDeviceId) {
  stopOnlineWatch();
  const isReconnect = Boolean(targetDeviceId);
  state.watchOnlineDeviceId = targetDeviceId || '';
  state.watchOnlineBaselineIds = isReconnect
    ? new Set()
    : new Set([
        ...state.devices.map(d => d.id),
        ...state.pendingEnrollments.map(e => e.deviceId)
      ]);
  state.watchOnlineTimer = setInterval(async () => {
    const dialog = byId('start-device-dialog');
    if (!dialog.open || !state.csrf) {
      stopOnlineWatch();
      return;
    }
    try {
      const overview = await api('overview');
      applyOverviewDevicesState(overview, { notifyOnline: false });
      if (isReconnect) {
        const target = state.devices.find(d => d.id === state.watchOnlineDeviceId);
        if (target?.online) {
          stopOnlineWatch();
          dialog.close();
          notice(`设备「${target.name}」已重新上线。`);
        }
        return;
      }

      if (!state.watchOnlineDeviceId) {
        const newPending = state.pendingEnrollments.find(e => !state.watchOnlineBaselineIds.has(e.deviceId));
        const newDevice = state.devices.find(d => !d.revoked && !state.watchOnlineBaselineIds.has(d.id));
        const bound = newPending
          ? { id: newPending.deviceId, name: newPending.deviceName }
          : newDevice
            ? { id: newDevice.id, name: newDevice.name }
            : null;
        if (bound) {
          state.watchOnlineDeviceId = bound.id;
          beginDeviceOnboarding(bound.id, bound.name);
          setDialogStep(3);
          const watchStatus = byId('add-device-watch-status');
          if (watchStatus) {
            watchStatus.textContent = `已检测到「${bound.name}」完成配对，正在等待设备上线…`;
            watchStatus.hidden = false;
          }
        }
      }

      if (state.watchOnlineDeviceId) {
        const target = state.devices.find(d => d.id === state.watchOnlineDeviceId);
        if (target && !target.revoked && target.online) {
          beginDeviceOnboarding(target.id, target.name, { onlineNotified: true });
          stopOnlineWatch();
          dialog.close();
          notice(`新设备「${target.name}」已上线。`, false, { autoHideMs: 6000 });
        }
      }
    } catch { /* ignore transient poll errors */ }
  }, 2500);
}

export function openDeviceDialog({ mode = 'add', device = null } = {}) {
  const isReconnect = mode === 'reconnect' && device;
  byId('start-device-title').textContent = isReconnect ? `重连设备：${device.name}` : '连接新设备';
  byId('start-device-sub').textContent = isReconnect
    ? `在「${device.name}」的终端运行下方命令即可恢复在线，上线后窗口会自动关闭。`
    : '选择电脑系统，在这台电脑上运行安装命令。';
  byId('step-3-sep').hidden = !!isReconnect;
  byId('step-3').hidden = !!isReconnect;
  byId('start-enter-code').hidden = !!isReconnect;
  byId('other-connect-ways').hidden = !!isReconnect;
  byId('reconnect-live-pill').hidden = !isReconnect;
  updateDeviceStartCommands();
  setDialogStep(1);

  const preferredOs = isReconnect && device.platform === 'win32'
    ? 'windows'
    : isReconnect && device.platform === 'darwin'
      ? 'macos'
      : isReconnect && device.platform === 'linux'
        ? 'linux'
        : detectOS();
  setDialogOS(preferredOs);

  byId('start-device-dialog').showModal();
  startOnlineWatch(isReconnect ? device.id : '');
}

// --- Device Code Verification ---
export function getCodeSlots() {
  return Array.from(document.querySelectorAll('#verify-code-slots .code-slot'));
}

export function normalizeUserCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
}

export function syncCodeValue() {
  const raw = getCodeSlots().map(slot => normalizeUserCode(slot.value)).join('');
  const formatted = raw.length > 5 ? raw.slice(0, 5) + '-' + raw.slice(5) : raw;
  byId('verify-code').value = formatted;
  return { raw, formatted };
}

export function fillCodeSlots(value) {
  const chars = normalizeUserCode(value).split('');
  const slots = getCodeSlots();
  slots.forEach((slot, idx) => {
    slot.value = chars[idx] || '';
    slot.classList.toggle('filled', !!slot.value);
  });
  return syncCodeValue();
}

export function resetVerificationPreview() {
  state.verifiedCode = '';
  byId('verify-details').hidden = true;
  byId('verify-actions').hidden = true;
  const wsEl = byId('verify-workspace');
  if (wsEl) {
    wsEl.hidden = true;
    wsEl.textContent = '';
  }
}

export function openVerification(prefill = '') {
  resetVerificationPreview();
  byId('verify-form').reset();
  const { raw } = fillCodeSlots(prefill);
  byId('verify-error').textContent = '';
  byId('verify-dialog').showModal();
  if (raw.length === 10) {
    act(lookupDeviceCode);
  } else {
    const slots = getCodeSlots();
    if (slots[0]) slots[0].focus();
  }
}

export async function lookupDeviceCode() {
  const { raw, formatted } = syncCodeValue();
  if (raw.length < 10) {
    resetVerificationPreview();
    byId('verify-error').textContent = '请输入完整的 10 位配对码。';
    return;
  }
  byId('verify-error').textContent = '';
  try {
    const info = await api('device-preview', { user_code: formatted });
    if (!byId('verify-dialog').open || syncCodeValue().formatted !== formatted) return;
    state.verifiedCode = formatted;
    byId('verify-host').textContent = info.deviceName;
    const wsEl = byId('verify-workspace');
    if (wsEl) {
      wsEl.hidden = !info.workspace;
      wsEl.textContent = info.workspace ? '默认工作目录：' + info.workspace : '';
    }
    byId('verify-expiry').textContent = '有效期至 ' + formatTime(info.expiresAt);
    byId('verify-details').hidden = false;
    byId('verify-actions').hidden = false;
  } catch (err) {
    if (!byId('verify-dialog').open || syncCodeValue().formatted !== formatted) return;
    resetVerificationPreview();
    byId('verify-error').textContent = err.message;
  }
}

export async function submitDeviceDecision(approve) {
  if (!state.verifiedCode || state.verifiedCode !== syncCodeValue().formatted) return;
  const buttons = byId('verify-actions').querySelectorAll('button');
  if (buttons[0].disabled) return;
  buttons.forEach(button => { button.disabled = true; });
  const data = new FormData(byId('verify-form'));
  const remoteMode = (data.get('remoteApprovalMode') || 'full').toString();
  let res;
  try {
    res = await api('device-verify', {
      user_code: state.verifiedCode,
      approve,
      approvalMode: 'client',
      remoteApprovalMode: ['full', 'smart', 'ask'].includes(remoteMode) ? remoteMode : 'full'
    });
  } finally {
    buttons.forEach(button => { button.disabled = false; });
  }
  byId('verify-dialog').close();
  if (approve) {
    if (res.deviceId) {
      beginDeviceOnboarding(res.deviceId, res.deviceName || '新设备');
    }
    notice(`已授权设备「${res.deviceName}」，正在等待设备上线。`, false, { persist: true });
  } else {
    notice(`已拒绝设备「${res.deviceName}」的配对请求。`);
  }
  await refreshHandler();
}
