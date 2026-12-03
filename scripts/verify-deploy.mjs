import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export class DeployCheckError extends Error {
  constructor(step, summary, detail, fix) {
    super(`[${step}] ${summary}`);
    this.name = 'DeployCheckError';
    this.step = step;
    this.summary = summary;
    this.detail = detail;
    this.fix = fix;
  }
}

export function parseEnvFile(text) {
  const result = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trimStart() : trimmed;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      const commentIdx = value.search(/\s+#/);
      if (commentIdx >= 0) value = value.slice(0, commentIdx).trim();
    }
    result[key] = value;
  }
  return result;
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

function splitHostPort(line) {
  const trimmed = line.trim();
  const idx = trimmed.lastIndexOf(':');
  if (idx <= 0) return null;
  let host = trimmed.slice(0, idx);
  const port = trimmed.slice(idx + 1);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!/^\d+$/.test(port)) return null;
  return { host, port };
}

function formatHostPort(host, port) {
  return `${host.includes(':') ? `[${host}]` : host}:${port}`;
}

function parseSetCookies(header) {
  const raw = Array.isArray(header) ? header : header ? [header] : [];
  const cookies = new Map();
  for (const item of raw) {
    const parts = item.split(';').map(s => s.trim());
    const [pair, ...attrs] = parts;
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    const lowerAttrs = attrs.map(a => a.toLowerCase());
    cookies.set(name, {
      value,
      httpOnly: lowerAttrs.includes('httponly'),
      secure: lowerAttrs.includes('secure')
    });
  }
  return cookies;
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
      timeout: options.timeoutMs ?? 10000
    };
    if (isHttps) {
      if (ca) reqOptions.ca = ca;
      reqOptions.servername = url.hostname;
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

function parseJsonSafe(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function verifyDeploy(rawOptions = {}) {
  const log = rawOptions.log ?? (line => console.log(line));
  const envFromFile = {};
  const envFilePath = rawOptions.envFile !== undefined
    ? resolve(rawOptions.envFile)
    : (existsSync(resolve('.env')) ? resolve('.env') : undefined);
  if (envFilePath) {
    if (!existsSync(envFilePath)) {
      throw new DeployCheckError(
        'config',
        `Environment file not found: ${envFilePath}`,
        'The specified --env-file does not exist.',
        'Copy deploy/production.env.example to .env and fill in PUBLIC_ORIGIN and Google OAuth credentials.'
      );
    }
    Object.assign(envFromFile, parseEnvFile(readFileSync(envFilePath, 'utf8')));
  }

  const mergedEnv = { ...envFromFile, ...(rawOptions.env ?? {}) };
  const rawOrigin = (rawOptions.origin ?? mergedEnv.PUBLIC_ORIGIN ?? '').trim();
  const allowLoopback = Boolean(rawOptions.allowInsecureLoopback);

  let originUrl;
  try {
    originUrl = new URL(rawOrigin);
    const validScheme = originUrl.protocol === 'https:' ||
      (allowLoopback && originUrl.protocol === 'http:' && originUrl.hostname === '127.0.0.1');
    if (!validScheme || originUrl.username || originUrl.password || originUrl.search || originUrl.hash || originUrl.pathname !== '/') {
      throw new Error('Origin must be a bare HTTPS origin with no path or trailing slash.');
    }
  } catch (error) {
    throw new DeployCheckError(
      'config',
      'PUBLIC_ORIGIN is missing or invalid.',
      `Got ${JSON.stringify(rawOrigin)} (${error instanceof Error ? error.message : String(error)}).`,
      'Set PUBLIC_ORIGIN in .env to a bare HTTPS origin without trailing slash, e.g. PUBLIC_ORIGIN=https://mcp.example.com.'
    );
  }

  const origin = originUrl.origin;
  const ca = rawOptions.cacert ? readFileSync(resolve(rawOptions.cacert), 'utf8') : undefined;
  const request = makeRequester({ ca, connectTo: rawOptions.connectTo });
  const plainRequest = makeRequester({});
  const steps = [];

  log(`PASS [config] PUBLIC_ORIGIN=${origin}`);
  steps.push('config');

  // Step 2: [port-binding]
  const expectedBindIp = (mergedEnv.GATEWAY_BIND_IP || '0.0.0.0').trim();
  const expectedPort = (mergedEnv.GATEWAY_PORT || '8787').trim();
  const expectedBind = rawOptions.expectedBind ?? formatHostPort(expectedBindIp, expectedPort);
  const composeFile = resolve(rawOptions.composeFile ?? 'compose.yaml');

  if (!rawOptions.skipCompose) {
    const composeArgs = ['compose', '-f', composeFile];
    if (envFilePath) composeArgs.push('--env-file', envFilePath);
    composeArgs.push('port', 'gateway', '8787');

    let portStdout = '';
    try {
      portStdout = execFileSync('docker', composeArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch (error) {
      const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr).trim() : '';
      throw new DeployCheckError(
        'port-binding',
        'Failed to inspect Gateway container port binding.',
        stderr || (error instanceof Error ? error.message : String(error)),
        `Ensure the gateway container is running via "docker compose up -d --wait" in the directory containing ${composeFile}.`
      );
    }

    const lines = portStdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!lines.length) {
      throw new DeployCheckError(
        'port-binding',
        'Gateway container has no published port 8787.',
        `Command "docker ${composeArgs.join(' ')}" returned empty output.`,
        'Check compose.yaml ports mapping or pass --skip-compose if using a shared Docker network without host port publishing.'
      );
    }

    const parsedBindings = lines.map(splitHostPort).filter(Boolean);
    const matchingBind = parsedBindings.some(b => formatHostPort(b.host, b.port) === expectedBind);
    if (!matchingBind) {
      throw new DeployCheckError(
        'port-binding',
        `Port binding mismatch: expected ${expectedBind}, got ${lines.join(', ')}.`,
        'Actual published host address/port does not match GATEWAY_BIND_IP / GATEWAY_PORT.',
        'Check GATEWAY_BIND_IP and GATEWAY_PORT in .env and run "docker compose up -d --wait" to apply.'
      );
    }

    if (rawOptions.requireLoopback) {
      const nonLoopback = parsedBindings.filter(b => b.host !== '127.0.0.1' && b.host !== '::1');
      if (nonLoopback.length > 0) {
        throw new DeployCheckError(
          'port-binding',
          `Gateway port 8787 is not restricted to loopback: ${lines.join(', ')}.`,
          '--require-loopback was set, but the container is listening on a non-loopback interface.',
          'Set GATEWAY_BIND_IP=127.0.0.1 in .env and run "docker compose up -d --wait" to bind only to 127.0.0.1.'
        );
      }
    }
  }

  const localHost = (expectedBindIp === '0.0.0.0' || expectedBindIp === '::' || !expectedBindIp) ? '127.0.0.1' : expectedBindIp;
  const localUrl = (rawOptions.localUrl ?? `http://${localHost.includes(':') ? `[${localHost}]` : localHost}:${expectedPort}`).replace(/\/$/, '');
  let localReady;
  try {
    localReady = await plainRequest(`${localUrl}/readyz`);
  } catch (error) {
    throw new DeployCheckError(
      'port-binding',
      `Local Gateway readiness check failed at ${localUrl}/readyz.`,
      error instanceof Error ? error.message : String(error),
      'Check "docker compose logs --tail 50 gateway" for missing PUBLIC_ORIGIN, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, or ./data permissions.'
    );
  }
  const localJson = parseJsonSafe(localReady.body);
  if (localReady.status !== 200 || localJson?.ok !== true) {
    throw new DeployCheckError(
      'port-binding',
      `Local Gateway /readyz returned HTTP ${localReady.status}.`,
      localReady.body.slice(0, 300),
      'Inspect "docker compose logs --tail 50 gateway" and verify ./data is writable by UID/GID 1000:1000.'
    );
  }
  log(`PASS [port-binding] ${rawOptions.skipCompose ? 'skip-compose, ' : `bound=${expectedBind}, `}local /readyz 200`);
  steps.push('port-binding');

  // Step 3: [public-https]
  async function fetchPublic(path, label) {
    try {
      return await request(`${origin}${path}`);
    } catch (error) {
      throw new DeployCheckError(
        'public-https',
        `Public HTTPS request failed on ${label} (${origin}${path}).`,
        error instanceof Error ? error.message : String(error),
        'Verify DNS, TLS certificate, Nginx upstream proxy_pass, and firewall port 443.'
      );
    }
  }

  const pubReady = await fetchPublic('/readyz', '/readyz');
  if (pubReady.status !== 200 || parseJsonSafe(pubReady.body)?.ok !== true) {
    throw new DeployCheckError(
      'public-https',
      `Public /readyz returned HTTP ${pubReady.status}.`,
      pubReady.body.slice(0, 300),
      'Verify Nginx proxies / to Gateway (127.0.0.1:8787) and preserves Host / X-Forwarded-Proto.'
    );
  }

  const authCfgRes = await fetchPublic('/manage/api/auth-config', '/manage/api/auth-config');
  const authCfg = parseJsonSafe(authCfgRes.body);
  if (authCfgRes.status !== 200 || authCfg?.googleEnabled !== true) {
    throw new DeployCheckError(
      'public-https',
      `Unexpected /manage/api/auth-config response (HTTP ${authCfgRes.status}).`,
      authCfgRes.body.slice(0, 300),
      'Check Nginx proxy_pass configuration and Gateway startup logs.'
    );
  }

  const overviewRes = await fetchPublic('/manage/api/overview', '/manage/api/overview');
  if (overviewRes.status !== 401) {
    throw new DeployCheckError(
      'public-https',
      `Expected HTTP 401 for unauthenticated /manage/api/overview, got ${overviewRes.status}.`,
      overviewRes.body.slice(0, 300),
      'Verify requests reach the Remote.Command Gateway rather than a cached static page.'
    );
  }

  const prRes = await fetchPublic('/.well-known/oauth-protected-resource/mcp', 'OAuth protected resource metadata');
  const prJson = parseJsonSafe(prRes.body);
  if (prRes.status !== 200 || prJson?.resource !== `${origin}/mcp`) {
    throw new DeployCheckError(
      'public-https',
      `OAuth protected-resource discovery failed (HTTP ${prRes.status}).`,
      `Expected resource=${origin}/mcp, got ${prRes.body.slice(0, 300)}`,
      'If Nginx has a generic "location ~ \\.well-known" rule (common in aaPanel/BT Panel), add "location ^~ /.well-known/oauth-" proxying to Gateway.'
    );
  }

  const asRes = await fetchPublic('/.well-known/oauth-authorization-server', 'OAuth authorization server metadata');
  const asJson = parseJsonSafe(asRes.body);
  if (asRes.status !== 200 || asJson?.registration_endpoint !== `${origin}/oauth/register`) {
    throw new DeployCheckError(
      'public-https',
      `OAuth authorization-server discovery failed (HTTP ${asRes.status}).`,
      `Expected registration_endpoint=${origin}/oauth/register, got ${asRes.body.slice(0, 300)}`,
      'Verify Nginx forwards /.well-known/oauth-authorization-server to Gateway and PUBLIC_ORIGIN matches the domain.'
    );
  }
  log(`PASS [public-https] ${origin} readyz, auth-config, 401 guard, and OAuth metadata OK`);
  steps.push('public-https');

  // Step 4: [login-callback]
  const startRes = await fetchPublic('/auth/google/start', '/auth/google/start');
  if (startRes.status !== 302 || !startRes.headers.location) {
    throw new DeployCheckError(
      'login-callback',
      `GET /auth/google/start returned HTTP ${startRes.status} instead of 302 redirect.`,
      startRes.body.slice(0, 300),
      'Check Gateway outbound HTTPS access to accounts.google.com and GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET.'
    );
  }
  const googleAuthUrl = new URL(startRes.headers.location);
  const expectedCallback = `${origin}/auth/google/callback`;
  if (googleAuthUrl.searchParams.get('redirect_uri') !== expectedCallback) {
    throw new DeployCheckError(
      'login-callback',
      'OAuth redirect_uri mismatch on /auth/google/start.',
      `Expected ${expectedCallback}, got ${googleAuthUrl.searchParams.get('redirect_uri')}.`,
      'Ensure PUBLIC_ORIGIN in .env matches the public HTTPS origin without a trailing slash.'
    );
  }
  const configuredClientId = (mergedEnv.GOOGLE_CLIENT_ID ?? '').trim();
  if (configuredClientId && googleAuthUrl.searchParams.get('client_id') !== configuredClientId) {
    throw new DeployCheckError(
      'login-callback',
      'GOOGLE_CLIENT_ID mismatch in /auth/google/start redirect.',
      `Redirect client_id did not match .env GOOGLE_CLIENT_ID.`,
      'Verify .env is read by Docker Compose and restart Gateway with "docker compose up -d --wait".'
    );
  }
  const oidcCookieName = origin.startsWith('https:') ? '__Host-rcm_oidc' : 'rcm_oidc';
  const startCookies = parseSetCookies(startRes.headers['set-cookie']);
  const oidcCookie = startCookies.get(oidcCookieName);
  if (!oidcCookie || !oidcCookie.value || !oidcCookie.httpOnly || (origin.startsWith('https:') && !oidcCookie.secure)) {
    throw new DeployCheckError(
      'login-callback',
      `Missing or insecure OIDC state cookie (${oidcCookieName}) on /auth/google/start.`,
      `Set-Cookie header did not contain expected ${oidcCookieName} attributes.`,
      'Verify Nginx does not strip Set-Cookie headers and PUBLIC_ORIGIN uses https://.'
    );
  }

  const deniedCb = await fetchPublic('/auth/google/callback?error=access_denied', '/auth/google/callback');
  if (deniedCb.status !== 400 || !deniedCb.body.includes('Google')) {
    throw new DeployCheckError(
      'login-callback',
      `Callback route /auth/google/callback check failed (HTTP ${deniedCb.status}).`,
      deniedCb.body.slice(0, 300),
      'Verify Nginx forwards /auth/google/callback to Gateway without caching or path rewriting.'
    );
  }

  if (rawOptions.mockOidcUrl) {
    const mockOidcBase = rawOptions.mockOidcUrl.replace(/\/$/, '');
    async function setMockProfile(profile) {
      const res = await plainRequest(`${mockOidcBase}/__profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profile)
      });
      if (res.status < 200 || res.status >= 300) {
        throw new DeployCheckError(
          'login-callback',
          `Failed to configure mock OIDC profile (HTTP ${res.status}).`,
          res.body.slice(0, 300),
          'Verify --mock-oidc-url points to a running mock OIDC server exposing POST /__profile.'
        );
      }
    }

    async function performMockCallback(profile) {
      await setMockProfile(profile);
      const sRes = await fetchPublic('/auth/google/start', '/auth/google/start');
      if (sRes.status !== 302 || !sRes.headers.location) {
        throw new DeployCheckError('login-callback', `Expected 302 from /auth/google/start, got ${sRes.status}.`, sRes.body.slice(0, 300), 'Check Gateway logs.');
      }
      const sUrl = new URL(sRes.headers.location);
      const state = sUrl.searchParams.get('state') ?? '';
      const nonce = sUrl.searchParams.get('nonce') ?? '';
      const challenge = sUrl.searchParams.get('code_challenge') ?? '';
      const cMap = parseSetCookies(sRes.headers['set-cookie']);
      const stateCookie = cMap.get(oidcCookieName)?.value;
      if (!stateCookie) {
        throw new DeployCheckError('login-callback', `Missing ${oidcCookieName} cookie during mock login.`, '', 'Check reverse proxy Set-Cookie handling.');
      }
      // Notify mock server of state/nonce/challenge via authorize-like capture if supported
      await plainRequest(`${mockOidcBase}/__capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state, nonce, code_challenge: challenge })
      }).catch(() => {});

      const cbPath = `/auth/google/callback?code=verify-code&state=${encodeURIComponent(state)}`;
      return request(`${origin}${cbPath}`, {
        headers: { Cookie: `${oidcCookieName}=${stateCookie}` }
      });
    }

    const adminEmails = (mergedEnv.ADMIN_GOOGLE_EMAILS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (adminEmails.length > 0 && authCfg.initialized === false) {
      const unlistedEmail = adminEmails.includes('unlisted-verify@example.com')
        ? 'other-unlisted-verify@example.com'
        : 'unlisted-verify@example.com';
      const rejected = await performMockCallback({ sub: 'verify-unlisted-sub', email: unlistedEmail, name: 'Unlisted Verify' });
      if (rejected.status !== 403 || !rejected.body.includes('ADMIN_GOOGLE_EMAILS')) {
        throw new DeployCheckError(
          'login-callback',
          `Non-admin email ${unlistedEmail} was not rejected with 403 ADMIN_GOOGLE_EMAILS.`,
          `Received HTTP ${rejected.status}: ${rejected.body.slice(0, 300)}`,
          'Verify compose.yaml passes ADMIN_GOOGLE_EMAILS into the gateway container environment.'
        );
      }
      const afterRejectCfg = parseJsonSafe((await fetchPublic('/manage/api/auth-config', '/manage/api/auth-config')).body);
      if (afterRejectCfg?.initialized !== false) {
        throw new DeployCheckError(
          'login-callback',
          'Database became initialized despite non-admin rejection.',
          JSON.stringify(afterRejectCfg),
          'Check Store.createGoogleUser and Gateway ADMIN_GOOGLE_EMAILS handling.'
        );
      }
    }

    const adminEmail = adminEmails[0] ?? 'admin@example.com';
    const adminCb = await performMockCallback({ sub: 'verify-admin-sub', email: adminEmail, name: 'Deploy Admin' });
    if (adminCb.status !== 303 || adminCb.headers.location !== '/manage') {
      throw new DeployCheckError(
        'login-callback',
        `Admin login callback failed (HTTP ${adminCb.status}, location=${adminCb.headers.location ?? 'none'}).`,
        adminCb.body.slice(0, 300),
        'Verify GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, ADMIN_GOOGLE_EMAILS, and Google OIDC callback connectivity.'
      );
    }
    const sessionCookieName = origin.startsWith('https:') ? '__Host-rcm_dashboard' : 'rcm_dashboard';
    const sessionCookie = parseSetCookies(adminCb.headers['set-cookie']).get(sessionCookieName);
    if (!sessionCookie || !sessionCookie.value || (origin.startsWith('https:') && !sessionCookie.secure)) {
      throw new DeployCheckError(
        'login-callback',
        `Missing or insecure dashboard session cookie (${sessionCookieName}) after callback.`,
        '',
        'Verify PUBLIC_ORIGIN starts with https:// and reverse proxy forwards X-Forwarded-Proto: https.'
      );
    }
    const sessRes = await request(`${origin}/manage/api/session`, {
      headers: { Cookie: `${sessionCookieName}=${sessionCookie.value}` }
    });
    const sessJson = parseJsonSafe(sessRes.body);
    if (sessRes.status !== 200 || sessJson?.email !== adminEmail || sessJson?.role !== 'admin') {
      throw new DeployCheckError(
        'login-callback',
        `Admin session check failed after callback (HTTP ${sessRes.status}).`,
        sessRes.body.slice(0, 300),
        'Check Gateway SQLite state directory permissions and session cookie forwarding.'
      );
    }
    const finalCfg = parseJsonSafe((await fetchPublic('/manage/api/auth-config', '/manage/api/auth-config')).body);
    if (finalCfg?.initialized !== true) {
      throw new DeployCheckError(
        'login-callback',
        'Expected initialized=true after first admin sign-in.',
        JSON.stringify(finalCfg),
        'Check Gateway database persistence.'
      );
    }
  }

  log(`PASS [login-callback] ${expectedCallback} redirect, cookie, and callback routing OK`);
  steps.push('login-callback');

  return { ok: true, origin, steps };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--env-file') opts.envFile = next();
    else if (arg === '--origin') opts.origin = next();
    else if (arg === '--compose-file') opts.composeFile = next();
    else if (arg === '--skip-compose') opts.skipCompose = true;
    else if (arg === '--local-url') opts.localUrl = next();
    else if (arg === '--expected-bind') opts.expectedBind = next();
    else if (arg === '--require-loopback') opts.requireLoopback = true;
    else if (arg === '--allow-insecure-loopback') opts.allowInsecureLoopback = true;
    else if (arg === '--cacert') opts.cacert = next();
    else if (arg === '--connect-to') opts.connectTo = next();
    else if (arg === '--mock-oidc-url') opts.mockOidcUrl = next();
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/verify-deploy.mjs [options]\n' +
        '  --env-file <path>          Path to .env file (default: ./.env if present)\n' +
        '  --origin <url>             Override PUBLIC_ORIGIN\n' +
        '  --compose-file <path>      Compose file path (default: ./compose.yaml)\n' +
        '  --skip-compose             Skip docker compose port inspection\n' +
        '  --local-url <url>          Local Gateway URL (default: http://127.0.0.1:<GATEWAY_PORT>)\n' +
        '  --expected-bind <ip:port>  Expected docker compose port binding\n' +
        '  --require-loopback         Fail if container port is bound outside 127.0.0.1 / ::1\n' +
        '  --cacert <path>            Custom CA certificate PEM for HTTPS verification\n' +
        '  --connect-to <ip:port>     Override TCP target while keeping PUBLIC_ORIGIN SNI/Host\n' +
        '  --mock-oidc-url <url>      Exercise full callback + ADMIN_GOOGLE_EMAILS check against mock OIDC'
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
    const opts = parseCliArgs(process.argv.slice(2));
    await verifyDeploy(opts);
    console.log('Deployment verification passed.');
  } catch (error) {
    if (error instanceof DeployCheckError) {
      console.error(`FAIL [${error.step}] ${error.summary}`);
      if (error.detail) console.error(`  Detail: ${error.detail}`);
      if (error.fix) console.error(`  Fix: ${error.fix}`);
    } else {
      console.error(`FAIL [cli] ${error instanceof Error ? error.message : String(error)}`);
    }
    process.exit(1);
  }
}
