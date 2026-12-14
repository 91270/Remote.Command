import { execFile as execFileCallback } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, chmod, mkdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, win32 as win32Path } from 'node:path';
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

export const UPGRADE_EXIT_CODES = {
  OK: 0,
  FAILED: 1,
  ROLLED_BACK: 2,
  ROLLBACK_FAILED: 3
} as const;

export type NpmInvocation = {
  file: string;
  args: string[];
  windowsHide?: boolean;
};

/** Resolve how npm should be launched on the current OS without relying on Node spawning .cmd directly. */
export function resolveNpmInvocation(
  npmArgs: string[],
  options: {
    platform?: string;
    nodePath?: string;
    env?: NodeJS.ProcessEnv;
    fileExistsSync?: (path: string) => boolean;
  } = {}
): NpmInvocation {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return { file: 'npm', args: [...npmArgs] };
  }
  const checkExists = options.fileExistsSync ?? existsSync;
  const nodeBin = options.nodePath ?? process.execPath;
  const env = options.env ?? process.env;
  const nodeDir = win32Path.dirname(nodeBin);
  const candidates: string[] = [];
  if (typeof env.npm_execpath === 'string' && /npm-cli\.js$/i.test(env.npm_execpath.trim())) {
    candidates.push(env.npm_execpath.trim());
  }
  candidates.push(
    win32Path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    win32Path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  );
  for (const candidate of candidates) {
    if (checkExists(candidate)) {
      return { file: nodeBin, args: [candidate, ...npmArgs], windowsHide: true };
    }
  }
  const comspec = env.ComSpec?.trim() || env.COMSPEC?.trim() || 'cmd.exe';
  return { file: comspec, args: ['/d', '/s', '/c', 'npm.cmd', ...npmArgs], windowsHide: true };
}

export type RollbackCheckStatus = 'ok' | 'failed';

export type RollbackChecks = {
  directory: RollbackCheckStatus;
  launcher: RollbackCheckStatus;
  version: RollbackCheckStatus;
  service: RollbackCheckStatus | 'skipped';
};

export type UpgradeRecoveryPaths = {
  previousCliPath: string;
  targetDir: string;
  backupDir?: string;
  failedTargetDir?: string;
};

export type UpgradeResult = {
  status: 'help' | 'checked' | 'up_to_date' | 'source_checkout' | 'upgraded' | 'rolled_back' | 'rollback_failed';
  currentVersion: string;
  activeVersion?: string;
  rolledBackFrom?: string;
  failureReason?: string;
  rollbackVerified?: boolean;
  rollbackChecks?: RollbackChecks;
  rollbackErrors?: string[];
  recoveryPaths?: UpgradeRecoveryPaths;
  gatewayVersion?: string;
  installDir?: string;
  cliPath?: string;
  serviceUpdated?: boolean;
};

/** Map an upgrade result to its CLI exit code (0=ok, 2=verified rollback, 3=rollback failed). */
export function upgradeExitCode(result: UpgradeResult): number {
  if (result.status === 'rolled_back') return UPGRADE_EXIT_CODES.ROLLED_BACK;
  if (result.status === 'rollback_failed') return UPGRADE_EXIT_CODES.ROLLBACK_FAILED;
  return UPGRADE_EXIT_CODES.OK;
}

export type UpgradeDeps = {
  fetch?: typeof globalThis.fetch;
  execFile?: (
    file: string,
    args: string[],
    options: { cwd?: string; timeout?: number; windowsHide?: boolean; env?: NodeJS.ProcessEnv }
  ) => Promise<{ stdout: string; stderr: string }>;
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
  syncLaunchers?: typeof syncFixedLaunchers;
  fsOps?: {
    rename?: typeof rename;
    rm?: typeof rm;
  };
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
    try {
      await rename(tmpLink, currentLink);
    } catch (renameErr) {
      await rm(tmpLink, { recursive: true, force: true }).catch(() => {});
      throw renameErr;
    }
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
  const syncLaunchersFn = deps.syncLaunchers ?? syncFixedLaunchers;
  const renameFn = deps.fsOps?.rename ?? rename;
  const rmFn = deps.fsOps?.rm ?? rm;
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

    const npmCmd = resolveNpmInvocation(['ci', '--omit=dev', '--ignore-scripts'], {
      platform,
      nodePath: nodeBin,
      env
    });
    log(`📦 Installing runtime dependencies for v${targetVersion}...`);
    try {
      await runExec(npmCmd.file, npmCmd.args, {
        cwd: extractDir,
        timeout: 120_000,
        env,
        ...(npmCmd.windowsHide ? { windowsHide: true } : {})
      });
    } catch (err) {
      const errObj = err as { stderr?: unknown };
      const stderrSnippet = typeof errObj?.stderr === 'string' && errObj.stderr.trim()
        ? errObj.stderr.trim().split(/\r?\n/).slice(-3).join(' | ')
        : '';
      const baseMsg = err instanceof Error ? err.message : String(err);
      const detail = stderrSnippet && !baseMsg.includes(stderrSnippet) ? `${baseMsg} (${stderrSnippet})` : baseMsg;
      throw new Error(`Dependency installation failed during upgrade to v${targetVersion} (npm ci --omit=dev --ignore-scripts): ${detail}`);
    }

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
      await renameFn(targetDir, backupDir);
      movedExistingToBackup = true;
    }
    try {
      await renameFn(extractDir, targetDir);
    } catch (err) {
      if (movedExistingToBackup && await fileExists(backupDir)) {
        await renameFn(backupDir, targetDir).catch(() => {});
        movedExistingToBackup = false;
      }
      throw err;
    }
  } finally {
    await rmFn(stageRoot, { recursive: true, force: true }).catch(() => {});
  }

  let serviceUpdated = false;
  try {
    await syncLaunchersFn(baseDir, targetCli, platform, nodeBin);

    if (serviceInstalled) {
      log(`🔄 Updating registered background service to v${targetVersion}...`);
      await migrateService(configFile, targetCli, { platform, homeDir: home, env });
      const health = await checkServiceHealth(configFile, { platform, homeDir: home, env });
      if (!health.healthy) {
        throw new Error(`Upgraded background service failed health check (${health.detail}).`);
      }
      serviceUpdated = true;
      log(`✅ Upgraded to v${targetVersion} and verified background service is running.`);
    } else {
      log(`✅ Upgraded Agent to v${targetVersion} (${targetDir}).`);
      log(`   Active CLI: ${join(baseDir, 'bin', platform === 'win32' ? 'remote-command.cmd' : 'remote-command')} status`);
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log(`⚠️ Upgrade to v${targetVersion} failed after activation (${reason}). Rolling back to v${currentVersion}...`);

    const rollbackChecks: RollbackChecks = {
      directory: 'ok',
      launcher: 'ok',
      version: 'ok',
      service: serviceInstalled ? 'ok' : 'skipped'
    };
    const rollbackErrors: string[] = [];
    const failedTargetDir = join(baseDir, `.failed-${targetVersion}-${randomBytes(4).toString('hex')}`);
    let movedFailedTarget = false;

    try {
      if (movedExistingToBackup) {
        if (await fileExists(targetDir)) {
          await renameFn(targetDir, failedTargetDir);
          movedFailedTarget = true;
        }
        if (!await fileExists(backupDir)) {
          throw new Error(`Backup directory is missing (${backupDir}).`);
        }
        await renameFn(backupDir, targetDir);
        movedExistingToBackup = false;
      } else if (resolve(previousCliPath) !== resolve(targetCli)) {
        if (await fileExists(targetDir)) {
          await renameFn(targetDir, failedTargetDir);
          movedFailedTarget = true;
        }
      }
      if (!await fileExists(previousCliPath)) {
        throw new Error(`Previous CLI entrypoint is missing (${previousCliPath}).`);
      }
    } catch (dirErr) {
      rollbackChecks.directory = 'failed';
      rollbackErrors.push(`directory: ${dirErr instanceof Error ? dirErr.message : String(dirErr)}`);
    }

    try {
      await syncLaunchersFn(baseDir, previousCliPath, platform, nodeBin);
    } catch (launcherErr) {
      rollbackChecks.launcher = 'failed';
      rollbackErrors.push(`launcher: ${launcherErr instanceof Error ? launcherErr.message : String(launcherErr)}`);
    }

    let restoredVersion: string | undefined;
    try {
      restoredVersion = await verifyCliVersion(previousCliPath, currentVersion);
    } catch (verErr) {
      rollbackChecks.version = 'failed';
      rollbackErrors.push(`version: ${verErr instanceof Error ? verErr.message : String(verErr)}`);
    }

    if (serviceInstalled) {
      try {
        await migrateService(configFile, previousCliPath, { platform, homeDir: home, env });
        const rbHealth = await checkServiceHealth(configFile, { platform, homeDir: home, env });
        if (!rbHealth.healthy) {
          throw new Error(`Rolled-back background service failed health check (${rbHealth.detail}).`);
        }
      } catch (svcErr) {
        rollbackChecks.service = 'failed';
        rollbackErrors.push(`service: ${svcErr instanceof Error ? svcErr.message : String(svcErr)}`);
      }
    }

    const rollbackVerified = rollbackErrors.length === 0 && Boolean(restoredVersion);
    const fixedEntry = join(baseDir, 'bin', platform === 'win32' ? 'remote-command.cmd' : 'remote-command');

    if (rollbackVerified) {
      if (movedFailedTarget) {
        await rmFn(failedTargetDir, { recursive: true, force: true }).catch(() => {});
      }
      log(
        serviceInstalled
          ? `↩️ Rolled back background service to v${restoredVersion} and verified health. Verify anytime with: ${fixedEntry} status`
          : `↩️ Rolled back standalone Agent to v${restoredVersion} and verified CLI. Verify anytime with: ${fixedEntry} status`
      );
      return {
        status: 'rolled_back',
        currentVersion: restoredVersion!,
        activeVersion: restoredVersion!,
        rolledBackFrom: targetVersion,
        failureReason: reason,
        rollbackVerified: true,
        rollbackChecks,
        gatewayVersion: targetVersion,
        cliPath: previousCliPath,
        serviceUpdated: false
      };
    }

    const recoveryPaths: UpgradeRecoveryPaths = {
      previousCliPath,
      targetDir,
      ...(await fileExists(backupDir) ? { backupDir } : {}),
      ...(movedFailedTarget && await fileExists(failedTargetDir) ? { failedTargetDir } : {})
    };
    log(
      `❌ Rollback to v${currentVersion} failed verification (${rollbackErrors.join('; ')}). ` +
      `Original failure: ${reason}. Preserved recovery paths: ${JSON.stringify(recoveryPaths)}`
    );
    return {
      status: 'rollback_failed',
      currentVersion,
      rolledBackFrom: targetVersion,
      failureReason: reason,
      rollbackVerified: false,
      rollbackChecks,
      rollbackErrors,
      recoveryPaths,
      gatewayVersion: targetVersion,
      cliPath: previousCliPath,
      serviceUpdated: false
    };
  }

  if (movedExistingToBackup) {
    await rmFn(backupDir, { recursive: true, force: true }).catch(() => {});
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
