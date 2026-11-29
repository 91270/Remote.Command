import { execFileSync } from 'node:child_process';
import { access, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './agent-config.js';
import { agentLock, identity, identityFile } from './client-commands.js';
import { agentClientId, hash } from './protocol.js';

const actions = ['render', 'install', 'start', 'stop', 'status', 'remove'];
const help = 'Usage: remote-command service render|install|start|stop|status|remove CONFIG';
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
  if ([name, node, ...args].some(value => /[\u0000-\u001f\u007f]/.test(value))) throw new Error('Service paths must not contain control characters.');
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
  throw new Error('Background services support macOS, Linux and Windows.');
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

/** Update an existing installed background service to run the upgraded CLI entrypoint and restart it. */
export async function updateInstalledService(
  configFile: string,
  newCliPath: string,
  options: { nodePath?: string; platform?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<void> {
  const cfgFile = await realpath(resolve(configFile));
  const platform = options.platform ?? process.platform;
  const cli = await realpath(resolve(newCliPath));
  if (!isStableServiceCliPath(cli)) throw new Error('Install the package to a stable local path before updating a service.');
  const node = await realpath(options.nodePath ?? process.execPath);
  const { label } = serviceMetadata(platform, cfgFile);

  if (platform === 'win32') {
    const args = [cli, 'agent', 'run', cfgFile, '--service', '--disable-no-sleep'];
    if ([label, node, ...args].some(value => /[\u0000-\u001f\u007f]/.test(value))) {
      throw new Error('Service paths must not contain control characters.');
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
  if (!file) throw new Error('Background services support macOS, Linux and Windows.');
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

export async function runService(args: string[]) {
  const [action, configFile] = args;
  if (action === '--help' || action === '-h') { console.log(help); return; }
  if (args.length !== 2 || !action || !actions.includes(action) || !configFile) throw new Error(help);
  const cfgFile = await realpath(resolve(configFile));
  const platform = process.platform;
  const { label, backend } = serviceMetadata(platform, cfgFile);
  const cli = await realpath(fileURLToPath(new URL('./remote-cli.js', import.meta.url)));
  const node = await realpath(process.execPath);
  const cmds = formatServiceCommands(cli, cfgFile, node, platform);
  const definition = serviceDefinition(platform, label, node, cli, cfgFile);
  if (action === 'render') { process.stdout.write(definition); return; }

  if (action === 'install') {
    if (!isStableServiceCliPath(cli)) throw new Error('Install the package to a stable local path before registering a service.');
    const cfg = await loadConfig(cfgFile);
    const paired = identity.parse(JSON.parse(await readFile(identityFile(cfg), 'utf8')));
    if (paired.origin !== cfg.origin) throw new Error('Pair the Agent with the configured Gateway first.');
    const release = await agentLock(cfg);
    await release();
  }

  const printInstalledSummary = () => {
    console.log(`✅ Background service installed and started (${backend}: ${label})`);
    console.log(`   Config: ${cfgFile}`);
    console.log(`   Status: ${cmds.status}`);
    console.log(`   Stop:   ${cmds.stop}`);
    console.log(`   Start:  ${cmds.start}`);
    console.log(`   Remove: ${cmds.remove}`);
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
        throw new Error(`Background service is already installed (${label}). Check status with: ${cmds.status} or remove it first with: ${cmds.remove}`);
      }
      throw error;
    }
    try {
      if (mac) ctl('bootstrap', domain, file);
      else { ctl('daemon-reload'); ctl('enable', '--now', unit); }
    } catch (error) {
      // Keep the registration file available for status or removal after a partial manager failure.
      throw new Error('Service registration failed. Check the manager output and remove the generated service before retrying.', { cause: error });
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
