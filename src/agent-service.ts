import { execFileSync } from 'node:child_process';
import { access, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './agent-config.js';
import { createAgentTranslator, extractCliLangFlag, resolveAgentLocale, setActiveAgentLocale } from './agent-i18n.js';
import { agentLock, identity, identityFile } from './client-commands.js';
import { agentClientId, hash } from './protocol.js';

const actions = ['render', 'install', 'start', 'stop', 'status', 'remove'];
const xml = (value: string) => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]!);
const systemd = (value: string) => '"' + value.replace(/[\\"]/g, '\\$&').replaceAll('%', '%%').replaceAll('$', () => '$$') + '"';
const powershell = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const windows = (value: string) => '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';

function shellArg(value: string, platform: string): string {
  if (platform === 'win32') return '"' + value.replaceAll('"', '\\"') + '"';
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

export function isStableServiceCliPath(cliPath: string): boolean {
  return !cliPath.split(/[/\\]+/).includes('_npx');
}

export function serviceMetadata(platform: string, configFile: string) {
  const normalized = platform === 'win32' ? configFile.toLowerCase() : configFile;
  const id = agentClientId + '-' + hash(normalized).slice(0, 12).replace(/_/g, 'a');
  const label = platform === 'darwin' ? 'io.' + id : id;
  const backend = platform === 'darwin'
    ? 'LaunchAgent'
    : platform === 'win32'
      ? 'Windows Task Scheduler'
      : 'systemd --user';
  return { id, label, backend };
}

export function formatServiceCommands(
  cliPath: string,
  configFile: string,
  nodePath = process.execPath,
  platform = process.platform
) {
  const prefix = `${shellArg(nodePath, platform)} ${shellArg(cliPath, platform)} service`;
  const target = shellArg(configFile, platform);
  return {
    status: `${prefix} status ${target}`,
    stop: `${prefix} stop ${target}`,
    start: `${prefix} start ${target}`,
    remove: `${prefix} remove ${target}`
  };
}

export function serviceDefinition(platform: string, name: string, node: string, cli: string, file: string) {
  const args = [cli, 'agent', 'run', file, '--service', '--disable-no-sleep'];
  if ([name, node, ...args].some(value => /[\u0000-\u001f\u007f]/.test(value))) throw new Error(createAgentTranslator()('service.errControlChars'));
  if (platform === 'linux') return `[Unit]
Description=Remote.Command Agent

[Service]
Type=exec
ExecStart=${[node, ...args].map(systemd).join(' ')}
Restart=on-failure
RestartSec=10s
TimeoutStopSec=25s
KillMode=mixed
UMask=0077

[Install]
WantedBy=default.target
`;
  if (platform === 'darwin') return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(name)}</string>
  <key>ProgramArguments</key><array>
${[node, ...args].map(value => `    <string>${xml(value)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>25</integer>
</dict></plist>
`;
  if (platform === 'win32') return `$ErrorActionPreference = 'Stop'
$name = ${powershell(name)}
if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { throw 'The Agent task already exists.' }
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute ${powershell(node)} -Argument ${powershell(args.map(windows).join(' '))}
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
try { Start-ScheduledTask -TaskName $name } catch { Unregister-ScheduledTask -TaskName $name -Confirm:$false; throw }
`;
  throw new Error(createAgentTranslator()('service.errUnsupportedOs'));
}

function run(executable: string, args: string[]) {
  execFileSync(executable, args, { stdio: 'inherit', timeout: 40000, windowsHide: true });
}

/** Return the service definition file path for macOS/Linux, or null on Windows. */
export function serviceDefinitionPath(
  platform: string,
  label: string,
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (platform === 'darwin') return join(homeDir, 'Library', 'LaunchAgents', label + '.plist');
  if (platform === 'linux') {
    const userConfig = env.XDG_CONFIG_HOME;
    const base = userConfig && isAbsolute(userConfig) ? userConfig : join(homeDir, '.config');
    return join(base, 'systemd', 'user', label + '.service');
  }
  return null;
}

/** Check whether a background service is already installed for the given Agent config. */
export async function isServiceInstalled(
  configFile: string,
  options: { platform?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<boolean> {
  const cfgFile = await realpath(resolve(configFile));
  const platform = options.platform ?? process.platform;
  const { label } = serviceMetadata(platform, cfgFile);
  if (platform === 'win32') {
    if (process.platform !== 'win32') return false;
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = `$ErrorActionPreference = 'Stop'; if (Get-ScheduledTask -TaskName ${powershell(label)} -ErrorAction SilentlyContinue) { 'TRUE' } else { 'FALSE' }`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    try {
      const out = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true
      }).trim();
      return out === 'TRUE';
    } catch {
      return false;
    }
  }
  const file = serviceDefinitionPath(platform, label, options.homeDir, options.env);
  if (!file) return false;
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

export type ServiceStatus = {
  installed: boolean;
  running: boolean;
  backend: string;
  label: string;
  cliPath: string | null;
  detail?: string;
};

const unescapeXml = (value: string) => value
  .replaceAll('&lt;', '<')
  .replaceAll('&gt;', '>')
  .replaceAll('&quot;', '"')
  .replaceAll('&apos;', "'")
  .replaceAll('&amp;', '&');

/** Read the currently registered CLI script path from an installed background service definition. */
export async function readInstalledServiceCliPath(
  configFile: string,
  options: { platform?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<string | null> {
  const cfgPath = await realpath(resolve(configFile)).catch(() => resolve(configFile));
  const platform = options.platform ?? process.platform;
  const { label } = serviceMetadata(platform, cfgPath);

  if (platform === 'win32') {
    if (process.platform !== 'win32') return null;
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = `$ErrorActionPreference = 'Stop'; $t = Get-ScheduledTask -TaskName ${powershell(label)} -ErrorAction SilentlyContinue; if ($t -and $t.Actions.Count -gt 0) { $t.Actions[0].Arguments }`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    try {
      const out = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true
      }).trim();
      const match = /"([^"]*remote-cli\.js)"/i.exec(out);
      return match?.[1] ?? null;
    } catch {
      return null;
    }
  }

  const file = serviceDefinitionPath(platform, label, options.homeDir, options.env);
  if (!file) return null;
  try {
    const content = await readFile(file, 'utf8');
    if (platform === 'darwin') {
      const match = /<string>([^<]*remote-cli\.js)<\/string>/i.exec(content);
      return match?.[1] ? unescapeXml(match[1]) : null;
    }
    const execLine = content.split(/\r?\n/).find(line => line.startsWith('ExecStart='));
    if (!execLine) return null;
    const match = /"([^"]*remote-cli\.js)"|([^\s"]*remote-cli\.js)/i.exec(execLine.slice('ExecStart='.length));
    const rawPath = match?.[1] ?? match?.[2];
    return rawPath ? rawPath.replace(/\\(.)/g, '$1').replaceAll('%%', '%').replaceAll('$$', '$') : null;
  } catch {
    return null;
  }
}

/** Query installation state, registered CLI path, and live running status of the Agent background service. */
export async function readServiceStatus(
  configFile: string,
  options: { platform?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<ServiceStatus> {
  const cfgPath = await realpath(resolve(configFile)).catch(() => resolve(configFile));
  const platform = options.platform ?? process.platform;
  const { label, backend } = serviceMetadata(platform, cfgPath);
  const installed = await isServiceInstalled(cfgPath, options);
  const cliPath = installed ? await readInstalledServiceCliPath(cfgPath, options) : null;
  if (!installed) {
    return { installed: false, running: false, backend, label, cliPath: null, detail: 'Service is not installed.' };
  }

  if (platform === 'win32') {
    if (process.platform !== 'win32') {
      return { installed: true, running: false, backend, label, cliPath, detail: 'Unable to query Windows task on non-Windows host.' };
    }
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = `$ErrorActionPreference = 'Stop'; $t = Get-ScheduledTask -TaskName ${powershell(label)} -ErrorAction SilentlyContinue; if ($t) { $t.State }`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    try {
      const state = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true
      }).trim();
      const running = state === 'Running';
      return { installed: true, running, backend, label, cliPath, detail: state || 'Unknown' };
    } catch (err) {
      return { installed: true, running: false, backend, label, cliPath, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  if (platform === 'darwin') {
    if (process.platform !== 'darwin') {
      return { installed: true, running: false, backend, label, cliPath, detail: 'LaunchAgent installed (inactive on non-macOS host).' };
    }
    try {
      const target = `gui/${process.getuid!()}/${label}`;
      const out = execFileSync('/bin/launchctl', ['print', target], {
        encoding: 'utf8',
        timeout: 10000,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      const running = /\bstate\s*=\s*running\b/i.test(out) || /\bpid\s*=\s*\d+/i.test(out);
      const stateMatch = /\bstate\s*=\s*([^\n]+)/i.exec(out);
      return { installed: true, running, backend, label, cliPath, detail: stateMatch?.[1]?.trim() ?? (running ? 'running' : 'stopped') };
    } catch {
      return { installed: true, running: false, backend, label, cliPath, detail: 'not loaded' };
    }
  }

  if (process.platform !== 'linux') {
    return { installed: true, running: false, backend, label, cliPath, detail: 'systemd unit installed (inactive on non-Linux host).' };
  }
  try {
    const out = execFileSync('systemctl', ['--user', 'is-active', `${label}.service`], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
    const running = out === 'active';
    return { installed: true, running, backend, label, cliPath, detail: out || 'inactive' };
  } catch (err) {
    const stdout = (err as { stdout?: unknown }).stdout;
    const state = typeof stdout === 'string' && stdout.trim() ? stdout.trim() : 'inactive';
    return { installed: true, running: false, backend, label, cliPath, detail: state };
  }
}

/** Verify a restarted Agent background service starts and remains healthy across two checks. */
export async function verifyServiceHealth(
  configFile: string,
  options: { timeoutMs?: number; intervalMs?: number; platform?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<{ healthy: boolean; detail: string }> {
  const timeoutMs = Math.max(500, options.timeoutMs ?? 4000);
  const intervalMs = Math.max(200, options.intervalMs ?? 700);
  const deadline = Date.now() + timeoutMs;
  let lastStatus: ServiceStatus = { installed: false, running: false, backend: '', label: '', cliPath: null, detail: 'Not checked' };

  while (Date.now() < deadline) {
    lastStatus = await readServiceStatus(configFile, options);
    if (lastStatus.running) {
      await new Promise(resolveDelay => setTimeout(resolveDelay, Math.min(intervalMs, Math.max(100, deadline - Date.now()))));
      const recheck = await readServiceStatus(configFile, options);
      if (recheck.running) {
        return { healthy: true, detail: recheck.detail ?? 'running' };
      }
      lastStatus = recheck;
    } else {
      await new Promise(resolveDelay => setTimeout(resolveDelay, Math.min(intervalMs, Math.max(100, deadline - Date.now()))));
    }
  }
  return {
    healthy: false,
    detail: lastStatus.detail ? `${lastStatus.backend} state: ${lastStatus.detail}` : 'Background service failed to stay running.'
  };
}

/** Update an existing installed background service to run the upgraded CLI entrypoint and restart it. */
export async function updateInstalledService(
  configFile: string,
  newCliPath: string,
  options: { nodePath?: string; platform?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<void> {
  const cfgFile = await realpath(resolve(configFile));
  const platform = options.platform ?? process.platform;
  const cli = await realpath(resolve(newCliPath));
  if (!isStableServiceCliPath(cli)) throw new Error(createAgentTranslator()('service.errStablePathUpdate'));
  const node = await realpath(options.nodePath ?? process.execPath);
  const { label } = serviceMetadata(platform, cfgFile);

  if (platform === 'win32') {
    const args = [cli, 'agent', 'run', cfgFile, '--service', '--disable-no-sleep'];
    if ([label, node, ...args].some(value => /[\u0000-\u001f\u007f]/.test(value))) {
      throw new Error(createAgentTranslator()('service.errControlChars'));
    }
    const script = `$ErrorActionPreference = 'Stop'
$name = ${powershell(label)}
$task = Get-ScheduledTask -TaskName $name -ErrorAction Stop
$action = New-ScheduledTaskAction -Execute ${powershell(node)} -Argument ${powershell(args.map(windows).join(' '))}
if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $name }
Set-ScheduledTask -TaskName $name -Action $action | Out-Null
Start-ScheduledTask -TaskName $name
`;
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    run(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]);
    return;
  }

  const file = serviceDefinitionPath(platform, label, options.homeDir, options.env);
  if (!file) throw new Error(createAgentTranslator()('service.errUnsupportedOs'));
  const definition = serviceDefinition(platform, label, node, cli, cfgFile);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, definition, { mode: 0o600 });

  if (platform === 'darwin') {
    const domain = 'gui/' + process.getuid!();
    const target = domain + '/' + label;
    try {
      execFileSync('/bin/launchctl', ['print', target], { stdio: 'ignore' });
      run('/bin/launchctl', ['bootout', target]);
    } catch (error) {
      if ((error as { status?: number }).status !== 113) throw error;
    }
    run('/bin/launchctl', ['bootstrap', domain, file]);
    return;
  }

  const unit = label + '.service';
  run('systemctl', ['--user', 'daemon-reload']);
  run('systemctl', ['--user', 'restart', unit]);
}

export async function runService(rawArgs: string[]) {
  const { cliLang, rest: args } = extractCliLangFlag(rawArgs);
  const cliLocale = resolveAgentLocale({ cliLang });
  setActiveAgentLocale(cliLocale);
  let t = createAgentTranslator(cliLocale);
  const [action, configFile] = args;
  if (action === '--help' || action === '-h') { console.log(t('service.help')); return; }
  if (args.length !== 2 || !action || !actions.includes(action) || !configFile) throw new Error(t('service.help'));
  const cfgFile = await realpath(resolve(configFile));
  const platform = process.platform;
  const { label, backend } = serviceMetadata(platform, cfgFile);
  const cli = await realpath(fileURLToPath(new URL('./remote-cli.js', import.meta.url)));
  const node = await realpath(process.execPath);
  const cmds = formatServiceCommands(cli, cfgFile, node, platform);
  const definition = serviceDefinition(platform, label, node, cli, cfgFile);
  if (action === 'render') { process.stdout.write(definition); return; }

  const cfg = action === 'install' ? await loadConfig(cfgFile) : undefined;
  const effectiveLocale = resolveAgentLocale({ cliLang, configLang: cfg?.language });
  setActiveAgentLocale(effectiveLocale);
  t = createAgentTranslator(effectiveLocale);

  if (action === 'install') {
    if (!isStableServiceCliPath(cli)) throw new Error(t('service.errStablePathRegister'));
    const paired = identity.parse(JSON.parse(await readFile(identityFile(cfg!), 'utf8')));
    if (paired.origin !== cfg!.origin) throw new Error(t('service.errPairFirst'));
    const release = await agentLock(cfg!);
    await release();
  }

  const printInstalledSummary = () => {
    console.log(t('service.installedBanner', { backend, label }));
    console.log(t('service.installedConfig', { cfgFile }));
    console.log(t('service.installedStatus', { cmd: cmds.status }));
    console.log(t('service.installedStop', { cmd: cmds.stop }));
    console.log(t('service.installedStart', { cmd: cmds.start }));
    console.log(t('service.installedRemove', { cmd: cmds.remove }));
  };

  if (platform === 'win32') {
    const task = '-TaskName ' + powershell(label);
    const commands: Record<string, string> = {
      install: definition,
      start: 'Start-ScheduledTask ' + task,
      stop: 'Stop-ScheduledTask ' + task,
      status: 'Get-ScheduledTask ' + task + ' | Format-List TaskName,State',
      remove: '$task = Get-ScheduledTask ' + task + '; if ($task.State -eq \'Running\') { Stop-ScheduledTask ' + task + ' }; Unregister-ScheduledTask ' + task + ' -Confirm:$false'
    };
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const encoded = Buffer.from("$ErrorActionPreference = 'Stop'\n" + commands[action], 'utf16le').toString('base64');
    run(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]);
    if (action === 'install') printInstalledSummary();
    return;
  }

  const unit = label + '.service';
  const mac = platform === 'darwin';
  const file = serviceDefinitionPath(platform, label)!;
  const domain = mac ? 'gui/' + process.getuid!() : '';
  const target = domain + '/' + label;
  const ctl = (...args: string[]) => run(mac ? '/bin/launchctl' : 'systemctl', mac ? args : ['--user', ...args]);

  if (action === 'install') {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    try {
      await writeFile(file, definition, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(t('service.errAlreadyInstalled', { label, statusCmd: cmds.status, removeCmd: cmds.remove }));
      }
      throw error;
    }
    try {
      if (mac) ctl('bootstrap', domain, file);
      else { ctl('daemon-reload'); ctl('enable', '--now', unit); }
    } catch (error) {
      // Keep the registration file available for status or removal after a partial manager failure.
      throw new Error(t('service.errRegistrationFailed'), { cause: error });
    }
    printInstalledSummary();
  } else if (action === 'remove') {
    await readFile(file);
    if (mac) {
      try { execFileSync('/bin/launchctl', ['print', target], { stdio: 'ignore' }); ctl('bootout', target); }
      catch (error) { if ((error as { status?: number }).status !== 113) throw error; }
    } else ctl('disable', '--now', unit);
    await unlink(file);
    if (!mac) ctl('daemon-reload');
  } else if (mac) {
    if (action === 'status') ctl('print', target);
    if (action === 'stop') ctl('bootout', target);
    if (action === 'start') {
      try { execFileSync('/bin/launchctl', ['print', target], { stdio: 'ignore' }); }
      catch (error) {
        if ((error as { status?: number }).status !== 113) throw error;
        ctl('bootstrap', domain, file);
        return;
      }
      ctl('kickstart', target);
    }
  } else ctl(action, unit);
}
