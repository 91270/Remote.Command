import { execFile as execFileCallback } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, chmod, mkdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { loadConfig } from './agent-config.js';
import { isServiceInstalled, readInstalledServiceCliPath, updateInstalledService, verifyServiceHealth } from './agent-service.js';
import { endpoint, evaluateVersionStatus, projectVersion, semverVersion } from './protocol.js';

const execFileAsync = promisify(execFileCallback);

const upgradeHelp = `Usage: remote-command upgrade [options]

  --config PATH     Select the Agent JSON configuration file (defaults to ~/.remote-command/agent.json).
  --gateway URL     Override the Gateway HTTPS URL used to fetch updates.
  --check           Check whether a newer Agent version is available without installing.
  --force           Reinstall even if already on the target version or running from a source checkout.
  -y, --yes         Reserved for non-interactive confirmation.
  -h, --help        Show this help.`;

const maxTgzBytes = 50 * 1024 * 1024;
const maxRedirects = 5;

const upgradeOptions = {
  config: { type: 'string' },
  gateway: { type: 'string' },
  check: { type: 'boolean' },
  force: { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  help: { type: 'boolean', short: 'h' }
} as const;

export type UpgradeResult = {
  status: 'help' | 'checked' | 'up_to_date' | 'source_checkout' | 'upgraded' | 'rolled_back';
  currentVersion: string;
  activeVersion?: string;
  rolledBackFrom?: string;
  failureReason?: string;
  gatewayVersion?: string;
  installDir?: string;
  cliPath?: string;
  serviceUpdated?: boolean;
};

export type UpgradeDeps = {
  fetch?: typeof globalThis.fetch;
  execFile?: (file: string, args: string[], options: { cwd?: string; timeout?: number }) => Promise<{ stdout: string; stderr: string }>;
  homeDir?: string;
  cliPath?: string;
  nodePath?: string;
  currentVersion?: string;
  platform?: string;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  isServiceInstalled?: typeof isServiceInstalled;
  updateInstalledService?: typeof updateInstalledService;
  readInstalledServiceCliPath?: typeof readInstalledServiceCliPath;
  verifyServiceHealth?: typeof verifyServiceHealth;
  verifyCli?: (cliPath: string, expectedVersion: string) => Promise<string>;
};

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function resolveGatewayOrigin(
  explicitGateway: string | undefined,
  configFile: string,
  allowLoopback: boolean,
  env: NodeJS.ProcessEnv
): Promise<{ origin: string; allowLoopback: boolean }> {
  if (explicitGateway?.trim()) {
    return { origin: endpoint(explicitGateway.trim(), allowLoopback).origin, allowLoopback };
  }
  if (await fileExists(configFile)) {
    const cfg = await loadConfig(configFile);
    return { origin: cfg.origin, allowLoopback: allowLoopback || Boolean(cfg.allowInsecureLoopback) };
  }
  const envGateway = env.RCM_GATEWAY?.trim();
  if (envGateway) {
    return { origin: endpoint(envGateway, allowLoopback).origin, allowLoopback };
  }
  throw new Error(`No Gateway URL found. Pass --gateway <url>, set RCM_GATEWAY, or ensure ${configFile} exists.`);
}

async function fetchVersionMetadata(fetchFn: typeof globalThis.fetch, origin: string): Promise<{ version: string; tgzUrl: string }> {
  const res = await fetchFn(`${origin}/install/version`, {
    method: 'GET',
    redirect: 'error',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000)
  });
  if (!res.ok) {
    throw new Error(`Gateway version check failed with HTTP ${res.status}. Ensure the Gateway supports /install/version.`);
  }
  const data = await res.json() as { version?: unknown; tgzUrl?: unknown };
  const version = semverVersion.parse(data?.version);
  const tgzUrl = typeof data?.tgzUrl === 'string' && data.tgzUrl.trim() ? data.tgzUrl.trim() : `${origin}/install/agent.tgz`;
  return { version, tgzUrl };
}

async function downloadTgzSafely(
  fetchFn: typeof globalThis.fetch,
  startUrl: string,
  allowLoopback: boolean
): Promise<Buffer> {
  let currentUrl = new URL(startUrl);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (currentUrl.protocol !== 'https:' && !(allowLoopback && currentUrl.protocol === 'http:' && currentUrl.hostname === '127.0.0.1')) {
      throw new Error(`Refusing insecure package download URL: ${currentUrl.origin}`);
    }
    const res = await fetchFn(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(60_000)
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new Error(`Redirect response (${res.status}) missing Location header.`);
      const nextUrl = new URL(location, currentUrl);
      if (currentUrl.protocol === 'https:' && nextUrl.protocol !== 'https:') {
        throw new Error('Refusing HTTPS to HTTP downgrade during Agent package download.');
      }
      currentUrl = nextUrl;
      continue;
    }
    if (!res.ok) {
      throw new Error(`Failed to download Agent package (HTTP ${res.status}).`);
    }
    const lenHeader = res.headers.get('content-length');
    if (lenHeader && Number(lenHeader) > maxTgzBytes) {
      throw new Error(`Agent package exceeds maximum allowed size (${maxTgzBytes} bytes).`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) throw new Error('Downloaded Agent package is empty.');
    if (buf.length > maxTgzBytes) {
      throw new Error(`Agent package exceeds maximum allowed size (${maxTgzBytes} bytes).`);
    }
    return buf;
  }
  throw new Error('Too many redirects while downloading Agent package.');
}

async function updateWindowsLauncherIfPresent(
  baseDir: string,
  cliPath: string,
  platform: string
): Promise<void> {
  if (platform !== 'win32') return;
  const launcherCmd = join(baseDir, 'launch-agent.cmd');
  if (!await fileExists(launcherCmd)) return;
  const raw = await readFile(launcherCmd, 'utf8');
  const updated = raw.replace(/"([^"]*remote-cli\.js)"/i, `"${cliPath}"`);
  if (updated !== raw) {
    await writeFile(launcherCmd, updated, 'utf8');
  }
}

/** Keep fixed ~/.remote-command/current & bin/remote-command(.cmd) entrypoints aligned with active version. */
export async function syncFixedLaunchers(
  baseDir: string,
  cliPath: string,
  platform: string,
  nodePath: string
): Promise<void> {
  const installDir = resolve(dirname(cliPath), '..');
  const binDir = join(baseDir, 'bin');
  await mkdir(binDir, { recursive: true, mode: 0o700 });

  if (platform === 'win32') {
    const fixedCmd = join(binDir, 'remote-command.cmd');
    const content = `@echo off\r\n"${nodePath}" "${cliPath}" %*\r\n`;
    await writeFile(fixedCmd, content, 'utf8');
    await updateWindowsLauncherIfPresent(baseDir, cliPath, platform);
    return;
  }

  const currentLink = join(baseDir, 'current');
  const tmpLink = join(baseDir, `.current-${randomBytes(4).toString('hex')}`);
  await symlink(installDir, tmpLink);
  try {
    await rename(tmpLink, currentLink);
  } catch {
    await unlink(currentLink).catch(() => {});
    await rename(tmpLink, currentLink).catch(async () => {
      await rm(tmpLink, { recursive: true, force: true }).catch(() => {});
    });
  }

  const fixedSh = join(binDir, 'remote-command');
  const shContent = `#!/usr/bin/env bash
set -euo pipefail
TARGET_CLI="\${HOME}/.remote-command/current/dist/remote-cli.js"
if [ ! -f "$TARGET_CLI" ]; then
  TARGET_CLI="${cliPath}"
fi
export PATH="${dirname(nodePath)}:\${PATH}"
exec "${nodePath}" "$TARGET_CLI" "$@"
`;
  await writeFile(fixedSh, shContent, { mode: 0o755 });
  await chmod(fixedSh, 0o755).catch(() => {});
}

/** Check for updates from the configured Gateway and atomically upgrade the local Agent client. */
export async function runUpgrade(args: string[], deps: UpgradeDeps = {}): Promise<UpgradeResult> {
  const { values } = parseArgs({ args, options: upgradeOptions });
  const log = deps.log ?? (msg => console.log(msg));
  const currentVersion = deps.currentVersion ?? projectVersion;

  if (values.help) {
    log(upgradeHelp);
    return { status: 'help', currentVersion };
  }

  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const home = deps.homeDir ?? homedir();
  const baseDir = join(home, '.remote-command');
  const explicitConfig = values.config ?? env.RCM_AGENT_CONFIG;
  const configFile = explicitConfig ? resolve(explicitConfig) : join(baseDir, 'agent.json');
  const allowLoopback = env.RCM_ALLOW_INSECURE_LOOPBACK === '1';
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const runExec = deps.execFile ?? ((file, cmdArgs, opts) => execFileAsync(file, cmdArgs, { ...opts, maxBuffer: 10 * 1024 * 1024 }));
  const nodeBin = deps.nodePath ?? process.execPath;
  const checkServiceInstalled = deps.isServiceInstalled ?? isServiceInstalled;
  const migrateService = deps.updateInstalledService ?? updateInstalledService;
  const readPrevCliPath = deps.readInstalledServiceCliPath ?? readInstalledServiceCliPath;
  const checkServiceHealth = deps.verifyServiceHealth ?? verifyServiceHealth;
  const verifyCliVersion = deps.verifyCli ?? (async (cliFile: string, expectedVersion: string) => {
    const { stdout } = await runExec(nodeBin, [cliFile, '--version'], { timeout: 15_000 });
    const parsed = stdout.trim();
    if (!parsed) {
      throw new Error(`Upgraded CLI at ${cliFile} returned empty version output.`);
    }
    if (expectedVersion && parsed !== expectedVersion) {
      throw new Error(`Upgraded CLI version mismatch (expected ${expectedVersion}, got ${parsed}).`);
    }
    return parsed;
  });

  const { origin, allowLoopback: effectiveAllowLoopback } = await resolveGatewayOrigin(values.gateway, configFile, allowLoopback, env);
  const { version: targetVersion, tgzUrl } = await fetchVersionMetadata(fetchFn, origin);
  const versionStatus = evaluateVersionStatus(currentVersion, targetVersion);

  if (values.check) {
    if (versionStatus === 'current' || versionStatus === 'ahead') {
      log(`✅ Agent v${currentVersion} is up to date with Gateway (${origin}, v${targetVersion}).`);
    } else {
      log(`⬆️ Update available: Agent v${currentVersion} -> Gateway v${targetVersion} (${origin}). Run "remote-command upgrade" to install.`);
    }
    return { status: 'checked', currentVersion, gatewayVersion: targetVersion };
  }

  if (!values.force && (versionStatus === 'current' || versionStatus === 'ahead')) {
    log(`✅ Agent v${currentVersion} is already up to date with Gateway v${targetVersion}. Pass --force to reinstall.`);
    return { status: 'up_to_date', currentVersion, gatewayVersion: targetVersion };
  }

  const currentCliPath = deps.cliPath ?? await realpath(fileURLToPath(new URL('./remote-cli.js', import.meta.url)));
  const currentPkgRoot = resolve(dirname(currentCliPath), '..');
  if (!values.force && existsSync(join(currentPkgRoot, '.git'))) {
    log(`ℹ️ Running from source checkout (${currentPkgRoot}). Update via "git pull && npm run build", or pass --force to install standalone client v${targetVersion} into ${baseDir}.`);
    return { status: 'source_checkout', currentVersion, gatewayVersion: targetVersion };
  }

  const hasConfig = await fileExists(configFile);
  const serviceInstalled = hasConfig && await checkServiceInstalled(configFile, { platform, homeDir: home, env });
  const installedCliPath = serviceInstalled ? await readPrevCliPath(configFile, { platform, homeDir: home, env }) : null;
  const previousCliPath = installedCliPath ?? currentCliPath;

  log(`⬇️ Downloading Remote.Command Agent v${targetVersion} from ${origin}...`);
  const tgzBuffer = await downloadTgzSafely(fetchFn, tgzUrl, effectiveAllowLoopback);

  await mkdir(baseDir, { recursive: true, mode: 0o700 });
  const stageRoot = join(baseDir, `.upgrade-${targetVersion}-${randomBytes(6).toString('hex')}`);
  const tgzPath = join(stageRoot, 'agent.tgz');
  const extractDir = join(stageRoot, 'client');
  const targetDir = join(baseDir, `client-${targetVersion}`);
  const targetCli = join(targetDir, 'dist', 'remote-cli.js');
  const backupDir = join(baseDir, `.backup-${targetVersion}-${randomBytes(4).toString('hex')}`);
  let movedExistingToBackup = false;

  try {
    await mkdir(extractDir, { recursive: true, mode: 0o755 });
    await writeFile(tgzPath, tgzBuffer, { mode: 0o600 });

    const sysTar = platform === 'win32'
      ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      : '';
    const tarBin = platform === 'win32'
      ? (await fileExists(sysTar) ? sysTar : 'tar.exe')
      : 'tar';
    await runExec(tarBin, ['-xzf', 'agent.tgz', '-C', 'client', '--strip-components=1'], { cwd: stageRoot, timeout: 60_000 });

    const pkgJsonRaw = await readFile(join(extractDir, 'package.json'), 'utf8');
    const pkgJson = JSON.parse(pkgJsonRaw) as { name?: unknown; version?: unknown };
    if (pkgJson.name !== 'remote-command' || pkgJson.version !== targetVersion) {
      throw new Error(`Extracted package verification failed (expected remote-command@${targetVersion}).`);
    }

    const npmBin = platform === 'win32' ? 'npm.cmd' : 'npm';
    log(`📦 Installing runtime dependencies for v${targetVersion}...`);
    await runExec(npmBin, ['ci', '--omit=dev', '--ignore-scripts'], { cwd: extractDir, timeout: 120_000 });

    const stagedCli = join(extractDir, 'dist', 'remote-cli.js');
    if (!await fileExists(stagedCli)) {
      throw new Error('Upgraded package is missing dist/remote-cli.js.');
    }
    if (platform !== 'win32') {
      await chmod(stagedCli, 0o755).catch(() => {});
    }

    log(`🩺 Verifying staged Agent v${targetVersion} startup...`);
    await verifyCliVersion(stagedCli, targetVersion);
    await writeFile(join(extractDir, '.install-complete'), `${targetVersion}\n`, { mode: 0o644 });

    if (await fileExists(targetDir)) {
      await rename(targetDir, backupDir);
      movedExistingToBackup = true;
    }
    try {
      await rename(extractDir, targetDir);
    } catch (err) {
      if (movedExistingToBackup && await fileExists(backupDir)) {
        await rename(backupDir, targetDir).catch(() => {});
        movedExistingToBackup = false;
      }
      throw err;
    }
  } finally {
    await rm(stageRoot, { recursive: true, force: true }).catch(() => {});
  }

  await syncFixedLaunchers(baseDir, targetCli, platform, nodeBin);

  let serviceUpdated = false;
  if (serviceInstalled) {
    try {
      log(`🔄 Updating registered background service to v${targetVersion}...`);
      await migrateService(configFile, targetCli, { platform, homeDir: home, env });
      const health = await checkServiceHealth(configFile, { platform, homeDir: home, env });
      if (!health.healthy) {
        throw new Error(`Upgraded background service failed health check (${health.detail}).`);
      }
      serviceUpdated = true;
      log(`✅ Upgraded to v${targetVersion} and verified background service is running.`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      log(`⚠️ Upgrade to v${targetVersion} failed after activation (${reason}). Rolling back to v${currentVersion}...`);

      if (movedExistingToBackup && await fileExists(backupDir)) {
        await rm(targetDir, { recursive: true, force: true }).catch(() => {});
        await rename(backupDir, targetDir).catch(() => {});
        movedExistingToBackup = false;
      } else if (resolve(previousCliPath) !== resolve(targetCli)) {
        await rm(targetDir, { recursive: true, force: true }).catch(() => {});
      }

      await syncFixedLaunchers(baseDir, previousCliPath, platform, nodeBin).catch(() => {});
      await migrateService(configFile, previousCliPath, { platform, homeDir: home, env });

      let restoredVersion = currentVersion;
      try {
        restoredVersion = await verifyCliVersion(previousCliPath, currentVersion);
      } catch {
        // Keep reported previousVersion when CLI probe is stubbed or unavailable
      }
      const fixedEntry = join(baseDir, 'bin', platform === 'win32' ? 'remote-command.cmd' : 'remote-command');
      log(`↩️ Rolled back background service to v${restoredVersion}. Verify anytime with: ${fixedEntry} status`);
      return {
        status: 'rolled_back',
        currentVersion: restoredVersion,
        activeVersion: restoredVersion,
        rolledBackFrom: targetVersion,
        failureReason: reason,
        gatewayVersion: targetVersion,
        cliPath: previousCliPath,
        serviceUpdated: false
      };
    }
  } else {
    log(`✅ Upgraded Agent to v${targetVersion} (${targetDir}).`);
    log(`   Active CLI: ${join(baseDir, 'bin', platform === 'win32' ? 'remote-command.cmd' : 'remote-command')} status`);
  }

  if (movedExistingToBackup) {
    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }

  return {
    status: 'upgraded',
    currentVersion: targetVersion,
    activeVersion: targetVersion,
    gatewayVersion: targetVersion,
    installDir: targetDir,
    cliPath: targetCli,
    serviceUpdated
  };
}
