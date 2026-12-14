export const SUPPORTED_AGENT_LOCALES = ['en', 'zh-CN'] as const;
export type AgentLocale = (typeof SUPPORTED_AGENT_LOCALES)[number];

/** Normalize arbitrary locale strings (e.g. zh_CN.UTF-8, zh-Hans, en_US) into a supported locale. */
export function normalizeAgentLocale(raw?: unknown): AgentLocale | undefined {
  if (typeof raw !== 'string') return undefined;
  let value = raw.trim();
  if (!value) return undefined;
  const atIndex = value.indexOf('@');
  if (atIndex >= 0) value = value.slice(0, atIndex);
  const dotIndex = value.indexOf('.');
  if (dotIndex >= 0) value = value.slice(0, dotIndex);
  value = value.replaceAll('_', '-').toLowerCase();
  if (!value || value === 'c' || value === 'posix') return undefined;
  if (value === 'zh' || value.startsWith('zh-')) return 'zh-CN';
  if (value === 'en' || value.startsWith('en-')) return 'en';
  return undefined;
}

function isNeutralPosixLocale(raw?: string): boolean {
  if (!raw) return true;
  const base = raw.trim().split(/[.@]/)[0]?.toLowerCase() ?? '';
  return !base || base === 'c' || base === 'posix';
}

/** Detect the host OS locale via POSIX env vars first, then JS Intl locale, defaulting to 'en'. */
export function detectSystemLocale(env: NodeJS.ProcessEnv = process.env, intlLocale?: string): AgentLocale {
  for (const candidate of [env.LC_ALL, env.LC_MESSAGES, env.LANG]) {
    if (candidate && !isNeutralPosixLocale(candidate)) {
      return normalizeAgentLocale(candidate) ?? 'en';
    }
  }
  const resolvedIntl = intlLocale ?? Intl.DateTimeFormat().resolvedOptions().locale;
  return normalizeAgentLocale(resolvedIntl) ?? 'en';
}

export type ResolveAgentLocaleOptions = {
  cliLang?: string;
  env?: NodeJS.ProcessEnv;
  configLang?: string;
  systemLocale?: string;
};

/** Resolve Agent locale by priority: --lang > RCM_LANG > config.language > OS locale > 'en'. */
export function resolveAgentLocale(options: ResolveAgentLocaleOptions = {}): AgentLocale {
  const env = options.env ?? process.env;
  const cli = typeof options.cliLang === 'string' ? options.cliLang.trim() : '';
  if (cli) return normalizeAgentLocale(cli) ?? 'en';

  const envLang = typeof env.RCM_LANG === 'string' ? env.RCM_LANG.trim() : '';
  if (envLang) return normalizeAgentLocale(envLang) ?? 'en';

  const configLang = typeof options.configLang === 'string' ? options.configLang.trim() : '';
  if (configLang) return normalizeAgentLocale(configLang) ?? 'en';

  return detectSystemLocale(env, options.systemLocale);
}

/** Extract --lang <value> or --lang=<value> from an argv array while keeping remaining arguments intact. */
export function extractCliLangFlag(args: readonly string[]): { cliLang?: string; rest: string[] } {
  const rest: string[] = [];
  let cliLang: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--lang') {
      const next = args[i + 1];
      if (next !== undefined) {
        cliLang = next;
        i++;
        continue;
      }
    } else if (token.startsWith('--lang=')) {
      cliLang = token.slice('--lang='.length);
      continue;
    }
    rest.push(token);
  }
  return { ...(cliLang !== undefined ? { cliLang } : {}), rest };
}

let activeLocale: AgentLocale | undefined;

export function setActiveAgentLocale(locale: AgentLocale): void {
  activeLocale = locale;
}

export function resetActiveAgentLocale(): void {
  activeLocale = undefined;
}

export function getActiveAgentLocale(env: NodeJS.ProcessEnv = process.env): AgentLocale {
  return activeLocale ?? resolveAgentLocale({ env });
}

const enCatalog = {
  // agent-ui
  'ui.emptyOutput': '(empty output)',
  'ui.previewVerboseTruncated': '… (+{chars} chars)',
  'ui.previewConciseTruncated': '… (+{chars} chars, {lines} lines)',
  'ui.loggerInitFailed': '⚠️ Could not initialize rotating log directory at {logDir}; continuing with console output only.',
  'ui.bannerStarting': '🌐 Remote.Command Agent starting...',
  'ui.bannerTitle': '🌐 Remote Connection',
  'ui.readyHeader': '✅ Device ready:',
  'ui.readyLabelUser': 'User',
  'ui.readyLabelDeviceId': 'Device ID',
  'ui.readyLabelDeviceName': 'Device Name',
  'ui.readyLabelGateway': 'Gateway',
  'ui.readyLabelWorkspace': 'Workspace',
  'ui.readyLabelCapabilities': 'Capabilities',
  'ui.readyLabelApproval': 'Approval',
  'ui.readyLabelVersion': 'Version',
  'ui.readyLabelLogDir': 'Log Dir',
  'ui.readyLabelFileLogMode': 'File Log Mode',
  'ui.fileLogModePreviews': 'metadata + previews (opt-in)',
  'ui.fileLogModeMetadata': 'metadata-only (previews off)',
  'ui.readyConnected': '✅ Remote.Command Agent is connected',
  'ui.readyDevice': 'Device: {deviceName}',
  'ui.readyStatus': 'Status: {status}',
  'ui.statusOnline': 'Online',
  'ui.sectionNextTitle': 'Next',
  'ui.sectionNextLine1': 'Return to your AI client and continue your conversation.',
  'ui.sectionNextLine2': 'Keep this Terminal running. You can minimize it.',
  'ui.sectionNextFooter': 'Press Ctrl+C to disconnect.',
  'ui.sectionCommandsTitle': 'Commands',
  'ui.sectionCommandsHelp': 'Help:    remote-command remote --help',
  'ui.sectionCommandsReport': 'Report:  remote-command remote --report',
  'ui.sectionCommandsLogout': 'Log out: remote-command remote --logout',
  'ui.sectionCommandsFooter': 'Run these in a new Terminal, or after disconnecting.',
  'ui.toolReceived': '🔧 Received tool call {jobId}: {toolName} {args}',
  'ui.toolAwaitingApproval': '🛡️ Awaiting local approval for {toolName} ({jobId})',
  'ui.toolCompleted': '✅ Tool call {toolName} completed',
  'ui.toolFailed': '❌ Tool call {toolName} failed',
  'ui.toolOther': '⛔ Tool call {toolName} {status}',
  'ui.approvalModeSynced': '🛡️ Approval mode synced: {mode}',
  'ui.approvalPromptHeader': '🛡️ [Local Approval] Requested: {summary}',
  'ui.approvalApproved': '✅ [Local Approval] Approved and submitted for execution.',
  'ui.approvalDenied': '⛔ [Local Approval] Denied.',
  'ui.gatewayUnreachableFirst': '⚠️ Gateway unreachable ({reason}); retrying in {retry}...',
  'ui.gatewayUnreachableRetry': '⚠️ Still unable to reach Gateway (attempt #{attempt}, retrying in {retry})...',
  'ui.gatewayReconnected': '🔄 Reconnected to Gateway (offline for {offline}). Device is back online.',
  'ui.coreDisconnected': '⚠️ Remote.Command local core disconnected; restarting...',
  'ui.coreRecovered': '✅ Remote.Command local core recovered{suffix}.',
  'ui.coreRecoveredCount': ' ({count} tools ready)',
  'ui.disconnecting': '👋 Disconnecting Agent{suffix}...',
  'ui.disconnected': '✅ Agent disconnected.',
  'ui.versionOutdated': '⬆️ Gateway is running v{gatewayVersion} (this Agent is v{agentVersion}{mismatchNote}). Run "remote-command upgrade" to update.',
  'ui.versionMismatchNote': ', major/minor version mismatch',
  'ui.pendingResultSaveFailed': '⚠️ Could not save pending result for task {taskId} to disk ({code}). Keeping it in memory until synced, but it cannot be recovered if the Agent restarts.',
  'ui.pendingResultLoadFailed': '⚠️ Discarded unreadable pending result file for task {taskId} ({code}). Check the workspace before retrying.',
  'ui.pendingResultsLoaded': '📦 Loaded {count} buffered task result(s) to sync with Gateway.',
  'ui.pendingResultDiscarded': '⚠️ Discarded buffered result for task {taskId}: {label}{detail}. Local copy removed; operation will not be retried.',
  'ui.pendingResultExpiredLabel': 'retention window expired',
  'ui.pendingResultUnrecoverableLabel': 'task is not recoverable',

  // remote-cli
  'cli.help': `Usage: remote-command remote [options]
       remote-command status [--config PATH] [--lang LOCALE]
       remote-command upgrade [--config PATH] [--gateway URL] [--check] [--force] [--lang LOCALE]
       remote-command agent approvals|decide CONFIG [TASK approve|deny]
       remote-command service render|install|start|stop|status|remove CONFIG

  --logout              Revoke this device and remove saved credentials.
  --report              Save a local diagnostics ZIP and exit.
  --install-service     Pair if needed, register a persistent user background service, and start it.
  --no-persist-session  Pair for this run without saving credentials.
  --disable-no-sleep    Disable macOS keep-awake mode.
  -v, --verbose         Show expanded tool arguments and output previews.
  --log-file            Write operational metadata logs under <stateDir>/logs (no task payloads by default).
  --log-task-previews   Opt in to saving redacted tool previews in persistent logs.
  --no-log-task-previews Disable saving task previews in persistent logs.
  --debug               Print executor recovery details.
  --no-browser          Print the pairing URL without opening a browser.
  --gateway URL         Preset the self-hosted Gateway HTTPS URL on first run.
  --workspace PATH      Preset the allowed workspace directory on first run.
  -y, --yes             Accept defaults for unspecified first-run prompts.
  --config PATH         Select the Agent JSON configuration file.
  --lang LOCALE         Set Agent output language (en | zh-CN; overrides RCM_LANG and system locale).
  -V, --version         Print the installed Agent CLI version.
  -h, --help            Show this help.

First run uses a safe default workspace (~/RemoteCommand-Workspace if needed) and opens browser pairing directly when --gateway or RCM_GATEWAY is set. Device permissions are configured on the Web Dashboard during pairing.`,
  'cli.errFirstRunGateway': 'First run needs a Gateway URL. Pass --gateway <url> (or set RCM_GATEWAY) or supply an existing Agent JSON file with --config.',
  'cli.promptGatewayUrl': 'Self-hosted Gateway HTTPS URL: ',
  'cli.savedConfig': 'Saved configuration: {file} (workspace: {workspace})',
  'cli.errPreviewFlagConflict': 'Cannot combine --log-task-previews and --no-log-task-previews.',
  'cli.errInstallNoPersist': '--install-service cannot be combined with --no-persist-session.',
  'cli.errInstallMaintenance': '--install-service cannot be combined with --logout or --report.',
  'cli.errStableCliInstall': 'Install the package to a stable local path before registering a service.',
  'cli.errConfigNotFound': 'Agent configuration not found: {file}',
  'cli.noSavedIdentity': 'This Agent has no saved identity.',
  'cli.errPairingDifferentGateway': 'Existing device pairing is bound to another Gateway. Log out with --logout before pairing again.',
  'cli.usingExistingPairing': 'Using existing device pairing: {id}',
  'cli.statusHelp': 'Usage: remote-command status [--config PATH] [--lang LOCALE]',
  'cli.statusReady': 'ready',
  'cli.statusNotCreated': 'not created',
  'cli.statusNotConfigured': '(not configured yet)',
  'cli.statusInvalidIdentity': 'invalid identity file',
  'cli.statusNotPaired': 'not paired',
  'cli.statusSvcNotInstalled': 'not installed',
  'cli.statusSvcRunning': 'running ({detail})',
  'cli.statusSvcStopped': 'stopped ({detail})',
  'cli.statusActive': 'active',
  'cli.statusInactive': 'inactive',
  'cli.statusLabelCli': 'CLI',
  'cli.statusLabelLauncher': 'Launcher',
  'cli.statusLabelConfig': 'Config',
  'cli.statusLabelGateway': 'Gateway',
  'cli.statusLabelWorkspace': 'Workspace',
  'cli.statusLabelDevice': 'Device',
  'cli.statusLabelService': 'Service',
  'cli.errUnknownCommand': 'Unknown command. Run remote-command remote --help.',

  // agent.ts
  'agent.help': `Usage: remote-command agent connect|run|login|pair|logout|report|status|approvals CONFIG
       remote-command agent decide CONFIG TASK approve|deny

connect pairs in a browser when no local identity exists and then starts the Agent.
  --no-browser            Print the pairing URL without opening a browser.
  --no-persist-session    Pair for this run without saving credentials.
  --disable-no-sleep      Disable macOS keep-awake.
  -v, --verbose           Show expanded tool arguments and output previews.
  --log-file              Write operational metadata logs under <stateDir>/logs (no task payloads by default).
  --log-task-previews     Opt in to saving redacted tool argument/output previews in persistent logs.
  --no-log-task-previews  Disable saving task previews in persistent logs (overrides agent.json).
  --debug                 Show executor recovery details.
  --lang LOCALE           Set Agent output language (en | zh-CN).`,
  'agent.errNeedTty': 'Run this command in a local terminal.',
  'agent.promptPairingToken': 'Gateway pairing token: ',
  'agent.errPairingRejected': 'Pairing rejected or expired.',
  'agent.pairedDevice': 'Paired device:',
  'agent.errDecisionValue': 'Decision must be approve or deny.',
  'agent.errApprovalExpired': 'Approval expired.',
  'agent.promptConfirmDecide': 'Type {decision} to confirm this exact request: ',
  'agent.errNoDecision': 'No decision recorded.',
  'agent.decisionRecorded': 'Decision recorded.',
  'agent.errUnsupportedPlatform': 'Unsupported platform.',
  'agent.errPairingOtherGateway': 'The pairing is bound to another Gateway.',
  'agent.noSleepEnabled': '☕ No sleep mode enabled (macOS caffeinate)',
  'agent.noSleepDisabled': '💤 No sleep mode disabled',
  'agent.starting': '🚀 Starting Remote.Command Agent...',
  'agent.connectingCore': '⏳ Connecting to local Remote.Command core...',
  'agent.sessionPersisted': '💾 Found persisted session for device {id}',
  'agent.sessionTemporary': '🧪 Using temporary session for device {id}',
  'agent.sessionPaired': '🔐 Paired new session for device {id}',
  'agent.connectingGateway': '⏳ Connecting to Remote Gateway {origin}',
  'agent.coreConnected': '🔌 Connected to local core ({count} tools ready)',
  'agent.debugCoreRetry': 'Local core readiness check failed; retrying in {retry}',
  'agent.promptApproveOperation': 'Approve this operation? Type y to approve / n to deny [y/N]: ',
  'agent.warnPendingBufferEvicted': '⚠️ Buffered pending result limit reached; evicted oldest unsynced result ({id}).',
  'agent.warnRevokedReparing': '⚠️ Saved device pairing was revoked on the Gateway. Clearing stale session and re-pairing...',
  'agent.errRevokedStopping': '⚠️ Agent pairing was revoked or replaced; stopping.',
  'agent.infoPermissionsSynced': '🛡️ Permissions synced: {caps}',
  'agent.substepSessionRestored': '✅ Session restored',
  'agent.infoMarkedOnline': '🔌 Device marked as online',
  'agent.infoBackOnline': '🔌 Device is back online.',
  'agent.warnCoreUnavailable': '⚠️ Remote.Command local core is unavailable; restarting the executor...',
  'agent.reasonRemoteDisconnect': 'remote disconnect requested',
  'agent.errUseConnectTemporary': 'Use connect for --no-persist-session.',
  'agent.errPairBeforeService': 'Pair the device before starting the background Agent.',
  'agent.errNoIdentity': 'No device identity. Run connect or pair first.',

  // client-commands.ts
  'client.errAlreadyPaired': 'This Agent already has an identity. Log out before pairing again.',
  'client.openBrowserHint': 'Open the displayed pairing URL in your browser.',
  'client.errGatewayStartAuth': 'Gateway could not start device authorization.',
  'client.errUnexpectedVerifyOrigin': 'Unexpected verification origin.',
  'client.pairInBrowser': '🔗 Pair this device in your browser: {url}',
  'client.verifyDeviceCode': '🔑 Verify the device code: {code}',
  'client.pairedSuccess': '✅ Paired device: {id}',
  'client.errPairingFailed': 'Pairing failed: {error}',
  'client.errAuthExpired': 'Device authorization expired.',
  'client.errPairingWrongGateway': 'Pairing belongs to another Gateway.',
  'client.errGatewayNoRevoke': 'Gateway did not confirm revocation.',
  'client.errGatewayNoRevokeRetained': 'Gateway did not confirm revocation. Credentials retained for retry.',
  'client.deviceRevoked': 'Device revoked and local pairing removed.',
  'client.keepAwakeFailed': 'Could not activate macOS keep-awake mode.',
  'client.diagTitle': 'Remote.Command Self-Check Summary (v{version})',
  'client.diagMeta': '  Node: {node} | Gateway: {gateway} | Device: {device}',
  'client.diagNotConfigured': '(not configured)',
  'client.diagUnpaired': '(unpaired)',
  'client.diagActionsHeading': 'Recommended Actions:',
  'client.diagSummaryLine': 'Summary: {pass} passed, {warn} warnings, {fail} failed.',
  'client.diagSaved': 'Diagnostics saved: {output}',
  'client.diagLabelNode': 'Node.js Runtime',
  'client.diagLabelConfig': 'Agent Config & Workspace',
  'client.diagLabelPairing': 'Device Pairing',
  'client.diagLabelWorkspace': 'Workspace Directory',
  'client.diagLabelPermissions': 'Private State Permissions',
  'client.diagLabelLocks': 'Lock Files',
  'client.diagLabelDns': 'DNS Resolution',
  'client.diagLabelGateway': 'Gateway /healthz & TLS',
  'client.diagLabelCore': 'Local Executor Core',
  'client.diagLabelPending': 'Offline Result Queue',
  'client.diagNodePass': '{version} (supported >=24 <27)',
  'client.diagNodeFail': '{version} (expected Node >=24 <27)',
  'client.diagNodeFix': 'Install Node.js 24+ or re-run the Remote.Command installer to provision portable Node 24.',
  'client.diagNoConfigDetail': 'No Agent configuration loaded.',
  'client.diagNoConfigFix': 'Run "remote-command remote --gateway <https-url>" to initialize configuration and pair this device.',
  'client.diagPairingPass': 'Paired ({deviceId}) to {origin}',
  'client.diagPairingWrongOrigin': 'Saved identity belongs to a different Gateway origin.',
  'client.diagPairingWrongOriginFix': 'Run "remote-command remote --logout" and re-pair with the configured Gateway.',
  'client.diagPairingMissing': 'Device is not paired yet (identity.json missing or unreadable).',
  'client.diagPairingMissingFix': 'Run "remote-command remote" to pair this device in your browser.',
  'client.diagWorkspacePass': 'Accessible directory',
  'client.diagWorkspaceFail': 'Configured workspace directory is missing or inaccessible.',
  'client.diagWorkspaceFix': 'Verify workspace path in ~/.remote-command/agent.json exists and is readable.',
  'client.diagPermsPass': 'stateDir (0700) and identity.json (0600) private',
  'client.diagPermsWarn': 'Overly broad permissions detected (stateDirPrivate={stateDirPrivate}, identityPrivate={identityPrivate}).',
  'client.diagPermsFix': 'Run "chmod 700 {stateDir}" and "chmod 600 {identityPath}" to restrict access.',
  'client.diagLocksActive': 'Active Agent lock held by running instance',
  'client.diagLocksClean': 'No stale locks',
  'client.diagLocksStale': 'Stale lock file detected (>20s old).',
  'client.diagLocksFix': 'Ensure no hung remote-command process remains, then restart the Agent to clear stale locks.',
  'client.diagDnsLoopback': 'Loopback/IP literal ({host})',
  'client.diagDnsPass': 'Resolved {host} (IPv{family}, {ms}ms)',
  'client.diagDnsFail': 'Failed to resolve {host} ({code}).',
  'client.diagDnsFix': 'Check local DNS / network connectivity for {host} and confirm PUBLIC_ORIGIN is spelled correctly.',
  'client.diagGwPass': 'HTTP {status} ({ms}ms{tlsNote})',
  'client.diagGwTlsNote': ', TLS verified',
  'client.diagGwHttpFail': 'Gateway returned HTTP {status} ({ms}ms).',
  'client.diagGwHttpFailFix': 'Check Gateway container logs and Nginx reverse proxy upstream health at {origin}.',
  'client.diagGwTlsFail': 'TLS verification failed ({code}): {msg}',
  'client.diagGwTlsFix': 'Verify the HTTPS certificate chain & SAN for {origin} (or set NODE_EXTRA_CA_CERTS for private CAs).',
  'client.diagGwTimeoutFail': 'Gateway health check timed out ({code})',
  'client.diagGwTimeoutFix': 'Check outbound network/firewall connectivity to {origin} and verify the Gateway container is running.',
  'client.diagGwNetFail': 'Gateway unreachable ({code}): {msg}',
  'client.diagGwNetFix': 'Verify the Gateway process is running at {origin} and reverse proxy routing forwards /healthz.',
  'client.diagCoreMissing': 'Bundled tool catalog.json is missing.',
  'client.diagCoreMissingFix': 'Reinstall Remote.Command client via the installer script or "remote-command upgrade --force".',
  'client.diagCoreWarn': 'Catalog ready (ripgrep={rgMode}), but {count} recent core disconnects recorded.',
  'client.diagCoreWarnFix': 'Inspect recent logs in <stateDir>/logs and ensure Node.js memory/ulimits are sufficient.',
  'client.diagCorePass': 'Tool catalog ready (ripgrep={rgMode}, core_ready={count})',
  'client.diagRgBundled': 'bundled/detected',
  'client.diagRgFallback': 'fallback',
  'client.diagRgOk': 'ok',
  'client.diagRgSystemFallback': 'system-fallback',
  'client.diagPendingPass': 'Clean (0 unsynced results)',
  'client.diagPendingWarn': 'buffered={buffered}, unreadable={unreadable}, saveFailures={saveFailures}',
  'client.diagPendingFix': 'Reconnect the Agent to flush buffered results and verify free disk space / permissions in <stateDir>.',

  // agent-service.ts
  'service.help': 'Usage: remote-command service render|install|start|stop|status|remove CONFIG [--lang LOCALE]',
  'service.errControlChars': 'Service paths must not contain control characters.',
  'service.errUnsupportedOs': 'Background services support macOS, Linux and Windows.',
  'service.errStablePathUpdate': 'Install the package to a stable local path before updating a service.',
  'service.errStablePathRegister': 'Install the package to a stable local path before registering a service.',
  'service.errPairFirst': 'Pair the Agent with the configured Gateway first.',
  'service.installedBanner': '✅ Background service installed and started ({backend}: {label})',
  'service.installedConfig': '   Config: {cfgFile}',
  'service.installedStatus': '   Status: {cmd}',
  'service.installedStop': '   Stop:   {cmd}',
  'service.installedStart': '   Start:  {cmd}',
  'service.installedRemove': '   Remove: {cmd}',
  'service.errAlreadyInstalled': 'Background service is already installed ({label}). Check status with: {statusCmd} or remove it first with: {removeCmd}',
  'service.errRegistrationFailed': 'Service registration failed. Check the manager output and remove the generated service before retrying.',

  // agent-upgrade.ts
  'upgrade.help': `Usage: remote-command upgrade [options]

  --config PATH     Select the Agent JSON configuration file (defaults to ~/.remote-command/agent.json).
  --gateway URL     Override the Gateway HTTPS URL used to fetch updates.
  --check           Check whether a newer Agent version is available without installing.
  --force           Reinstall even if already on the target version or running from a source checkout.
  --lang LOCALE     Set Agent output language (en | zh-CN).
  -y, --yes         Reserved for non-interactive confirmation.
  -h, --help        Show this help.`,
  'upgrade.errNoGateway': 'No Gateway URL found. Pass --gateway <url>, set RCM_GATEWAY, or ensure {configFile} exists.',
  'upgrade.errVersionCheckHttp': 'Gateway version check failed with HTTP {status}. Ensure the Gateway supports /install/version.',
  'upgrade.errInvalidVersionMeta': 'Gateway returned invalid version metadata.',
  'upgrade.errInvalidPkgUrl': 'Gateway returned an invalid package URL.',
  'upgrade.errInsecurePkgUrl': 'Refusing insecure package download URL: {origin}',
  'upgrade.errRedirectLocation': 'Redirect response ({status}) missing Location header.',
  'upgrade.errRedirectDowngrade': 'Refusing HTTPS to HTTP downgrade during Agent package download.',
  'upgrade.errTooManyRedirects': 'Too many redirects while downloading Agent package.',
  'upgrade.errDownloadHttp': 'Failed to download Agent package (HTTP {status}).',
  'upgrade.errEmptyArchive': 'Downloaded Agent package archive is empty.',
  'upgrade.errTooLargeArchive': 'Downloaded Agent package archive exceeds 50 MiB limit.',
  'upgrade.checkUpToDate': '✅ Agent v{current} is up to date with Gateway ({origin}, v{target}).',
  'upgrade.checkAvailable': '⬆️ Update available: Agent v{current} -> Gateway v{target} ({origin}). Run "remote-command upgrade" to install.',
  'upgrade.alreadyUpToDate': '✅ Agent v{current} is already up to date with Gateway v{target}. Pass --force to reinstall.',
  'upgrade.sourceCheckout': 'ℹ️ Running from source checkout ({root}). Update via "git pull && npm run build", or pass --force to install standalone client v{target} into {baseDir}.',
  'upgrade.downloading': '⬇️ Downloading Remote.Command Agent v{target} from {origin}...',
  'upgrade.errPkgVerify': 'Extracted package verification failed (expected remote-command@{target}).',
  'upgrade.installingDeps': '📦 Installing runtime dependencies for v{target}...',
  'upgrade.errDepInstall': 'Dependency installation failed during upgrade to v{target} (npm ci --omit=dev --ignore-scripts): {detail}',
  'upgrade.errMissingCli': 'Upgraded package is missing dist/remote-cli.js.',
  'upgrade.verifyingStaged': '🩺 Verifying staged Agent v{target} startup...',
  'upgrade.errEmptyVerOutput': 'Upgraded CLI at {cli} returned empty version output.',
  'upgrade.errVersionMismatch': 'Upgraded CLI version mismatch (expected {expected}, got {got}).',
  'upgrade.updatingService': '🔄 Updating registered background service to v{target}...',
  'upgrade.errSvcHealth': 'Upgraded background service failed health check ({detail}).',
  'upgrade.upgradedWithSvc': '✅ Upgraded to v{target} and verified background service is running.',
  'upgrade.upgradedStandalone': '✅ Upgraded Agent to v{target} ({dir}).',
  'upgrade.activeCli': '   Active CLI: {cli} status',
  'upgrade.rollingBack': '⚠️ Upgrade to v{target} failed after activation ({reason}). Rolling back to v{current}...',
  'upgrade.errMissingBackup': 'Backup directory is missing ({dir}).',
  'upgrade.errMissingPrevCli': 'Previous CLI entrypoint is missing ({cli}).',
  'upgrade.errRbSvcHealth': 'Rolled-back background service failed health check ({detail}).',
  'upgrade.rolledBackSvc': '↩️ Rolled back background service to v{version} and verified health. Verify anytime with: {entry} status',
  'upgrade.rolledBackStandalone': '↩️ Rolled back standalone Agent to v{version} and verified CLI. Verify anytime with: {entry} status',
  'upgrade.rollbackFailed': '❌ Rollback to v{current} failed verification ({errors}). Original failure: {reason}. Preserved recovery paths: {paths}'
} as const;

export type AgentMessageKey = keyof typeof enCatalog;

const zhCNCatalog: Record<AgentMessageKey, string> = {
  // agent-ui
  'ui.emptyOutput': '（无输出内容）',
  'ui.previewVerboseTruncated': '…（已省略 {chars} 个字符）',
  'ui.previewConciseTruncated': '…（共 {lines} 行，已省略 {chars} 个字符）',
  'ui.loggerInitFailed': '⚠️ 无法初始化日志目录 {logDir}，将继续仅在终端输出日志。',
  'ui.bannerStarting': '🌐 正在启动 Remote.Command Agent…',
  'ui.bannerTitle': '🌐 远程连接',
  'ui.readyHeader': '✅ 设备已就绪：',
  'ui.readyLabelUser': '账号',
  'ui.readyLabelDeviceId': '设备 ID',
  'ui.readyLabelDeviceName': '设备名称',
  'ui.readyLabelGateway': '网关地址',
  'ui.readyLabelWorkspace': '工作目录',
  'ui.readyLabelCapabilities': '权限能力',
  'ui.readyLabelApproval': '审批方式',
  'ui.readyLabelVersion': '客户端版本',
  'ui.readyLabelLogDir': '日志目录',
  'ui.readyLabelFileLogMode': '文件日志模式',
  'ui.fileLogModePreviews': '元数据 + 预览（已开启记录预览）',
  'ui.fileLogModeMetadata': '仅元数据（默认关闭参数与结果预览）',
  'ui.readyConnected': '✅ Remote.Command Agent 已连接',
  'ui.readyDevice': '设备：{deviceName}',
  'ui.readyStatus': '状态：{status}',
  'ui.statusOnline': '在线',
  'ui.sectionNextTitle': '下一步',
  'ui.sectionNextLine1': '返回你的 AI 客户端继续对话即可使用此设备。',
  'ui.sectionNextLine2': '请保持此终端运行，可将其最小化。',
  'ui.sectionNextFooter': '按 Ctrl+C 可断开连接。',
  'ui.sectionCommandsTitle': '常用命令',
  'ui.sectionCommandsHelp': '帮助：   remote-command remote --help',
  'ui.sectionCommandsReport': '自检报告：remote-command remote --report',
  'ui.sectionCommandsLogout': '退出配对：remote-command remote --logout',
  'ui.sectionCommandsFooter': '请在新终端窗口中执行，或在断开连接后运行。',
  'ui.toolReceived': '🔧 收到工具调用 {jobId}: {toolName} {args}',
  'ui.toolAwaitingApproval': '🛡️ 等待本机确认工具调用 {toolName}（{jobId}）',
  'ui.toolCompleted': '✅ 工具调用 {toolName} 已完成',
  'ui.toolFailed': '❌ 工具调用 {toolName} 执行失败',
  'ui.toolOther': '⛔ 工具调用 {toolName} 状态为 {status}',
  'ui.approvalModeSynced': '🛡️ 审批策略已同步：{mode}',
  'ui.approvalPromptHeader': '🛡️ [本机审批] 请求操作：{summary}',
  'ui.approvalApproved': '✅ [本机审批] 已同意并提交执行。',
  'ui.approvalDenied': '⛔ [本机审批] 已拒绝。',
  'ui.gatewayUnreachableFirst': '⚠️ 暂无法连接网关（{reason}），{retry} 后重试…',
  'ui.gatewayUnreachableRetry': '⚠️ 仍无法连接网关（第 {attempt} 次重试，{retry} 后再试）…',
  'ui.gatewayReconnected': '🔄 已重新连接网关（离线 {offline}），设备已恢复在线。',
  'ui.coreDisconnected': '⚠️ 本地执行核心已断开连接，正在重启…',
  'ui.coreRecovered': '✅ 本地执行核心已恢复{suffix}。',
  'ui.coreRecoveredCount': '（{count} 个工具已就绪）',
  'ui.disconnecting': '👋 正在断开 Agent 连接{suffix}…',
  'ui.disconnected': '✅ Agent 已断开连接。',
  'ui.versionOutdated': '⬆️ 网关当前版本为 v{gatewayVersion}（本机 Agent 为 v{agentVersion}{mismatchNote}）。请运行 "remote-command upgrade" 更新。',
  'ui.versionMismatchNote': '，主/次版本不一致',
  'ui.pendingResultSaveFailed': '⚠️ 无法将任务 {taskId} 的待同步结果写入磁盘（{code}）。暂存于内存中等待同步，但进程重启后将无法恢复。',
  'ui.pendingResultLoadFailed': '⚠️ 已丢弃无法读取的任务 {taskId} 本地缓存结果（{code}）。重试前请先核对工作目录状态。',
  'ui.pendingResultsLoaded': '📦 已加载 {count} 条本地缓存结果，准备与网关同步。',
  'ui.pendingResultDiscarded': '⚠️ 已丢弃任务 {taskId} 的缓存结果：{label}{detail}。本地副本已删除，系统不会重试该操作。',
  'ui.pendingResultExpiredLabel': '已超出结果保留期',
  'ui.pendingResultUnrecoverableLabel': '任务当前不可恢复',

  // remote-cli
  'cli.help': `用法：remote-command remote [选项]
      remote-command status [--config 路径] [--lang 语言]
      remote-command upgrade [--config 路径] [--gateway 地址] [--check] [--force] [--lang 语言]
      remote-command agent approvals|decide 配置文件 [任务ID approve|deny]
      remote-command service render|install|start|stop|status|remove 配置文件

  --logout               注销当前设备配对并删除本地凭据。
  --report               打印终端自检报告、导出本地诊断包并退出。
  --install-service      完成配对后注册用户级后台服务并启动。
  --no-persist-session   仅本次运行有效，不保存配对凭据。
  --disable-no-sleep     关闭 macOS 防休眠模式。
  -v, --verbose          在前台终端显示更详细的工具参数与输出预览。
  --log-file             将运行元数据写入 <stateDir>/logs 日志文件（默认不记录参数与结果正文）。
  --log-task-previews    显式允许在持久日志中写入脱敏后的参数与输出预览。
  --no-log-task-previews 禁止在持久日志中保存任务预览。
  --debug                输出本地执行核心连接与恢复调试日志。
  --no-browser           仅打印配对链接和短码，不自动打开浏览器。
  --gateway URL          首次运行时预设自建网关 HTTPS 地址。
  --workspace PATH       首次运行时预设允许访问的工作目录。
  -y, --yes              首次配置时对未指定项使用默认值。
  --config PATH          指定 Agent JSON 配置文件路径。
  --lang LOCALE          指定终端显示语言（en | zh-CN；优先级高于 RCM_LANG 与系统语言）。
  -V, --version          显示当前 Agent 客户端版本号。
  -h, --help             显示此帮助信息。

首次运行会自动选用安全工作目录（必要时创建 ~/RemoteCommand-Workspace）；若已设置 --gateway 或 RCM_GATEWAY，将直接打开浏览器配对。设备审批方式与权限可在 Web 控制台调整。`,
  'cli.errFirstRunGateway': '首次运行需要提供网关地址。请传入 --gateway <url>（或设置环境变量 RCM_GATEWAY），或通过 --config 指定已有配置文件。',
  'cli.promptGatewayUrl': '自建网关 HTTPS 地址：',
  'cli.savedConfig': '已保存配置：{file}（工作目录：{workspace}）',
  'cli.errPreviewFlagConflict': '不能同时指定 --log-task-previews 与 --no-log-task-previews。',
  'cli.errInstallNoPersist': '--install-service 不能与 --no-persist-session 同时使用。',
  'cli.errInstallMaintenance': '--install-service 不能与 --logout 或 --report 同时使用。',
  'cli.errStableCliInstall': '请先将客户端安装到稳定的本地路径，再注册后台服务。',
  'cli.errConfigNotFound': '未找到 Agent 配置文件：{file}',
  'cli.noSavedIdentity': '当前 Agent 尚未保存设备配对凭据。',
  'cli.errPairingDifferentGateway': '当前设备配对记录属于另一个网关，请先执行 --logout 解除配对后再重新绑定。',
  'cli.usingExistingPairing': '沿用现有设备配对：{id}',
  'cli.statusHelp': '用法：remote-command status [--config 路径] [--lang 语言]',
  'cli.statusReady': '已就绪',
  'cli.statusNotCreated': '未创建',
  'cli.statusNotConfigured': '（尚未配置）',
  'cli.statusInvalidIdentity': '凭据文件无效',
  'cli.statusNotPaired': '未配对',
  'cli.statusSvcNotInstalled': '未安装',
  'cli.statusSvcRunning': '运行中（{detail}）',
  'cli.statusSvcStopped': '已停止（{detail}）',
  'cli.statusActive': '活动',
  'cli.statusInactive': '未运行',
  'cli.statusLabelCli': '入口程序',
  'cli.statusLabelLauncher': '固定启动器',
  'cli.statusLabelConfig': '配置文件',
  'cli.statusLabelGateway': '网关地址',
  'cli.statusLabelWorkspace': '工作目录',
  'cli.statusLabelDevice': '设备 ID',
  'cli.statusLabelService': '后台服务',
  'cli.errUnknownCommand': '未知命令，请运行 remote-command remote --help 查看帮助。',

  // agent.ts
  'agent.help': `用法：remote-command agent connect|run|login|pair|logout|report|status|approvals 配置文件
      remote-command agent decide 配置文件 任务ID approve|deny

当本地尚无设备凭据时，connect 会先通过浏览器完成配对再启动 Agent。
  --no-browser             仅打印配对链接，不自动打开浏览器。
  --no-persist-session     本次连接不保存设备凭据。
  --disable-no-sleep       关闭 macOS 防休眠模式。
  -v, --verbose            显示更详细的工具参数与输出预览。
  --log-file               在 <stateDir>/logs 记录运行元数据日志（默认不含任务正文）。
  --log-task-previews      允许在持久日志中写入脱敏后的参数与输出预览。
  --no-log-task-previews   禁止在持久日志中保存任务预览（覆盖 agent.json）。
  --debug                  显示执行器恢复调试信息。
  --lang LOCALE            指定终端显示语言（en | zh-CN）。`,
  'agent.errNeedTty': '请在本地交互式终端中运行此命令。',
  'agent.promptPairingToken': '请输入网关一次性配对令牌：',
  'agent.errPairingRejected': '配对被拒绝或令牌已过期。',
  'agent.pairedDevice': '设备配对成功：',
  'agent.errDecisionValue': '审批决定必须为 approve 或 deny。',
  'agent.errApprovalExpired': '审批请求已过期。',
  'agent.promptConfirmDecide': '请输入 {decision} 以确认此次操作：',
  'agent.errNoDecision': '未记录任何审批决定。',
  'agent.decisionRecorded': '已记录审批决定。',
  'agent.errUnsupportedPlatform': '当前操作系统暂不支持运行 Agent。',
  'agent.errPairingOtherGateway': '该设备配对记录属于另一个网关。',
  'agent.noSleepEnabled': '☕ 已启用防休眠模式（macOS caffeinate）',
  'agent.noSleepDisabled': '💤 已关闭防休眠模式',
  'agent.starting': '🚀 正在启动 Remote.Command Agent…',
  'agent.connectingCore': '⏳ 正在连接本地 Remote.Command 执行核心…',
  'agent.sessionPersisted': '💾 已加载设备 {id} 的本地会话',
  'agent.sessionTemporary': '🧪 正在为设备 {id} 使用临时会话',
  'agent.sessionPaired': '🔐 已为设备 {id} 建立新配对会话',
  'agent.connectingGateway': '⏳ 正在连接远程网关 {origin}',
  'agent.coreConnected': '🔌 已连接本地执行核心（{count} 个工具已就绪）',
  'agent.debugCoreRetry': '本地执行核心就绪检查失败，将于 {retry} 后重试',
  'agent.promptApproveOperation': '是否批准此次操作？输入 y 批准 / n 拒绝 [y/N]：',
  'agent.warnPendingBufferEvicted': '⚠️ 离线结果缓存已达上限，已清理最早一条未同步结果（{id}）。',
  'agent.warnRevokedReparing': '⚠️ 网关已注销当前设备配对，正在清理旧凭据并重新配对…',
  'agent.errRevokedStopping': '⚠️ 设备配对已被撤销或替换，Agent 即将停止。',
  'agent.infoPermissionsSynced': '🛡️ 权限已同步：{caps}',
  'agent.substepSessionRestored': '✅ 已恢复会话',
  'agent.infoMarkedOnline': '🔌 设备已上线',
  'agent.infoBackOnline': '🔌 设备已重新上线。',
  'agent.warnCoreUnavailable': '⚠️ 本地执行核心暂不可用，正在尝试重启…',
  'agent.reasonRemoteDisconnect': '收到远端断开请求',
  'agent.errUseConnectTemporary': '--no-persist-session 仅支持与 connect 子命令搭配使用。',
  'agent.errPairBeforeService': '请先完成设备配对，再启动后台服务版 Agent。',
  'agent.errNoIdentity': '尚未找到设备凭据，请先运行 connect 或 pair。',

  // client-commands.ts
  'client.errAlreadyPaired': '当前 Agent 已绑定设备凭据，请先退出登录后再重新配对。',
  'client.openBrowserHint': '请在浏览器中打开终端显示的配对链接。',
  'client.errGatewayStartAuth': '网关无法发起设备授权流程。',
  'client.errUnexpectedVerifyOrigin': '验证链接域名与当前网关不匹配。',
  'client.pairInBrowser': '🔗 请在浏览器中确认设备配对：{url}',
  'client.verifyDeviceCode': '🔑 请核对设备短码：{code}',
  'client.pairedSuccess': '✅ 设备配对成功：{id}',
  'client.errPairingFailed': '配对失败：{error}',
  'client.errAuthExpired': '设备授权已超时失效。',
  'client.errPairingWrongGateway': '该配对记录属于另一个网关。',
  'client.errGatewayNoRevoke': '网关未确认注销结果。',
  'client.errGatewayNoRevokeRetained': '网关未确认注销结果，本地凭据已保留以便重试。',
  'client.deviceRevoked': '已在网关注销设备并删除本地凭据。',
  'client.keepAwakeFailed': '无法启动 macOS 防休眠进程。',
  'client.diagTitle': 'Remote.Command 本机自检摘要 (v{version})',
  'client.diagMeta': '  Node: {node} | 网关: {gateway} | 设备: {device}',
  'client.diagNotConfigured': '（未配置）',
  'client.diagUnpaired': '（未配对）',
  'client.diagActionsHeading': '建议处理措施：',
  'client.diagSummaryLine': '检查汇总：{pass} 项通过，{warn} 项告警，{fail} 项失败。',
  'client.diagSaved': '诊断包已保存：{output}',
  'client.diagLabelNode': 'Node.js 运行环境',
  'client.diagLabelConfig': 'Agent 配置与工作目录',
  'client.diagLabelPairing': '设备配对状态',
  'client.diagLabelWorkspace': '工作区目录',
  'client.diagLabelPermissions': '私有目录权限',
  'client.diagLabelLocks': '实例锁文件',
  'client.diagLabelDns': 'DNS 解析',
  'client.diagLabelGateway': '网关 /healthz 与 TLS',
  'client.diagLabelCore': '本地执行核心',
  'client.diagLabelPending': '离线结果队列',
  'client.diagNodePass': '{version}（符合 >=24 <27 要求）',
  'client.diagNodeFail': '{version}（需要 Node >=24 <27）',
  'client.diagNodeFix': '请安装 Node.js 24+，或重新运行安装脚本配置便携版 Node 24。',
  'client.diagNoConfigDetail': '尚未加载 Agent 配置文件。',
  'client.diagNoConfigFix': '请运行 "remote-command remote --gateway <https-url>" 初始化配置并完成设备配对。',
  'client.diagPairingPass': '已配对（{deviceId}）-> {origin}',
  'client.diagPairingWrongOrigin': '本地保存的凭据归属于其他网关地址。',
  'client.diagPairingWrongOriginFix': '请运行 "remote-command remote --logout" 注销后重新绑定当前网关。',
  'client.diagPairingMissing': '设备尚未配对（缺少 identity.json 或无法读取）。',
  'client.diagPairingMissingFix': '请运行 "remote-command remote" 在浏览器中完成配对。',
  'client.diagWorkspacePass': '目录可正常访问',
  'client.diagWorkspaceFail': '配置的工作目录不存在或无法访问。',
  'client.diagWorkspaceFix': '请检查 ~/.remote-command/agent.json 中的 workspace 路径是否存在且可读。',
  'client.diagPermsPass': 'stateDir（0700）与 identity.json（0600）权限正常',
  'client.diagPermsWarn': '检测到权限过宽（stateDirPrivate={stateDirPrivate}, identityPrivate={identityPrivate}）。',
  'client.diagPermsFix': '请运行 "chmod 700 {stateDir}" 和 "chmod 600 {identityPath}" 收紧访问权限。',
  'client.diagLocksActive': '运行中实例持有活动锁',
  'client.diagLocksClean': '无残留锁文件',
  'client.diagLocksStale': '检测到超过 20 秒的残留锁文件。',
  'client.diagLocksFix': '确认没有卡死的 remote-command 进程后重启 Agent，系统会自动清理残留锁。',
  'client.diagDnsLoopback': '本地回环 / IP 地址（{host}）',
  'client.diagDnsPass': '已解析 {host}（IPv{family}，耗时 {ms}ms）',
  'client.diagDnsFail': '域名 {host} 解析失败（{code}）。',
  'client.diagDnsFix': '请检查本机对 {host} 的 DNS 与网络连通性，并确认服务端 PUBLIC_ORIGIN 拼写无误。',
  'client.diagGwPass': 'HTTP {status}（{ms}ms{tlsNote}）',
  'client.diagGwTlsNote': '，TLS 证书正常',
  'client.diagGwHttpFail': '网关返回 HTTP {status}（{ms}ms）。',
  'client.diagGwHttpFailFix': '请排查 {origin} 的 Gateway 容器日志及 Nginx 反向代理上游健康状态。',
  'client.diagGwTlsFail': 'TLS 证书校验失败（{code}）：{msg}',
  'client.diagGwTlsFix': '请检查 {origin} 的 HTTPS 证书链与 SAN 配置（如使用私有 CA 请配置 NODE_EXTRA_CA_CERTS）。',
  'client.diagGwTimeoutFail': '网关健康检查超时（{code}）',
  'client.diagGwTimeoutFix': '请检查本机到 {origin} 的出站网络与防火墙策略，并确认 Gateway 容器已运行。',
  'client.diagGwNetFail': '无法连接网关（{code}）：{msg}',
  'client.diagGwNetFix': '请确认 {origin} 对应的 Gateway 进程正在运行，且反向代理已正确转发 /healthz。',
  'client.diagCoreMissing': '内置工具目录文件 catalog.json 缺失。',
  'client.diagCoreMissingFix': '请重新运行安装脚本或执行 "remote-command upgrade --force" 修复客户端文件。',
  'client.diagCoreWarn': '工具目录已就绪（ripgrep={rgMode}），但近期记录到 {count} 次执行核心断开。',
  'client.diagCoreWarnFix': '请查看 <stateDir>/logs 近期日志，并检查 Node.js 可用内存与进程限制。',
  'client.diagCorePass': '工具目录已就绪（ripgrep={rgMode}, core_ready={count}）',
  'client.diagRgBundled': '内置/已识别',
  'client.diagRgFallback': '系统回退',
  'client.diagRgOk': '正常',
  'client.diagRgSystemFallback': '系统回退',
  'client.diagPendingPass': '队列干净（0 条未同步结果）',
  'client.diagPendingWarn': '待同步={buffered}，不可读={unreadable}，写入失败={saveFailures}',
  'client.diagPendingFix': '请重新连接 Agent 同步离线缓存结果，并检查 <stateDir> 磁盘剩余空间与权限。',

  // agent-service.ts
  'service.help': '用法：remote-command service render|install|start|stop|status|remove 配置文件 [--lang 语言]',
  'service.errControlChars': '后台服务路径中不能包含控制字符。',
  'service.errUnsupportedOs': '后台常驻服务仅支持 macOS、Linux 与 Windows。',
  'service.errStablePathUpdate': '请先将客户端安装到稳定的本地路径，再更新后台服务。',
  'service.errStablePathRegister': '请先将客户端安装到稳定的本地路径，再注册后台服务。',
  'service.errPairFirst': '请先将 Agent 与当前配置的网关完成配对。',
  'service.installedBanner': '✅ 后台服务已安装并启动（{backend}：{label}）',
  'service.installedConfig': '   配置文件：{cfgFile}',
  'service.installedStatus': '   查看状态：{cmd}',
  'service.installedStop': '   停止服务：{cmd}',
  'service.installedStart': '   启动服务：{cmd}',
  'service.installedRemove': '   卸载服务：{cmd}',
  'service.errAlreadyInstalled': '后台服务已安装（{label}）。可用以下命令查看状态：{statusCmd}；或先移除后再重装：{removeCmd}',
  'service.errRegistrationFailed': '服务注册失败。请检查系统服务管理器的报错输出，并先清理已生成的服务项再重试。',

  // agent-upgrade.ts
  'upgrade.help': `用法：remote-command upgrade [选项]

  --config PATH     指定 Agent JSON 配置文件路径（默认为 ~/.remote-command/agent.json）。
  --gateway URL     临时指定用于检查和下载更新的网关 HTTPS 地址。
  --check           仅检查是否有新版本，不执行安装。
  --force           即使版本已一致或当前为源码目录，仍强制重新安装独立客户端。
  --lang LOCALE     指定终端显示语言（en | zh-CN）。
  -y, --yes         保留选项（非交互确认）。
  -h, --help        显示此帮助信息。`,
  'upgrade.errNoGateway': '未找到网关地址。请传入 --gateway <url>、设置 RCM_GATEWAY，或确认 {configFile} 存在。',
  'upgrade.errVersionCheckHttp': '从网关获取版本信息失败（HTTP {status}）。请确认网关支持 /install/version 接口。',
  'upgrade.errInvalidVersionMeta': '网关返回的版本元数据格式无效。',
  'upgrade.errInvalidPkgUrl': '网关返回的安装包下载地址无效。',
  'upgrade.errInsecurePkgUrl': '已拒绝不安全的安装包下载地址：{origin}',
  'upgrade.errRedirectLocation': '重定向响应（{status}）缺少 Location 响应头。',
  'upgrade.errRedirectDowngrade': '下载 Agent 安装包时禁止从 HTTPS 降级跳转到 HTTP。',
  'upgrade.errTooManyRedirects': '下载 Agent 安装包时重定向次数过多。',
  'upgrade.errDownloadHttp': '下载 Agent 安装包失败（HTTP {status}）。',
  'upgrade.errEmptyArchive': '下载到的 Agent 安装包为空。',
  'upgrade.errTooLargeArchive': '下载到的 Agent 安装包超过了 50 MiB 上限。',
  'upgrade.checkUpToDate': '✅ 当前 Agent v{current} 已与网关一致（{origin}，v{target}）。',
  'upgrade.checkAvailable': '⬆️ 发现可用更新：Agent v{current} -> 网关 v{target}（{origin}）。请运行 "remote-command upgrade" 安装。',
  'upgrade.alreadyUpToDate': '✅ 当前 Agent v{current} 已与网关 v{target} 一致。如需重装请加上 --force。',
  'upgrade.sourceCheckout': 'ℹ️ 当前正从源码目录（{root}）运行。请通过 "git pull && npm run build" 更新，或加上 --force 安装独立客户端 v{target} 到 {baseDir}。',
  'upgrade.downloading': '⬇️ 正在从 {origin} 下载 Remote.Command Agent v{target}…',
  'upgrade.errPkgVerify': '解压后的安装包校验失败（预期 remote-command@{target}）。',
  'upgrade.installingDeps': '📦 正在为 v{target} 安装运行时依赖…',
  'upgrade.errDepInstall': '升级到 v{target} 时安装依赖失败（npm ci --omit=dev --ignore-scripts）：{detail}',
  'upgrade.errMissingCli': '新版本安装包缺少 dist/remote-cli.js。',
  'upgrade.verifyingStaged': '🩺 正在验证新版本 Agent v{target} 启动…',
  'upgrade.errEmptyVerOutput': '新版本入口 {cli} 未返回版本号输出。',
  'upgrade.errVersionMismatch': '新版本校验不匹配（预期 {expected}，实际输出 {got}）。',
  'upgrade.updatingService': '🔄 正在将已注册的后台服务更新到 v{target}…',
  'upgrade.errSvcHealth': '更新后的后台服务未通过健康检查（{detail}）。',
  'upgrade.upgradedWithSvc': '✅ 已升级到 v{target}，且后台服务运行正常。',
  'upgrade.upgradedStandalone': '✅ 已将 Agent 升级到 v{target}（{dir}）。',
  'upgrade.activeCli': '   当前生效命令：{cli} status',
  'upgrade.rollingBack': '⚠️ 升级到 v{target} 启用后验证失败（{reason}），正在自动回退到 v{current}…',
  'upgrade.errMissingBackup': '缺少回退备份目录（{dir}）。',
  'upgrade.errMissingPrevCli': '找不到旧版本 CLI 入口文件（{cli}）。',
  'upgrade.errRbSvcHealth': '回退后的后台服务未通过健康检查（{detail}）。',
  'upgrade.rolledBackSvc': '↩️ 已将后台服务回退到 v{version} 且运行正常。可随时运行验证：{entry} status',
  'upgrade.rolledBackStandalone': '↩️ 已将独立客户端回退到 v{version} 且启动校验正常。可随时运行验证：{entry} status',
  'upgrade.rollbackFailed': '❌ 回退到 v{current} 时校验失败（{errors}）。原始错误：{reason}。已保留恢复路径：{paths}'
};

export const agentCatalogs: Record<AgentLocale, Record<AgentMessageKey, string>> = {
  en: enCatalog,
  'zh-CN': zhCNCatalog
};

export type AgentTranslator = (key: AgentMessageKey, vars?: Record<string, string | number>) => string;

/** Create a lightweight message translator for the resolved Agent locale. */
export function createAgentTranslator(locale?: AgentLocale): AgentTranslator {
  const effective = locale ?? getActiveAgentLocale();
  const catalog = agentCatalogs[effective] ?? agentCatalogs.en;
  return (key, vars) => {
    const template = catalog[key] ?? agentCatalogs.en[key];
    if (!vars) return template;
    return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) => (
      name in vars ? String(vars[name]) : match
    ));
  };
}

/** Format label padding cleanly across ASCII and wide CJK characters. */
export function formatReadyLabel(label: string, locale: AgentLocale): string {
  const text = `${label}:`;
  if (locale === 'zh-CN') return text.padEnd(7, ' ');
  return text.padEnd(15, ' ');
}
