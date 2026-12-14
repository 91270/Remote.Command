import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, win32 as win32Path } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseEnvFile } from './verify-deploy.mjs';

const execFileAsync = promisify(execFile);

export class BundleCheckError extends Error {
  constructor(step, summary, detail = '', fix = '') {
    super(`[${step}] ${summary}`);
    this.name = 'BundleCheckError';
    this.step = step;
    this.summary = summary;
    this.detail = detail;
    this.fix = fix;
  }
}

function resolveNpmInvocation(
  npmArgs,
  platform = process.platform,
  nodePath = process.execPath,
  env = process.env
) {
  if (platform !== 'win32') {
    return { file: 'npm', args: [...npmArgs] };
  }
  const nodeDir = win32Path.dirname(nodePath);
  const candidates = [];
  if (typeof env.npm_execpath === 'string' && /npm-cli\.js$/i.test(env.npm_execpath.trim())) {
    candidates.push(env.npm_execpath.trim());
  }
  candidates.push(
    win32Path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    win32Path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  );
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { file: nodePath, args: [candidate, ...npmArgs], windowsHide: true };
    }
  }
  const comspec = env.ComSpec?.trim() || env.COMSPEC?.trim() || 'cmd.exe';
  return { file: comspec, args: ['/d', '/s', '/c', 'npm.cmd', ...npmArgs], windowsHide: true };
}

function parseConnectTo(value) {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end < 0 || trimmed[end + 1] !== ':') throw new Error(`Invalid --connect-to value: ${value}`);
    const host = trimmed.slice(1, end);
    const port = Number(trimmed.slice(end + 2));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid --connect-to value: ${value}`);
    return { host, port };
  }
  const idx = trimmed.lastIndexOf(':');
  if (idx <= 0) throw new Error(`Invalid --connect-to value: ${value}`);
  const host = trimmed.slice(0, idx);
  const port = Number(trimmed.slice(idx + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid --connect-to value: ${value}`);
  return { host, port };
}

function makeRequester({ ca, connectTo }) {
  const parsedConnect = parseConnectTo(connectTo);
  return function request(rawUrl, options = {}) {
    const url = new URL(rawUrl);
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const defaultPort = isHttps ? 443 : 80;
    const headers = { Host: url.host, ...(options.headers ?? {}) };
    const reqOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: parsedConnect ? parsedConnect.port : (url.port ? Number(url.port) : defaultPort),
      path: `${url.pathname}${url.search}`,
      method: options.method ?? 'GET',
      headers,
      timeout: options.timeoutMs ?? 15000
    };
    if (isHttps) {
      if (ca) reqOptions.ca = ca;
      if (!isIP(url.hostname)) reqOptions.servername = url.hostname;
    }
    if (parsedConnect) {
      const targetIp = parsedConnect.host;
      const family = isIP(targetIp) || 4;
      reqOptions.lookup = (_hostname, lookupOpts, cb) => {
        if (typeof lookupOpts === 'function') {
          lookupOpts(null, targetIp, family);
          return;
        }
        if (lookupOpts?.all) {
          cb(null, [{ address: targetIp, family }]);
          return;
        }
        cb(null, targetIp, family);
      };
    }

    return new Promise((resolvePromise, rejectPromise) => {
      const req = transport.request(reqOptions, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      });
      req.on('timeout', () => {
        req.destroy(new Error(`Request timed out after ${reqOptions.timeout}ms`));
      });
      req.on('error', rejectPromise);
      if (options.body !== undefined) req.write(options.body);
      req.end();
    });
  };
}

function parseSetCookies(header) {
  const raw = Array.isArray(header) ? header : header ? [header] : [];
  const cookies = new Map();
  for (const item of raw) {
    const parts = item.split(';').map(s => s.trim());
    const [pair] = parts;
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return cookies;
}

function parseJsonSafe(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseMcpJsonRpcBody(res) {
  const ct = String(res.headers?.['content-type'] ?? '').toLowerCase();
  if (ct.includes('text/event-stream')) {
    const payloads = [];
    for (const block of res.body.split(/\r?\n\r?\n/)) {
      const dataLines = block
        .split(/\r?\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trim());
      if (!dataLines.length) continue;
      const parsed = parseJsonSafe(dataLines.join('\n'));
      if (parsed) payloads.push(parsed);
    }
    return payloads.find(p => p.result !== undefined || p.error !== undefined) ?? payloads[0] ?? null;
  }
  return parseJsonSafe(res.body);
}

function delay(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

async function waitUntil(fn, timeoutMs = 25000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  if (lastError) throw lastError;
  return null;
}

async function resolveClientTgzPath(options) {
  if (options.tgz) return resolve(options.tgz);
  const bundleDir = resolve(options.bundleDir || process.cwd());
  const entries = await readdir(bundleDir);
  const tgz = entries.find(name => /^remote-command-[^/]+\.tgz$/.test(name));
  if (!tgz) {
    throw new BundleCheckError(
      'extract-client',
      `No remote-command-<version>.tgz found in ${bundleDir}.`,
      '',
      'Pass --tgz <path> or --bundle-dir <extracted-deploy-dir>.'
    );
  }
  return join(bundleDir, tgz);
}

async function loginAdminViaMockOidc(request, origin, mockOidcUrl, adminEmail) {
  const profileRes = await fetch(`${mockOidcUrl.replace(/\/$/, '')}/__profile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sub: 'verify-admin-sub', email: adminEmail, name: 'Release Verify Admin' })
  });
  if (!profileRes.ok) {
    throw new BundleCheckError('dashboard-login', `Mock OIDC /__profile failed (${profileRes.status}).`);
  }

  const startRes = await request(`${origin}/auth/google/start`);
  if (startRes.status !== 302 || !startRes.headers.location) {
    throw new BundleCheckError('dashboard-login', `Expected 302 from /auth/google/start, got ${startRes.status}.`, startRes.body.slice(0, 300));
  }
  const sUrl = new URL(startRes.headers.location);
  const state = sUrl.searchParams.get('state') ?? '';
  const nonce = sUrl.searchParams.get('nonce') ?? '';
  const challenge = sUrl.searchParams.get('code_challenge') ?? '';
  const oidcCookieName = origin.startsWith('https:') ? '__Host-rcm_oidc' : 'rcm_oidc';
  const stateCookie = parseSetCookies(startRes.headers['set-cookie']).get(oidcCookieName);
  if (!stateCookie) {
    throw new BundleCheckError('dashboard-login', `Missing ${oidcCookieName} cookie on /auth/google/start.`);
  }

  await fetch(`${mockOidcUrl.replace(/\/$/, '')}/__capture`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state, nonce, code_challenge: challenge })
  });

  const cbRes = await request(`${origin}/auth/google/callback?code=bundle-verify-code&state=${encodeURIComponent(state)}`, {
    headers: { Cookie: `${oidcCookieName}=${stateCookie}` }
  });
  if (cbRes.status !== 303) {
    throw new BundleCheckError('dashboard-login', `Expected 303 from /auth/google/callback, got ${cbRes.status}.`, cbRes.body.slice(0, 300));
  }
  const sessionCookieName = origin.startsWith('https:') ? '__Host-rcm_dashboard' : 'rcm_dashboard';
  const sessionToken = parseSetCookies(cbRes.headers['set-cookie']).get(sessionCookieName);
  if (!sessionToken) {
    throw new BundleCheckError('dashboard-login', `Missing ${sessionCookieName} session cookie.`);
  }
  const cookieHeader = `${sessionCookieName}=${sessionToken}`;
  const sessRes = await request(`${origin}/manage/api/session`, {
    headers: { Cookie: cookieHeader }
  });
  const sessJson = parseJsonSafe(sessRes.body);
  if (sessRes.status !== 200 || !sessJson?.csrf) {
    throw new BundleCheckError('dashboard-login', `Dashboard session check failed (${sessRes.status}).`, sessRes.body.slice(0, 300));
  }
  return { cookieHeader, csrf: sessJson.csrf, userId: sessJson.userId };
}

export async function verifyReleaseBundle(options = {}) {
  const log = typeof options.log === 'function' ? options.log : msg => console.log(msg);
  let mergedEnv = {};
  if (options.envFile) {
    mergedEnv = parseEnvFile(await readFile(resolve(options.envFile), 'utf8'));
  } else if (existsSync(resolve('.env'))) {
    mergedEnv = parseEnvFile(await readFile(resolve('.env'), 'utf8'));
  }

  const origin = String(options.origin || mergedEnv.PUBLIC_ORIGIN || '').trim().replace(/\/$/, '');
  if (!origin) {
    throw new BundleCheckError('config', 'Missing --origin or PUBLIC_ORIGIN in env file.');
  }
  const agentGateway = String(options.agentGateway || origin).trim().replace(/\/$/, '');
  const mockOidcUrl = String(options.mockOidcUrl || '').trim();
  if (!mockOidcUrl) {
    throw new BundleCheckError('config', 'Missing --mock-oidc-url for headless release-bundle login.');
  }
  const adminEmails = String(mergedEnv.ADMIN_GOOGLE_EMAILS ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const adminEmail = adminEmails[0] ?? 'admin@example.com';

  const cacertPath = options.cacert ? resolve(options.cacert) : undefined;
  const ca = cacertPath ? readFileSync(cacertPath) : undefined;
  const request = makeRequester({ ca, connectTo: options.connectTo });

  const tgzPath = await resolveClientTgzPath(options);
  const workDir = await mkdtemp(join(tmpdir(), 'rcm-bundle-verify-'));
  const extractDir = join(workDir, 'client');
  const pkgDir = join(extractDir, 'package');
  const homeDir = join(workDir, 'home');
  const stateDir = join(workDir, 'state');
  const rawWsDir = join(workDir, 'workspace');

  let agentProc = null;
  let agentLogs = '';

  try {
    await mkdir(extractDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await chmod(stateDir, 0o700);
    await mkdir(rawWsDir, { recursive: true });
    const wsDir = realpathSync(rawWsDir);

    // Step 1: Extract packaged client .tgz, install locked runtime deps, verify CLI entrypoint
    await execFileAsync('tar', ['-xzf', tgzPath, '-C', extractDir], { encoding: 'utf8', timeout: 30000 });
    const cliPath = join(pkgDir, 'dist', 'remote-cli.js');
    for (const reqFile of ['package.json', 'npm-shrinkwrap.json', join('dist', 'remote-cli.js'), join('core', 'catalog.json')]) {
      if (!existsSync(join(pkgDir, reqFile))) {
        throw new BundleCheckError('extract-client', `Missing expected packaged file: ${reqFile}`);
      }
    }
    const pkgMeta = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'));
    if (options.reuseNodeModules) {
      await symlink(resolve(options.reuseNodeModules), join(pkgDir, 'node_modules'), 'dir');
    } else {
      const npmCmd = resolveNpmInvocation(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund']);
      try {
        await execFileAsync(npmCmd.file, npmCmd.args, {
          cwd: pkgDir,
          env: { ...process.env, HOME: homeDir },
          encoding: 'utf8',
          timeout: 180000,
          ...(npmCmd.windowsHide ? { windowsHide: true } : {})
        });
      } catch (err) {
        const stderr = typeof err?.stderr === 'string' && err.stderr.trim() ? err.stderr.trim() : (err?.message || String(err));
        throw new BundleCheckError('extract-client', 'Failed to install packaged runtime dependencies via npm ci.', stderr);
      }
    }
    const verOut = (await execFileAsync(process.execPath, [cliPath, '--version'], { encoding: 'utf8', timeout: 15000 })).stdout.trim();
    if (verOut !== pkgMeta.version) {
      throw new BundleCheckError('extract-client', `Packaged CLI --version (${verOut}) did not match package.json (${pkgMeta.version}).`);
    }
    log(`PASS [extract-client] ${tgzPath} extracted & CLI v${verOut} ready`);

    // Step 2: Dashboard sign-in via mock OIDC
    const session = await loginAdminViaMockOidc(request, origin, mockOidcUrl, adminEmail);
    log(`PASS [dashboard-login] authenticated ${adminEmail}`);

    // Step 3: Spawn packaged Agent CLI, approve pairing code in dashboard, wait for exact device online
    const fixtureNonce = randomBytes(8).toString('hex');
    const fixtureContent = `Remote.Command release bundle verified: ${fixtureNonce}\n`;
    const fixturePath = join(wsDir, 'verify-hello.txt');
    await writeFile(fixturePath, fixtureContent, 'utf8');

    const configPath = join(workDir, 'agent.json');
    const allowLoopback = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(agentGateway);
    await writeFile(configPath, JSON.stringify({
      gateway: agentGateway,
      workspace: wsDir,
      stateDir,
      ...(allowLoopback ? { allowInsecureLoopback: true } : {})
    }, null, 2) + '\n', { mode: 0o600 });

    const agentArgs = [
      cliPath,
      'remote',
      '--config', configPath,
      '--no-browser',
      '--yes'
    ];

    agentProc = spawn(process.execPath, agentArgs, {
      cwd: pkgDir,
      env: {
        ...process.env,
        HOME: homeDir,
        ...(cacertPath ? { NODE_EXTRA_CA_CERTS: cacertPath } : {})
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    agentProc.stdout.setEncoding('utf8').on('data', chunk => { agentLogs += chunk; });
    agentProc.stderr.setEncoding('utf8').on('data', chunk => { agentLogs += chunk; });

    const pairingMatch = await waitUntil(() => {
      if (agentProc.exitCode !== null) {
        throw new BundleCheckError('agent-pair-online', `Packaged Agent exited early (${agentProc.exitCode}).`, agentLogs.slice(-1500));
      }
      const m = /\b([A-F0-9]{5}-[A-F0-9]{5})\b/.exec(agentLogs);
      return m ? m[1] : null;
    }, 25000, 200);
    if (!pairingMatch) {
      throw new BundleCheckError('agent-pair-online', 'Timed out waiting for packaged Agent pairing code.', agentLogs.slice(-1500));
    }

    const verifyRes = await request(`${origin}/manage/api/device-verify`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'X-CSRF-Token': session.csrf,
        Cookie: session.cookieHeader
      },
      body: JSON.stringify({
        user_code: pairingMatch,
        capabilities: ['read'],
        approve: true,
        approvalMode: 'client',
        remoteApprovalMode: 'full'
      })
    });
    const verifyJson = parseJsonSafe(verifyRes.body);
    if (verifyRes.status !== 200 || verifyJson?.status !== 'approved' || !verifyJson?.deviceId) {
      throw new BundleCheckError('agent-pair-online', `Dashboard /manage/api/device-verify failed (${verifyRes.status}).`, verifyRes.body.slice(0, 400));
    }
    const deviceId = verifyJson.deviceId;

    const onlineDevice = await waitUntil(async () => {
      if (agentProc.exitCode !== null) {
        throw new BundleCheckError('agent-pair-online', `Packaged Agent exited before online (${agentProc.exitCode}).`, agentLogs.slice(-1500));
      }
      const ovRes = await request(`${origin}/manage/api/overview`, {
        headers: { Cookie: session.cookieHeader }
      });
      const ov = parseJsonSafe(ovRes.body);
      return ov?.devices?.find(d => d.id === deviceId && d.online === true) ?? null;
    }, 25000, 300);
    if (!onlineDevice) {
      throw new BundleCheckError('agent-pair-online', `Timed out waiting for packaged Agent device ${deviceId} to come online.`, agentLogs.slice(-1500));
    }
    log(`PASS [agent-pair-online] packaged Agent paired & online (${deviceId})`);

    // Step 4: OAuth DCR + PKCE authorization + MCP Streamable HTTP read-only call
    const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
    const dcrRes = await request(`${origin}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Release Bundle Verifier',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_post',
        scope: 'remote:use'
      })
    });
    const dcrJson = parseJsonSafe(dcrRes.body);
    if (dcrRes.status !== 201 || !dcrJson?.client_id || !dcrJson?.client_secret) {
      throw new BundleCheckError('oauth-and-readonly-call', `OAuth DCR failed (${dcrRes.status}).`, dcrRes.body.slice(0, 400));
    }

    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const authQuery = new URLSearchParams({
      client_id: dcrJson.client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state: 'bundle-' + randomBytes(6).toString('hex'),
      resource: `${origin}/mcp`,
      scope: 'remote:use'
    });
    const authGet = await request(`${origin}/oauth/authorize?${authQuery.toString()}`, {
      headers: { Cookie: session.cookieHeader }
    });
    if (authGet.status !== 200) {
      throw new BundleCheckError('oauth-and-readonly-call', `GET /oauth/authorize failed (${authGet.status}).`, authGet.body.slice(0, 400));
    }
    const formParams = new URLSearchParams();
    for (const [, name, value] of authGet.body.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]+)">/g)) {
      formParams.set(name, value);
    }
    const authPost = await request(`${origin}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: session.cookieHeader
      },
      body: formParams.toString()
    });
    if ((authPost.status !== 302 && authPost.status !== 303) || !authPost.headers.location) {
      throw new BundleCheckError('oauth-and-readonly-call', `POST /oauth/authorize failed (${authPost.status}).`, authPost.body.slice(0, 400));
    }
    const authCode = new URL(authPost.headers.location).searchParams.get('code');
    if (!authCode) {
      throw new BundleCheckError('oauth-and-readonly-call', 'Authorization redirect did not include code.');
    }

    const tokenBody = new URLSearchParams({
      grant_type: 'authorization_code',
      code: authCode,
      code_verifier: codeVerifier,
      client_id: dcrJson.client_id,
      client_secret: dcrJson.client_secret,
      redirect_uri: redirectUri,
      resource: `${origin}/mcp`
    });
    const tokenRes = await request(`${origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenBody.toString()
    });
    const tokenJson = parseJsonSafe(tokenRes.body);
    if (tokenRes.status !== 200 || !tokenJson?.access_token) {
      throw new BundleCheckError('oauth-and-readonly-call', `POST /oauth/token failed (${tokenRes.status}).`, tokenRes.body.slice(0, 400));
    }

    let mcpSessionId = '';
    let rpcSeq = 1;
    const mcpCall = async (method, params, isNotification = false) => {
      const msg = isNotification
        ? { jsonrpc: '2.0', method, ...(params ? { params } : {}) }
        : { jsonrpc: '2.0', id: rpcSeq++, method, ...(params ? { params } : {}) };
      const res = await request(`${origin}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenJson.access_token}`,
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          ...(mcpSessionId ? { 'mcp-session-id': mcpSessionId } : {})
        },
        body: JSON.stringify(msg),
        timeoutMs: 25000
      });
      if (typeof res.headers['mcp-session-id'] === 'string' && res.headers['mcp-session-id']) {
        mcpSessionId = res.headers['mcp-session-id'];
      }
      if (isNotification) {
        if (res.status < 200 || res.status >= 300) {
          throw new BundleCheckError('oauth-and-readonly-call', `MCP notification ${method} failed (${res.status}).`, res.body.slice(0, 400));
        }
        return null;
      }
      if (res.status !== 200) {
        throw new BundleCheckError('oauth-and-readonly-call', `MCP request ${method} failed (${res.status}).`, res.body.slice(0, 400));
      }
      const parsed = parseMcpJsonRpcBody(res);
      if (!parsed || parsed.error) {
        throw new BundleCheckError('oauth-and-readonly-call', `MCP RPC ${method} returned error.`, JSON.stringify(parsed ?? res.body.slice(0, 400)));
      }
      return parsed.result;
    };

    await mcpCall('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'release-bundle-verifier', version: pkgMeta.version }
    });
    await mcpCall('notifications/initialized', undefined, true);

    const listRes = await mcpCall('tools/call', { name: 'list_devices', arguments: {} });
    const listedDevices = parseJsonSafe(listRes?.content?.[0]?.text ?? '');
    if (!Array.isArray(listedDevices) || !listedDevices.some(d => d.id === deviceId && d.online)) {
      throw new BundleCheckError('oauth-and-readonly-call', 'MCP list_devices did not report packaged Agent online.', JSON.stringify(listRes));
    }

    const readCallRes = await mcpCall('tools/call', {
      name: 'read_file',
      arguments: { device_id: deviceId, path: fixturePath }
    });
    let fileText = readCallRes?.content?.map(c => c.text ?? '').join('\n') ?? '';
    const maybeAsync = parseJsonSafe(fileText);
    if (maybeAsync?.call_id && maybeAsync?.status) {
      const done = await waitUntil(async () => {
        const pollRes = await mcpCall('tools/call', { name: 'get_tool_result', arguments: { call_id: maybeAsync.call_id } });
        const payload = parseJsonSafe(pollRes?.content?.[0]?.text ?? '');
        if (!payload) return null;
        if (['failed', 'denied', 'cancelled', 'timed_out', 'interrupted'].includes(payload.status)) {
          throw new BundleCheckError('oauth-and-readonly-call', `Read-only call failed (${payload.status}).`, JSON.stringify(payload));
        }
        return payload.status === 'succeeded' ? payload : null;
      }, 25000, 300);
      if (!done) {
        throw new BundleCheckError('oauth-and-readonly-call', 'Timed out waiting for async read_file completion.');
      }
      fileText = done.response?.content?.map(c => c.text ?? '').join('\n') ?? JSON.stringify(done);
    }

    if (!fileText.includes(fixtureNonce)) {
      throw new BundleCheckError('oauth-and-readonly-call', 'Read-only MCP tool call did not return expected fixture content.', fileText.slice(0, 400));
    }

    const finalOverview = parseJsonSafe((await request(`${origin}/manage/api/overview`, { headers: { Cookie: session.cookieHeader } })).body);
    if (!finalOverview?.deviceOnboarding?.[deviceId]?.firstSucceededAt) {
      throw new BundleCheckError('oauth-and-readonly-call', 'Dashboard deviceOnboarding did not record firstSucceededAt after read_file.');
    }
    log(`PASS [oauth-and-readonly-call] DCR + PKCE + read_file via packaged CLI verified (${deviceId})`);

    return {
      ok: true,
      version: pkgMeta.version,
      deviceId,
      tool: finalOverview.deviceOnboarding[deviceId].firstSucceededTool
    };
  } finally {
    if (agentProc && agentProc.exitCode === null) {
      agentProc.kill('SIGTERM');
      await new Promise(resolveExit => {
        const timer = setTimeout(() => {
          if (agentProc.exitCode === null) agentProc.kill('SIGKILL');
          resolveExit();
        }, 4000);
        agentProc.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--tgz') opts.tgz = next();
    else if (arg === '--bundle-dir') opts.bundleDir = next();
    else if (arg === '--env-file') opts.envFile = next();
    else if (arg === '--origin') opts.origin = next();
    else if (arg === '--agent-gateway') opts.agentGateway = next();
    else if (arg === '--cacert') opts.cacert = next();
    else if (arg === '--connect-to') opts.connectTo = next();
    else if (arg === '--mock-oidc-url') opts.mockOidcUrl = next();
    else if (arg === '--reuse-node-modules') opts.reuseNodeModules = next();
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/verify-release-bundle.mjs [options]\n' +
        '  --tgz <path>                 Path to packaged remote-command-<version>.tgz\n' +
        '  --bundle-dir <dir>           Directory containing extracted deploy bundle (.tgz auto-detected)\n' +
        '  --env-file <path>            Env file containing PUBLIC_ORIGIN and ADMIN_GOOGLE_EMAILS\n' +
        '  --origin <url>               Override PUBLIC_ORIGIN\n' +
        '  --agent-gateway <url>        Gateway URL used by the packaged Agent CLI\n' +
        '  --cacert <path>              Custom CA certificate PEM for TLS\n' +
        '  --connect-to <ip:port>       Override TCP target while preserving TLS SNI/Host\n' +
        '  --mock-oidc-url <url>        Mock OIDC URL for headless dashboard & OAuth sign-in\n' +
        '  --reuse-node-modules <dir>   Optional local node_modules symlink for offline unit tests'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFile)) {
  try {
    await verifyReleaseBundle(parseCliArgs(process.argv.slice(2)));
    console.log('Release bundle E2E verification passed.');
  } catch (error) {
    if (error instanceof BundleCheckError) {
      console.error(`FAIL [${error.step}] ${error.summary}`);
      if (error.detail) console.error(`  Detail: ${error.detail}`);
      if (error.fix) console.error(`  Fix: ${error.fix}`);
    } else {
      console.error(`FAIL [cli] ${error instanceof Error ? error.message : String(error)}`);
    }
    process.exit(1);
  }
}
