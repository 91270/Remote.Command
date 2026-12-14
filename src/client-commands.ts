import { hostname, platform, arch, homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lookup as dnsLookupDefault } from 'node:dns/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { readFile, writeFile, unlink, stat, rename, mkdir, readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { agentClientId, hash, secret, uuid, errorText } from './protocol.js';
import { createAgentTranslator, getActiveAgentLocale, resolveAgentLocale, type AgentLocale } from './agent-i18n.js';
import { formatTime } from './agent-ui.js';
import { recentClientEvents } from './client-events.js';
import type { AgentConfig } from './agent-config.js';

export const identity = z.strictObject({ origin: z.string(), id: uuid, credential: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const fetchDevice = (cfg: AgentConfig, path: string, data: object, credential?: string) => fetch(cfg.origin + path, {
  method: 'POST', redirect: 'error', signal: AbortSignal.timeout(7000),
  headers: { 'Content-Type': 'application/json', ...(credential ? { Authorization: 'Bearer ' + credential } : {}) },
  body: JSON.stringify(data)
});
export const identityFile = (cfg: AgentConfig) => join(cfg.stateDir, 'identity.json');
export type DeviceIdentity = z.infer<typeof identity>;

export async function withIdentityLock<T>(cfg: AgentConfig, operation: () => Promise<T>): Promise<T> {
  const name = 'proper-lockfile';
  const lock = await import(name);
  const release = await lock.default.lock(identityFile(cfg), {
    realpath: false, lockfilePath: join(cfg.stateDir, 'identity.lock'), stale: 20000, update: 5000, retries: 0
  });
  try { return await operation(); }
  finally { await release(); }
}

export async function requireUnpaired(cfg: AgentConfig) {
  const t = createAgentTranslator(resolveAgentLocale({ configLang: cfg.language }));
  const raw = await readFile(identityFile(cfg), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  if (raw.length > 0) throw new Error(t('client.errAlreadyPaired'));
}

export async function saveIdentity(cfg: AgentConfig, auth: DeviceIdentity) {
  const file = identityFile(cfg);
  const temp = file + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify(identity.parse(auth)), { flag: 'wx', mode: 0o600 });
  try { await rename(temp, file); }
  finally { await unlink(temp).catch(() => {}); }
}

function openBrowser(url: string, locale = getActiveAgentLocale()) {
  const program = process.platform === 'darwin' ? '/usr/bin/open' : process.platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = spawn(program, args, { stdio: 'ignore', shell: false, detached: true });
  child.on('error', () => console.log(createAgentTranslator(locale)('client.openBrowserHint')));
  child.unref();
}
async function browserEnrollment(cfg: AgentConfig, browser: boolean): Promise<DeviceIdentity> {
  const locale = resolveAgentLocale({ configLang: cfg.language });
  const t = createAgentTranslator(locale);
  const proof = secret(), credential = secret();
  const response = await fetchDevice(cfg, '/device/start', {
    client_id: agentClientId, device_name: hostname().slice(0, 80) || 'Remote Command Agent',
    code_challenge: hash(proof), code_challenge_method: 'S256', workspace: cfg.workspace
  });
  if (!response.ok) throw new Error(t('client.errGatewayStartAuth'));
  const offer = z.object({ device_code: z.string(), user_code: z.string(), verification_uri_complete: z.url(),
    expires_in: z.number().positive().max(600), interval: z.number().positive().max(30) }).parse(await response.json());
  const url = new URL(offer.verification_uri_complete);
  if (url.origin !== cfg.origin || url.pathname !== '/manage') throw new Error(t('client.errUnexpectedVerifyOrigin'));
  console.log(`[${formatTime()}] ${t('client.pairInBrowser', { url: url.href })}`);
  console.log(`[${formatTime()}] ${t('client.verifyDeviceCode', { code: offer.user_code })}`);
  if (browser) openBrowser(url.href, locale);
  const deadline = performance.now() + offer.expires_in * 1000;
  let interval = offer.interval * 1000;
  while (performance.now() < deadline) {
    await delay(interval);
    let result: Response;
    try {
      result = await fetchDevice(cfg, '/device/poll', {
        client_id: agentClientId, device_code: offer.device_code, code_verifier: proof, credential
      });
    } catch { continue; }
    if (result.status >= 500) continue;
    const payload = await result.json().catch(() => undefined);
    if (!payload) continue;
    if (result.ok) {
      const accepted = z.object({ device_id: uuid }).parse(payload);
      console.log(`[${formatTime()}] ${t('client.pairedSuccess', { id: accepted.device_id })}`);
      return { origin: cfg.origin, id: accepted.device_id, credential };
    }
    if (payload.error === 'slow_down') { interval = Math.min(30000, interval + 1000); continue; }
    if (payload.error === 'authorization_pending') continue;
    throw new Error(t('client.errPairingFailed', { error: String(payload.error) }));
  }
  throw new Error(t('client.errAuthExpired'));
}

export async function deviceLogin(cfg: AgentConfig, browser = true, persist = true) {
  if (!persist) return browserEnrollment(cfg, browser);
  return withIdentityLock(cfg, async () => {
    await requireUnpaired(cfg);
    const auth = await browserEnrollment(cfg, browser);
    await saveIdentity(cfg, auth);
    return auth;
  });
}

export async function revokeIdentity(cfg: AgentConfig, auth: DeviceIdentity) {
  const t = createAgentTranslator(resolveAgentLocale({ configLang: cfg.language }));
  if (auth.origin !== cfg.origin) throw new Error(t('client.errPairingWrongGateway'));
  const response = await fetchDevice(cfg, '/device/revoke', {}, auth.credential);
  const body = await response.json().catch(() => undefined);
  const revoked = response.ok && body?.success === true;
  const refused = response.status === 401 && body?.error === 'unauthorized';
  if (!revoked && !refused) throw new Error(t('client.errGatewayNoRevoke'));
}
export async function deviceLogout(cfg: AgentConfig) {
  const t = createAgentTranslator(resolveAgentLocale({ configLang: cfg.language }));
  return withIdentityLock(cfg, async () => {
    const file = identityFile(cfg);
    const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (!raw) { console.log(t('cli.noSavedIdentity')); return; }
    const auth = identity.parse(JSON.parse(raw));
    try { await revokeIdentity(cfg, auth); }
    catch { throw new Error(t('client.errGatewayNoRevokeRetained')); }
    await unlink(file);
    console.log(t('client.deviceRevoked'));
  });
}
export type DiagnosticLevel = 'pass' | 'warn' | 'fail';
export type DiagnosticItem = {
  id: string;
  label: string;
  level: DiagnosticLevel;
  detail: string;
  fix?: string;
};
export type DeviceReportOptions = {
  log?: (line: string) => void;
  dnsLookup?: (hostname: string) => Promise<{ address: string; family: number }>;
  fetchFn?: typeof fetch;
  outputDir?: string;
  locale?: AgentLocale;
};

function classifyFetchFailure(err: unknown, gatewayOrigin: string, locale: AgentLocale): { kind: string; code: string; detail: string; fix: string } {
  const t = createAgentTranslator(locale);
  const rec = err && typeof err === 'object' ? (err as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown }) : {};
  const cause = rec.cause && typeof rec.cause === 'object' ? (rec.cause as { code?: unknown; message?: unknown }) : {};
  const code = typeof cause.code === 'string' && cause.code
    ? cause.code
    : typeof rec.code === 'string' && rec.code
      ? rec.code
      : typeof rec.name === 'string' && rec.name
        ? rec.name
        : 'UNKNOWN';
  const rawMsg = typeof cause.message === 'string' && cause.message
    ? cause.message
    : typeof rec.message === 'string' && rec.message
      ? rec.message
      : 'Connection failed';
  const msg = errorText(rawMsg).slice(0, 140);
  const tlsCodes = new Set([
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'CERT_HAS_EXPIRED',
    'CERT_NOT_YET_VALID',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN'
  ]);
  if (tlsCodes.has(code) || code.startsWith('ERR_TLS_') || /certificate|tls|ssl/i.test(rawMsg)) {
    return {
      kind: 'tls',
      code,
      detail: t('client.diagGwTlsFail', { code, msg }),
      fix: t('client.diagGwTlsFix', { origin: gatewayOrigin })
    };
  }
  if (code === 'TimeoutError' || code === 'AbortError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return {
      kind: 'timeout',
      code,
      detail: t('client.diagGwTimeoutFail', { code }),
      fix: t('client.diagGwTimeoutFix', { origin: gatewayOrigin })
    };
  }
  return {
    kind: 'network',
    code,
    detail: t('client.diagGwNetFail', { code, msg }),
    fix: t('client.diagGwNetFix', { origin: gatewayOrigin })
  };
}

/** Formats structured `--report` diagnostic checks into a concise terminal checklist and remediation list. */
export function formatDiagnosticSummary(
  items: DiagnosticItem[],
  meta: { version: string; node: string; gatewayOrigin: string | null; deviceId: string | null; locale?: AgentLocale }
): string {
  const t = createAgentTranslator(meta.locale);
  const lines: string[] = [];
  lines.push(t('client.diagTitle', { version: meta.version }));
  lines.push(t('client.diagMeta', {
    node: meta.node,
    gateway: meta.gatewayOrigin ?? t('client.diagNotConfigured'),
    device: meta.deviceId ?? t('client.diagUnpaired')
  }));
  lines.push('');
  for (const item of items) {
    const tag = item.level === 'pass' ? '[PASS]' : item.level === 'warn' ? '[WARN]' : '[FAIL]';
    lines.push(`  ${tag} ${item.label}: ${item.detail}`);
  }
  const fixes = items.filter(item => item.level !== 'pass' && item.fix);
  if (fixes.length > 0) {
    lines.push('');
    lines.push(t('client.diagActionsHeading'));
    fixes.forEach((item, idx) => {
      lines.push(`  ${idx + 1}. [${item.label}] ${item.fix}`);
    });
  }
  const passCount = items.filter(i => i.level === 'pass').length;
  const warnCount = items.filter(i => i.level === 'warn').length;
  const failCount = items.filter(i => i.level === 'fail').length;
  lines.push('');
  lines.push(t('client.diagSummaryLine', { pass: passCount, warn: warnCount, fail: failCount }));
  return lines.join('\n');
}

export async function deviceReport(cfg?: AgentConfig, options: DeviceReportOptions = {}) {
  const locale = options.locale ?? resolveAgentLocale({ configLang: cfg?.language });
  const t = createAgentTranslator(locale);
  const log = options.log ?? ((line: string) => console.log(line));
  const lookupFn = options.dnsLookup ?? ((host: string) => dnsLookupDefault(host));
  const fetchFn = options.fetchFn ?? fetch;
  const outputDir = options.outputDir ?? cfg?.stateDir ?? join(homedir(), '.remote-command', 'diagnostics');
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const checks: Record<string, unknown> = {};
  const items: DiagnosticItem[] = [];
  let deviceId: string | null = null;

  const nodeMajor = Number(process.versions.node.split('.')[0] ?? '0');
  const nodeSupported = Number.isInteger(nodeMajor) && nodeMajor >= 24 && nodeMajor < 27;
  checks.nodeSupported = nodeSupported;
  items.push(nodeSupported
    ? { id: 'node', label: t('client.diagLabelNode'), level: 'pass', detail: t('client.diagNodePass', { version: process.version }) }
    : {
        id: 'node',
        label: t('client.diagLabelNode'),
        level: 'fail',
        detail: t('client.diagNodeFail', { version: process.version }),
        fix: t('client.diagNodeFix')
      });

  checks.configured = !!cfg;
  if (!cfg) {
    items.push({
      id: 'config',
      label: t('client.diagLabelConfig'),
      level: 'warn',
      detail: t('client.diagNoConfigDetail'),
      fix: t('client.diagNoConfigFix')
    });
  } else {
    let pairedOk = false;
    let idReadable = false;
    try {
      const idPath = join(cfg.stateDir, 'identity.json');
      const auth = identity.parse(JSON.parse(await readFile(idPath, 'utf8')));
      idReadable = true;
      deviceId = auth.id;
      pairedOk = auth.origin === cfg.origin;
      checks.pairedToConfiguredGateway = pairedOk;
    } catch {
      checks.pairedToConfiguredGateway = false;
    }
    items.push(pairedOk
      ? { id: 'pairing', label: t('client.diagLabelPairing'), level: 'pass', detail: t('client.diagPairingPass', { deviceId: deviceId!, origin: cfg.origin }) }
      : idReadable
        ? {
            id: 'pairing',
            label: t('client.diagLabelPairing'),
            level: 'fail',
            detail: t('client.diagPairingWrongOrigin'),
            fix: t('client.diagPairingWrongOriginFix')
          }
        : {
            id: 'pairing',
            label: t('client.diagLabelPairing'),
            level: 'warn',
            detail: t('client.diagPairingMissing'),
            fix: t('client.diagPairingMissingFix')
          });

    for (const [name, path] of Object.entries({ workspace: cfg.workspace, ...(cfg.ripgrep ? { ripgrep: cfg.ripgrep } : {}),
      ...(cfg.chromePath ? { chrome: cfg.chromePath } : {}) })) {
      checks[name] = await stat(path).then(s => ({ exists: true, isDirectory: s.isDirectory() }), () => ({ exists: false }));
    }
    const wsCheck = checks.workspace as { exists: boolean; isDirectory?: boolean } | undefined;
    items.push(wsCheck?.exists && wsCheck.isDirectory
      ? { id: 'workspace', label: t('client.diagLabelWorkspace'), level: 'pass', detail: t('client.diagWorkspacePass') }
      : {
          id: 'workspace',
          label: t('client.diagLabelWorkspace'),
          level: 'fail',
          detail: t('client.diagWorkspaceFail'),
          fix: t('client.diagWorkspaceFix')
        });

    // POSIX permission & lock inspection (strictly non-destructive)
    if (process.platform !== 'win32') {
      const statePermOk = await stat(cfg.stateDir).then(s => (s.mode & 0o077) === 0, () => false);
      const idPermOk = idReadable
        ? await stat(join(cfg.stateDir, 'identity.json')).then(s => (s.mode & 0o077) === 0, () => false)
        : true;
      checks.permissions = { stateDirPrivate: statePermOk, identityPrivate: idPermOk };
      items.push(statePermOk && idPermOk
        ? { id: 'permissions', label: t('client.diagLabelPermissions'), level: 'pass', detail: t('client.diagPermsPass') }
        : {
            id: 'permissions',
            label: t('client.diagLabelPermissions'),
            level: 'warn',
            detail: t('client.diagPermsWarn', { stateDirPrivate: String(statePermOk), identityPrivate: String(idPermOk) }),
            fix: t('client.diagPermsFix', { stateDir: cfg.stateDir, identityPath: join(cfg.stateDir, 'identity.json') })
          });
    }

    const inspectLock = async (lockPath: string) => stat(lockPath).then(
      s => ({ present: true, stale: Date.now() - s.mtimeMs > 20_000 }),
      () => ({ present: false, stale: false })
    );
    const agentLockInfo = await inspectLock(`${cfg.stateDir}.lock`);
    const idLockInfo = await inspectLock(join(cfg.stateDir, 'identity.lock'));
    checks.locks = { agentLock: agentLockInfo, identityLock: idLockInfo };
    if (agentLockInfo.stale || idLockInfo.stale) {
      items.push({
        id: 'locks',
        label: t('client.diagLabelLocks'),
        level: 'warn',
        detail: t('client.diagLocksStale'),
        fix: t('client.diagLocksFix')
      });
    } else {
      items.push({
        id: 'locks',
        label: t('client.diagLabelLocks'),
        level: 'pass',
        detail: agentLockInfo.present ? t('client.diagLocksActive') : t('client.diagLocksClean')
      });
    }

    // DNS & Gateway /healthz reachability (captures TLS vs timeout vs network error)
    const parsedOrigin = new URL(cfg.origin);
    const host = parsedOrigin.hostname;
    if (isIP(host)) {
      checks.dns = { skipped: true, address: host };
      items.push({ id: 'dns', label: t('client.diagLabelDns'), level: 'pass', detail: t('client.diagDnsLoopback', { host }) });
    } else {
      const dnsBefore = performance.now();
      try {
        const res = await lookupFn(host);
        const dnsMs = Math.round(performance.now() - dnsBefore);
        checks.dns = { ok: true, family: res.family, latencyMs: dnsMs };
        items.push({ id: 'dns', label: t('client.diagLabelDns'), level: 'pass', detail: t('client.diagDnsPass', { host, family: res.family, ms: dnsMs }) });
      } catch (err) {
        const code = err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'DNS_ERROR';
        checks.dns = { ok: false, code };
        items.push({
          id: 'dns',
          label: t('client.diagLabelDns'),
          level: 'fail',
          detail: t('client.diagDnsFail', { host, code }),
          fix: t('client.diagDnsFix', { host })
        });
      }
    }

    const before = performance.now();
    try {
      const response = await fetchFn(cfg.origin + '/healthz', { redirect: 'error', signal: AbortSignal.timeout(7000) });
      const latencyMs = Math.round(performance.now() - before);
      checks.gateway = {
        reachable: response.ok,
        status: response.status,
        latencyMs,
        tls: parsedOrigin.protocol === 'https:',
        serverDate: response.headers.get('date')
      };
      items.push(response.ok
        ? {
            id: 'gateway',
            label: t('client.diagLabelGateway'),
            level: 'pass',
            detail: t('client.diagGwPass', {
              status: response.status,
              ms: latencyMs,
              tlsNote: parsedOrigin.protocol === 'https:' ? t('client.diagGwTlsNote') : ''
            })
          }
        : {
            id: 'gateway',
            label: t('client.diagLabelGateway'),
            level: 'fail',
            detail: t('client.diagGwHttpFail', { status: response.status, ms: latencyMs }),
            fix: t('client.diagGwHttpFailFix', { origin: cfg.origin })
          });
    } catch (err) {
      const classified = classifyFetchFailure(err, cfg.origin, locale);
      checks.gateway = { reachable: false, errorKind: classified.kind, code: classified.code };
      items.push({
        id: 'gateway',
        label: t('client.diagLabelGateway'),
        level: 'fail',
        detail: classified.detail,
        fix: classified.fix
      });
    }
  }
  const records = cfg ? await recentClientEvents(cfg.stateDir) : [];
  if (cfg) {
    // Local core catalog & ripgrep readiness
    const catalogPath = fileURLToPath(new URL('../core/catalog.json', import.meta.url));
    const catalogPresent = await stat(catalogPath).then(s => s.isFile(), () => false);
    const rgPresent = cfg.ripgrep ? (checks.ripgrep as { exists?: boolean } | undefined)?.exists === true : false;
    const coreReadyCount = records.filter(r => r.event === 'core_ready').length;
    const coreDisconnectCount = records.filter(r => r.event === 'core_disconnected').length;
    checks.localCore = { catalogPresent, ripgrepReady: rgPresent, coreReadyCount, coreDisconnectCount };
    if (!catalogPresent) {
      items.push({
        id: 'core',
        label: t('client.diagLabelCore'),
        level: 'fail',
        detail: t('client.diagCoreMissing'),
        fix: t('client.diagCoreMissingFix')
      });
    } else if (coreDisconnectCount >= 3) {
      items.push({
        id: 'core',
        label: t('client.diagLabelCore'),
        level: 'warn',
        detail: t('client.diagCoreWarn', { rgMode: rgPresent ? t('client.diagRgOk') : t('client.diagRgSystemFallback'), count: coreDisconnectCount }),
        fix: t('client.diagCoreWarnFix')
      });
    } else {
      items.push({
        id: 'core',
        label: t('client.diagLabelCore'),
        level: 'pass',
        detail: t('client.diagCorePass', { rgMode: rgPresent ? t('client.diagRgBundled') : t('client.diagRgFallback'), count: coreReadyCount })
      });
    }

    let bufferedCount = 0;
    let unreadable = false;
    try {
      const files = await readdir(cfg.pendingResults);
      bufferedCount = files.filter(file => /^[\da-f-]{36}\.json$/.test(file)).length;
    } catch {
      unreadable = true;
    }
    const countEvent = (name: string) => records.filter(record => record.event === name).length;
    const saveFailures = countEvent('pending_result_save_failed');
    checks.pendingResults = {
      bufferedCount,
      unreadable,
      saveFailures,
      loadFailures: countEvent('pending_result_load_failed'),
      evictions: countEvent('pending_result_evicted'),
      recovered: countEvent('pending_result_recovered')
    };
    items.push(!unreadable && bufferedCount === 0 && saveFailures === 0
      ? { id: 'pending-results', label: t('client.diagLabelPending'), level: 'pass', detail: t('client.diagPendingPass') }
      : {
          id: 'pending-results',
          label: t('client.diagLabelPending'),
          level: 'warn',
          detail: t('client.diagPendingWarn', { buffered: bufferedCount, unreadable: String(unreadable), saveFailures }),
          fix: t('client.diagPendingFix')
        });
  }
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const report = { generatedAt: new Date().toISOString(), version: manifest.version, platform: platform(), architecture: arch(),
    node: process.version, deviceId, gatewayOrigin: cfg?.origin ?? null, checks, summary: items };
  const summaryText = formatDiagnosticSummary(items, {
    version: String(manifest.version),
    node: process.version,
    gatewayOrigin: cfg?.origin ?? null,
    deviceId,
    locale
  });
  const packageName = 'pizzip';
  const { default: Zip } = await import(packageName);
  const zip = new Zip();
  zip.file('report.json', JSON.stringify(report, null, 2));
  zip.file('report.txt', summaryText + '\n\n' + JSON.stringify(report, null, 2));
  zip.file('client-events.jsonl', records.map(record => JSON.stringify(record)).join('\n'));
  const output = join(outputDir, 'diagnostics-' + Date.now() + '.zip');
  await writeFile(output, zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' }), { flag: 'wx', mode: 0o600 });
  for (const line of summaryText.split('\n')) log(line);
  log(t('client.diagSaved', { output }));
  return { output, report, items };
}
export async function deviceStatus(cfg: AgentConfig) {
  const auth = identity.parse(JSON.parse(await readFile(join(cfg.stateDir, 'identity.json'), 'utf8')));
  console.log(JSON.stringify({ device: auth.id, gateway: cfg.origin,
    platform: platform(), localIdentityPresent: true }, null, 2));
}
export async function agentLock(cfg: AgentConfig) {
  const name = 'proper-lockfile';
  const lock = await import(name);
  return await lock.default.lock(cfg.stateDir, { realpath: true, stale: 20000, update: 5000, retries: 0,
    onCompromised(error: Error) { console.error(errorText(error)); process.kill(process.pid, 'SIGTERM'); } }) as (() => Promise<void>);
}
export function keepAwake(enabled: boolean): { active: boolean; stop: () => void } {
  if (!enabled || process.platform !== 'darwin') return { active: false, stop: () => {} };
  const child = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
  child.on('error', () => console.error(createAgentTranslator()('client.keepAwakeFailed')));
  return { active: true, stop: () => { child.kill('SIGTERM'); } };
}
