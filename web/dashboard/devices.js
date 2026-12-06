import { ONBOARDING_STORAGE_KEY, capabilityNames, approvalModeLabels, remoteApprovalModeLabels, capabilityProfiles, permissionPresets, platformNames, labels, state } from './state.js';
import { byId, node, button, notice, api, act, formatTime, relativeTime, formatUptime, detectOS, copyText, confirmAction } from './core.js';

let refreshHandler = async () => {};
let taskHandlers = {
  openTask: async () => {},
  openRemoteApproval: async () => {}
};

export function setDevicesRefreshHandler(fn) {
  refreshHandler = typeof fn === 'function' ? fn : async () => {};
}

export function setDevicesTaskHandlers(handlers = {}) {
  taskHandlers = {
    openTask: typeof handlers.openTask === 'function' ? handlers.openTask : async () => {},
    openRemoteApproval: typeof handlers.openRemoteApproval === 'function' ? handlers.openRemoteApproval : async () => {}
  };
}

export function resolveDevicePreset(device) {
  const caps = Array.isArray(device.capabilities) ? device.capabilities : [];
  if (!caps.some(c => c !== 'read')) return 'readonly';
  if (device.approvalMode === 'exec-only' || device.approvalMode === 'strict') return 'safe';
  return 'full';
}

export function resolveCapabilityProfile(device) {
  const caps = Array.isArray(device.capabilities) ? device.capabilities : [];
  if (caps.includes('exec')) return 'full';
  if (caps.includes('write')) return 'readwrite';
  return 'readonly';
}

export function formatCapabilities(caps) {
  if (!Array.isArray(caps) || !caps.length) return '读取';
  return caps.map(cap => capabilityNames[cap] || cap).join(' / ');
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
    return { outdated: true, badgeText: `需升级 · 最新 v${gwVersion}`, status: 'legacy' };
  }
  const pa = parseSemverParts(agentVersion);
  const pb = parseSemverParts(gwVersion);
  const cmp = compareSemverStrings(agentVersion, gwVersion);
  if (!pa || !pb || cmp === null) return { outdated: false, badgeText: '', status: 'unknown' };
  if (cmp >= 0) return { outdated: false, badgeText: '', status: cmp === 0 ? 'current' : 'ahead' };
  if (pa.major !== pb.major || pa.minor !== pb.minor) {
    return { outdated: true, badgeText: `需升级 · 最新 v${gwVersion}`, status: 'minor_or_major_behind' };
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

  if (!device.revoked) {
    const controlsSec = node('div', 'policy-section');
    controlsSec.appendChild(node('div', 'policy-section-label', '能力范围与高级审批设置（独立于上方审批模式，不会扩大只读上限）'));
    const grid = node('div', 'policy-controls-grid');

    const capField = node('div', 'policy-control-field');
    const capLabel = node('label', '', '设备能力范围');
    const capSelect = document.createElement('select');
    capSelect.className = 'approval-select';
    capSelect.setAttribute('aria-label', `${device.name} 设备能力范围`);
    for (const [key, item] of Object.entries(capabilityProfiles)) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = item.label;
      capSelect.appendChild(opt);
    }
    const currentCapKey = resolveCapabilityProfile(device);
    capSelect.value = currentCapKey;
    capSelect.addEventListener('change', async () => {
      const nextKey = capSelect.value;
      const profile = capabilityProfiles[nextKey] || capabilityProfiles.readonly;
      capSelect.disabled = true;
      try {
        await api(`devices/${device.id}/policy`, {
          capabilities: profile.capabilities,
          approvalMode: device.approvalMode || 'client',
          remoteApprovalMode: device.remoteApprovalMode || 'full'
        });
        notice(
          device.online
            ? `已将「${device.name}」能力范围调整为「${profile.label}」。`
            : `已保存「${device.name}」能力范围（等待设备上线同步后完全生效；服务端已按新边界拦截）。`
        );
        await refreshHandler();
      } catch (err) {
        capSelect.value = currentCapKey;
        notice(err.message, true);
      } finally {
        capSelect.disabled = false;
      }
    });
    capField.append(capLabel, capSelect);
    grid.appendChild(capField);
    controlsSec.appendChild(grid);

    const advDetails = node('details', 'advanced-settings-box');
    const advSummary = node('summary', '', '高级设置：本机终端二次确认与已记住放行规则');
    advDetails.appendChild(advSummary);

    const localField = node('div', 'policy-control-field');
    localField.appendChild(node('label', '', '本机终端二次确认（传统模式，默认关闭；无终端服务模式请保持关闭）'));
    const localSelect = document.createElement('select');
    localSelect.className = 'approval-select';
    localSelect.setAttribute('aria-label', `${device.name} 本机终端确认`);
    for (const [val, labelText] of Object.entries(approvalModeLabels)) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = labelText;
      localSelect.appendChild(opt);
    }
    const currentLocalMode = device.approvalMode || 'client';
    localSelect.value = currentLocalMode;
    localSelect.addEventListener('change', async () => {
      const nextMode = localSelect.value;
      localSelect.disabled = true;
      try {
        await api(`devices/${device.id}/policy`, {
          capabilities: Array.isArray(device.capabilities) && device.capabilities.length ? device.capabilities : ['read'],
          approvalMode: nextMode,
          remoteApprovalMode: device.remoteApprovalMode || 'full'
        });
        notice(`已更新「${device.name}」本机终端确认设置：${approvalModeLabels[nextMode] || nextMode}。`);
        await refreshHandler();
      } catch (err) {
        localSelect.value = currentLocalMode;
        notice(err.message, true);
      } finally {
        localSelect.disabled = false;
      }
    });
    localField.appendChild(localSelect);
    advDetails.appendChild(localField);

    const rulesWrap = node('div', 'policy-section');
    const rules = Array.isArray(device.approvalRules) ? device.approvalRules : [];
    rulesWrap.appendChild(node('div', 'policy-section-label', `「帮我审批」已记住放行规则（共 ${rules.length} 条）`));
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
      rulesWrap.appendChild(node('p', 'subtle', '暂无已记住规则。在「帮我审批」模式下批准写操作或简单命令时，可勾选记住此规则。'));
    }
    advDetails.appendChild(rulesWrap);
    controlsSec.appendChild(advDetails);
    drawer.appendChild(controlsSec);
  }

  const head = node('div', 'policy-drawer-head');
  const titleWrap = node('div', 'policy-drawer-title');
  titleWrap.append(
    node('strong', '', '本机安全策略边界'),
    node('span', 'pill', '仅本机生效 · 控制台只读')
  );
  head.appendChild(titleWrap);
  if (device.policy?.updatedAt) {
    head.appendChild(node('span', 'subtle', `同步于 ${formatTime(device.policy.updatedAt)}`));
  }
  drawer.appendChild(head);

  const policy = device.policy;
  if (policy) {
    const wsSec = node('div', 'policy-section');
    wsSec.appendChild(node('div', 'policy-section-label', '工作区根目录（workspace）'));
    const wsRow = node('div', 'policy-path-row');
    wsRow.appendChild(node('code', 'policy-path-code', policy.workspace));
    wsRow.appendChild(button('复制', 'text-button', () => copyText(policy.workspace, '已复制工作区路径。')));
    wsSec.appendChild(wsRow);
    drawer.appendChild(wsSec);

    const dirs = Array.isArray(policy.allowedDirectories) && policy.allowedDirectories.length
      ? policy.allowedDirectories
      : [policy.workspace];
    const dirSec = node('div', 'policy-section');
    dirSec.appendChild(node('div', 'policy-section-label', `允许访问目录（allowedDirectories · ${dirs.length}，仅限工作区目录内）`));
    const dirList = node('div', 'policy-dir-list');
    for (const dir of dirs) {
      dirList.appendChild(node('code', 'policy-path-code', dir));
    }
    dirSec.appendChild(dirList);
    drawer.appendChild(dirSec);

    const totalBlocked = Number(policy.blockedCommandsCount ?? 0);
    const preview = Array.isArray(policy.blockedCommandsPreview) ? policy.blockedCommandsPreview : [];
    const cmdSec = node('div', 'policy-section');
    cmdSec.appendChild(node('div', 'policy-section-label', `拦截命令（blockedCommands · 共 ${totalBlocked} 项）`));
    if (preview.length) {
      const cmdList = node('div', 'policy-cmd-list');
      for (const cmd of preview) {
        cmdList.appendChild(node('code', 'policy-cmd-chip', cmd));
      }
      if (totalBlocked > preview.length) {
        cmdList.appendChild(node('span', 'pill', `+ 其余 ${totalBlocked - preview.length} 项`));
      }
      cmdSec.appendChild(cmdList);
    } else {
      cmdSec.appendChild(node('p', 'subtle', '未配置拦截命令（可在本机 core/config.json 中设置 blockedCommands）。'));
    }
    drawer.appendChild(cmdSec);

    const capSec = node('div', 'policy-section');
    capSec.appendChild(node('div', 'policy-section-label', '本机生效能力与审批（capabilities / approvalMode）'));
    const capRow = node('div', 'policy-cap-row');
    for (const cap of (Array.isArray(policy.capabilities) ? policy.capabilities : device.capabilities || ['read'])) {
      capRow.appendChild(node('span', 'pill online', capabilityNames[cap] || cap));
    }
    const modeKey = policy.approvalMode || device.approvalMode || 'client';
    capRow.appendChild(node('span', 'pill', `审批策略：${approvalModeLabels[modeKey] || modeKey}`));
    capSec.appendChild(capRow);
    drawer.appendChild(capSec);
  } else {
    drawer.appendChild(node('p', 'subtle', '设备上线并完成同步后，将在此只读展示本机工作区、allowedDirectories 与 blockedCommands 策略边界。'));
  }

  const guide = node('div', 'policy-guide');
  guide.appendChild(node('strong', '', '本地修改指引（控制台只读，禁止远端放宽本机边界）'));
  const steps = node('ol', 'steps');
  steps.append(
    node('li', '', '修改工作区目录：编辑本机 ~/.remote-command/agent.json（或 --config 指定的配置文件）中的 workspace 字段并重启 Agent。'),
    node('li', '', '调整 allowedDirectories / blockedCommands：编辑本机 <stateDir>/core/config.json（默认 ~/.remote-command/device/core/config.json），保存后 Desktop Commander 自动热重载并在下次同步时刷新展示。')
  );
  guide.appendChild(steps);
  drawer.appendChild(guide);

  return drawer;
}

export function renderDevices({ preserveEditing = false } = {}) {
  const container = byId('devices');
  if (preserveEditing && container.querySelector('.approval-select:focus, .approval-select[data-saving="1"]')) {
    state.deferredDeviceRender = true;
    return;
  }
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
    ? `${onlineCount} 台在线 · 共 ${activeCount} 台已配对设备`
    : '还没有配对设备，点击右上角「+ 添加设备」开始。';
  byId('device-filters').hidden = state.devices.length < 4;

  const query = byId('device-search').value.trim().toLowerCase();
  const statusFilter = byId('device-status').value;
  const visible = state.devices.filter(d => {
    if (statusFilter === 'online' && !d.online) return false;
    if (statusFilter === 'offline' && (d.online || d.revoked)) return false;
    if (statusFilter === 'revoked' && !d.revoked) return false;
    if (query && !d.name.toLowerCase().includes(query) && !d.id.toLowerCase().includes(query)) return false;
    return true;
  });

  if (!visible.length) {
    container.appendChild(node('div', 'empty-state', state.devices.length ? '没有匹配的设备。' : '点击「+ 添加设备」，在目标电脑运行一行命令即可连接。'));
    return;
  }

  for (const device of visible) {
    const item = node('div', 'device-item');
    const row = node('div', 'device-row');
    const main = node('div', 'device-main');
    main.appendChild(node('span', 'status-dot' + (device.online ? ' online' : '')));

    const info = node('div', 'device-info');
    const title = node('div', 'device-name');
    title.appendChild(node('span', '', device.name));
    if (device.platform) title.appendChild(node('span', 'pill', platformNames[device.platform] || device.platform));
    if (device.agentVersion) {
      title.appendChild(node('span', 'pill version-pill', `v${device.agentVersion}`));
    } else if (!device.revoked && device.lastSeen) {
      title.appendChild(node('span', 'pill version-pill', '旧版 Agent'));
    }
    const verStatus = !device.revoked ? evaluateDeviceVersion(device.agentVersion, state.gatewayVersion, Boolean(device.lastSeen)) : { outdated: false, badgeText: '', status: 'unknown' };
    if (verStatus.outdated && verStatus.badgeText) {
      title.appendChild(node('span', 'pill version-outdated', verStatus.badgeText));
    }
    title.appendChild(node('span', 'pill ' + (device.revoked ? 'revoked' : device.online ? 'online' : ''), device.revoked ? '已撤销' : device.online ? 'Online' : 'Offline'));
    if (!device.revoked) {
      const synced = device.policySyncStatus === 'synced';
      title.appendChild(node('span', 'pill ' + (synced ? 'sync-pill-synced' : 'sync-pill-pending'), synced ? '已生效' : '等待设备同步'));
    }
    info.appendChild(title);

    const remoteModeKey = device.remoteApprovalMode || 'full';
    const remoteModeLabel = remoteApprovalModeLabels[remoteModeKey] || '完全访问';
    const capProfileKey = resolveCapabilityProfile(device);
    const capProfileLabel = capabilityProfiles[capProfileKey]?.label || formatCapabilities(device.capabilities);
    const seenText = device.online ? '当前在线' : `最后在线 ${relativeTime(device.lastSeen)}`;
    info.appendChild(node('div', 'device-meta', `${seenText} · 审批模式：${remoteModeLabel} · 能力：${capProfileLabel}`));

    if (verStatus.outdated && state.gatewayVersion) {
      const upgradeCmd = buildDeviceUpgradeCommand(device);
      const upgradeBar = node('div', 'device-upgrade-bar');
      const hint = device.agentVersion
        ? `当前 Agent v${device.agentVersion} 低于网关 v${state.gatewayVersion}，请在本机运行：`
        : `该设备尚未上报版本号（网关最新 v${state.gatewayVersion}），请在本机重新安装升级：`;
      upgradeBar.append(
        node('span', 'upgrade-hint', hint),
        node('code', 'upgrade-cmd-code', upgradeCmd),
        button('复制升级命令', 'text-button', () => copyText(upgradeCmd, '已复制升级命令。'))
      );
      info.appendChild(upgradeBar);
    }

    if (device.policy) {
      const p = device.policy;
      const summary = node('div', 'device-policy-summary');
      const wsPill = node('code', 'policy-ws-pill', p.workspace);
      wsPill.title = `工作区：${p.workspace}`;
      summary.append(
        wsPill,
        node('span', '', `允许目录 ${Array.isArray(p.allowedDirectories) ? p.allowedDirectories.length : 1}`),
        node('span', '', `拦截命令 ${Number(p.blockedCommandsCount ?? 0)}`),
        node('span', '', `本机生效 ${formatCapabilities(p.capabilities)}`)
      );
      info.appendChild(summary);
    } else if (!device.revoked) {
      info.appendChild(node('div', 'device-policy-summary subtle', '安全策略：等待设备上线同步（工作区与拦截命令仅在本机生效）'));
    }
    if (!device.revoked && !device.online) {
      const hintBox = node('details', 'offline-troubleshoot');
      if (state.expandedTroubleshootDevices.has(device.id)) hintBox.open = true;
      hintBox.addEventListener('toggle', () => {
        if (hintBox.open) state.expandedTroubleshootDevices.add(device.id);
        else state.expandedTroubleshootDevices.delete(device.id);
      });
      hintBox.appendChild(node('summary', '', '离线排查指引'));
      const list = node('ol', 'offline-troubleshoot-list');
      const li1 = node('li', '', '在本机查看运行或服务状态：');
      li1.appendChild(node('code', '', 'remote-command status'));
      const li2 = node('li', '', '生成终端自检与修复建议（不含凭据）：');
      li2.appendChild(node('code', '', 'remote-command remote --report'));
      const li3 = node('li', '', '确认目标电脑未休眠，且能正常访问当前 Gateway 地址；需要恢复连接可点击右侧「重连」。');
      list.append(li1, li2, li3);
      const foot = node('div', 'offline-troubleshoot-foot');
      foot.appendChild(button('复制 --report 诊断命令', 'secondary', () => copyText('remote-command remote --report', '已复制诊断自检命令。')));
      hintBox.append(list, foot);
      info.appendChild(hintBox);
    }
    main.appendChild(info);

    const actions = node('div', 'device-actions');
    const expanded = state.expandedPolicyDevices.has(device.id);
    if (!device.revoked || device.policy) {
      const policyBtn = button(expanded ? '收起策略' : '安全策略', 'secondary', () => {
        if (state.expandedPolicyDevices.has(device.id)) state.expandedPolicyDevices.delete(device.id);
        else state.expandedPolicyDevices.add(device.id);
        renderDevices();
      });
      policyBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      actions.appendChild(policyBtn);
    }
    if (!device.revoked) {
      const modeSelect = document.createElement('select');
      modeSelect.className = 'approval-select';
      modeSelect.setAttribute('aria-label', `${device.name} 审批模式`);
      for (const [val, labelText] of Object.entries(remoteApprovalModeLabels)) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = labelText;
        modeSelect.appendChild(opt);
      }
      modeSelect.value = remoteModeKey;
      modeSelect.addEventListener('blur', () => {
        if (state.deferredDeviceRender && modeSelect.dataset.saving !== '1') {
          renderDevices();
        }
      });
      modeSelect.addEventListener('change', async () => {
        const nextMode = modeSelect.value;
        modeSelect.dataset.saving = '1';
        modeSelect.disabled = true;
        try {
          await api(`devices/${device.id}/remote-approval-mode`, {
            remoteApprovalMode: nextMode
          });
          notice(`已将「${device.name}」审批模式切换为「${remoteApprovalModeLabels[nextMode] || nextMode}」（已即时生效，原有能力范围不变）。`);
          delete modeSelect.dataset.saving;
          modeSelect.disabled = false;
          await refreshHandler();
        } catch (err) {
          delete modeSelect.dataset.saving;
          modeSelect.disabled = false;
          modeSelect.value = remoteModeKey;
          notice(err.message, true);
        }
      });
      actions.appendChild(modeSelect);
      if (!device.online) {
        actions.appendChild(button('重连', 'primary', () => openDeviceDialog({ mode: 'reconnect', device })));
      }
      actions.appendChild(button('重命名', 'secondary', async () => {
        const renamed = await confirmAction('重命名设备', `修改「${device.name}」的显示名称。`, device.name);
        if (!renamed) return;
        await api(`devices/${device.id}/rename`, { name: renamed });
        notice('设备名称已更新。');
        await refreshHandler();
      }));
      actions.appendChild(button(device.online ? '撤销' : '移除', 'danger', async () => {
        if (!await confirmAction('撤销设备', `确认撤销「${device.name}」？撤销后需重新配对，进行中任务将中断。`)) return;
        await api(`devices/${device.id}/revoke`, {});
        notice(`已撤销设备「${device.name}」。`);
        await refreshHandler();
      }));
    } else {
      actions.appendChild(button('删除记录', 'secondary', async () => {
        if (!await confirmAction('删除已撤销设备', `确认彻底移除「${device.name}」的已撤销设备记录？保留的历史任务与审计日志不受影响。`)) return;
        await api(`devices/${device.id}/delete`, {});
        notice(`已移除设备记录「${device.name}」。`);
        await refreshHandler();
      }));
    }
    row.append(main, actions);
    item.appendChild(row);
    if (expanded) {
      item.appendChild(renderDevicePolicyDrawer(device));
    }
    container.appendChild(item);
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
      ? '已复制！请在目标电脑终端（或 PowerShell）粘贴回车并完成浏览器配对，随后将自动注册并启动后台常驻服务。'
      : '已复制！请打开目标电脑的终端（或 PowerShell），粘贴并按回车运行，保持窗口开启。';
  }
}

export function setDialogOS(os) {
  document.querySelectorAll('.os-tab').forEach(btn => btn.classList.toggle('active', btn.dataset.os === os));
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
  const healthPill = byId('gateway-health-pill');
  if (healthPill) {
    healthPill.hidden = true;
    healthPill.textContent = '';
  }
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

export function renderGatewayHealthPill() {
  const pill = byId('gateway-health-pill');
  if (!pill) return;
  const h = state.gatewayHealth;
  if (!h) {
    pill.hidden = true;
    return;
  }
  const ok = h.status === 'ok' && h.dbOk !== false;
  pill.className = 'pill ' + (ok ? 'online' : 'revoked');
  pill.textContent = `Gateway ${ok ? '正常' : '异常'} · v${h.version || state.gatewayVersion || '—'} · 运行 ${formatUptime(h.uptimeSec)}`;
  pill.hidden = false;
}

export function applyOverviewDevicesState(overview, { notifyOnline = true } = {}) {
  state.devices = Array.isArray(overview.devices) ? overview.devices : [];
  state.oauthClientCount = Number(overview.oauthClientCount ?? 0);
  state.pendingEnrollments = Array.isArray(overview.pendingEnrollments) ? overview.pendingEnrollments : [];
  state.deviceOnboarding = overview.deviceOnboarding && typeof overview.deviceOnboarding === 'object' ? overview.deviceOnboarding : {};
  state.gatewayHealth = overview.gatewayHealth && typeof overview.gatewayHealth === 'object' ? overview.gatewayHealth : null;
  renderGatewayHealthPill();
  renderDevices({ preserveEditing: true });

  const tracker = state.onboardingTracker;
  if (tracker && !tracker.dismissed && tracker.userId === state.currentSession?.userId) {
    const trackedDevice = state.devices.find(d => d.id === tracker.deviceId);
    if (trackedDevice?.name && trackedDevice.name !== tracker.deviceName) {
      saveOnboardingTracker({ ...tracker, deviceName: trackedDevice.name });
    }
    if (notifyOnline && trackedDevice && !trackedDevice.revoked && trackedDevice.online && !tracker.onlineNotified) {
      saveOnboardingTracker({ ...state.onboardingTracker, onlineNotified: true });
      notice(`设备「${trackedDevice.name}」已成功上线！可在上方进度卡片完成 ChatGPT 首次调用验证（可跳过）。`, false, { autoHideMs: 5000 });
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
    step1 = makeStep('1', '已配对', 'error', '已撤销', '该设备已被撤销，无法继续接入。');
  } else if (device || pending) {
    step1 = makeStep('1', '已配对', 'done', '已完成', `设备「${displayName}」已完成配对授权。`);
  } else {
    step1 = makeStep('1', '已配对', 'error', '未找到', '配对已过期或设备记录已移除。');
  }

  let step2;
  if (device?.revoked) {
    step2 = makeStep('2', '该设备在线', 'error', '已停止', '设备已撤销，需重新添加并配对。');
  } else if (device && device.online) {
    step2 = makeStep('2', '该设备在线', 'done', '在线', `设备「${displayName}」已上报心跳并处于在线状态。`);
  } else if (!device && pending) {
    step2 = makeStep('2', '该设备在线', 'active', '等待心跳', '等待目标设备拉取凭据并发送首次心跳上线。');
  } else if (device && !device.online) {
    step2 = makeStep('2', '该设备在线', 'error', '离线', '设备当前离线，请检查本机 Agent 进程或重连。');
  } else {
    step2 = makeStep('2', '该设备在线', 'pending', '待上线', '等待设备完成配对并上报在线心跳。');
  }

  let step3;
  const lastCall = summary.lastCall;
  const failureStates = new Set(['failed', 'denied', 'timed_out', 'interrupted', 'cancelled']);
  if (summary.firstSucceededAt) {
    step3 = makeStep(
      '3',
      'ChatGPT 首次调用',
      'done',
      '已成功',
      `已于 ${formatTime(summary.firstSucceededAt)} 通过 ${summary.firstSucceededTool || 'MCP'} 完成首次调用。`
    );
  } else if (lastCall?.status === 'awaiting_approval') {
    step3 = makeStep('3', 'ChatGPT 首次调用', 'error', '待审批', `调用「${lastCall.tool}」正在等待远端审批。`);
  } else if (lastCall && failureStates.has(lastCall.status)) {
    const statusLabel = labels[lastCall.status] || lastCall.status;
    step3 = makeStep('3', 'ChatGPT 首次调用', 'error', statusLabel, `最近一次调用（${lastCall.tool}）状态：${statusLabel}。`);
  } else if (device && !device.revoked && device.online && state.oauthClientCount === 0) {
    step3 = makeStep('3', 'ChatGPT 首次调用', 'active', '待授权', '尚未检测到已授权 AI 客户端，请先完成 OAuth 连接。');
  } else if (device && !device.revoked && device.online) {
    step3 = makeStep('3', 'ChatGPT 首次调用', 'active', '待调用', '请在 ChatGPT 中复制下方只读测试指令发起首次调用。');
  } else {
    step3 = makeStep('3', 'ChatGPT 首次调用', 'pending', '等待中', '设备在线后即可在 ChatGPT 中验证首次只读调用。');
  }

  const head = node('div', 'onboarding-head');
  const titleWrap = node('div', '');
  titleWrap.append(
    node('h2', '', `新设备接入验证：${displayName}`),
    node('p', '', `仅追踪当前设备（ID: ${tracker.deviceId.slice(0, 8)}…），其他已在线设备的连接或调用不会误推进此进度。`)
  );
  const dismissLabel = summary.firstSucceededAt ? '完成并收起' : '跳过验证';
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
      node('strong', '', '原因：配对码已过期或设备记录不存在'),
      node('p', '', '请点击下方「重新添加设备」生成新的配对命令，或在设备恢复后重新配对。')
    );
    diagActions.append(
      button('重新添加设备', 'primary', () => openDeviceDialog({ mode: 'add' })),
      button('关闭提示', 'secondary', () => dismissDeviceOnboarding())
    );
  } else if (device?.revoked) {
    diag.classList.add('is-error');
    diag.append(
      node('strong', '', '原因：该设备已被撤销'),
      node('p', '', '已撤销设备的凭据永久失效，如需继续使用请重新添加设备。')
    );
    diagActions.append(
      button('重新添加设备', 'primary', () => openDeviceDialog({ mode: 'add' })),
      button('关闭提示', 'secondary', () => dismissDeviceOnboarding())
    );
  } else if (!device && pending) {
    diag.append(
      node('strong', '', '下一步：等待目标设备完成初始化并发送心跳'),
      node('p', '', `已批准「${displayName}」的配对请求，请保持目标电脑终端窗口运行（有效期至 ${formatTime(pending.expiresAt)}），页面每 5 秒自动检测上线。`)
    );
    diagActions.append(button('立即刷新状态', 'secondary', () => act(refreshHandler)));
  } else if (device && !device.online) {
    diag.classList.add('is-error');
    diag.append(
      node('strong', '', `原因：设备「${displayName}」当前离线`),
      node('p', '', 'ChatGPT 无法向离线设备派发工具调用。请确认目标电脑的 Remote Agent 终端或后台常驻服务正在运行。')
    );
    diagActions.append(button('重新连接该设备', 'primary', () => openDeviceDialog({ mode: 'reconnect', device })));
  } else if (summary.firstSucceededAt) {
    diag.classList.add('is-success');
    diag.append(
      node('strong', '', `验证通过：设备「${displayName}」已准备好配合 ChatGPT 使用`),
      node('p', '', `已确认该设备成功执行首次调用（${summary.firstSucceededTool || 'MCP'}），你现在可以直接在 ChatGPT 中开展工作或收起此卡片。`)
    );
    diagActions.append(button('完成并收起', 'primary', () => dismissDeviceOnboarding()));
  } else if (lastCall?.status === 'awaiting_approval') {
    diag.classList.add('is-warn');
    diag.append(
      node('strong', '', `下一步：调用「${lastCall.tool}」正在等待远端审批`),
      node('p', '', lastCall.errorSummary
        ? `设备处于请求批准/帮我审批模式，批准后该调用将自动执行：${lastCall.errorSummary}`
        : '设备处于请求批准/帮我审批模式，请先批准本次工具调用以完成首次验证。')
    );
    diagActions.append(
      button('前往审批', 'primary', () => act(() => taskHandlers.openRemoteApproval(lastCall.taskId))),
      button('复制只读验证 Prompt', 'secondary', () => copyText(readOnlyPrompt, '已复制新设备只读验证 Prompt。'))
    );
  } else if (lastCall && failureStates.has(lastCall.status)) {
    const statusLabel = labels[lastCall.status] || lastCall.status;
    diag.classList.add('is-error');
    diag.append(
      node('strong', '', `原因：ChatGPT 首次调用未能完成（${statusLabel}）`),
      node('p', '', lastCall.errorSummary
        ? `工具 ${lastCall.tool} 返回：${lastCall.errorSummary}`
        : `工具 ${lastCall.tool} 执行结果为「${statusLabel}」，请查看任务详情核对工作区路径或设备权限设置。`)
    );
    diagActions.append(
      button('查看任务详情', 'primary', () => act(() => taskHandlers.openTask(lastCall.taskId))),
      button('复制只读验证 Prompt', 'secondary', () => copyText(readOnlyPrompt, '已复制新设备只读验证 Prompt。'))
    );
  } else if (state.oauthClientCount === 0) {
    diag.classList.add('is-warn');
    diag.append(
      node('strong', '', '下一步：尚未检测到已授权的 ChatGPT / MCP 客户端'),
      node('p', '', '设备已在线，但当前账号还没有活跃的 OAuth 客户端连接。请在 ChatGPT 中添加 Remote MCP Server URL 并完成一键 OAuth 授权。')
    );
    diagActions.append(
      button('复制 MCP Server URL', 'primary', () => copyText(mcpUrl, '已复制 MCP Server URL。')),
      button('查看 ChatGPT 连接步骤', 'secondary', () => {
        const drawer = byId('drawer-chatgpt');
        if (drawer) {
          drawer.hidden = false;
          const toggleBtn = document.querySelector('.client-toggle[data-target="drawer-chatgpt"]');
          if (toggleBtn) toggleBtn.textContent = '收起';
          drawer.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      })
    );
  } else {
    diag.append(
      node('strong', '', '下一步：让 ChatGPT 对这台新设备发起一次只读验证调用'),
      node('p', '', `推荐测试指令：「${readOnlyPrompt}」`)
    );
    diagActions.append(
      button('复制只读验证 Prompt', 'primary', () => copyText(readOnlyPrompt, '已复制新设备只读验证 Prompt。')),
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
          notice(`设备「${target.name}」已重新上线！`);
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
            watchStatus.textContent = `已检测到新设备「${bound.name}」完成配对，正在等待该设备发送首次心跳上线…`;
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
          notice(`新设备「${target.name}」已配对并上线！可在上方进度卡片完成 ChatGPT 首次调用验证（可跳过）。`, false, { autoHideMs: 6000 });
        }
      }
    } catch { /* ignore transient poll errors */ }
  }, 2500);
}

export function openDeviceDialog({ mode = 'add', device = null } = {}) {
  const isReconnect = mode === 'reconnect' && device;
  byId('start-device-title').textContent = isReconnect ? `重新连接 ${device.name}` : '连接新设备';
  byId('start-device-sub').textContent = isReconnect
    ? `在「${device.name}」的终端运行下方命令即可恢复在线，上线后此窗口会自动关闭。`
    : '选择目标电脑的操作系统，复制命令在终端运行即可自动配置环境并连接。';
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
  if (!raw) return;
  if (raw.length < 10) {
    resetVerificationPreview();
    byId('verify-error').textContent = '请输入完整的 10 位配对码。';
    return;
  }
  byId('verify-error').textContent = '';
  try {
    const info = await api('device-preview', { user_code: formatted });
    state.verifiedCode = formatted;
    byId('verify-host').textContent = info.deviceName;
    const wsEl = byId('verify-workspace');
    if (wsEl) {
      wsEl.hidden = !info.workspace;
      wsEl.textContent = info.workspace ? '工作区目录：' + info.workspace : '';
    }
    byId('verify-expiry').textContent = '有效期至 ' + formatTime(info.expiresAt);
    byId('verify-details').hidden = false;
    byId('verify-actions').hidden = false;
  } catch (err) {
    resetVerificationPreview();
    byId('verify-error').textContent = err.message;
  }
}

export async function submitDeviceDecision(approve) {
  if (!state.verifiedCode) return;
  const data = new FormData(byId('verify-form'));
  const remoteMode = (data.get('remoteApprovalMode') || 'full').toString();
  const capKey = (data.get('capabilityProfile') || 'full').toString();
  const profile = capabilityProfiles[capKey] || capabilityProfiles.full;
  const res = await api('device-verify', {
    user_code: state.verifiedCode,
    capabilities: profile.capabilities,
    approve,
    approvalMode: 'client',
    remoteApprovalMode: ['full', 'smart', 'ask'].includes(remoteMode) ? remoteMode : 'full'
  });
  byId('verify-dialog').close();
  if (approve) {
    if (res.deviceId) {
      beginDeviceOnboarding(res.deviceId, res.deviceName || '新设备');
    }
    notice(`已授权设备「${res.deviceName}」，等待该设备完成首次心跳上线。`, false, { persist: true });
  } else {
    notice(`已拒绝设备「${res.deviceName}」的配对请求。`);
  }
  await refreshHandler();
}
