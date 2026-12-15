import { isZh, t } from '../i18n.js';
import {
  ONBOARDING_STORAGE_KEY,
  getCapabilityName,
  getRemoteApprovalModeLabel,
  getRemoteApprovalModeOptions,
  getTaskStatusLabel,
  platformNames,
  state
} from './state.js';
import { byId, node, button, emptyState, notice, api, act, formatTime, detectOS, copyText, confirmAction } from './core.js';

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
  const modeOptions = getRemoteApprovalModeOptions();
  const currentMode = modeOptions.some(opt => opt.value === device.remoteApprovalMode) ? device.remoteApprovalMode : 'full';
  const currentLabel = getRemoteApprovalModeLabel(currentMode);

  const wrap = node('div', 'approval-dropdown');
  wrap.dataset.mode = currentMode;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'approval-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', t('mode.ariaLabel', { name: device.name, mode: currentLabel }));

  const dot = node('span', 'approval-dot');
  dot.dataset.mode = currentMode;
  dot.setAttribute('aria-hidden', 'true');
  const labelSpan = node('span', 'approval-trigger-label', currentLabel);
  trigger.append(dot, labelSpan, createSvgIcon('chevron'));

  const menu = node('div', 'approval-menu');
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', t('mode.optionsAria', { name: device.name }));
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
    const nextOption = modeOptions.find(opt => opt.value === nextMode);
    if (!nextOption) return;
    closeActiveApprovalDropdown({ restoreFocus: true });
    if (nextMode === prevMode) return;

    wrap.dataset.saving = '1';
    wrap.dataset.mode = nextMode;
    dot.dataset.mode = nextMode;
    labelSpan.textContent = nextOption.label;
    trigger.setAttribute('aria-label', t('mode.ariaLabel', { name: device.name, mode: nextOption.label }));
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
      notice(t('mode.switched', { name: device.name, mode: nextOption.label }));
      delete wrap.dataset.saving;
      trigger.disabled = false;
      await refreshHandler();
    } catch (err) {
      delete wrap.dataset.saving;
      trigger.disabled = false;
      wrap.dataset.mode = prevMode;
      dot.dataset.mode = prevMode;
      const prevLabel = getRemoteApprovalModeLabel(prevMode) || prevMode;
      labelSpan.textContent = prevLabel;
      trigger.setAttribute('aria-label', t('mode.ariaLabel', { name: device.name, mode: prevLabel }));
      for (const btn of optionButtons) {
        const selected = btn.dataset.mode === prevMode;
        btn.classList.toggle('is-selected', selected);
        btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      }
      notice(err.message, true);
    }
  };

  for (const item of modeOptions) {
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
    return { outdated: true, badgeText: t('drawer.verBadgeLegacy', { ver: gwVersion }), status: 'legacy' };
  }
  const pa = parseSemverParts(agentVersion);
  const pb = parseSemverParts(gwVersion);
  const cmp = compareSemverStrings(agentVersion, gwVersion);
  if (!pa || !pb || cmp === null) return { outdated: false, badgeText: '', status: 'unknown' };
  if (cmp >= 0) return { outdated: false, badgeText: '', status: cmp === 0 ? 'current' : 'ahead' };
  if (pa.major !== pb.major || pa.minor !== pb.minor) {
    return { outdated: true, badgeText: t('drawer.verBadgeMinor', { ver: gwVersion }), status: 'minor_or_major_behind' };
  }
  return { outdated: true, badgeText: t('drawer.verBadgePatch', { ver: gwVersion }), status: 'patch_behind' };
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
  titleWrap.appendChild(node('strong', '', t('drawer.title')));
  head.appendChild(titleWrap);
  if (device.policy?.updatedAt) {
    head.appendChild(node('span', 'subtle', t('drawer.syncedAt', { time: formatTime(device.policy.updatedAt) })));
  }
  drawer.appendChild(head);

  const policy = device.policy;
  const wsSec = node('div', 'policy-section');
  wsSec.appendChild(node('div', 'policy-section-label', t('drawer.workspaceLabel')));
  if (policy?.workspace) {
    const wsRow = node('div', 'policy-path-row');
    wsRow.appendChild(node('code', 'policy-path-code', policy.workspace));
    wsRow.appendChild(button(t('common.copy'), 'text-button', () => copyText(policy.workspace, t('drawer.workspaceCopied'))));
    wsSec.appendChild(wsRow);
    wsSec.appendChild(node('p', 'subtle', t('drawer.workspaceDesc')));
  } else {
    wsSec.appendChild(node('p', 'subtle', t('drawer.workspacePending')));
  }
  drawer.appendChild(wsSec);

  if (!device.revoked) {
    const rulesWrap = node('div', 'policy-section');
    const rules = Array.isArray(device.approvalRules) ? device.approvalRules : [];
    rulesWrap.appendChild(node('div', 'policy-section-label', t('drawer.rulesLabel', { count: rules.length })));
    if (rules.length) {
      const list = node('div', 'approval-rules-list');
      for (const rule of rules) {
        const ruleRow = node('div', 'approval-rule-row');
        const desc = node('span', '', t(rule.kind === 'tool' ? 'drawer.ruleTool' : 'drawer.rulePrefix'));
        desc.appendChild(node('code', '', rule.pattern));
        const removeBtn = button(t('drawer.ruleRemove'), 'text-button', async () => {
          await api(`devices/${device.id}/approval-rules/${rule.id}/delete`, {});
          notice(t('drawer.ruleRemoved', { pattern: rule.pattern }));
          await refreshHandler();
        });
        ruleRow.append(desc, removeBtn);
        list.appendChild(ruleRow);
      }
      rulesWrap.appendChild(list);
    } else {
      rulesWrap.appendChild(node('p', 'subtle', t('drawer.rulesEmpty')));
    }
    drawer.appendChild(rulesWrap);
  }

  const advDetails = node('details', 'advanced-settings-box');
  advDetails.appendChild(node('summary', '', t('drawer.advanced')));
  const restrictions = [];
  if (Array.isArray(device.capabilities)) {
    const allowed = ['read', 'write', 'exec'].filter(key => device.capabilities.includes(key));
    if (allowed.length < 3) {
      restrictions.push(t('drawer.allowedCaps', {
        caps: allowed.map(key => getCapabilityName(key)).join(isZh() ? '、' : ', ') || t('drawer.capNone')
      }));
    }
  }
  if (device.approvalMode === 'exec-only') restrictions.push(t('drawer.execOnlyLimit'));
  if (device.approvalMode === 'strict') restrictions.push(t('drawer.strictLimit'));
  if (restrictions.length) {
    advDetails.append(
      node('strong', '', t('drawer.legacyRestrictions')),
      node('p', 'subtle', restrictions.join(isZh() ? '。' : '. ') + t('drawer.legacyNote'))
    );
  }

  if (policy) {
    const trustedDirs = Array.isArray(policy.allowedDirectories) ? policy.allowedDirectories : [];
    const dirSec = node('div', 'policy-section');
    dirSec.appendChild(node('div', 'policy-section-label', t('drawer.trustedDirs', { count: trustedDirs.length })));
    if (trustedDirs.length) {
      const dirList = node('div', 'policy-dir-list');
      for (const dir of trustedDirs) {
        dirList.appendChild(node('code', 'policy-path-code', dir));
      }
      dirSec.appendChild(dirList);
    } else {
      dirSec.appendChild(node('p', 'subtle', t('drawer.trustedDirsEmpty')));
    }
    dirSec.appendChild(node('p', 'subtle', t('drawer.trustedDirsNote')));
    advDetails.appendChild(dirSec);

    const totalBlocked = Number(policy.blockedCommandsCount ?? 0);
    const preview = Array.isArray(policy.blockedCommandsPreview) ? policy.blockedCommandsPreview : [];
    const cmdSec = node('div', 'policy-section');
    cmdSec.appendChild(node('div', 'policy-section-label', t('drawer.blockedCmds', { count: totalBlocked })));
    if (preview.length) {
      const cmdList = node('div', 'policy-cmd-list');
      for (const cmd of preview) {
        cmdList.appendChild(node('code', 'policy-cmd-chip', cmd));
      }
      if (totalBlocked > preview.length) {
        cmdList.appendChild(node('span', 'pill', t('drawer.blockedMore', { count: totalBlocked - preview.length })));
      }
      cmdSec.appendChild(cmdList);
    } else {
      cmdSec.appendChild(node('p', 'subtle', t('drawer.blockedEmpty')));
    }
    advDetails.appendChild(cmdSec);
  }

  const runtimeSec = node('div', 'policy-section');
  runtimeSec.appendChild(node('div', 'policy-section-label', t('drawer.diagnostics')));
  const verStatus = !device.revoked ? evaluateDeviceVersion(device.agentVersion, state.gatewayVersion, Boolean(device.lastSeen)) : { outdated: false, badgeText: '', status: 'unknown' };
  const versionText = device.agentVersion
    ? t('drawer.verCurrent', { ver: device.agentVersion })
      + (verStatus.outdated && state.gatewayVersion ? t('drawer.verLatestSuffix', { latest: state.gatewayVersion }) : '')
    : device.lastSeen
      ? t('drawer.verUnreported')
      : t('drawer.verPending');
  runtimeSec.appendChild(node('p', 'subtle', versionText));

  if (verStatus.outdated && state.gatewayVersion) {
    const upgradeCmd = buildDeviceUpgradeCommand(device);
    const upgradeRow = node('div', 'policy-path-row');
    upgradeRow.append(
      node('code', 'policy-path-code', upgradeCmd),
      button(t('drawer.copyUpgrade'), 'text-button', () => copyText(upgradeCmd, t('drawer.upgradeCopied')))
    );
    runtimeSec.appendChild(upgradeRow);
  }

  if (!device.revoked && !device.online) {
    const diagRow = node('div', 'policy-path-row');
    diagRow.append(
      node('code', 'policy-path-code', 'remote-command remote --report'),
      button(t('drawer.copyDiag'), 'text-button', () => copyText('remote-command remote --report', t('drawer.diagCopied')))
    );
    runtimeSec.appendChild(diagRow);
  }

  runtimeSec.appendChild(node('p', 'subtle', t('drawer.configHint')));
  advDetails.appendChild(runtimeSec);

  drawer.appendChild(advDetails);

  if (!device.revoked) {
    const footer = node('div', 'policy-drawer-footer');
    footer.appendChild(node('span', 'subtle', t('drawer.manageLabel')));
    const footerActions = node('div', 'policy-drawer-footer-actions');
    footerActions.appendChild(button(t('drawer.renameBtn'), 'secondary btn-sm', async () => {
      const renamed = await confirmAction(t('drawer.renameTitle'), t('drawer.renameDesc', { name: device.name }), device.name);
      if (!renamed) return;
      await api(`devices/${device.id}/rename`, { name: renamed });
      notice(t('drawer.renameDone'));
      await refreshHandler();
    }));
    footerActions.appendChild(button(t('drawer.revokeBtn'), 'danger btn-sm', async () => {
      if (!await confirmAction(t('drawer.revokeTitle'), t('drawer.revokeDesc', { name: device.name }))) return;
      await api(`devices/${device.id}/revoke`, {});
      notice(t('drawer.revokeDone', { name: device.name }));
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
    ? t('devices.countSummary', { online: onlineCount, total: activeCount })
    : revokedCount ? t('devices.onlyRevoked') : t('devices.connectFirst');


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
      container.append(emptyState(t('devices.emptyFilter'), () => {
        byId('device-search').value = '';
        byId('device-status').value = '';
        renderDevices();
      }));
    } else {
      container.appendChild(node('div', 'empty-state', state.devices.length ? t('devices.emptyNoMatch') : t('devices.emptyInitial')));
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
      t(device.revoked ? 'devices.statusRevoked' : device.online ? 'devices.statusOnline' : 'devices.statusOffline')
    ));
    info.appendChild(title);
    const meta = [platformNames[device.platform] || device.platform];
    if (!device.revoked) {
      if (!device.online) meta.push(device.lastSeen ? t('devices.lastOnline', { time: formatTime(device.lastSeen) }) : t('devices.neverOnline'));
      if (device.policy?.workspace && device.policy.workspace.length <= 64) meta.push(device.policy.workspace);
      else if (device.policy?.workspace) meta.push(t('devices.workspaceInSettings'));
      if (device.policySyncStatus === 'pending') title.appendChild(node('span', 'sync-pill-pending', t('devices.syncPending')));
    }
    info.appendChild(node('div', 'device-meta', meta.filter(Boolean).join(' · ')));
    main.append(createOsIcon(device.platform, Boolean(device.online && !device.revoked)), info);

    const actions = node('div', 'device-actions');
    const expanded = state.expandedPolicyDevices.has(device.id);
    if (!device.revoked) {
      actions.appendChild(buildApprovalDropdown(device));
    }
    if (!device.revoked || device.policy) {
      const settingsBtn = button(t(expanded ? 'devices.collapseBtn' : 'devices.settingsBtn'), 'secondary device-settings-btn', () => {
        if (state.expandedPolicyDevices.has(device.id)) state.expandedPolicyDevices.delete(device.id);
        else state.expandedPolicyDevices.add(device.id);
        renderDevices();
      });
      settingsBtn.setAttribute('aria-label', t(expanded ? 'devices.settingsAriaCollapse' : 'devices.settingsAriaExpand', { name: device.name }));
      settingsBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      actions.appendChild(settingsBtn);
    }
    if (!device.revoked) {
      const reconnectBtn = button(t('devices.reconnectBtn'), 'secondary device-reconnect-btn', () => openDeviceDialog({ mode: 'reconnect', device }));
      reconnectBtn.disabled = Boolean(device.online);
      if (device.online) reconnectBtn.title = t('devices.onlineNoReconnect');
      actions.appendChild(reconnectBtn);
    } else {
      actions.appendChild(button(t('devices.deleteRecord'), 'secondary', async () => {
        if (!await confirmAction(t('devices.deleteTitle'), t('devices.deleteDesc', { name: device.name }))) return;
        await api(`devices/${device.id}/delete`, {});
        notice(t('devices.deleteDone', { name: device.name }));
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
    hint.textContent = t(installService ? 'dlg.start.step2CopiedSvc' : 'dlg.start.step2Copied');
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
      deviceName: typeof parsed.deviceName === 'string' && parsed.deviceName ? parsed.deviceName : t('onboard.defaultName'),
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
    deviceName: deviceName || (existing?.deviceId === deviceId ? existing.deviceName : t('onboard.defaultName')),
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
  toggle.textContent = t(open ? 'devices.collapseGuide' : 'devices.expandGuide');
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
      notice(t('onboard.onlineNotice', { name: trackedDevice.name }), false, { autoHideMs: 5000 });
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
  const displayName = device?.name || pending?.deviceName || tracker.deviceName || t('onboard.defaultName');
  const readOnlyPrompt = t('onboard.readOnlyPrompt', { name: displayName });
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
    step1 = makeStep('1', t('onboard.step1Title'), 'error', t('devices.statusRevoked'), t('onboard.step1Revoked'));
  } else if (device || pending) {
    step1 = makeStep('1', t('onboard.step1Title'), 'done', t('onboard.badgeDone'), t('onboard.step1Done', { name: displayName }));
  } else {
    step1 = makeStep('1', t('onboard.step1Title'), 'error', t('onboard.badgeNotFound'), t('onboard.step1Missing'));
  }

  let step2;
  if (device?.revoked) {
    step2 = makeStep('2', t('onboard.step2Title'), 'error', t('devices.statusRevoked'), t('onboard.step2Revoked'));
  } else if (device && device.online) {
    step2 = makeStep('2', t('onboard.step2Title'), 'done', t('devices.statusOnline'), t('onboard.step2Online', { name: displayName }));
  } else if (!device && pending) {
    step2 = makeStep('2', t('onboard.step2Title'), 'active', t('onboard.badgeConnecting'), t('onboard.step2Connecting'));
  } else if (device && !device.online) {
    step2 = makeStep('2', t('onboard.step2Title'), 'error', t('devices.statusOffline'), t('onboard.step2Offline'));
  } else {
    step2 = makeStep('2', t('onboard.step2Title'), 'pending', t('onboard.badgePending'), t('onboard.step2Pending'));
  }

  let step3;
  const lastCall = summary.lastCall;
  const failureStates = new Set(['failed', 'denied', 'timed_out', 'interrupted', 'cancelled']);
  if (summary.firstSucceededAt) {
    step3 = makeStep(
      '3',
      t('onboard.step3Title'),
      'done',
      t('onboard.badgeDone'),
      t('onboard.step3Done', { time: formatTime(summary.firstSucceededAt), tool: summary.firstSucceededTool || 'MCP' })
    );
  } else if (lastCall?.status === 'awaiting_approval') {
    step3 = makeStep('3', t('onboard.step3Title'), 'error', t('taskStatus.awaiting_approval'), t('onboard.step3Approval', { tool: lastCall.tool }));
  } else if (lastCall && failureStates.has(lastCall.status)) {
    const statusLabel = getTaskStatusLabel(lastCall.status) || lastCall.status;
    step3 = makeStep('3', t('onboard.step3Title'), 'error', statusLabel, t('onboard.step3Fail', { tool: lastCall.tool, status: statusLabel }));
  } else if (device && !device.revoked && device.online && state.oauthClientCount === 0) {
    step3 = makeStep('3', t('onboard.step3Title'), 'active', t('onboard.badgeNeedClient'), t('onboard.step3NoClient'));
  } else if (device && !device.revoked && device.online) {
    step3 = makeStep('3', t('onboard.step3Title'), 'active', t('onboard.badgeVerify'), t('onboard.step3Ready'));
  } else {
    step3 = makeStep('3', t('onboard.step3Title'), 'pending', t('onboard.badgeWaiting'), t('onboard.step3Waiting'));
  }

  const head = node('div', 'onboarding-head');
  const titleWrap = node('div', '');
  titleWrap.append(
    node('h2', '', t('onboard.title', { name: displayName })),
    node('p', '', t('onboard.subtitle'))
  );
  const dismissLabel = summary.firstSucceededAt ? t('onboard.doneBtn') : t('onboard.skipBtn');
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
      node('strong', '', t('onboard.diagMissingTitle')),
      node('p', '', t('onboard.diagMissingBody'))
    );
    diagActions.append(
      button(t('onboard.reAddBtn'), 'primary', () => openDeviceDialog({ mode: 'add' })),
      button(t('onboard.dismissBtn'), 'secondary', () => dismissDeviceOnboarding())
    );
  } else if (device?.revoked) {
    diag.classList.add('is-error');
    diag.append(
      node('strong', '', t('onboard.diagRevokedTitle')),
      node('p', '', t('onboard.diagRevokedBody'))
    );
    diagActions.append(
      button(t('onboard.reAddBtn'), 'primary', () => openDeviceDialog({ mode: 'add' })),
      button(t('onboard.dismissBtn'), 'secondary', () => dismissDeviceOnboarding())
    );
  } else if (!device && pending) {
    diag.append(
      node('strong', '', t('onboard.diagPendingTitle')),
      node('p', '', t('onboard.diagPendingBody', { name: displayName, time: formatTime(pending.expiresAt) }))
    );
    diagActions.append(button(t('onboard.refreshStatus'), 'secondary', () => act(refreshHandler)));
  } else if (device && !device.online) {
    diag.classList.add('is-error');
    diag.append(
      node('strong', '', t('onboard.diagOfflineTitle', { name: displayName })),
      node('p', '', t('onboard.diagOfflineBody'))
    );
    diagActions.append(button(t('onboard.reconnectDevice'), 'primary', () => openDeviceDialog({ mode: 'reconnect', device })));
  } else if (summary.firstSucceededAt) {
    diag.classList.add('is-success');
    diag.append(
      node('strong', '', t('onboard.diagDoneTitle', { name: displayName })),
      node('p', '', t('onboard.diagDoneBody', { tool: summary.firstSucceededTool || 'MCP' }))
    );
    diagActions.append(button(t('onboard.doneBtn'), 'primary', () => dismissDeviceOnboarding()));
  } else if (lastCall?.status === 'awaiting_approval') {
    diag.classList.add('is-warn');
    diag.append(
      node('strong', '', t('onboard.diagApprovalTitle', { tool: lastCall.tool })),
      node('p', '', lastCall.errorSummary
        ? t('onboard.diagApprovalBodyErr', { err: lastCall.errorSummary })
        : t('onboard.diagApprovalBody'))
    );
    diagActions.append(
      button(t('onboard.goApprove'), 'primary', () => act(() => taskHandlers.openRemoteApproval(lastCall.taskId))),
      button(t('onboard.copyTestPrompt'), 'secondary', () => copyText(readOnlyPrompt, t('onboard.testPromptCopied')))
    );
  } else if (lastCall && failureStates.has(lastCall.status)) {
    const statusLabel = getTaskStatusLabel(lastCall.status) || lastCall.status;
    diag.classList.add('is-error');
    diag.append(
      node('strong', '', t('onboard.diagFailTitle', { status: statusLabel })),
      node('p', '', lastCall.errorSummary
        ? t('onboard.diagFailBodyErr', { tool: lastCall.tool, err: lastCall.errorSummary })
        : t('onboard.diagFailBody', { tool: lastCall.tool, status: statusLabel }))
    );
    diagActions.append(
      button(t('onboard.viewTaskDetail'), 'primary', () => act(() => taskHandlers.openTask(lastCall.taskId))),
      button(t('onboard.copyTestPrompt'), 'secondary', () => copyText(readOnlyPrompt, t('onboard.testPromptCopied')))
    );
  } else if (state.oauthClientCount === 0) {
    diag.classList.add('is-warn');
    diag.append(
      node('strong', '', t('onboard.diagNoClientTitle')),
      node('p', '', t('onboard.diagNoClientBody'))
    );
    diagActions.append(
      button(t('devices.copyMcpUrl'), 'primary', () => copyText(mcpUrl, t('devices.mcpUrlCopied'))),
      button(t('onboard.viewSteps'), 'secondary', () => {
        setClientGuide(true);
        byId('toggle-client-connect').focus({ preventScroll: true });
        document.querySelector('.client-tab[data-client-tab="chatgpt"]')?.click();
        byId('client-connect-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      })
    );
  } else {
    diag.append(
      node('strong', '', t('onboard.diagReadyTitle')),
      node('p', '', t('onboard.diagReadyBody', { prompt: readOnlyPrompt }))
    );
    diagActions.append(
      button(t('onboard.copyTestPrompt'), 'primary', () => copyText(readOnlyPrompt, t('onboard.testPromptCopied'))),
      button(t('onboard.refreshStatus'), 'secondary', () => act(refreshHandler))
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
          notice(t('onboard.reconnectedNotice', { name: target.name }));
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
            watchStatus.textContent = t('onboard.pairedNotice', { name: bound.name });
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
          notice(t('onboard.newOnlineNotice', { name: target.name }), false, { autoHideMs: 6000 });
        }
      }
    } catch { /* ignore transient poll errors */ }
  }, 2500);
}

export function openDeviceDialog({ mode = 'add', device = null } = {}) {
  const isReconnect = mode === 'reconnect' && device;
  byId('start-device-title').textContent = isReconnect ? t('dlg.start.titleReconnect', { name: device.name }) : t('dlg.start.titleAdd');
  byId('start-device-sub').textContent = isReconnect
    ? t('dlg.start.subReconnect', { name: device.name })
    : t('dlg.start.subAdd');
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

export function syncVerifyCodeSlotLabels() {
  getCodeSlots().forEach((slot, idx) => {
    slot.setAttribute('aria-label', t('dlg.verify.slotAria', { n: idx + 1 }));
  });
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
    byId('verify-error').textContent = t('dlg.verify.incompleteCode');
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
      wsEl.textContent = info.workspace ? t('approval.workspace', { path: info.workspace }) : '';
    }
    byId('verify-expiry').textContent = t('dlg.pair.expiry', { time: formatTime(info.expiresAt) });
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
      beginDeviceOnboarding(res.deviceId, res.deviceName || t('onboard.defaultName'));
    }
    notice(t('dlg.verify.approvedNotice', { name: res.deviceName }), false, { persist: true });
  } else {
    notice(t('dlg.verify.deniedNotice', { name: res.deviceName }));
  }
  await refreshHandler();
}
