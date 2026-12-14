import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnvFile, verifyDeploy, DeployCheckError } from '../scripts/verify-deploy.mjs';
import { verifyReleaseBundle } from '../scripts/verify-release-bundle.mjs';
import { VERSION_FILES, bumpVersion, checkVersions } from '../scripts/bump-version.mjs';

const root = resolve('.');

async function freePort() {
  const srv = createNetServer();
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const p = srv.address().port;
  await new Promise(r => srv.close(r));
  return p;
}

async function stopProc(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const ended = once(proc, 'exit');
  const deadline = setTimeout(() => proc.kill('SIGKILL'), 6000);
  proc.kill('SIGTERM');
  try { await ended; } finally { clearTimeout(deadline); }
}

async function waitUntil(fn, ms = 12000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      // retry until timeout
    }
    await new Promise(r => setTimeout(r, 120));
  }
  return false;
}

function startMockOidc() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'verify-kid-1', alg: 'RS256', use: 'sig' };
  let profile = { sub: 'sub-admin', email: 'admin@example.com', name: 'Admin', picture: 'https://example.com/a.png', email_verified: true };
  let captured = { nonce: '', code_challenge: '' };
  let origin = '';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    if (req.method === 'POST' && url.pathname === '/__profile') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      profile = { email_verified: true, picture: 'https://example.com/a.png', ...JSON.parse(Buffer.concat(chunks).toString()) };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/__capture') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      captured = { ...captured, ...JSON.parse(Buffer.concat(chunks).toString()) };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/.well-known/openid-configuration') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        issuer: origin,
        authorization_endpoint: origin + '/authorize',
        token_endpoint: origin + '/token',
        jwks_uri: origin + '/jwks'
      }));
      return;
    }
    if (url.pathname === '/jwks') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const params = new URLSearchParams(Buffer.concat(chunks).toString());
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'verify-kid-1' })).toString('base64url');
      const now = Math.floor(Date.now() / 1000);
      const payload = Buffer.from(JSON.stringify({
        iss: origin,
        aud: params.get('client_id'),
        sub: profile.sub,
        email: profile.email,
        email_verified: profile.email_verified,
        name: profile.name,
        picture: profile.picture,
        nonce: captured.nonce,
        iat: now,
        exp: now + 3600
      })).toString('base64url');
      const sig = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id_token: `${header}.${payload}.${sig}` }));
      return;
    }
    res.writeHead(404).end();
  });

  return {
    async listen() {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      origin = 'http://127.0.0.1:' + server.address().port;
      return origin;
    },
    close: () => new Promise(resolvePromise => server.close(resolvePromise))
  };
}

test('parseEnvFile handles quotes, exports, comments, and blank values', () => {
  const parsed = parseEnvFile(`
# comment
PUBLIC_ORIGIN="https://mcp.example.com"
export ADMIN_GOOGLE_EMAILS='boss@example.com, ops@example.com'
GOOGLE_CLIENT_ID=abc123 # inline comment
GOOGLE_CLIENT_SECRET=
TRUST_PROXY=1
`);
  assert.equal(parsed.PUBLIC_ORIGIN, 'https://mcp.example.com');
  assert.equal(parsed.ADMIN_GOOGLE_EMAILS, 'boss@example.com, ops@example.com');
  assert.equal(parsed.GOOGLE_CLIENT_ID, 'abc123');
  assert.equal(parsed.GOOGLE_CLIENT_SECRET, '');
  assert.equal(parsed.TRUST_PROXY, '1');
});

test('release bundle includes env template, bilingual production guides, verify script, and renders compose layouts from empty dir', { timeout: 30000 }, async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const stem = `${manifest.name}-${manifest.version}`;
  const releasesDir = join(root, 'releases');
  const existingReleases = new Set(await readdir(releasesDir).catch(() => []));
  if (process.env.npm_execpath) {
    execFileSync(process.execPath, [join(root, 'scripts/package-release.mjs')], { cwd: root, stdio: 'pipe' });
  } else {
    execFileSync('npm', ['exec', '--', process.execPath, join(root, 'scripts/package-release.mjs')], {
      cwd: root,
      stdio: 'pipe',
      shell: process.platform === 'win32'
    });
  }

  const temp = await mkdtemp(join(tmpdir(), 'rcm-bundle-empty-'));
  const extracted = join(temp, 'bundle');
  await mkdir(extracted);

  try {
    execFileSync('tar', ['-xzf', join(root, 'releases', `${stem}-deploy.tar.gz`), '-C', extracted, '--strip-components=1'], { stdio: 'pipe' });

    const [compose, envTemplate, nginxConf, prodZh, prodEn, verifyZh, verifyEn, verifyScript, backupScript] = await Promise.all([
      readFile(join(extracted, 'compose.yaml'), 'utf8'),
      readFile(join(extracted, 'deploy/production.env.example'), 'utf8'),
      readFile(join(extracted, 'deploy/nginx/remote-command.conf'), 'utf8'),
      readFile(join(extracted, 'docs/production.md'), 'utf8'),
      readFile(join(extracted, 'docs/production.en.md'), 'utf8'),
      readFile(join(extracted, 'docs/verification.md'), 'utf8'),
      readFile(join(extracted, 'docs/verification.en.md'), 'utf8'),
      readFile(join(extracted, 'scripts/verify-deploy.mjs'), 'utf8'),
      readFile(join(extracted, 'scripts/backup.mjs'), 'utf8')
    ]);
    assert.equal(verifyZh.startsWith('[中文](verification.md) · [English](verification.en.md)\n'), true);
    assert.equal(verifyEn.startsWith('[中文](verification.md) · [English](verification.en.md)\n'), true);

    assert.doesNotMatch(compose, /remote\.mcp\.592\.la/);
    assert.match(compose, /^    image: ghcr\.io\/91270\/remote\.command:latest$/m);
    assert.match(compose, /ADMIN_GOOGLE_EMAILS:\s*\$\{ADMIN_GOOGLE_EMAILS:-\}/);
    assert.match(compose, /source:\s*\$\{GATEWAY_DATA_DIR:-\.\/data\}/);
    assert.match(compose, /"\$\{GATEWAY_BIND_IP:-0\.0\.0\.0\}:\$\{GATEWAY_PORT:-8787\}:8787"/);

    assert.match(envTemplate, /^PUBLIC_ORIGIN=https:\/\/mcp\.example\.com$/m);
    assert.match(envTemplate, /^ADMIN_GOOGLE_EMAILS=/m);
    assert.match(envTemplate, /^# GATEWAY_BIND_IP=127\.0\.0\.1$/m);
    assert.match(envTemplate, /^# GATEWAY_DATA_DIR=\.\/data$/m);

    assert.match(nginxConf, /proxy_pass http:\/\/127\.0\.0\.1:8787;/);
    assert.equal(prodZh.startsWith('[中文](production.md) · [English](production.en.md)\n'), true);
    assert.equal(prodEn.startsWith('[中文](production.md) · [English](production.en.md)\n'), true);
    assert.match(prodZh, /GATEWAY_BIND_IP=127\.0\.0\.1/);
    assert.match(prodZh, /ports: !reset \[\]/);
    assert.match(prodZh, /scripts\/verify-deploy\.mjs/);
    assert.match(prodEn, /GATEWAY_BIND_IP=127\.0\.0\.1/);
    assert.match(prodEn, /ports: !reset \[\]/);
    assert.match(prodEn, /scripts\/verify-deploy\.mjs/);
    assert.ok(verifyScript.length > 100);
    assert.ok(backupScript.length > 100);

    const hasCompose = spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' }).status === 0;
    if (hasCompose) {
      const envPath = join(extracted, '.env');
      await copyFile(join(extracted, 'deploy/production.env.example'), envPath);
      const customDataDir = join(temp, 'custom-data');
      await writeFile(envPath, [
        'PUBLIC_ORIGIN=https://mcp.example.com',
        'GOOGLE_CLIENT_ID=test-cid',
        'GOOGLE_CLIENT_SECRET=test-secret',
        'ADMIN_GOOGLE_EMAILS=boss@example.com',
        'TRUST_PROXY=1',
        `GATEWAY_DATA_DIR=${customDataDir}`,
        'RCM_MONTHLY_SOFT_QUOTA=5000'
      ].join('\n') + '\n');

      const defaultRendered = execFileSync('docker', ['compose', 'config', '--format', 'json'], {
        cwd: extracted,
        encoding: 'utf8'
      });
      const defaultJson = JSON.parse(defaultRendered);
      const gw = defaultJson.services.gateway;
      assert.equal(gw.image, 'ghcr.io/91270/remote.command:latest');
      assert.equal(gw.environment.PUBLIC_ORIGIN, 'https://mcp.example.com');
      assert.equal(gw.environment.ADMIN_GOOGLE_EMAILS, 'boss@example.com');
      assert.equal(gw.environment.RCM_MONTHLY_SOFT_QUOTA, '5000');
      assert.equal(gw.volumes[0].source, customDataDir);
      assert.equal(gw.ports[0].host_ip, '0.0.0.0');
      assert.equal(String(gw.ports[0].published), '8787');

      await writeFile(envPath, [
        'PUBLIC_ORIGIN=https://mcp.example.com',
        'GOOGLE_CLIENT_ID=test-cid',
        'GOOGLE_CLIENT_SECRET=test-secret',
        'ADMIN_GOOGLE_EMAILS=boss@example.com',
        'TRUST_PROXY=1',
        'GATEWAY_BIND_IP=127.0.0.1',
        'GATEWAY_PORT=18787'
      ].join('\n') + '\n');
      const loopbackRendered = JSON.parse(execFileSync('docker', ['compose', 'config', '--format', 'json'], {
        cwd: extracted,
        encoding: 'utf8'
      }));
      assert.equal(loopbackRendered.services.gateway.ports[0].host_ip, '127.0.0.1');
      assert.equal(String(loopbackRendered.services.gateway.ports[0].published), '18787');

      await writeFile(join(extracted, 'compose.override.yaml'), [
        'services:',
        '  gateway:',
        '    ports: !reset []',
        '    networks:',
        '      - proxy_net',
        'networks:',
        '  proxy_net:',
        '    external: true'
      ].join('\n') + '\n');
      const overrideRendered = JSON.parse(execFileSync('docker', ['compose', 'config', '--format', 'json'], {
        cwd: extracted,
        encoding: 'utf8'
      }));
      assert.equal(overrideRendered.services.gateway.ports ?? undefined, undefined);
      assert.equal(Object.hasOwn(overrideRendered.services.gateway.networks, 'proxy_net'), true);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
    for (const file of await readdir(releasesDir).catch(() => [])) {
      if (!existingReleases.has(file) && file.startsWith(stem)) {
        await rm(join(releasesDir, file), { force: true });
      }
    }
  }
});

test('Gateway handles empty optional Compose env vars and rejects empty PUBLIC_ORIGIN clearly', { timeout: 20000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-gw-env-'));
  let proc;
  try {
    const p = await freePort();
    const baseEnv = {
      ...process.env,
      STATE_DB: join(temp, 'gateway.sqlite'),
      PORT: String(p),
      BIND_HOST: '127.0.0.1',
      GOOGLE_CLIENT_ID: 'cid',
      GOOGLE_CLIENT_SECRET: 'csec'
    };

    // 1. Empty PUBLIC_ORIGIN produces actionable startup log mentioning PUBLIC_ORIGIN
    const missingOrigin = spawn(process.execPath, ['dist/gateway.js'], {
      cwd: root,
      env: { ...baseEnv, PUBLIC_ORIGIN: '' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    missingOrigin.stdout.setEncoding('utf8').on('data', d => { out += d; });
    missingOrigin.stderr.setEncoding('utf8').on('data', d => { out += d; });
    const [code] = await once(missingOrigin, 'exit');
    assert.notEqual(code, 0);
    assert.match(out, /PUBLIC_ORIGIN/);

    // 2. Empty optional Compose env vars fall back cleanly
    const origin = `http://127.0.0.1:${p}`;
    proc = spawn(process.execPath, ['dist/gateway.js'], {
      cwd: root,
      env: {
        ...baseEnv,
        PUBLIC_ORIGIN: origin,
        ALLOW_INSECURE_LOOPBACK: '1',
        ADMIN_GOOGLE_EMAILS: '',
        TRUST_PROXY: '',
        RCM_TASK_RETENTION_DAYS: '',
        RCM_AUDIT_RETENTION_DAYS: '',
        RCM_DCR_CLIENT_TTL_DAYS: '',
        RCM_RESULT_TTL_MINUTES: '',
        RCM_MONTHLY_SOFT_QUOTA: '',
        RCM_LONG_POLL_MS: '',
        RCM_SYNC_WAIT_MS: '',
        RCM_MAX_USER_ACTIVE: '',
        RCM_MAX_USER_WAITING: '',
        RCM_TASK_LEASE_MS: '',
        OAUTH_ALLOWED_REDIRECT_HOSTS: ''
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let gwOut = '';
    proc.stdout.setEncoding('utf8').on('data', d => { gwOut += d; });
    proc.stderr.setEncoding('utf8').on('data', d => { gwOut += d; });
    const ready = await waitUntil(async () => proc.exitCode !== null ? 'exited' : (await fetch(`${origin}/readyz`)).ok);
    assert.equal(ready, true, gwOut);
  } finally {
    await stopProc(proc);
    await rm(temp, { recursive: true, force: true });
  }
});

test('verifyDeploy exercises HTTPS proxy, OAuth discovery, ADMIN_GOOGLE_EMAILS lock, and actionable step failures', { timeout: 30000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-verify-deploy-'));
  const mockOidc = startMockOidc();
  const mockOrigin = await mockOidc.listen();
  const gwPort = await freePort();
  const httpsPort = await freePort();
  let gwProc;
  let proxyServer;

  try {
    const keyPath = join(temp, 'key.pem');
    const certPath = join(temp, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=mcp.example.com', '-addext', 'subjectAltName=DNS:mcp.example.com',
      '-keyout', keyPath, '-out', certPath
    ], { stdio: 'pipe' });

    const [keyPem, certPem] = await Promise.all([readFile(keyPath, 'utf8'), readFile(certPath, 'utf8')]);

    gwProc = spawn(process.execPath, ['dist/gateway.js'], {
      cwd: root,
      env: {
        ...process.env,
        STATE_DB: join(temp, 'gateway.sqlite'),
        PUBLIC_ORIGIN: 'https://mcp.example.com',
        BIND_HOST: '127.0.0.1',
        PORT: String(gwPort),
        GOOGLE_CLIENT_ID: 'verify-google-cid',
        GOOGLE_CLIENT_SECRET: 'verify-google-secret',
        ADMIN_GOOGLE_EMAILS: 'admin@example.com',
        TRUST_PROXY: '1',
        GOOGLE_OIDC_DISCOVERY_URL: `${mockOrigin}/.well-known/openid-configuration`
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let gwOut = '';
    gwProc.stdout.setEncoding('utf8').on('data', d => { gwOut += d; });
    gwProc.stderr.setEncoding('utf8').on('data', d => { gwOut += d; });
    const ready = await waitUntil(async () => gwProc.exitCode !== null ? 'exited' : (await fetch(`http://127.0.0.1:${gwPort}/readyz`)).ok);
    assert.equal(ready, true, gwOut);

    let breakWellKnown = false;
    let breakCallback = false;

    proxyServer = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
      if (breakWellKnown && req.url.startsWith('/.well-known/oauth-')) {
        res.writeHead(404).end('Not found');
        return;
      }
      if (breakCallback && req.url.startsWith('/auth/google/callback')) {
        res.writeHead(404).end('Not found');
        return;
      }
      const upstream = http.request({
        hostname: '127.0.0.1',
        port: gwPort,
        path: req.url,
        method: req.method,
        headers: {
          ...req.headers,
          'x-forwarded-proto': 'https',
          'x-forwarded-for': '127.0.0.1'
        }
      }, upRes => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      });
      upstream.on('error', err => {
        res.writeHead(502).end(String(err));
      });
      req.pipe(upstream);
    });
    proxyServer.listen(httpsPort, '127.0.0.1');
    await once(proxyServer, 'listening');

    const baseVerifyOpts = {
      envFile: join(temp, 'test.env'),
      skipCompose: true,
      localUrl: `http://127.0.0.1:${gwPort}`,
      cacert: certPath,
      connectTo: `127.0.0.1:${httpsPort}`,
      mockOidcUrl: mockOrigin,
      log: () => {}
    };
    await writeFile(baseVerifyOpts.envFile, [
      'PUBLIC_ORIGIN=https://mcp.example.com',
      'GOOGLE_CLIENT_ID=verify-google-cid',
      'GOOGLE_CLIENT_SECRET=verify-google-secret',
      'ADMIN_GOOGLE_EMAILS=admin@example.com',
      'TRUST_PROXY=1'
    ].join('\n') + '\n');

    // 1. Passing verification (rejects unlisted email with 403, bootstraps admin@example.com with 303)
    const outcome = await verifyDeploy(baseVerifyOpts);
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.steps, ['config', 'port-binding', 'public-https', 'login-callback']);

    // 2. [config] failure
    await assert.rejects(
      () => verifyDeploy({ ...baseVerifyOpts, origin: 'http://mcp.example.com' }),
      err => err instanceof DeployCheckError && err.step === 'config'
    );

    // 3. [port-binding] failure
    const closedPort = await freePort();
    await assert.rejects(
      () => verifyDeploy({ ...baseVerifyOpts, localUrl: `http://127.0.0.1:${closedPort}` }),
      err => err instanceof DeployCheckError && err.step === 'port-binding'
    );

    // 4. [public-https] failure when .well-known is intercepted
    breakWellKnown = true;
    await assert.rejects(
      () => verifyDeploy({ ...baseVerifyOpts, mockOidcUrl: undefined }),
      err => err instanceof DeployCheckError && err.step === 'public-https' && /\.well-known/.test(err.fix)
    );
    breakWellKnown = false;

    // 5. [login-callback] failure when callback route returns 404
    breakCallback = true;
    await assert.rejects(
      () => verifyDeploy({ ...baseVerifyOpts, mockOidcUrl: undefined }),
      err => err instanceof DeployCheckError && err.step === 'login-callback'
    );
  } finally {
    if (proxyServer) await new Promise(r => proxyServer.close(r));
    await stopProc(gwProc);
    await mockOidc.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('verifyReleaseBundle extracts packaged .tgz, pairs packaged Agent over TLS, authorizes OAuth DCR, and completes read-only read_file (#40)', { timeout: 45000 }, async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const temp = await mkdtemp(join(tmpdir(), 'rcm-verify-bundle-e2e-'));
  const mockOidc = startMockOidc();
  const mockOrigin = await mockOidc.listen();
  const gwPort = await freePort();
  const httpsPort = await freePort();
  let gwProc;
  let proxyServer;

  try {
    if (process.env.npm_execpath) {
      execFileSync(process.execPath, [join(root, 'scripts/package-client.mjs'), temp], { cwd: root, stdio: 'pipe' });
    } else {
      execFileSync('npm', ['exec', '--', process.execPath, join(root, 'scripts/package-client.mjs'), temp], {
        cwd: root,
        stdio: 'pipe',
        shell: process.platform === 'win32'
      });
    }
    const tgzPath = join(temp, `${manifest.name}-${manifest.version}.tgz`);

    const keyPath = join(temp, 'key.pem');
    const certPath = join(temp, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=mcp.example.com', '-addext', 'subjectAltName=DNS:mcp.example.com,IP:127.0.0.1',
      '-keyout', keyPath, '-out', certPath
    ], { stdio: 'pipe' });
    const [keyPem, certPem] = await Promise.all([readFile(keyPath, 'utf8'), readFile(certPath, 'utf8')]);

    const publicOrigin = `https://127.0.0.1:${httpsPort}`;
    gwProc = spawn(process.execPath, ['dist/gateway.js'], {
      cwd: root,
      env: {
        ...process.env,
        STATE_DB: join(temp, 'gateway.sqlite'),
        PUBLIC_ORIGIN: publicOrigin,
        BIND_HOST: '127.0.0.1',
        PORT: String(gwPort),
        GOOGLE_CLIENT_ID: 'bundle-google-cid',
        GOOGLE_CLIENT_SECRET: 'bundle-google-secret',
        ADMIN_GOOGLE_EMAILS: 'admin@example.com',
        TRUST_PROXY: '1',
        GOOGLE_OIDC_DISCOVERY_URL: `${mockOrigin}/.well-known/openid-configuration`
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let gwOut = '';
    gwProc.stdout.setEncoding('utf8').on('data', d => { gwOut += d; });
    gwProc.stderr.setEncoding('utf8').on('data', d => { gwOut += d; });
    const ready = await waitUntil(async () => gwProc.exitCode !== null ? 'exited' : (await fetch(`http://127.0.0.1:${gwPort}/readyz`)).ok);
    assert.equal(ready, true, gwOut);

    proxyServer = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
      const upstream = http.request({
        hostname: '127.0.0.1',
        port: gwPort,
        path: req.url,
        method: req.method,
        headers: {
          ...req.headers,
          'x-forwarded-proto': 'https',
          'x-forwarded-for': '127.0.0.1'
        }
      }, upRes => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      });
      upstream.on('error', err => {
        res.writeHead(502).end(String(err));
      });
      req.pipe(upstream);
    });
    proxyServer.listen(httpsPort, '127.0.0.1');
    await once(proxyServer, 'listening');

    const result = await verifyReleaseBundle({
      tgz: tgzPath,
      origin: publicOrigin,
      agentGateway: publicOrigin,
      cacert: certPath,
      mockOidcUrl: mockOrigin,
      reuseNodeModules: join(root, 'node_modules'),
      log: () => {}
    });
    assert.equal(result.ok, true);
    assert.equal(result.version, manifest.version);
    assert.match(result.deviceId, /^[0-9a-f-]{36}$/);
    assert.equal(result.tool, 'read_file');
  } finally {
    if (proxyServer) await new Promise(r => proxyServer.close(r));
    await stopProc(gwProc);
    await mockOidc.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('CI workflow parallelizes Linux unit/E2E tests, auto-publishes new main versions with Buildx cache, and pushes :latest', async () => {
  const workflow = await readFile(join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.match(workflow, /^\s*test-unit:/m);
  assert.match(workflow, /^\s*test-e2e:/m);
  assert.match(workflow, /timeout-minutes: 8/);
  assert.match(workflow, /node scripts\/run-tests\.mjs --fast/);
  assert.match(workflow, /node scripts\/run-tests\.mjs --unit/);
  assert.match(workflow, /node scripts\/run-tests\.mjs --e2e/);
  assert.match(workflow, /auto_publish: \$\{\{ steps\.filter\.outputs\.auto_publish \}\}/);
  assert.match(workflow, /actions:\s*read/);
  assert.match(workflow, /skip_verified_tests/);
  assert.match(workflow, /needs\.changes\.outputs\.skip_verified_tests == 'true'/);
  assert.match(workflow, /skip_tests:/);
  assert.match(workflow, /--with-image --prebuilt-image/);
  assert.match(workflow, /latest_image="ghcr\.io\/\$repository:latest"/);
  assert.match(workflow, /\[\[ "\$version" =~ \^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$ \]\]/);
  assert.match(workflow, /docker tag "remote-command:\$version" "\$latest_image"/);
  assert.match(workflow, /docker push "\$latest_image"/);

  assert.match(workflow, /^\s*publish_beta:/m);
  assert.match(workflow, /^\s*beta_version:/m);
  assert.match(workflow, /^\s*publish-beta:/m);
  const betaJob = workflow.slice(workflow.indexOf('  publish-beta:'));
  assert.match(betaJob, /github\.ref_name == 'dev'/);
  assert.match(betaJob, /contents:\s*read/);
  assert.match(betaJob, /packages:\s*write/);
  assert.doesNotMatch(betaJob, /contents:\s*write/);
  assert.match(betaJob, /node scripts\/set-beta-version\.mjs/);
  assert.match(betaJob, /ghcr\.io\/\$\{\{\s*steps\.meta\.outputs\.repository\s*\}\}:beta/);
  assert.doesNotMatch(betaJob, /:latest/);
});

test('bump-version helper updates all tracked version files while keeping dependency versions untouched and detects drift', async () => {
  const dockerfile = await readFile(join(root, 'Dockerfile'), 'utf8');
  assert.doesNotMatch(dockerfile, /\.agents\/plugins/);
  assert.doesNotMatch(dockerfile, /vendor/);
  assert.match(dockerfile, /COPY core \.\/core/);
  assert.match(dockerfile, /COPY --chown=node:node core\/catalog\.json \.\/core\/catalog\.json/);
  assert.match(dockerfile, /COPY --chown=node:node plugins \.\/plugins/);
  const agentDockerfile = await readFile(join(root, 'deploy/agent/Dockerfile'), 'utf8');
  assert.doesNotMatch(agentDockerfile, /vendor/);
  assert.match(agentDockerfile, /COPY --chown=node:node core \.\/core/);
  const dockerignore = await readFile(join(root, '.dockerignore'), 'utf8');
  assert.doesNotMatch(dockerignore, /\.agents\/plugins/);
  assert.doesNotMatch(dockerignore, /!vendor/);
  assert.match(dockerignore, /^!core\/\*\*$/m);
  assert.match(dockerignore, /^!plugins\/\*\*$/m);
  const pkgClient = await readFile(join(root, 'scripts/package-client.mjs'), 'utf8');
  assert.doesNotMatch(pkgClient, /'vendor/);
  assert.match(pkgClient, /'core\/'/);
  const pkgRelease = await readFile(join(root, 'scripts/package-release.mjs'), 'utf8');
  assert.doesNotMatch(pkgRelease, /\.agents\/plugins/);
  assert.doesNotMatch(pkgRelease, /'vendor'/);
  assert.match(pkgRelease, /'core'/);
  assert.match(pkgRelease, /'plugins'/);

  const temp = await mkdtemp(join(tmpdir(), 'rcm-bump-version-'));
  try {
    for (const relPath of VERSION_FILES) {
      await mkdir(join(temp, relPath, '..'), { recursive: true });
      await copyFile(join(root, relPath), join(temp, relPath));
    }

    const initial = await checkVersions(temp);
    assert.deepEqual(initial.mismatches, []);
    const nextVersion = '99.88.77';
    const initialRootLock = JSON.parse(await readFile(join(temp, 'package-lock.json'), 'utf8'));
    const initialGatewayLock = JSON.parse(await readFile(join(temp, 'deploy/gateway/package-lock.json'), 'utf8'));
    const rootCookieVersion = initialRootLock.packages['node_modules/cookie']?.version;
    const gatewayCookieVersion = initialGatewayLock.packages['node_modules/cookie']?.version;
    assert.ok(rootCookieVersion && gatewayCookieVersion);

    await assert.rejects(() => bumpVersion(temp, 'not-a-semver'), /Invalid semantic version/);

    const changed = await bumpVersion(temp, nextVersion);
    assert.equal(changed.length, VERSION_FILES.length);

    const after = await checkVersions(temp);
    assert.equal(after.version, nextVersion);
    assert.deepEqual(after.mismatches, []);

    const rootPluginManifest = JSON.parse(await readFile(join(temp, 'plugins/remote-command/plugin.json'), 'utf8'));
    assert.equal(rootPluginManifest.version, nextVersion);

    const rootLock = JSON.parse(await readFile(join(temp, 'package-lock.json'), 'utf8'));
    assert.equal(rootLock.version, nextVersion);
    assert.equal(rootLock.packages[''].version, nextVersion);
    assert.equal(rootLock.packages['node_modules/cookie']?.version, rootCookieVersion);

    const gatewayLock = JSON.parse(await readFile(join(temp, 'deploy/gateway/package-lock.json'), 'utf8'));
    assert.equal(gatewayLock.version, nextVersion);
    assert.equal(gatewayLock.packages[''].version, nextVersion);
    assert.equal(gatewayLock.packages['node_modules/cookie']?.version, gatewayCookieVersion);

    const verificationZh = await readFile(join(temp, 'docs/verification.md'), 'utf8');
    assert.match(verificationZh, /^## Remote\.Command 0\.3\.0$/m);
    assert.match(verificationZh, new RegExp(`^## Remote\\.Command ${nextVersion.replaceAll('.', '\\.')}$`, 'm'));

    await writeFile(join(temp, 'README.md'), (await readFile(join(temp, 'README.md'), 'utf8')).replace(nextVersion, initial.version));
    const drifted = await checkVersions(temp);
    assert.ok(drifted.mismatches.some(m => m.startsWith('README.md:')));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('package-release rejects --prebuilt-image without --with-image', () => {
  const res = spawnSync(process.execPath, [join(root, 'scripts/package-release.mjs'), '--prebuilt-image', 'remote-command:test'], {
    cwd: root,
    encoding: 'utf8'
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /--with-image \[--prebuilt-image <tag>\]/);
});
