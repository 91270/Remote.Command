import { execFile as execFileCallback } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, chmod, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { loadConfig } from './agent-config.js';
import { isServiceInstalled, updateInstalledService } from './agent-service.js';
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
  status: 'help' | 'checked' | 'up_to_date' | 'source_checkout' | 'upgraded';
  currentVersion: string;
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
  currentVersion?: string;
  platform?: string;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  isServiceInstalled?: typeof isServiceInstalled;
  updateInstalledService?: typeof updateInstalledService;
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
  const checkServiceInstalled = deps.isServiceInstalled ?? isServiceInstalled;
  const migrateService = deps.updateInstalledService ?? updateInstalledService;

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

    const tarBin = platform === 'win32' ? 'tar.exe' : 'tar';
    await runExec(tarBin, ['-xzf', tgzPath, '-C', extractDir, '--strip-components=1'], { timeout: 60_000 });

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
    if (movedExistingToBackup) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    await rm(stageRoot, { recursive: true, force: true }).catch(() => {});
  }

  await updateWindowsLauncherIfPresent(baseDir, targetCli, platform);

  let serviceUpdated = false;
  if (await fileExists(configFile) && await checkServiceInstalled(configFile, { platform, homeDir: home, env })) {
    log(`🔄 Updating registered background service to v${targetVersion}...`);
    await migrateService(configFile, targetCli, { platform, homeDir: home, env });
    serviceUpdated = true;
    log(`✅ Upgraded to v${targetVersion} and restarted background service.`);
  } else {
    log(`✅ Upgraded Agent to v${targetVersion} (${targetDir}).`);
    log(`   Run with: "${process.execPath}" "${targetCli}" remote${explicitConfig ? ` --config "${configFile}"` : ''}`);
  }

  return {
    status: 'upgraded',
    currentVersion,
    gatewayVersion: targetVersion,
    installDir: targetDir,
    cliPath: targetCli,
    serviceUpdated
  };
}
