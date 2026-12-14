#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runAgentCli } from './agent.js';
import { createAgentTranslator, extractCliLangFlag, formatReadyLabel, resolveAgentLocale, setActiveAgentLocale } from './agent-i18n.js';
import { isStableServiceCliPath, readServiceStatus, runService } from './agent-service.js';
import { loadConfig, resolveAgentConfig } from './agent-config.js';
import { runUpgrade, upgradeExitCode, type UpgradeDeps, type UpgradeResult } from './agent-upgrade.js';
import { endpoint, errorText, projectVersion } from './protocol.js';
import { deviceReport, identity, identityFile } from './client-commands.js';
import { inside } from './workspace.js';

const options = {
  help: { type: 'boolean', short: 'h' },
  logout: { type: 'boolean' },
  report: { type: 'boolean' },
  'install-service': { type: 'boolean' },
  'no-persist-session': { type: 'boolean' },
  'disable-no-sleep': { type: 'boolean' },
  verbose: { type: 'boolean', short: 'v' },
  'log-file': { type: 'boolean' },
  'log-task-previews': { type: 'boolean' },
  'no-log-task-previews': { type: 'boolean' },
  debug: { type: 'boolean' },
  'no-browser': { type: 'boolean' },
  gateway: { type: 'string' },
  workspace: { type: 'string' },
  yes: { type: 'boolean', short: 'y' },
  config: { type: 'string' },
  lang: { type: 'string' },
  version: { type: 'boolean', short: 'V' }
} as const;

async function exists(filename: string) {
  try { await access(filename); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

type PresetConfig = { gateway?: string; workspace?: string; yes?: boolean; lang?: string };

async function pickDefaultWorkspace(cwd: string, configFile: string, stateDir: string): Promise<string> {
  const home = await realpath(homedir());
  const install = await realpath(fileURLToPath(new URL('..', import.meta.url)));
  try {
    const resolvedCwd = await realpath(cwd);
    const isRoot = resolvedCwd === parse(resolvedCwd).root;
    const touchesHome = inside(resolvedCwd, home);
    const touchesConfig = inside(resolvedCwd, configFile);
    const touchesInstall = inside(resolvedCwd, install) || inside(install, resolvedCwd);
    const touchesState = inside(resolvedCwd, stateDir) || inside(stateDir, resolvedCwd);
    if (!isRoot && !touchesHome && !touchesConfig && !touchesInstall && !touchesState) {
      return resolvedCwd;
    }
  } catch {
    // Fall back to dedicated workspace directory when cwd cannot be resolved.
  }
  const fallback = join(home, 'RemoteCommand-Workspace');
  await mkdir(fallback, { recursive: true });
  return await realpath(fallback);
}

export async function configureAgent(file: string, defaultConfig: boolean, preset: PresetConfig = {}) {
  const t = createAgentTranslator(resolveAgentLocale({ cliLang: preset.lang }));
  const gatewayInput = preset.gateway?.trim() || process.env.RCM_GATEWAY?.trim() || undefined;
  const needsPrompt = !gatewayInput;
  if (needsPrompt && !process.stdin.isTTY) {
    throw new Error(t('cli.errFirstRunGateway'));
  }

  const rl = needsPrompt ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  const abort = new AbortController();
  rl?.on('SIGINT', () => abort.abort());
  const answer = async (prompt: string) => (await rl!.question(prompt, { signal: abort.signal })).trim();
  try {
    const gateway = endpoint(gatewayInput ?? await answer(t('cli.promptGatewayUrl'))).origin;
    const parent = dirname(file);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const directory = await realpath(parent);
    const canonicalFile = join(directory, basename(file));
    const stateDir = join(directory, defaultConfig ? 'device' : basename(file) + '.state');
    const workspace = preset.workspace
      ? await realpath(resolve(preset.workspace))
      : await pickDefaultWorkspace(process.cwd(), canonicalFile, stateDir);
    const config = { gateway, workspace, stateDir };
    await resolveAgentConfig(config, canonicalFile);
    await writeFile(canonicalFile, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    console.log(t('cli.savedConfig', { file: canonicalFile, workspace }));
  } finally { rl?.close(); }
}

export type RemoteCliDeps = {
  runAgent?: (argv: string[]) => Promise<void>;
  runService?: (args: string[]) => Promise<void>;
  configure?: typeof configureAgent;
  loadConfig?: typeof loadConfig;
  exists?: (filename: string) => Promise<boolean>;
  readFile?: (filename: string, encoding: 'utf8') => Promise<string>;
  report?: typeof deviceReport;
  cliPath?: string;
  homeDir?: string;
};

export async function runRemoteCommand(args: string[], deps: RemoteCliDeps = {}) {
  const { values } = parseArgs({ args, options });
  const cliLocale = resolveAgentLocale({ cliLang: values.lang });
  setActiveAgentLocale(cliLocale);
  let t = createAgentTranslator(cliLocale);
  if (values.help) { console.log(t('cli.help')); return; }
  if (values.version) { console.log(projectVersion); return; }

  const installService = Boolean(values['install-service']);
  if (values['log-task-previews'] && values['no-log-task-previews']) {
    throw new Error(t('cli.errPreviewFlagConflict'));
  }
  const maintenance = values.logout ? 'logout' : values.report ? 'report' : 'connect';
  if (installService && values['no-persist-session']) {
    throw new Error(t('cli.errInstallNoPersist'));
  }
  if (installService && maintenance !== 'connect') {
    throw new Error(t('cli.errInstallMaintenance'));
  }
  if (installService) {
    const cliPath = deps.cliPath ?? await realpath(fileURLToPath(import.meta.url));
    if (!isStableServiceCliPath(cliPath)) {
      throw new Error(t('cli.errStableCliInstall'));
    }
  }

  const explicit = values.config ?? process.env.RCM_AGENT_CONFIG;
  const defaultFile = join(deps.homeDir ?? homedir(), '.remote-command', 'agent.json');
  const file = explicit ? resolve(explicit) : defaultFile;
  const checkExists = deps.exists ?? exists;
  if (!await checkExists(file)) {
    if (explicit && maintenance !== 'connect') throw new Error(t('cli.errConfigNotFound', { file }));
    if (maintenance === 'logout') { console.log(t('cli.noSavedIdentity')); return; }
    if (maintenance === 'report') { await (deps.report ?? deviceReport)(); return; }
    await (deps.configure ?? configureAgent)(file, file === defaultFile, {
      gateway: values.gateway,
      workspace: values.workspace,
      yes: values.yes,
      lang: values.lang
    });
  }

  const langArgs = values.lang ? ['--lang', values.lang] : [];
  if (installService) {
    const cfg = await (deps.loadConfig ?? loadConfig)(file);
    const effectiveLocale = resolveAgentLocale({ cliLang: values.lang, configLang: cfg.language });
    setActiveAgentLocale(effectiveLocale);
    t = createAgentTranslator(effectiveLocale);
    const readText = deps.readFile ?? ((path: string, encoding: 'utf8') => readFile(path, encoding));
    const rawIdentity = await readText(identityFile(cfg), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (rawIdentity) {
      const paired = identity.parse(JSON.parse(rawIdentity));
      if (paired.origin !== cfg.origin) {
        throw new Error(t('cli.errPairingDifferentGateway'));
      }
      console.log(t('cli.usingExistingPairing', { id: paired.id }));
    } else {
      const loginArgs = ['login', file, ...(values['no-browser'] ? ['--no-browser'] : []), ...langArgs];
      await (deps.runAgent ?? runAgentCli)(loginArgs);
    }
    await (deps.runService ?? runService)(['install', file, ...langArgs]);
    return;
  }

  const flags = ['no-persist-session', 'disable-no-sleep', 'verbose', 'log-file', 'log-task-previews', 'no-log-task-previews', 'debug', 'no-browser'] as const;
  await (deps.runAgent ?? runAgentCli)([maintenance, file, ...flags.filter(flag => values[flag]).map(flag => '--' + flag), ...langArgs]);
}

export async function runStatusCommand(
  args: string[],
  deps: { homeDir?: string; platform?: string; env?: NodeJS.ProcessEnv; cliPath?: string; readServiceStatus?: typeof readServiceStatus; log?: (line: string) => void } = {}
) {
  const statusOptions = {
    config: { type: 'string' },
    lang: { type: 'string' },
    help: { type: 'boolean', short: 'h' }
  } as const;
  const { values } = parseArgs({ args, options: statusOptions });
  const env = deps.env ?? process.env;
  const log = deps.log ?? (line => console.log(line));
  let locale = resolveAgentLocale({ cliLang: values.lang, env });
  setActiveAgentLocale(locale);
  let t = createAgentTranslator(locale);
  if (values.help) {
    log(t('cli.statusHelp'));
    return;
  }
  const home = deps.homeDir ?? homedir();
  const platform = deps.platform ?? process.platform;
  const baseDir = join(home, '.remote-command');
  const explicit = values.config ?? env.RCM_AGENT_CONFIG;
  const cfgFile = explicit ? resolve(explicit) : join(baseDir, 'agent.json');
  const cliPath = deps.cliPath ?? await realpath(fileURLToPath(import.meta.url));
  const fixedLauncher = join(baseDir, 'bin', platform === 'win32' ? 'remote-command.cmd' : 'remote-command');
  const launcherReady = await exists(fixedLauncher);

  const hasCfg = await exists(cfgFile);
  let cfg: Awaited<ReturnType<typeof loadConfig>> | undefined;
  if (hasCfg) {
    cfg = await loadConfig(cfgFile);
    locale = resolveAgentLocale({ cliLang: values.lang, env, configLang: cfg.language });
    setActiveAgentLocale(locale);
    t = createAgentTranslator(locale);
  }

  const formatField = (labelKey: Parameters<typeof t>[0], fallbackWidth: number) => {
    const label = t(labelKey);
    if (locale === 'zh-CN') return formatReadyLabel(label, locale) + ' ';
    return `${label}:`.padEnd(fallbackWidth, ' ');
  };

  log(`Remote.Command Agent v${projectVersion}`);
  log(`${formatField('cli.statusLabelCli', 10)}${cliPath}`);
  log(`${formatField('cli.statusLabelLauncher', 10)}${fixedLauncher} (${launcherReady ? t('cli.statusReady') : t('cli.statusNotCreated')})`);

  if (!cfg) {
    log(`${formatField('cli.statusLabelConfig', 10)}${cfgFile} ${t('cli.statusNotConfigured')}`);
    return;
  }
  log(`${formatField('cli.statusLabelConfig', 10)}${cfgFile}`);
  log(`${formatField('cli.statusLabelGateway', 10)}${cfg.origin}`);
  log(`${formatField('cli.statusLabelWorkspace', 10)}${cfg.workspace}`);

  const rawIdentity = await readFile(identityFile(cfg), 'utf8').catch(() => '');
  if (rawIdentity) {
    try {
      const parsed = identity.parse(JSON.parse(rawIdentity));
      log(`${formatField('cli.statusLabelDevice', 10)}${parsed.id}`);
    } catch {
      log(`${formatField('cli.statusLabelDevice', 10)}${t('cli.statusInvalidIdentity')}`);
    }
  } else {
    log(`${formatField('cli.statusLabelDevice', 10)}${t('cli.statusNotPaired')}`);
  }

  const svc = await (deps.readServiceStatus ?? readServiceStatus)(cfgFile, { platform, homeDir: home, env });
  const svcState = !svc.installed
    ? t('cli.statusSvcNotInstalled')
    : svc.running
      ? t('cli.statusSvcRunning', { detail: svc.detail ?? t('cli.statusActive') })
      : t('cli.statusSvcStopped', { detail: svc.detail ?? t('cli.statusInactive') });
  log(`${formatField('cli.statusLabelService', 10)}${svc.backend} [${svc.label}] -> ${svcState}`);
}

/** Run `remote-command upgrade` and map verified/failed rollback outcomes to distinct exit codes. */
export async function runUpgradeCommand(
  args: string[],
  deps?: UpgradeDeps
): Promise<{ result: UpgradeResult; exitCode: number }> {
  const result = await runUpgrade(args, deps);
  const exitCode = upgradeExitCode(result);
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
  return { result, exitCode };
}

async function main() {
  const { cliLang, rest } = extractCliLangFlag(process.argv.slice(2));
  const locale = resolveAgentLocale({ cliLang });
  setActiveAgentLocale(locale);
  const t = createAgentTranslator(locale);
  const [subcommand, ...rawArgs] = rest;
  const langArgs = cliLang ? ['--lang', cliLang] : [];
  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    console.log(t('cli.help'));
    return;
  }
  if (subcommand === '--version' || subcommand === '-V') {
    console.log(projectVersion);
    return;
  }
  const args = [...rawArgs, ...langArgs];
  if (subcommand === 'status') { await runStatusCommand(args); return; }
  if (subcommand === 'agent') { await runAgentCli(args); return; }
  if (subcommand === 'service') { await runService(args); return; }
  if (subcommand === 'upgrade') { await runUpgradeCommand(args); return; }
  if (subcommand !== 'remote') throw new Error(t('cli.errUnknownCommand'));
  await runRemoteCommand(args);
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  try { await main(); }
  catch (error) { console.error(errorText(error)); process.exitCode = 1; }
}
