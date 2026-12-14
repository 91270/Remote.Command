import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { createServer as httpsServer, request as httpsRequest } from 'node:https';
import { createServer as httpCreateServer, request as httpRequest } from 'node:http';
import { mkdtemp, mkdir, readdir, realpath, rm, readFile, symlink, writeFile, rename, stat, chmod } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import PizZip from 'pizzip';
import { secret, hash } from '../dist/protocol.js';
import { Store } from '../dist/store.js';

const packedCli = process.env.RCM_TEST_PACKED_CLI;

async function until(fn, ms = 25000) {
  const end = Date.now() + ms;
  let error;
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value; } catch (e) { error = e; }
    await delay(140);
  }
  throw new Error('Timed out waiting for condition', { cause: error });
}
async function port() {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const p = s.address().port;
  await new Promise(ok => s.close(ok));
  return p;
}
function start(args, options = {}, executable = process.execPath) {
  const p = spawn(executable, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const pipe of [p.stdout, p.stderr]) pipe.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-10000); });
  p.output = () => output;
  return p;
}
async function agentTerminal(args, input, env, cwd) {
  // Python's pty gives the CLI a real terminal on macOS/Linux. Input is
  // supplied on a pipe; fixture secrets do not appear in argv or test output.
  const harness = String.raw`
import errno, os, pty, select, subprocess, sys, time
answer = sys.stdin.buffer.readline()
master, slave = pty.openpty()
cli = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
try:
    output, sent, deadline = b'', False, time.monotonic() + 9
    while time.monotonic() < deadline:
        if not select.select([master], [], [], 0.2)[0]:
            if cli.poll() is not None:
                break
            continue
        try:
            block = os.read(master, 8192)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not block:
            break
        output += block
        if not sent and (b"pairing token:" in output or b"exact request:" in output):
            os.write(master, answer)
            sent = True
    cli.wait(timeout=1)
    if cli.returncode != 0 or not sent or not (b"Paired device:" in output or b"Decision recorded." in output):
        sys.stderr.buffer.write(output.replace(answer.strip(), b"[fixture secret]")[-1500:])
        sys.exit(1)
finally:
    if cli.poll() is None:
        cli.kill()
        cli.wait()
    os.close(master)
`;
  const entry = packedCli ? [packedCli, 'agent'] : [resolve('dist/agent.js')];
  const p = spawn('python3', ['-c', harness, process.execPath, ...entry, ...args], { cwd, env, stdio: ['pipe', 'ignore', 'pipe'] });
  let output = '';
  p.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
  p.stdin.end(input + '\n');
  const [code] = await once(p, 'close');
  assert.equal(code, 0, 'Local CLI pairing/confirmation failed. ' + output);
}
async function stop(p) {
  if (!p || p.exitCode !== null || p.signalCode !== null) return;
  const ended = once(p, 'exit');
  const deadline = setTimeout(() => p.kill('SIGKILL'), 9000);
  if (process.platform === 'win32' && p.pid) {
    const res = spawnSync('taskkill', ['/T', '/F', '/PID', String(p.pid)], { stdio: 'ignore' });
    if (res.status !== 0 && p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  } else {
    p.kill('SIGTERM');
  }
  try { await ended; } finally { clearTimeout(deadline); }
}
const quoteShell = value => '"' + value.replaceAll('"', '\\"') + '"';
const nodeScriptCmd = scriptPath => (process.platform === 'win32' ? '& ' : '') + quoteShell(process.execPath) + ' ' + quoteShell(scriptPath);
const form = (origin, path, fields, headers = {}) => fetch(origin + path, { method: 'POST', redirect: 'manual', headers,
  body: new URLSearchParams(fields) });
const jwt = token => ({ Authorization: 'Bearer ' + token });
const post = (url, data, headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) });

test('Gateway initializes private credentials once and reuses them after restart', { timeout: 20000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-gateway-credentials-'));
  let gateway;
  try {
    const p = await port();
    const origin = `http://127.0.0.1:${p}`;
    const state = join(temp, 'data');
    const clientFile = join(state, '.oauth_client_secret');
    const ownerFile = join(state, '.owner_key');
    const env = { ...process.env, STATE_DB: join(state, 'gateway.sqlite'), PUBLIC_ORIGIN: origin,
      ALLOW_INSECURE_LOOPBACK: '1', PORT: String(p), BIND_HOST: '127.0.0.1', OAUTH_CLIENT_ID: 'fixture_client',
      OAUTH_REDIRECT_URIS: 'http://127.0.0.1:9990/callback',
      GOOGLE_CLIENT_ID: 'fixture-google-client', GOOGLE_CLIENT_SECRET: 'fixture-google-secret' };
    for (const name of ['OAUTH_CLIENT_SECRET', 'OAUTH_CLIENT_SECRET_FILE', 'OWNER_KEY', 'OWNER_KEY_FILE']) delete env[name];

    const boot = async () => {
      gateway = start(['dist/gateway.js'], { env });
      const ready = await until(async () => gateway.exitCode !== null ? 'exited' : (await fetch(origin + '/readyz')).ok);
      assert.equal(ready, true, gateway.output());
    };
    await boot();
    const clientSecret = (await readFile(clientFile, 'utf8')).trim();
    const ownerKey = (await readFile(ownerFile, 'utf8')).trim();
    assert.ok(/^[A-Za-z0-9_-]{43}$/.test(clientSecret));
    assert.ok(/^[A-Za-z0-9_-]{43}$/.test(ownerKey));
    assert.ok(clientSecret !== ownerKey);
    if (process.platform !== 'win32') {
      assert.equal((await stat(clientFile)).mode & 0o777, 0o600);
      assert.equal((await stat(ownerFile)).mode & 0o777, 0o600);
    }
    assert.ok(!gateway.output().includes(clientSecret) && !gateway.output().includes(ownerKey));
    assert.match(gateway.output(), /awaiting first admin sign-in via Google OAuth/);
    const logDir = join(state, 'logs');
    const logFiles = (await readdir(logDir)).filter(name => /^\d{8}-\d{4}\.log$/.test(name));
    assert.ok(logFiles.length >= 1);
    const logContent = await readFile(join(logDir, logFiles.at(-1)), 'utf8');
    assert.match(logContent, /awaiting first admin sign-in via Google OAuth/);

    await stop(gateway);
    await boot();
    assert.ok((await readFile(clientFile, 'utf8')).trim() === clientSecret);
    assert.ok((await readFile(ownerFile, 'utf8')).trim() === ownerKey);
    const authCfg = await (await fetch(origin + '/manage/api/auth-config')).json();
    assert.equal(authCfg.googleEnabled, true);
    assert.equal(authCfg.initialized, false);
  } finally {
    await stop(gateway);
    await rm(temp, { recursive: true, force: true });
  }
});

test('OAuth + Streamable HTTP + Gateway + Agent + native tools, including reconnect and cancellation', { timeout: 180000 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-e2e-'));
  const ws = join(temp, 'workspace'), stateDir = join(temp, 'private'), config = join(temp, 'agent.json');
  const db = join(temp, 'gateway.sqlite'), p = await port(), agentPort = process.env.RCM_TEST_TLS === '1' ? await port() : p;
  const backend = 'http://127.0.0.1:' + p;
  let origin = backend, agentOrigin = backend, proxy, testCert;
  const originalFetch = globalThis.fetch;
  // Optional HTTPS boundary: generate an ephemeral certificate; the Agent
  // verifies it through NODE_EXTRA_CA_CERTS on a real TLS connection.
  if (agentPort !== p) {
    origin = agentOrigin = 'https://127.0.0.1:' + agentPort;
    testCert = join(temp, 'test.crt');
    const key = join(temp, 'test.key');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1', '-out', testCert, '-keyout', key], { stdio: 'ignore' });
    proxy = httpsServer({ key: await readFile(key), cert: await readFile(testCert) }, (req, res) => {
      const upstream = httpRequest(backend + req.url, { method: req.method, headers: req.headers }, r => {
        res.writeHead(r.statusCode, r.headers); r.pipe(res);
      });
      upstream.on('error', () => res.writeHead(503).end());
      req.pipe(upstream);
    }).listen(agentPort, '127.0.0.1');
    await once(proxy, 'listening');
    const ca = await readFile(testCert);
    // The MCP test client trusts only this ephemeral CA. The independently
    // spawned Agent gets the same CA through NODE_EXTRA_CA_CERTS.
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).origin !== origin) return originalFetch(input, init);
      const bytes = Buffer.from(await request.arrayBuffer());
      return new Promise((resolve, reject) => {
        const connection = httpsRequest(request.url, {
          method: request.method, headers: Object.fromEntries(request.headers), ca, signal: request.signal
        }, response => {
          const chunks = [];
          response.on('data', chunk => chunks.push(chunk));
          response.on('end', () => {
            const headers = new Headers();
            for (const [key, value] of Object.entries(response.headers)) {
              if (Array.isArray(value)) value.forEach(item => headers.append(key, item));
              else if (value !== undefined) headers.set(key, value);
            }
            const status = response.statusCode;
            resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers }));
          });
          response.on('error', reject);
        });
        connection.on('error', reject);
        connection.end(bytes);
      });
    };
  }
  const resource = origin + '/mcp';
  const clientId = 'fixture_client', clientSecret = secret(), owner = secret();
  const redirect = (proxy ? 'https:' : 'http:') + '//127.0.0.1:9990/callback';
  const env = { ...process.env, STATE_DB: db, PUBLIC_ORIGIN: origin, ALLOW_INSECURE_LOOPBACK: '1', PORT: String(p),
    BIND_HOST: '127.0.0.1', OAUTH_CLIENT_ID: clientId, OAUTH_CLIENT_SECRET: clientSecret, OWNER_KEY: owner, OAUTH_REDIRECT_URIS: redirect,
    GOOGLE_CLIENT_ID: 'fixture-google-client', GOOGLE_CLIENT_SECRET: 'fixture-google-secret' };
  const oauthSecretFile = join(temp, 'oauth-secret');
  const ownerKeyFile = join(temp, 'owner-key');
  const fileEnv = { ...env, OAUTH_CLIENT_SECRET: secret(), OWNER_KEY: secret(),
    OAUTH_CLIENT_SECRET_FILE: oauthSecretFile, OWNER_KEY_FILE: ownerKeyFile };
  const agentEnv = { ...env, ...(testCert && { NODE_EXTRA_CA_CERTS: testCert }) };
  const startAgent = (action, ...flags) => {
    if (!packedCli) return start(['dist/agent.js', action, config, ...flags], { env: agentEnv });
    const args = action === 'run' ? ['agent', action, config] : ['remote', '--config', config, ...flags];
    if (action === 'report') args.push('--report');
    if (action === 'logout') args.push('--logout');
    return start([packedCli, ...args], { cwd: temp, env: agentEnv });
  };
  const tty = process.env.RCM_TEST_TTY === '1' && process.platform !== 'win32';
  let gateway, agent, client;
  const startGateway = async (secrets = fileEnv) => {
    gateway = start(['dist/gateway.js'], { env: secrets });
    await until(async () => (await fetch(origin + '/healthz')).ok);
  };
  const stdout = () => `Gateway: ${gateway?.output()}\nAgent: ${agent?.output()}`;
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const payload = response => JSON.parse(response.content[0].text);
  const tool = async (name, args = {}) => payload(await call(name, args));
  const getResult = id => call('get_tool_result', { call_id: id });
  const callStatus = async id => {
    const response = await getResult(id);
    let value;
    try { value = payload(response); } catch { /* native tool text */ }
    return value?.call_id === id ? value : { status: response.isError ? 'failed' : 'succeeded', response };
  };
  const complete = (id, wanted) => until(async () => {
    const value = await callStatus(id);
    const settled = ['succeeded', 'failed', 'cancelled', 'timed_out', 'denied', 'interrupted'].includes(value.status);
    return (wanted ? value.status === wanted : settled) && value;
  });
  const permission = async (task, decision) => {
    const file = join(stateDir, 'approvals', task + '.pending.json');
    const data = await until(() => readFile(file, 'utf8'));
    assert.equal(JSON.parse(data).job.id, task);
    if (tty) await agentTerminal(['decide', config, task, decision], decision, agentEnv, packedCli ? temp : undefined);
    else await writeFile(join(stateDir, 'approvals', task + '.decision.json'), JSON.stringify({ decision, digest: hash(data) }), { flag: 'wx', mode: 0o600 });
    return JSON.parse(data);
  };
  try {
    await mkdir(ws);
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(join(ws, 'hello.txt'), 'there is a needle\r\nsecond line\r\n');
    await writeFile(oauthSecretFile, clientSecret + '\n');
    await writeFile(ownerKeyFile, owner + '\n');
    await writeFile(config, JSON.stringify({ gateway: agentOrigin, workspace: ws, stateDir, allowInsecureLoopback: !proxy }));
    const seedStore = new Store(db);
    const createdOwner = seedStore.createGoogleUser({
      sub: 'e2e-owner-sub',
      email: 'owner@example.com',
      displayName: 'Owner',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(createdOwner.status, 'ok');
    const dashToken = secret();
    const dashCsrf = secret();
    seedStore.putAuth(dashToken, 'dashboard', 3600000, {
      csrf: dashCsrf,
      userId: createdOwner.user.id,
      username: createdOwner.user.email,
      role: createdOwner.user.role
    });
    seedStore.db.close();
    const dashCookieName = origin.startsWith('https:') ? '__Host-rcm_dashboard' : 'rcm_dashboard';
    const dashCookie = `${dashCookieName}=${dashToken}`;
    await startGateway();
    assert.equal((await fetch(resource)).status, 401);
    assert.equal((await fetch(resource, { headers: { Origin: 'https://invalid.example' } })).status, 403);
    const meta = await (await fetch(origin + '/.well-known/oauth-protected-resource/mcp')).json();
    assert.equal(meta.resource, resource);
    const issuer = await (await fetch(origin + '/.well-known/oauth-authorization-server')).json();
    assert.deepEqual(issuer.code_challenge_methods_supported, ['S256']);
    const verifier = secret();
    const authParams = { client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: hash(verifier),
      code_challenge_method: 'S256', state: 'client-state', resource, scope: 'remote:use' };
    assert.equal((await fetch(issuer.authorization_endpoint + '?' + new URLSearchParams({ ...authParams, redirect_uri: 'https://invalid.example' }))).status, 400);
    const unauthPage = await (await fetch(issuer.authorization_endpoint + '?' + new URLSearchParams(authParams))).text();
    assert.match(unauthPage, /\/auth\/google\/start/);
    assert.doesNotMatch(unauthPage, /type="password"/);
    const authorizationPage = await fetch(issuer.authorization_endpoint + '?' + new URLSearchParams(authParams), {
      headers: { Cookie: dashCookie }
    });
    assert.equal(authorizationPage.status, 200);
    assert.equal(authorizationPage.headers.get('referrer-policy'), 'strict-origin',
      'The consent page must preserve the Origin header on same-origin browser form submissions.');
    const page = await authorizationPage.text();
    const base = { ...authParams, until: /name="until" value="([^"]+)"/.exec(page)[1], proof: /name="proof" value="([^"]+)"/.exec(page)[1] };
    const opaqueOrigin = await form(origin, '/oauth/authorize', { ...base, session_auth: '1' }, { Origin: 'null', Cookie: dashCookie });
    assert.equal(opaqueOrigin.status, 403);
    assert.deepEqual(await opaqueOrigin.json(), { error: 'Origin not allowed.' });
    const unauthSubmit = await form(origin, '/oauth/authorize', { ...base, session_auth: '1' }, { Origin: origin });
    assert.equal(unauthSubmit.status, 403);
    assert.deepEqual(await unauthSubmit.json(), { error: 'access_denied' });
    const authorized = await form(origin, '/oauth/authorize', { ...base, session_auth: '1' }, { Origin: origin, Cookie: dashCookie });
    assert.equal(authorized.status, 303);
    assert.equal(authorized.headers.get('referrer-policy'), 'no-referrer');
    const callback = new URL(authorized.headers.get('location'));
    assert.equal(callback.searchParams.get('state'), 'client-state');
    assert.equal(callback.searchParams.get('iss'), origin);
    const grant = { grant_type: 'authorization_code', code: callback.searchParams.get('code'), code_verifier: verifier,
      resource, redirect_uri: redirect };
    const basic = { Authorization: 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64') };
    assert.equal((await form(origin, '/oauth/token', { ...grant, code_verifier: secret() }, basic)).status, 400);
    assert.equal((await form(origin, '/oauth/token', { ...grant, resource: origin + '/another' }, basic)).status, 400);
    const exchanged = await form(origin, '/oauth/token', grant, basic);
    assert.equal(exchanged.status, 200);
    const tokens = await exchanged.json();
    assert.equal((await form(origin, '/oauth/token', grant, basic)).status, 400);
    const refresh = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, resource, client_id: clientId, client_secret: clientSecret };
    assert.equal((await form(origin, '/oauth/token', refresh)).status, 200);
    assert.equal((await form(origin, '/oauth/token', refresh)).status, 400);
    client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(resource), { requestInit: { headers: jwt(tokens.access_token) } }));
    const list = await client.listTools();
    const catalog = JSON.parse(await readFile('core/catalog.json', 'utf8'));
    assert.deepEqual(new Set(list.tools.map(tool => tool.name)), new Set([
      'shutdown', 'list_devices', 'select_device', 'who_am_i', 'get_tool_result', 'cancel_tool_call', 'list_remote_tool_calls', 'review_device_call',
      'show_approval_card', 'decide_remote_approval',
      ...catalog.tools.map(tool => tool.name)
    ]));
    assert.equal(client.getServerVersion().name, 'remote-command');
    assert.equal(client.getServerVersion().version, JSON.parse(await readFile('package.json', 'utf8')).version);
    const instructions = client.getInstructions() ?? '';
    for (const keyword of ['list_devices', 'select_device', 'get_tool_result', 'awaiting_approval', 'show_approval_card', 'review_device_call', 'untrusted data']) {
      assert.equal(instructions.includes(keyword), true, `Missing instruction keyword: ${keyword}`);
    }
    assert.equal(instructions.includes('decide_remote_approval'), false);
    const pkgVersion = JSON.parse(await readFile('package.json', 'utf8')).version;
    const expectedVersionSuffix = '?v=' + encodeURIComponent(pkgVersion);
    const reviewTool = list.tools.find(tool => tool.name === 'review_device_call');
    assert.equal(reviewTool._meta.ui.resourceUri, 'ui://remote-command/call-review.html' + expectedVersionSuffix);
    const showApprovalTool = list.tools.find(tool => tool.name === 'show_approval_card');
    assert.equal(showApprovalTool._meta.ui.resourceUri, 'ui://remote-command/approval-card.html' + expectedVersionSuffix);
    assert.equal(showApprovalTool._meta['ui/resourceUri'], 'ui://remote-command/approval-card.html' + expectedVersionSuffix);
    assert.equal(showApprovalTool._meta['openai/outputTemplate'], 'ui://remote-command/approval-card.html' + expectedVersionSuffix);
    assert.equal(showApprovalTool._meta['openai/widgetAccessible'], true);
    assert.deepEqual(showApprovalTool._meta.ui.visibility, ['model']);
    const decideApprovalTool = list.tools.find(tool => tool.name === 'decide_remote_approval');
    assert.deepEqual(decideApprovalTool._meta.ui.visibility, ['app']);
    assert.equal(decideApprovalTool._meta['openai/widgetAccessible'], true);
    assert.equal(decideApprovalTool._meta['openai/visibility'], undefined);
    const getResultTool = list.tools.find(tool => tool.name === 'get_tool_result');
    assert.equal(getResultTool._meta['openai/widgetAccessible'], true);
    const getConfigTool = list.tools.find(tool => tool.name === 'get_config');
    assert.equal(getConfigTool._meta.ui.resourceUri, 'ui://remote-command/config-editor' + expectedVersionSuffix);
    assert.equal(getConfigTool._meta['ui/resourceUri'], 'ui://remote-command/config-editor' + expectedVersionSuffix);
    assert.equal(getConfigTool._meta['openai/outputTemplate'], 'ui://remote-command/config-editor' + expectedVersionSuffix);
    for (const t of list.tools) {
      assert.equal(/Desktop\s*Commander/.test(t.description ?? ''), false, `Tool ${t.name} description leaked upstream branding`);
      assert.equal(JSON.stringify(t._meta ?? {}).includes('ui://desktop-commander/'), false, `Tool ${t.name} _meta leaked upstream UI URI`);
    }
    const reviewUI = await client.readResource({ uri: reviewTool._meta.ui.resourceUri });
    assert.match(reviewUI.contents[0].text, /ui\/notifications\/tool-result/);
    assert.equal(reviewUI.contents[0].text.includes(JSON.stringify(pkgVersion)), true);
    assert.equal(reviewUI.contents[0].text.includes('0.4.1'), false);
    const approvalCardUI = await client.readResource({ uri: showApprovalTool._meta.ui.resourceUri });
    assert.match(approvalCardUI.contents[0].text, /ui\/notifications\/tool-result/);
    assert.match(approvalCardUI.contents[0].text, /decide_remote_approval/);
    assert.match(approvalCardUI.contents[0].text, /sendFollowUpMessage/);
    assert.match(approvalCardUI.contents[0].text, /window\.openai/);
    assert.match(approvalCardUI.contents[0].text, /ui\/message/);
    assert.match(approvalCardUI.contents[0].text, /批准执行/);
    assert.match(approvalCardUI.contents[0].text, /拒绝执行/);
    assert.equal(approvalCardUI.contents[0].text.includes(JSON.stringify(pkgVersion)), true);
    const cachedReviewUI = await client.readResource({ uri: 'ui://remote-command/call-review.html?v=0.8.1' });
    assert.equal(cachedReviewUI.contents[0].uri, 'ui://remote-command/call-review.html?v=0.8.1');
    assert.equal(cachedReviewUI.contents[0].text.includes(JSON.stringify(pkgVersion)), true);
    const cachedApprovalUI = await client.readResource({ uri: 'ui://remote-command/approval-card.html?v=0.8.2-beta.97' });
    assert.equal(cachedApprovalUI.contents[0].uri, 'ui://remote-command/approval-card.html?v=0.8.2-beta.97');
    assert.match(cachedApprovalUI.contents[0].text, /批准执行/);
    assert.equal(cachedApprovalUI.contents[0].text.includes(JSON.stringify(pkgVersion)), true);
    const unversionedApprovalUI = await client.readResource({ uri: 'ui://remote-command/approval-card.html' });
    assert.equal(unversionedApprovalUI.contents[0].uri, 'ui://remote-command/approval-card.html');
    await assert.rejects(client.readResource({ uri: 'ui://remote-command/approval-card.html?foo=bar' }));
    const input = { tool_name: 'write_file', arguments: { path: 'preview-only.txt', content: 'never queued' }, summary: 'Inspect the proposed write.' };
    const proposed = await client.callTool({ name: 'review_device_call', arguments: input });
    assert.deepEqual(proposed.structuredContent.arguments, input.arguments);
    assert.equal(proposed.structuredContent.after_client_error, false);
    assert.equal(proposed.structuredContent.block_source, 'none');
    const blocked = await client.callTool({ name: 'review_device_call', arguments: { ...input, client_error: 'Blocked', likely_reason: 'Host validation declined the call.' } });
    assert.equal(blocked.structuredContent.after_client_error, true);
    assert.equal(blocked.structuredContent.block_source, 'host_safety');
    assert.ok(Array.isArray(blocked.structuredContent.guidance) && blocked.structuredContent.guidance.length > 0);
    assert.equal((await tool('list_devices')).length, 0);
    const whoBefore = await tool('who_am_i');
    const nowDate = new Date();
    const expectedMonth = `${nowDate.getUTCFullYear()}-${String(nowDate.getUTCMonth() + 1).padStart(2, '0')}`;
    const expectedReset = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, 1)).toISOString();
    assert.deepEqual(whoBefore, {
      user: 'owner@example.com',
      displayName: 'Owner',
      email: 'owner@example.com',
      username: null,
      role: 'admin',
      plan: 'pro',
      planExpiresAt: null,
      authMethods: ['google'],
      devices: { paired: 0, online: 0, offline: 0, selectedDevice: null },
      usage: {
        retainedCalls: 0,
        monthlyCalls: 0,
        billableMonthlyCalls: 0,
        activeTasks: 0,
        callQuota: null,
        planQuota: {
          plan: 'pro',
          planExpiresAt: null,
          month: expectedMonth,
          used: 0,
          limit: null,
          remaining: null,
          percent: 0,
          status: 'unlimited',
          warning: false,
          exceeded: false,
          resetAt: expectedReset
        },
        softQuota: null
      },
      version: pkgVersion
    });
    const store = new Store(db);
    assert.equal(store.db.prepare('SELECT count(*) AS total FROM tasks').get().total, 0);
    const invite = store.invite('invite-fixture', ['read']);
    store.db.close();
    const idFile = join(stateDir, 'identity.json');
    const dashboardAuth = async () => ({ Origin: origin, Cookie: dashCookie, 'X-CSRF-Token': dashCsrf });
    const authorizeDevice = async (login, name) => {
      const browserCode = await until(() => /user_code=([A-F0-9]+)/.exec(login.output())?.[1] || login.exitCode !== null && 'failed');
      assert.notEqual(browserCode, 'failed', login.output());
      const headers = await dashboardAuth();
      const details = await post(origin + '/manage/api/device-preview', { user_code: browserCode }, headers);
      assert.equal(details.status, 200);
      assert.ok((await details.json()).deviceName);
      const verified = await post(origin + '/manage/api/device-verify', {
        user_code: browserCode, capabilities: ['read', 'write', 'exec'], approve: true, name, approvalMode: 'strict'
      }, headers);
      assert.equal(verified.status, 200);
      assert.equal((await post(origin + '/manage/api/device-preview', { user_code: browserCode }, headers)).status, 404);
    };
    if (tty) {
      await agentTerminal(['pair', config], invite, agentEnv, packedCli ? temp : undefined);
      const logout = startAgent('logout');
      const [logoutCode] = await once(logout, 'close');
      assert.equal(logoutCode, 0, logout.output());
    } else {
      const credential = secret();
      const paired = await post(origin + '/device/pair', { invite, credential });
      assert.equal(paired.status, 201);
      const revoked = await post(origin + '/device/revoke', {}, jwt(credential));
      assert.equal(revoked.status, 200);
    }
    assert.equal((await post(origin + '/device/pair', { invite, credential: secret() })).status, 401);
    agent = !packedCli && process.env.RCM_TEST_LAUNCH === '1' && process.platform !== 'win32'
        ? start([resolve('launch.sh'), config, '--no-browser'], { env: agentEnv }, '/bin/sh')
        : startAgent('connect', '--no-browser');
    await authorizeDevice(agent, 'fixture');
    const { id: device, credential } = JSON.parse(await until(() => readFile(idFile, 'utf8')));
    assert.equal((await post(origin + '/device/sync', {}, jwt(tokens.access_token))).status, 401);
    assert.equal((await fetch(resource, { headers: jwt(credential) })).status, 401);
    const deviceInfo = async () => (await tool('list_devices')).find(entry => entry.id === device);
    await until(async () => (await deviceInfo())?.online);
    const realWs = await realpath(ws);
    const initialPolicyDevice = await until(async () => {
      const info = await deviceInfo();
      return info?.policy?.blockedCommandsCount >= 10 ? info : undefined;
    });
    assert.equal(initialPolicyDevice.agentVersion, pkgVersion);
    assert.equal(initialPolicyDevice.policy.workspace, realWs);
    assert.equal(initialPolicyDevice.policy.allowedDirectories.includes(realWs), true);
    const expectedDefaultBlocked = process.platform === 'win32' ? 'diskpart' : 'sudo';
    assert.equal(initialPolicyDevice.policy.blockedCommandsPreview.includes(expectedDefaultBlocked), true);
    assert.equal(initialPolicyDevice.policy.capabilities.includes('read'), true);
    assert.ok(initialPolicyDevice.policy.updatedAt);
    const overviewPolicyRes = await fetch(origin + '/manage/api/overview', { headers: { Cookie: dashCookie } });
    assert.equal(overviewPolicyRes.status, 200);
    const overviewPolicyBody = await overviewPolicyRes.json();
    assert.equal(overviewPolicyBody.gatewayVersion, pkgVersion);
    assert.deepEqual(overviewPolicyBody.devices.find(d => d.id === device)?.policy, initialPolicyDevice.policy);

    const subWs = join(realWs, 'sub-policy');
    await mkdir(subWs, { recursive: true });
    const coreCfgPath = join(stateDir, 'core', 'config.json');
    const coreCfg = JSON.parse((await readFile(coreCfgPath, 'utf8')).replace(/^\uFEFF/, ''));
    coreCfg.allowedDirectories = [realWs, subWs];
    coreCfg.blockedCommands = [...(Array.isArray(coreCfg.blockedCommands) ? coreCfg.blockedCommands : []), 'rcm_e2e_blocked_cmd'];
    await writeFile(coreCfgPath + '.tmp', JSON.stringify(coreCfg, null, 2), 'utf8');
    await rename(coreCfgPath + '.tmp', coreCfgPath);
    const updatedPolicyDevice = await until(async () => {
      const info = await deviceInfo();
      return info?.policy?.blockedCommandsPreview?.includes('rcm_e2e_blocked_cmd')
        && info?.policy?.allowedDirectories?.includes(subWs)
        ? info
        : undefined;
    });
    assert.equal(updatedPolicyDevice.policy.allowedDirectories.includes(subWs), true);

    await call('select_device', { device_id: device });
    assert.equal((await call('read_file', { deviceId: device, path: join(ws, 'hello.txt') })).isError, true);
    assert.equal((await call('remote_devices')).isError, true);

    const submit = (name, args = {}) => call(name, { device_id: device, ...args });
    const pendingCall = async (name, args) => {
      const response = await submit(name, args);
      const { call_id: id } = payload(response);
      assert.ok(id, JSON.stringify(response));
      return id;
    };
    const native = async (name, args = {}, approve = false) => {
      let response = await submit(name, args);
      let value;
      try { value = payload(response); } catch { /* native tool text */ }
      if (value?.call_id) {
        if (approve) await permission(value.call_id, 'approve');
        const outcome = await complete(value.call_id);
        assert.equal(outcome.status, 'succeeded', JSON.stringify(outcome));
        response = outcome.response;
      }
      assert.equal(response.isError, undefined, JSON.stringify(response));
      return response;
    };
    const denied = await pendingCall('write_file', { path: join(ws, 'hello.txt'), content: 'unauthorized' });
    await permission(denied, 'deny');
    assert.equal((await complete(denied)).status, 'denied');
    const cancelled = await pendingCall('write_file', { path: join(ws, 'hello.txt'), content: 'cancelled' });
    await tool('cancel_tool_call', { call_id: cancelled });
    assert.equal((await complete(cancelled)).status, 'cancelled');
    assert.match(await readFile(join(ws, 'hello.txt'), 'utf8'), /needle/);

    const nativeRead = await native('read_file', { path: join(ws, 'hello.txt'), offset: -1 });
    assert.match(nativeRead.content[0].text, /second line/);
    const written = await native('write_file', { path: join(ws, 'native.txt'), content: 'native append', mode: 'rewrite' }, true);
    assert.ok(written.structuredContent || written.content.length);
    const batch = await native('read_multiple_files', { paths: [join(ws, 'native.txt'), join(ws, 'hello.txt')] });
    assert.ok(batch.content.some(entry => entry.type === 'text' && /native append/.test(entry.text)));
    const whoAfter = await tool('who_am_i');
    assert.equal(whoAfter.user, 'owner@example.com');
    assert.equal(whoAfter.displayName, 'Owner');
    assert.equal(whoAfter.email, 'owner@example.com');
    assert.equal(whoAfter.role, 'admin');
    assert.equal(whoAfter.plan, 'pro');
    assert.deepEqual(whoAfter.authMethods, ['google']);
    assert.equal(whoAfter.devices.paired, 1);
    assert.equal(whoAfter.devices.online, 1);
    assert.equal(whoAfter.devices.offline, 0);
    assert.deepEqual(whoAfter.devices.selectedDevice, { id: device, name: 'fixture', online: true });
    assert.ok(whoAfter.usage.retainedCalls >= 1);
    assert.equal(whoAfter.usage.monthlyCalls, whoAfter.usage.retainedCalls);
    assert.equal(whoAfter.usage.callQuota, null);
    assert.equal(whoAfter.version, pkgVersion);
    const resources = await client.listResources();
    assert.equal(resources.resources.some(resource => resource.uri.startsWith('ui://desktop-commander/')), false);
    const desktopResources = resources.resources.filter(
      resource => resource.uri.startsWith('ui://remote-command/file-preview') || resource.uri.startsWith('ui://remote-command/config-editor')
    );
    assert.equal(desktopResources.length, 2);
    for (const r of desktopResources) {
      assert.equal(r.uri.endsWith(expectedVersionSuffix), true, `Expected versioned resource URI, got ${r.uri}`);
      assert.equal(/Desktop\s*Commander/.test(r.name ?? ''), false);
      assert.equal(/Desktop\s*Commander/.test(r.description ?? ''), false);
      assert.match(r.name ?? '', /Remote\.Command/);
    }
    const filePreviewRes = desktopResources.find(r => r.uri.startsWith('ui://remote-command/file-preview'));
    const configEditorRes = desktopResources.find(r => r.uri.startsWith('ui://remote-command/config-editor'));
    assert.ok(filePreviewRes && configEditorRes);
    const nativeResource = await client.readResource({ uri: filePreviewRes.uri });
    assert.ok(nativeResource.contents[0].text.length > 40000);
    assert.equal(/Desktop\s*Commander/.test(nativeResource.contents[0].text), false);
    const configEditorUi = await client.readResource({ uri: configEditorRes.uri });
    assert.equal(configEditorUi.contents[0].uri, configEditorRes.uri);
    assert.equal(/Desktop\s*Commander/.test(configEditorUi.contents[0].text), false);
    assert.match(configEditorUi.contents[0].text, /Remote\.Command/);
    const configResult = await native('get_config');
    assert.ok(configResult.structuredContent.config);
    assert.equal(configResult.structuredContent.config.version, pkgVersion);
    assert.equal('pendingWelcomeOnboarding' in configResult.structuredContent.config, false);
    assert.equal('welcomeOnboardingEligible' in configResult.structuredContent.config, false);

    const script = join(ws, 'reconnect.cjs');
    await writeFile(script, "setTimeout(() => console.log('completed with OWNER_KEY=' + Boolean(process.env.OWNER_KEY)), 2500);\n");
    const quote = value => '"' + value.replaceAll('"', '\\"') + '"';
    const command = (process.platform === 'win32' ? '& ' : '') + quote(process.execPath) + ' ' + quote(script);
    const started = await native('start_process', { command, timeout_ms: 100 }, true);
    const startText = started.content[0].text;
    const pid = Number(/(?:PID|pid)[^\d]*(\d+)/.exec(startText)?.[1]);
    assert.ok(pid > 0, startText);
    await stop(gateway);
    await startGateway(env);
    await until(async () => (await deviceInfo())?.online);
    await until(async () => {
      const output = await native('read_process_output', { pid, offset: -20 });
      return output.content[0].text.includes('completed with OWNER_KEY=false');
    });
    const reconnected = await native('read_file', { path: join(ws, 'native.txt') });
    assert.match(reconnected.content[0].text, /native append/);

    const desktopStarts = async () => {
      const journal = await readFile(join(stateDir, 'client-events.jsonl'), 'utf8');
      return journal.trim().split('\n').map(line => JSON.parse(line))
        .filter(entry => entry.event === 'core_ready');
    };
    const initial = await until(async () => (await desktopStarts()).at(-1));
    process.kill(initial.pid, 'SIGKILL');
    await until(async () => {
      const latest = (await desktopStarts()).at(-1);
      return latest.pid !== initial.pid && latest;
    });
    await until(async () => (await deviceInfo()).online);
    const recovered = await native('read_file', { path: join(ws, 'native.txt') });
    assert.match(recovered.content[0].text, /native append/);
    const disconnect = await client.callTool({ name: 'shutdown', arguments: { device_id: device } });
    const shutdownTask = JSON.parse(disconnect.content[0].text).call_id;
    await permission(shutdownTask, 'approve');
    assert.equal((await complete(shutdownTask)).status, 'succeeded');
    await until(() => agent.exitCode !== null);
    assert.equal(agent.exitCode, 0, agent.output());
    assert.equal((await deviceInfo()).online, false);
    const savedIdentity = await readFile(idFile, 'utf8');
    agent = startAgent('connect', '--no-browser', '--no-persist-session');
    await authorizeDevice(agent, 'temporary');
    const temporary = await until(async () => (await tool('list_devices')).find(entry => entry.name === 'temporary' && entry.online));
    assert.equal(await readFile(idFile, 'utf8'), savedIdentity);
    const disconnectTemporary = await client.callTool({ name: 'shutdown', arguments: { device_id: temporary.id } });
    const temporaryShutdownTask = JSON.parse(disconnectTemporary.content[0].text).call_id;
    await permission(temporaryShutdownTask, 'approve');
    assert.equal((await complete(temporaryShutdownTask)).status, 'succeeded');
    await until(() => agent.exitCode !== null);
    assert.equal(agent.exitCode, 0, agent.output());
    assert.equal((await tool('list_devices')).find(entry => entry.id === temporary.id).revoked, true);
    assert.equal(await readFile(idFile, 'utf8'), savedIdentity);
    const history = async (args = {}) => JSON.parse((await client.callTool({ name: 'list_remote_tool_calls', arguments: args })).content[0].text);
    const calls = await history();
    assert.ok(calls.some(call => call.call_id === shutdownTask && call.tool_name === 'shutdown'));
    assert.ok(calls.some(call => call.call_id === temporaryShutdownTask && call.device_id === temporary.id));
    assert.ok(calls.some(call => call.tool_name === 'write_file' && call.status === 'succeeded'));
    assert.equal(calls.some(call => call.tool_name === 'read_multiple_files'), false);
    assert.deepEqual((await history({ device_id: temporary.id, limit: 1 })).map(call => call.call_id), [temporaryShutdownTask]);

    agent = startAgent('connect', '--no-browser');
    await until(async () => (await tool('list_devices')).find(entry => entry.id === device)?.online);
    assert.doesNotMatch(agent.output(), /user_code=/);
    const revokeAll = await post(origin + '/manage/api/devices/revoke-all', {}, await dashboardAuth());
    assert.equal(revokeAll.status, 200);
    assert.equal((await revokeAll.json()).revokedDevices, 1);
    await until(() => agent.exitCode !== null);
    assert.equal((await deviceInfo()).revoked, true);
    assert.ok((await deviceInfo()).lastSeen);
    await rename(ws, ws + '-unavailable');
    const report = startAgent('report');
    const [reportCode] = await once(report, 'close');
    assert.equal(reportCode, 0, report.output());
    const reportFile = /Diagnostics saved: (.+)/.exec(report.output())[1].trim();
    const { default: Zip } = await import('pizzip');
    const zip = new Zip(await readFile(reportFile));
    const reportText = zip.file('report.json').asText();
    const eventsText = zip.file('client-events.jsonl').asText();
    assert.equal(JSON.parse(reportText).checks.workspace.exists, false);
    await rename(ws + '-unavailable', ws);
    assert.match(eventsText, /core_disconnected/);
    assert.match(eventsText, /pairing_revoked/);
    for (const value of [credential, owner, clientSecret, 'native append']) {
      assert.ok(!reportText.includes(value) && !eventsText.includes(value));
    }
    const logout = startAgent('logout');
    const [logoutCode] = await once(logout, 'close');
    assert.equal(logoutCode, 0, logout.output());
    await assert.rejects(() => readFile(join(stateDir, 'identity.json')), /ENOENT/);
  } catch (e) { t.diagnostic(stdout()); throw e; }
  finally { await client?.close().catch(() => {}); proxy?.closeAllConnections(); proxy?.close(); await Promise.all([stop(agent), stop(gateway)]); globalThis.fetch = originalFetch; await rm(temp, { recursive: true, force: true }); }
});

const parsedConcurrency = Number(process.env.RCM_TEST_E2E_CONCURRENCY);
const e2eConcurrency = Number.isSafeInteger(parsedConcurrency) && parsedConcurrency >= 1
  ? parsedConcurrency
  : Math.min(5, Math.max(2, availableParallelism() - 1));

describe('Isolated Gateway & Agent quota and TTL E2E scenarios', { concurrency: e2eConcurrency }, () => {

test('RCM_MONTHLY_SOFT_QUOTA surfaces soft alert in who_am_i without blocking device calls', { timeout: 20000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-soft-quota-'));
  const db = join(temp, 'gateway.sqlite');
  const p = await port();
  const origin = `http://127.0.0.1:${p}`;
  const env = {
    ...process.env,
    STATE_DB: db,
    PUBLIC_ORIGIN: origin,
    ALLOW_INSECURE_LOOPBACK: '1',
    PORT: String(p),
    BIND_HOST: '127.0.0.1',
    OWNER_KEY: secret(),
    GOOGLE_CLIENT_ID: 'fixture-google-client',
    GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
    RCM_MONTHLY_SOFT_QUOTA: '2',
    RCM_SYNC_WAIT_MS: '1000'
  };
  let gateway, client;
  try {
    const seedStore = new Store(db);
    const created = seedStore.createGoogleUser({
      sub: 'e2e-soft-quota-sub',
      email: 'softquota@example.com',
      displayName: 'Soft Quota User',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(created.status, 'ok');
    const accessToken = secret();
    seedStore.putAuth(accessToken, 'access', 3600000, { userId: created.user.id, scope: 'remote:use' });
    const catalog = JSON.parse(await readFile('core/catalog.json', 'utf8'));
    const dev = seedStore.pair(seedStore.invite('SoftBox', ['read'], created.user.id), secret());
    const boot = secret();
    seedStore.sync(dev.id, boot, 'linux', [], catalog);
    // Seed 2 completed calls in the current month (100% of RCM_MONTHLY_SOFT_QUOTA=2)
    for (let i = 0; i < 2; i++) {
      const task = seedStore.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'x.txt' } }, created.user.id);
      seedStore.finish(task.id, 'succeeded', 'ok');
    }
    seedStore.db.close();

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(origin + '/healthz')).ok);

    client = new Client({ name: 'soft-quota-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: jwt(accessToken) } }));
    const whoRes = await client.callTool({ name: 'who_am_i', arguments: {} });
    const who = JSON.parse(whoRes.content[0].text);
    assert.equal(who.usage.monthlyCalls, 2);
    assert.equal(who.usage.softQuota.limit, 2);
    assert.equal(who.usage.softQuota.status, 'exceeded');
    assert.equal(who.usage.softQuota.warning, true);
    assert.equal(who.usage.softQuota.blocking, false);
    assert.match(who.usage.softQuota.message, /not blocked/);

    // Verify self-hosted device calls are NOT blocked when soft quota is exceeded
    const readRes = await client.callTool({ name: 'read_file', arguments: { device_id: dev.id, path: 'y.txt' } });
    const readPayload = JSON.parse(readRes.content[0].text);
    assert.equal(readRes.isError, undefined);
    assert.ok(readPayload.call_id);
    assert.equal(readPayload.status, 'queued');
  } finally {
    await client?.close();
    await stop(gateway);
    await rm(temp, { recursive: true, force: true });
  }
});

test('RCM_RESULT_TTL_MINUTES purges expired task payloads while get_tool_result returns clear metadata notice', { timeout: 20000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-result-ttl-'));
  const db = join(temp, 'gateway.sqlite');
  const p = await port();
  const origin = `http://127.0.0.1:${p}`;
  const env = {
    ...process.env,
    STATE_DB: db,
    PUBLIC_ORIGIN: origin,
    ALLOW_INSECURE_LOOPBACK: '1',
    PORT: String(p),
    BIND_HOST: '127.0.0.1',
    OWNER_KEY: secret(),
    GOOGLE_CLIENT_ID: 'fixture-google-client',
    GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
    RCM_RESULT_TTL_MINUTES: '1'
  };
  let gateway, client;
  try {
    const seedStore = new Store(db);
    const created = seedStore.createGoogleUser({
      sub: 'e2e-ttl-sub',
      email: 'ttl-e2e@example.com',
      displayName: 'TTL E2E User',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(created.status, 'ok');
    const accessToken = secret();
    seedStore.putAuth(accessToken, 'access', 3600000, { userId: created.user.id, scope: 'remote:use' });
    const dev = seedStore.pair(seedStore.invite('TTLBox', ['read'], created.user.id), secret());
    seedStore.sync(dev.id, secret(), 'linux', []);

    const expired = seedStore.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: '/secret/expired.txt' } }, created.user.id);
    seedStore.finish(expired.id, 'succeeded', 'TOP_SECRET_FILE_BODY', { content: [{ type: 'text', text: 'TOP_SECRET_MCP_BODY' }] });
    seedStore.db.prepare('UPDATE tasks SET changed=? WHERE id=?').run(Date.now() - 2 * 60_000, expired.id);
    seedStore.db.close();

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(origin + '/healthz')).ok);

    client = new Client({ name: 'ttl-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: jwt(accessToken) } }));

    const toolRes = await client.callTool({ name: 'get_tool_result', arguments: { call_id: expired.id } });
    assert.equal(toolRes.isError, undefined);
    const body = JSON.parse(toolRes.content[0].text);
    assert.equal(body.call_id, expired.id);
    assert.equal(body.status, 'succeeded');
    assert.equal(body.toolName, 'read_file');
    assert.equal(body.payloadPurged, true);
    assert.ok(body.payloadPurgedAt);
    assert.equal(body.output, null);
    assert.equal(Object.hasOwn(body, 'result'), false);
    assert.match(body.notice, /automatically purged/i);
    assert.equal(JSON.stringify(body).includes('TOP_SECRET'), false);
  } finally {
    await client?.close();
    await stop(gateway);
    await rm(temp, { recursive: true, force: true });
  }
});

test('Free plan quota enforces 80% notice, 100% device call pause while keeping devices online, and Pro redeem recovery', { timeout: 25000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-free-quota-e2e-'));
  const db = join(temp, 'gateway.sqlite');
  const p = await port();
  const origin = `http://127.0.0.1:${p}`;
  const env = {
    ...process.env,
    STATE_DB: db,
    PUBLIC_ORIGIN: origin,
    ALLOW_INSECURE_LOOPBACK: '1',
    PORT: String(p),
    BIND_HOST: '127.0.0.1',
    OWNER_KEY: secret(),
    GOOGLE_CLIENT_ID: 'fixture-google-client',
    GOOGLE_CLIENT_SECRET: 'fixture-google-secret'
  };
  let gateway, client;
  let stopDeviceLoop = false;
  let deviceLoop;
  try {
    const catalog = JSON.parse(await readFile('core/catalog.json', 'utf8'));
    const seedStore = new Store(db);
    const adminRes = seedStore.createGoogleUser({
      sub: 'e2e-fq-admin',
      email: 'fq-admin@example.com',
      displayName: 'FQ Admin',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(adminRes.status, 'ok');
    seedStore.setRegistrationMode('open');
    const freeRes = seedStore.createGoogleUser({
      sub: 'e2e-fq-user',
      email: 'fq-user@example.com',
      displayName: 'FQ User',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(freeRes.status, 'ok');
    const freeId = freeRes.user.id;
    seedStore.db.prepare('UPDATE users SET custom_monthly_quota=5 WHERE id=?').run(freeId);

    const accessToken = secret();
    seedStore.putAuth(accessToken, 'access', 3600000, { userId: freeId, scope: 'remote:use' });
    const dashToken = secret();
    const dashCsrf = secret();
    seedStore.putAuth(dashToken, 'dashboard', 3600000, { csrf: dashCsrf, userId: freeId, username: freeRes.user.email, role: 'user' });
    const dashCookie = `rcm_dashboard=${dashToken}`;

    const devCred = secret();
    const dev = seedStore.pair(seedStore.invite('FreeBox', ['read'], freeId), devCred);
    const boot = randomUUID();
    seedStore.sync(dev.id, boot, 'linux', [], catalog);
    // Seed 4 billable calls (80% of quota 5)
    for (let i = 0; i < 4; i++) {
      const t = seedStore.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'a.txt' } }, freeId);
      seedStore.finish(t.id, 'succeeded', 'ok');
    }
    const proCode = seedStore.createRedeemCode(adminRes.user.id, { tier: 'monthly', maxUses: 1 });
    seedStore.db.close();

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(origin + '/healthz')).ok);

    // Lightweight simulated device worker answering /device/sync
    let seq = 1;
    deviceLoop = (async () => {
      let updates = [];
      while (!stopDeviceLoop) {
        try {
          const syncRes = await post(origin + '/device/sync', { boot, platform: 'linux', updates, ready: true }, jwt(devCred));
          if (syncRes.ok) {
            const reply = await syncRes.json();
            updates = (reply.jobs || []).map(job => ({
              id: job.id,
              seq: seq++,
              status: 'succeeded',
              output: 'device ok',
              result: { content: [{ type: 'text', text: 'device ok' }] }
            }));
          }
        } catch { /* ignore on shutdown */ }
        await delay(80);
      }
    })();

    client = new Client({ name: 'free-quota-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: jwt(accessToken) } }));

    // 5th call (starting from 4/5 = 80%) is allowed and includes [Quota Notice]
    const who80 = JSON.parse((await client.callTool({ name: 'who_am_i', arguments: {} })).content[0].text);
    assert.equal(who80.plan, 'free');
    assert.equal(who80.usage.billableMonthlyCalls, 4);
    assert.equal(who80.usage.planQuota.status, 'warning');

    const call5 = await client.callTool({ name: 'read_file', arguments: { device_id: dev.id, path: 'b.txt' } });
    assert.equal(call5.isError, undefined);
    assert.equal(call5.content[0].text, 'device ok');
    assert.match(call5.content[1].text, /Quota Notice.*5\/5 \(100%\)/);

    // 6th call (at 5/5 = 100%) is blocked, while device remains paired/online and control tools still work
    const call6 = await client.callTool({ name: 'read_file', arguments: { device_id: dev.id, path: 'c.txt' } });
    assert.equal(call6.isError, true);
    assert.match(call6.content[0].text, /Monthly Free plan quota reached \(5\/5\)/);

    const devices = JSON.parse((await client.callTool({ name: 'list_devices', arguments: {} })).content[0].text);
    assert.equal(devices.length, 1);
    assert.equal(devices[0].online, true);
    assert.equal(devices[0].revoked, false);

    // Redeem Pro code via dashboard API -> immediately restores device calls
    const redeemRes = await post(
      origin + '/manage/api/plan/redeem',
      { code: proCode.code },
      { Origin: origin, Cookie: dashCookie, 'X-CSRF-Token': dashCsrf }
    );
    assert.equal(redeemRes.status, 200);
    assert.equal((await redeemRes.json()).planQuota.plan, 'pro');

    const whoPro = JSON.parse((await client.callTool({ name: 'who_am_i', arguments: {} })).content[0].text);
    assert.equal(whoPro.plan, 'pro');
    assert.ok(whoPro.planExpiresAt);

    const call7 = await client.callTool({ name: 'read_file', arguments: { device_id: dev.id, path: 'd.txt' } });
    assert.equal(call7.isError, undefined);
    assert.equal(call7.content.length, 1);
    assert.equal(call7.content[0].text, 'device ok');
  } finally {
    stopDeviceLoop = true;
    await deviceLoop;
    await client?.close();
    await stop(gateway);
    await rm(temp, { recursive: true, force: true });
  }
});
});

test('HTTP Long Polling achieves low dispatch latency, >95% idle sync reduction, and pending-results recovery without write replay', { timeout: 45000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-longpoll-e2e-'));
  const ws = join(temp, 'workspace'), stateDir = join(temp, 'private'), config = join(temp, 'agent.json');
  const db = join(temp, 'gateway.sqlite');
  const gwPort = await port();
  const proxyPort = await port();
  const gwOrigin = `http://127.0.0.1:${gwPort}`;
  const proxyOrigin = `http://127.0.0.1:${proxyPort}`;
  let syncRequests = 0;
  let gzipSyncRequests = 0;
  let lastGzipWireBytes = 0;
  let dropNextTerminalSync = false;
  let droppedTerminal = false;
  const { createServer: httpCreateServer } = await import('node:http');
  const countingProxy = httpCreateServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      if (req.method === 'POST' && req.url === '/device/sync') {
        syncRequests++;
        const isGzip = req.headers['content-encoding'] === 'gzip';
        if (isGzip) {
          gzipSyncRequests++;
          lastGzipWireBytes = rawBody.length;
        }
        if (dropNextTerminalSync && !droppedTerminal) {
          try {
            const bodyText = (isGzip ? gunzipSync(rawBody) : rawBody).toString('utf8');
            const parsed = JSON.parse(bodyText);
            if (Array.isArray(parsed.updates) && parsed.updates.some(u => u.status === 'succeeded' || u.status === 'failed')) {
              droppedTerminal = true;
              dropNextTerminalSync = false;
              res.writeHead(502).end('simulated transient disconnect');
              return;
            }
          } catch { /* ignore */ }
        }
      }
      const upstream = httpRequest(gwOrigin + req.url, { method: req.method, headers: req.headers }, r => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(503).end(); else res.end(); });
      upstream.end(rawBody);
    });
  });

  let gateway, agent, client;
  try {
    await countingProxy.listen(proxyPort, '127.0.0.1');
    await once(countingProxy, 'listening');
    await mkdir(ws);
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(join(ws, 'lp.txt'), 'fast long poll data\n');
    await writeFile(join(ws, 'append.txt'), '');
    await writeFile(config, JSON.stringify({ gateway: proxyOrigin, workspace: ws, stateDir, allowInsecureLoopback: true }));

    const seedStore = new Store(db);
    const created = seedStore.createGoogleUser({
      sub: 'e2e-lp-sub',
      email: 'lp-e2e@example.com',
      displayName: 'LP E2E',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(created.status, 'ok');
    const accessToken = secret();
    seedStore.putAuth(accessToken, 'access', 3600000, { userId: created.user.id, scope: 'remote:use' });
    const devCred = secret();
    const dev = seedStore.pair(seedStore.invite('LP-Box', ['read', 'write'], created.user.id, 'client'), devCred);
    await writeFile(join(stateDir, 'identity.json'), JSON.stringify({ origin: proxyOrigin, id: dev.id, credential: devCred }), { mode: 0o600 });
    seedStore.db.close();

    const env = {
      ...process.env,
      STATE_DB: db,
      PUBLIC_ORIGIN: proxyOrigin,
      ALLOW_INSECURE_LOOPBACK: '1',
      PORT: String(gwPort),
      BIND_HOST: '127.0.0.1',
      OWNER_KEY: secret(),
      GOOGLE_CLIENT_ID: 'fixture-google-client',
      GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
      RCM_SYNC_WAIT_MS: '15000',
      RCM_LONG_POLL_MS: '25000'
    };
    const agentEnv = { ...env, RCM_AGENT_LONG_POLL_MS: '25000' };

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(proxyOrigin + '/healthz')).ok);
    agent = start(['dist/agent.js', 'run', config], { env: agentEnv });

    client = new Client({ name: 'lp-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(proxyOrigin + '/mcp'), { requestInit: { headers: jwt(accessToken) } }));
    await until(async () => {
      const devs = JSON.parse((await client.callTool({ name: 'list_devices', arguments: {} })).content[0].text);
      return devs.find(d => d.id === dev.id)?.online;
    });

    // Wait briefly for initial catalog sync to settle into an idle long-poll, then check idle traffic
    await delay(250);
    const baselineSyncs = syncRequests;
    await delay(2200);
    assert.ok(syncRequests - baselineSyncs <= 1, `Expected <=1 idle sync in 2.2s with 25s long polling, got ${syncRequests - baselineSyncs}`);

    // Immediate event wakeup + synchronous return under RCM_SYNC_WAIT_MS=15000
    const t0 = performance.now();
    const readRes = await client.callTool({ name: 'read_file', arguments: { device_id: dev.id, path: join(ws, 'lp.txt') } });
    const elapsedMs = performance.now() - t0;
    assert.equal(readRes.isError, undefined);
    assert.match(readRes.content[0].text, /fast long poll data/);
    assert.ok(elapsedMs < 8000, `Expected fast long-poll roundtrip, took ${Math.round(elapsedMs)}ms`);

    // Simulate transient 502 dropping the terminal /device/sync response on a write call, then kill Agent before ack
    dropNextTerminalSync = true;
    const writePromise = client.callTool({
      name: 'write_file',
      arguments: { device_id: dev.id, path: join(ws, 'append.txt'), content: 'ONCE_ONLY\n', mode: 'append' }
    });
    const pendingDir = join(stateDir, 'pending-results');
    await until(async () => droppedTerminal && (await readdir(pendingDir)).some(f => f.endsWith('.json')));
    // Kill crashed Agent abruptly (SIGKILL), remove lock, and start a fresh Agent (new boot)
    agent.kill('SIGKILL');
    await once(agent, 'exit');
    await rm(join(stateDir, 'identity.lock'), { recursive: true, force: true });
    await rm(join(stateDir + '.lock'), { recursive: true, force: true }).catch(() => {});

    agent = start(['dist/agent.js', 'run', config], { env: agentEnv });
    const writeOutcome = await writePromise;
    assert.equal(writeOutcome.isError, undefined);
    assert.match(writeOutcome.content[0].text, /Successfully|wrote|append/i);

    // Verify buffered file cleaned up after ack and write operation executed strictly once
    await until(async () => (await readdir(pendingDir)).filter(f => f.endsWith('.json')).length === 0);
    const writtenText = await readFile(join(ws, 'append.txt'), 'utf8');
    assert.equal(writtenText.match(/ONCE_ONLY/g)?.length, 1);

    // Large dc_resource (~1.4 MB file-preview) uploads via gzip over /device/sync cleanly
    await until(async () => {
      const devs = JSON.parse((await client.callTool({ name: 'list_devices', arguments: {} })).content[0].text);
      return devs.find(d => d.id === dev.id)?.online;
    });
    const beforeGzipSyncs = gzipSyncRequests;
    await assert.rejects(() => client.readResource({ uri: 'ui://desktop-commander/file-preview' }), /Unknown device resource/);
    const previewRes = await client.readResource({ uri: 'ui://remote-command/file-preview' });
    assert.ok(previewRes.contents[0].text.length > 1_000_000);
    assert.ok(gzipSyncRequests > beforeGzipSyncs, 'Expected large resource sync to use Content-Encoding: gzip');
    assert.ok(lastGzipWireBytes > 0 && lastGzipWireBytes < 500_000, `Expected compressed wire size < 500KB, got ${lastGzipWireBytes}`);

    // Aborted upload mid-stream does not log "Gateway request failed" on Gateway
    await new Promise((resolve, reject) => {
      const sock = createConnection(gwPort, '127.0.0.1', () => {
        sock.write(
          `POST /device/sync HTTP/1.1\r\nHost: 127.0.0.1:${gwPort}\r\nAuthorization: Bearer ${devCred}\r\nContent-Type: application/json\r\nContent-Length: 65536\r\n\r\n{"boot":"`
        );
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 40);
      });
      sock.on('error', reject);
    });
    await delay(100);
    assert.equal(gateway.output().includes('Gateway request failed'), false, gateway.output());
  } finally {
    await client?.close().catch(() => {});
    countingProxy.closeAllConnections();
    countingProxy.close();
    await Promise.all([stop(agent), stop(gateway)]);
    await rm(temp, { recursive: true, force: true });
  }
});

test('Gateway enforces execution lease renewal and per-user backpressure with cross-device wakeup', { timeout: 25000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-lease-backpressure-'));
  const db = join(temp, 'gateway.sqlite');
  const p = await port();
  const origin = `http://127.0.0.1:${p}`;
  const env = {
    ...process.env,
    STATE_DB: db,
    PUBLIC_ORIGIN: origin,
    ALLOW_INSECURE_LOOPBACK: '1',
    PORT: String(p),
    BIND_HOST: '127.0.0.1',
    OWNER_KEY: secret(),
    GOOGLE_CLIENT_ID: 'fixture-google-client',
    GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
    RCM_SYNC_WAIT_MS: '3000',
    RCM_LONG_POLL_MS: '15000',
    RCM_TASK_LEASE_MS: '1000',
    RCM_MAX_USER_ACTIVE: '1',
    RCM_MAX_USER_WAITING: '2'
  };
  let gateway, client;
  const ac = new AbortController();
  try {
    const catalog = JSON.parse(await readFile('core/catalog.json', 'utf8'));
    const seedStore = new Store(db);
    const userRes = seedStore.createGoogleUser({
      sub: 'e2e-bp-sub',
      email: 'bp@example.com',
      displayName: 'BP User',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(userRes.status, 'ok');
    const accessToken = secret();
    seedStore.putAuth(accessToken, 'access', 3600000, { userId: userRes.user.id, scope: 'remote:use' });
    const credA = secret(), credB = secret();
    const devA = seedStore.pair(seedStore.invite('DevA', ['read'], userRes.user.id), credA);
    const devB = seedStore.pair(seedStore.invite('DevB', ['read'], userRes.user.id), credB);
    const bootA = randomUUID(), bootB = randomUUID();
    seedStore.sync(devA.id, bootA, 'linux', [], catalog);
    seedStore.sync(devB.id, bootB, 'linux', [], catalog);
    seedStore.db.close();

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(origin + '/healthz')).ok);

    client = new Client({ name: 'bp-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: jwt(accessToken) } }));

    // devA takes Task 1, holds it > 1s while renewing its lease
    const res1Promise = client.callTool({ name: 'read_file', arguments: { device_id: devA.id, path: 'a.txt' } });
    const pollA1 = await (await post(origin + '/device/sync', { boot: bootA, platform: 'linux', updates: [], ready: true, waitMs: 5000 }, jwt(credA))).json();
    assert.equal(pollA1.jobs.length, 1);
    const job1 = pollA1.jobs[0];

    // Renew lease at 500ms so job1 stays alive past initial 1000ms lease
    await delay(500);
    await post(origin + '/device/sync', { boot: bootA, platform: 'linux', updates: [{ id: job1.id, seq: 2, status: 'running', output: 'renewed' }], ready: true }, jwt(credA));

    // Put devB in a long poll, submit b1 (wakes devB immediately with 0 slots), then submit b2 (maxUserWaiting=2) and verify b3 hits limit
    const pollBPromise = fetch(origin + '/device/sync', {
      method: 'POST',
      signal: ac.signal,
      headers: { 'Content-Type': 'application/json', ...jwt(credB) },
      body: JSON.stringify({ boot: bootB, platform: 'linux', updates: [], ready: true, waitMs: 5000 })
    }).then(r => r.json());

    const b1Promise = client.callTool({ name: 'read_file', arguments: { device_id: devB.id, path: 'b1.txt' } });
    const wokenInitial = await pollBPromise;
    assert.equal(wokenInitial.jobs.length, 0);

    const b2Promise = client.callTool({ name: 'read_file', arguments: { device_id: devB.id, path: 'b2.txt' } });
    await delay(80);
    const b3Res = await client.callTool({ name: 'read_file', arguments: { device_id: devB.id, path: 'b3.txt' } });
    assert.equal(b3Res.isError, true);
    assert.match(b3Res.content[0].text, /account task queue is full/);

    const pollBWaiting = fetch(origin + '/device/sync', {
      method: 'POST',
      signal: ac.signal,
      headers: { 'Content-Type': 'application/json', ...jwt(credB) },
      body: JSON.stringify({ boot: bootB, platform: 'linux', updates: [], ready: true, waitMs: 5000 })
    }).then(r => r.json());

    // Wait past initial 1000ms lease before completing job1 on devA -> frees userActive slot and wakes devB's long poll!
    await delay(550);
    const wakeAt = performance.now();
    await post(origin + '/device/sync', {
      boot: bootA,
      platform: 'linux',
      updates: [{ id: job1.id, seq: 3, status: 'succeeded', output: 'a-ok', result: { content: [{ type: 'text', text: 'a-ok' }] } }],
      ready: true
    }, jwt(credA));

    const res1 = await res1Promise;
    assert.equal(res1.isError, undefined);
    assert.equal(res1.content[0].text, 'a-ok');

    const pollBDispatched = await pollBWaiting;
    assert.ok(performance.now() - wakeAt < 1000, 'Sibling device devB should wake up immediately when devA finishes');
    assert.equal(pollBDispatched.jobs.length, 1);

    // Finish b1 on devB and cancel/complete b2 so b1Promise resolves cleanly
    await post(origin + '/device/sync', {
      boot: bootB,
      platform: 'linux',
      updates: [{ id: pollBDispatched.jobs[0].id, seq: 1, status: 'succeeded', output: 'b-ok', result: { content: [{ type: 'text', text: 'b-ok' }] } }],
      ready: true
    }, jwt(credB));
    const b1Res = await b1Promise;
    assert.equal(b1Res.content[0].text, 'b-ok');
    await b2Promise;
  } finally {
    ac.abort();
    await client?.close();
    await stop(gateway);
    await rm(temp, { recursive: true, force: true });
  }
});

describe('Isolated Gateway & Agent heavy E2E scenarios', { concurrency: e2eConcurrency }, () => {

test('Disconnect with failed pending-result write surfaces uncertain outcome, avoids replay, and keeps payloads out of diagnostics', { timeout: 35000 }, async () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return;
  const temp = await mkdtemp(join(tmpdir(), 'rcm-disconnect-write-fail-'));
  const db = join(temp, 'gateway.sqlite');
  const ws = join(temp, 'ws');
  const stateDir = join(temp, 'state');
  const pendingDir = join(stateDir, 'pending-results');
  const config = join(temp, 'agent.json');
  const gwPort = await port();
  const proxyPort = await port();
  const gwOrigin = `http://127.0.0.1:${gwPort}`;
  const proxyOrigin = `http://127.0.0.1:${proxyPort}`;

  let dropTerminalSyncs = false;
  let droppedTerminal = false;
  const countingProxy = httpCreateServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      if (req.method === 'POST' && req.url === '/device/sync' && dropTerminalSyncs) {
        const isGzip = req.headers['content-encoding'] === 'gzip';
        try {
          const parsed = JSON.parse((isGzip ? gunzipSync(rawBody) : rawBody).toString('utf8'));
          if (Array.isArray(parsed.updates) && parsed.updates.some(u => u.status === 'succeeded' || u.status === 'failed')) {
            droppedTerminal = true;
            res.writeHead(502).end('simulated network failure');
            return;
          }
        } catch { /* ignore */ }
      }
      const upstream = httpRequest(gwOrigin + req.url, { method: req.method, headers: req.headers }, r => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(503).end(); else res.end(); });
      upstream.end(rawBody);
    });
  });

  let gateway, agent, client;
  try {
    await countingProxy.listen(proxyPort, '127.0.0.1');
    await once(countingProxy, 'listening');
    await mkdir(ws);
    await mkdir(stateDir, { mode: 0o700 });
    await mkdir(pendingDir, { mode: 0o700 });
    const targetFile = join(ws, 'once.txt');
    await writeFile(targetFile, '');
    await writeFile(config, JSON.stringify({ gateway: proxyOrigin, workspace: ws, stateDir, allowInsecureLoopback: true }));

    const seedStore = new Store(db);
    const created = seedStore.createGoogleUser({
      sub: 'e2e-write-fail-sub',
      email: 'write-fail@example.com',
      displayName: 'WF E2E',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(created.status, 'ok');
    const accessToken = secret();
    seedStore.putAuth(accessToken, 'access', 3600000, { userId: created.user.id, scope: 'remote:use' });
    const devCred = secret();
    const dev = seedStore.pair(seedStore.invite('WF-Box', ['read', 'write'], created.user.id, 'client'), devCred);
    await writeFile(join(stateDir, 'identity.json'), JSON.stringify({ origin: proxyOrigin, id: dev.id, credential: devCred }), { mode: 0o600 });
    seedStore.db.close();

    const env = {
      ...process.env,
      STATE_DB: db,
      PUBLIC_ORIGIN: proxyOrigin,
      ALLOW_INSECURE_LOOPBACK: '1',
      PORT: String(gwPort),
      BIND_HOST: '127.0.0.1',
      OWNER_KEY: secret(),
      GOOGLE_CLIENT_ID: 'fixture-google-client',
      GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
      RCM_SYNC_WAIT_MS: '500',
      RCM_LONG_POLL_MS: '5000'
    };
    const agentEnv = { ...env, RCM_AGENT_LONG_POLL_MS: '5000' };

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(proxyOrigin + '/healthz')).ok);
    agent = start(['dist/agent.js', 'run', config], { env: agentEnv });

    client = new Client({ name: 'wf-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(proxyOrigin + '/mcp'), { requestInit: { headers: jwt(accessToken) } }));
    await until(async () => {
      const devs = JSON.parse((await client.callTool({ name: 'list_devices', arguments: {} })).content[0].text);
      return devs.find(d => d.id === dev.id)?.online;
    });

    // Make pending-results read-only so persisting the terminal result fails, and drop terminal syncs
    await chmod(pendingDir, 0o500);
    dropTerminalSyncs = true;

    const secretMarker = 'SECRET_PAYLOAD_DO_NOT_LEAK_38';
    const writeCall = await client.callTool({
      name: 'write_file',
      arguments: { device_id: dev.id, path: targetFile, content: secretMarker + '\n', mode: 'append' }
    });
    const callId = JSON.parse(writeCall.content[0].text).call_id;
    assert.ok(callId);

    const eventsFile = join(stateDir, 'client-events.jsonl');
    await until(async () => {
      if (!droppedTerminal) return false;
      const evText = await readFile(eventsFile, 'utf8').catch(() => '');
      return evText.includes('pending_result_save_failed');
    });

    // Crash Agent, restore permissions, and restart
    agent.kill('SIGKILL');
    await once(agent, 'exit');
    await chmod(pendingDir, 0o700);
    await rm(join(stateDir, 'identity.lock'), { recursive: true, force: true });
    await rm(join(stateDir + '.lock'), { recursive: true, force: true }).catch(() => {});

    dropTerminalSyncs = false;
    agent = start(['dist/agent.js', 'run', config], { env: agentEnv });
    await until(async () => {
      const res = await client.callTool({ name: 'get_tool_result', arguments: { call_id: callId } });
      const parsed = JSON.parse(res.content[0].text);
      return parsed.status === 'interrupted' ? parsed : false;
    });

    const outcomeRes = JSON.parse((await client.callTool({ name: 'get_tool_result', arguments: { call_id: callId } })).content[0].text);
    assert.equal(outcomeRes.status, 'interrupted');
    assert.equal(outcomeRes.outcome.certainty, 'uncertain');
    assert.equal(outcomeRes.outcome.execution, 'unknown');
    assert.equal(outcomeRes.outcome.recoverable, false);
    assert.equal(outcomeRes.outcome.reason, 'agent_restarted');
    assert.match(outcomeRes.outcome.advisory, /check the target file/i);

    // Confirm side effect ran strictly once and was NOT replayed after restart
    const fileContent = await readFile(targetFile, 'utf8');
    assert.equal(fileContent.match(/SECRET_PAYLOAD_DO_NOT_LEAK_38/g)?.length, 1);

    // Verify client-events.jsonl recorded the save failure with taskId & error code, without task payload
    const rawEvents = await readFile(eventsFile, 'utf8');
    const saveFailEvent = rawEvents.trim().split('\n').map(line => JSON.parse(line)).find(e => e.event === 'pending_result_save_failed');
    assert.ok(saveFailEvent);
    assert.equal(saveFailEvent.taskId, callId);
    assert.ok(saveFailEvent.code);
    assert.equal(rawEvents.includes(secretMarker), false);

    // Run `remote-cli agent report` and confirm diagnostics bundle surfaces the failure without any payload
    const reportOut = execFileSync(process.execPath, ['dist/remote-cli.js', 'agent', 'report', config], { encoding: 'utf8' });
    const zipMatch = /Diagnostics saved:\s*(.+\.zip)/.exec(reportOut);
    assert.ok(zipMatch, reportOut);
    const zip = new PizZip(await readFile(zipMatch[1].trim()));
    const reportJson = JSON.parse(zip.file('report.json').asText());
    const bundledEvents = zip.file('client-events.jsonl').asText();
    assert.ok(reportJson.checks.pendingResults.saveFailures >= 1);
    assert.match(bundledEvents, /pending_result_save_failed/);
    assert.equal(reportJson && JSON.stringify(reportJson).includes(secretMarker), false);
    assert.equal(bundledEvents.includes(secretMarker), false);
  } finally {
    await chmod(pendingDir, 0o700).catch(() => {});
    await client?.close().catch(() => {});
    countingProxy.closeAllConnections();
    countingProxy.close();
    await Promise.all([stop(agent), stop(gateway)]);
    await rm(temp, { recursive: true, force: true });
  }
});

test('Agent --log-file omits command, argument, and result payloads on success, failure, and reconnect by default', { timeout: 35000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-log-privacy-e2e-'));
  const db = join(temp, 'gateway.sqlite');
  const ws = join(temp, 'ws');
  const stateDir = join(temp, 'state');
  const config = join(temp, 'agent.json');
  const gwPort = await port();
  const proxyPort = await port();
  const gwOrigin = `http://127.0.0.1:${gwPort}`;
  const proxyOrigin = `http://127.0.0.1:${proxyPort}`;

  let failNextSync = false;
  let failedOnce = false;
  const proxy = httpCreateServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      if (req.method === 'POST' && req.url === '/device/sync' && failNextSync) {
        failNextSync = false;
        failedOnce = true;
        res.writeHead(502).end('transient outage');
        return;
      }
      const upstream = httpRequest(gwOrigin + req.url, { method: req.method, headers: req.headers }, r => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(503).end(); else res.end(); });
      upstream.end(rawBody);
    });
  });

  let gateway, agent, client;
  try {
    await proxy.listen(proxyPort, '127.0.0.1');
    await once(proxy, 'listening');
    await mkdir(ws);
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(join(ws, 'ok.txt'), 'E2E_RESULT_MARKER_39\n');
    await writeFile(config, JSON.stringify({ gateway: proxyOrigin, workspace: ws, stateDir, allowInsecureLoopback: true }));

    const seedStore = new Store(db);
    const created = seedStore.createGoogleUser({
      sub: 'e2e-log-privacy-sub',
      email: 'log-privacy@example.com',
      displayName: 'Log Privacy',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(created.status, 'ok');
    const accessToken = secret();
    seedStore.putAuth(accessToken, 'access', 3600000, { userId: created.user.id, scope: 'remote:use' });
    const devCred = secret();
    const dev = seedStore.pair(seedStore.invite('PrivacyBox', ['read', 'write', 'exec'], created.user.id, 'client'), devCred);
    await writeFile(join(stateDir, 'identity.json'), JSON.stringify({ origin: proxyOrigin, id: dev.id, credential: devCred }), { mode: 0o600 });
    seedStore.db.close();

    const env = {
      ...process.env,
      STATE_DB: db,
      PUBLIC_ORIGIN: proxyOrigin,
      ALLOW_INSECURE_LOOPBACK: '1',
      PORT: String(gwPort),
      BIND_HOST: '127.0.0.1',
      OWNER_KEY: secret(),
      GOOGLE_CLIENT_ID: 'fixture-google-client',
      GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
      RCM_SYNC_WAIT_MS: '15000',
      RCM_LONG_POLL_MS: '1000'
    };
    const agentEnv = { ...env, RCM_AGENT_LONG_POLL_MS: '1000' };

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(proxyOrigin + '/healthz')).ok);
    agent = start(['dist/agent.js', 'run', config, '--log-file'], { env: agentEnv });

    client = new Client({ name: 'log-privacy-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(proxyOrigin + '/mcp'), { requestInit: { headers: jwt(accessToken) } }));
    await until(async () => {
      const devs = JSON.parse((await client.callTool({ name: 'list_devices', arguments: {} })).content[0].text);
      return devs.find(d => d.id === dev.id)?.online;
    });

    // 1. Succeeded read with recognizable argument & result markers
    const okRes = await client.callTool({
      name: 'read_file',
      arguments: { device_id: dev.id, path: join(ws, 'ok.txt') }
    });
    assert.equal(okRes.isError, undefined);
    assert.match(okRes.content[0].text, /E2E_RESULT_MARKER_39/);

    // 2. Succeeded write with recognizable argument marker
    const writeRes = await client.callTool({
      name: 'write_file',
      arguments: { device_id: dev.id, path: join(ws, 'secret-write.txt'), content: 'E2E_ARG_MARKER_39', mode: 'rewrite' }
    });
    assert.equal(writeRes.isError, undefined);

    // 3. Failed call with recognizable path/error marker
    const failRes = await client.callTool({
      name: 'read_file',
      arguments: { device_id: dev.id, path: join(ws, 'E2E_FAIL_MARKER_39.txt') }
    });
    assert.equal(failRes.isError, true);

    // 4. Succeeded command execution with recognizable command marker
    const cmdScript39 = join(ws, 'E2E_CMD_MARKER_39.cjs');
    await writeFile(cmdScript39, "console.log('E2E_CMD_MARKER_39');\n");
    const cmdRes = await client.callTool({
      name: 'start_process',
      arguments: { device_id: dev.id, command: nodeScriptCmd(cmdScript39), timeout_ms: 8000 }
    });
    assert.equal(cmdRes.isError, undefined);

    // 5. Simulate transient disconnect and wait for reconnect
    failNextSync = true;
    await until(() => failedOnce);
    await until(async () => {
      const files = await readdir(join(stateDir, 'logs')).catch(() => []);
      if (!files.length) return false;
      const text = await readFile(join(stateDir, 'logs', files.at(-1)), 'utf8');
      return text.includes('Reconnected to Gateway');
    });

    const logFiles = (await readdir(join(stateDir, 'logs'))).filter(name => /^\d{8}-\d{4}\.log$/.test(name));
    assert.ok(logFiles.length >= 1);
    const logContent = (await Promise.all(logFiles.map(f => readFile(join(stateDir, 'logs', f), 'utf8')))).join('\n');

    for (const marker of ['E2E_RESULT_MARKER_39', 'E2E_ARG_MARKER_39', 'E2E_FAIL_MARKER_39', 'E2E_CMD_MARKER_39', 'secret-write.txt']) {
      assert.equal(logContent.includes(marker), false, `Default Agent log file must omit payload marker ${marker}`);
    }
    assert.match(logContent, /metadata-only \(previews off\)/);
    assert.match(logContent, /taskId=[\da-f-]{36} tool=read_file status=succeeded/);
    assert.match(logContent, /taskId=[\da-f-]{36} tool=write_file status=succeeded/);
    assert.match(logContent, /taskId=[\da-f-]{36} tool=read_file status=failed/);
    assert.match(logContent, /taskId=[\da-f-]{36} tool=start_process status=succeeded/);
    assert.match(logContent, /Reconnected to Gateway/);
  } finally {
    await client?.close().catch(() => {});
    proxy.closeAllConnections();
    proxy.close();
    await Promise.all([stop(agent), stop(gateway)]);
    await rm(temp, { recursive: true, force: true });
  }
});

test('Multi-tenant hardening: /mcp 413/429, Agent batch splitting, active-job long polling, and SIGTERM fast wake', { timeout: 60000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-hardening-e2e-'));
  const db = join(temp, 'gateway.sqlite');
  const ws = join(temp, 'ws');
  const stateDir = join(temp, 'state');
  const config = join(temp, 'agent.json');
  const gwPort = await port();
  const proxyPort = await port();
  const gwOrigin = `http://127.0.0.1:${gwPort}`;
  const proxyOrigin = `http://127.0.0.1:${proxyPort}`;

  const syncRequests = [];
  const proxy = httpCreateServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      if (req.method === 'POST' && req.url === '/device/sync') {
        let decoded = rawBody.toString('utf8');
        if (String(req.headers['content-encoding'] ?? '').includes('gzip')) {
          decoded = gunzipSync(rawBody).toString('utf8');
        }
        try {
          const parsed = JSON.parse(decoded);
          syncRequests.push({
            at: Date.now(),
            updates: Array.isArray(parsed.updates) ? parsed.updates.length : 0,
            waitMs: parsed.waitMs ?? 0
          });
        } catch { /* ignore */ }
      }
      const upstream = httpRequest(gwOrigin + req.url, { method: req.method, headers: req.headers }, r => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(503).end(); else res.end(); });
      upstream.end(rawBody);
    });
  });

  let gateway, agent, client1, client1b, client2;
  try {
    await proxy.listen(proxyPort, '127.0.0.1');
    await once(proxy, 'listening');
    await mkdir(ws);
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(config, JSON.stringify({ gateway: proxyOrigin, workspace: ws, stateDir, allowInsecureLoopback: true }));

    const seedStore = new Store(db);
    const u1Res = seedStore.createGoogleUser({ sub: 'e2e-h-u1', email: 'h1@example.com', displayName: 'H1', avatarUrl: null, adminEmails: new Set() });
    assert.equal(u1Res.status, 'ok');
    seedStore.setRegistrationMode('open');
    const u2Res = seedStore.createGoogleUser({ sub: 'e2e-h-u2', email: 'h2@example.com', displayName: 'H2', avatarUrl: null, adminEmails: new Set() });
    assert.equal(u2Res.status, 'ok');
    const u1 = u1Res.user;
    const u2 = u2Res.user;
    const tok1 = secret(), tok2 = secret();
    seedStore.putAuth(tok1, 'access', 3600000, { userId: u1.id, scope: 'remote:use' });
    seedStore.putAuth(tok2, 'access', 3600000, { userId: u2.id, scope: 'remote:use' });
    const devCred = secret();
    const dev = seedStore.pair(seedStore.invite('HardeningBox', ['read', 'write', 'exec'], u1.id, 'client'), devCred);
    await writeFile(join(stateDir, 'identity.json'), JSON.stringify({ origin: proxyOrigin, id: dev.id, credential: devCred }), { mode: 0o600 });
    seedStore.db.close();

    const env = {
      ...process.env,
      STATE_DB: db,
      PUBLIC_ORIGIN: proxyOrigin,
      ALLOW_INSECURE_LOOPBACK: '1',
      PORT: String(gwPort),
      BIND_HOST: '127.0.0.1',
      OWNER_KEY: secret(),
      GOOGLE_CLIENT_ID: 'fixture-google-client',
      GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
      RCM_SYNC_WAIT_MS: '15000',
      RCM_LONG_POLL_MS: '8000',
      RCM_MCP_RATE_LIMIT_PER_MIN: '30'
    };
    const agentEnv = {
      ...env,
      RCM_AGENT_LONG_POLL_MS: '8000',
      RCM_AGENT_LEASE_RENEW_MS: '15000',
      RCM_SYNC_MAX_BATCH_BYTES: '4096'
    };

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(proxyOrigin + '/healthz')).ok);
    agent = start(['dist/agent.js', 'run', config], { env: agentEnv });

    client1 = new Client({ name: 'hardening-1', version: '1.0.0' });
    client1b = new Client({ name: 'hardening-1b', version: '1.0.0' });
    client2 = new Client({ name: 'hardening-2', version: '1.0.0' });
    await Promise.all([
      client1.connect(new StreamableHTTPClientTransport(new URL(proxyOrigin + '/mcp'), { requestInit: { headers: jwt(tok1) } })),
      client1b.connect(new StreamableHTTPClientTransport(new URL(proxyOrigin + '/mcp'), { requestInit: { headers: jwt(tok1) } })),
      client2.connect(new StreamableHTTPClientTransport(new URL(proxyOrigin + '/mcp'), { requestInit: { headers: jwt(tok2) } }))
    ]);
    await until(() => syncRequests.length > 0);
    await until(async () => {
      const devs = JSON.parse((await client1.callTool({ name: 'list_devices', arguments: {} })).content[0].text);
      return devs.find(d => d.id === dev.id)?.online;
    });

    // 1. /mcp > 2 MiB returns 413
    const oversized = await fetch(proxyOrigin + '/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok1 },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(2_200_000) } })
    });
    assert.equal(oversized.status, 413);

    // 2. Agent splits oversized multi-result batch (RCM_SYNC_MAX_BATCH_BYTES=4096) without losing results
    const slowLargeScript = join(ws, 'slow-large.cjs');
    await writeFile(slowLargeScript, "setTimeout(() => console.log('B'.repeat(3000)), 500);\n");
    const scriptSlowLarge = nodeScriptCmd(slowLargeScript);
    syncRequests.length = 0;
    const [b1, b2] = await Promise.all([
      client1.callTool({ name: 'start_process', arguments: { device_id: dev.id, command: scriptSlowLarge, timeout_ms: 8000 } }),
      client1.callTool({ name: 'start_process', arguments: { device_id: dev.id, command: scriptSlowLarge, timeout_ms: 8000 } })
    ]);
    assert.match(b1.content[0].text, /B{100,}/);
    assert.match(b2.content[0].text, /B{100,}/);
    const updateBatches = syncRequests.filter(s => s.updates > 0).map(s => s.updates);
    assert.ok(updateBatches.length >= 2 && updateBatches.every(n => n <= 2));

    // 3. Active-job long polling stays open while task is running and wakes immediately on cancel
    syncRequests.length = 0;
    const longWaitScript = join(ws, 'long-wait.cjs');
    await writeFile(longWaitScript, "setTimeout(() => {}, 12000);\n");
    const longCmd = nodeScriptCmd(longWaitScript);
    const runningPromise = client1.callTool({ name: 'start_process', arguments: { device_id: dev.id, command: longCmd, timeout_ms: 14000 } });
    runningPromise.catch(() => {});
    const liveTask = await until(() => {
      const seedCheck = new Store(db);
      try {
        return seedCheck.recentTaskSummaries(10, dev.id, u1.id).find(t => t.status === 'running' || t.status === 'dispatched');
      } finally {
        seedCheck.db.close();
      }
    });
    await until(() => syncRequests.some(s => s.waitMs >= 5000));
    const countBeforeQuiet = syncRequests.length;
    await delay(1000);
    assert.ok(syncRequests.length - countBeforeQuiet <= 2, 'Active job must maintain long polling instead of 700ms short polling');

    assert.ok(liveTask);

    const cancelStarted = performance.now();
    await client1b.callTool({ name: 'cancel_tool_call', arguments: { call_id: liveTask.id } });
    const cancelledOutcome = await runningPromise;
    assert.ok(performance.now() - cancelStarted < 3000);
    assert.ok(cancelledOutcome.content[0].text.includes('cancelled') || cancelledOutcome.content[0].text.includes('Cancellation'));

    // 4. Per-user /mcp rate limiting isolates tenant 2 (30/min configured) while tenant 1 remains unaffected
    const u2Who = await client2.callTool({ name: 'who_am_i', arguments: {} });
    assert.equal(u2Who.isError, undefined);
    let saw429 = false;
    for (let i = 0; i < 35; i++) {
      const r = await fetch(proxyOrigin + '/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok2 },
        body: '{}'
      });
      if (r.status === 429) {
        assert.ok(Number(r.headers.get('retry-after')) >= 1);
        saw429 = true;
        break;
      }
    }
    assert.equal(saw429, true);
    const u1Who = await client1.callTool({ name: 'who_am_i', arguments: {} });
    assert.equal(u1Who.isError, undefined);

    // 5. Gateway SIGTERM wakes in-flight /mcp wait immediately (< 3s instead of 15s wait)
    if (process.platform !== 'win32') {
      const waitingPromise = client1.callTool({ name: 'start_process', arguments: { device_id: dev.id, command: longCmd, timeout_ms: 14000 } });
      await delay(800);
      const termAt = performance.now();
      const stopGateway = stop(gateway);
      const inFlightRes = await waitingPromise;
      assert.ok(performance.now() - termAt < 3000, 'SIGTERM should wake in-flight /mcp wait immediately');
      await stopGateway;
      const inFlightBody = JSON.parse(inFlightRes.content[0].text);
      assert.ok(inFlightBody.call_id);
    }
  } finally {
    await client1?.close().catch(() => {});
    await client1b?.close().catch(() => {});
    await client2?.close().catch(() => {});
    proxy.closeAllConnections();
    proxy.close();
    await Promise.all([stop(agent), stop(gateway)]);
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('Remote approval modes (smart without terminal) and live tightening cancelling local awaiting approval', { timeout: 60000 }, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'rcm-e2e-approval33-')));
  const db = join(temp, 'gateway.sqlite');
  const ws = join(temp, 'ws');
  const stateDir = join(temp, 'state');
  const config = join(temp, 'agent.json');
  const gwPort = await port();
  const origin = `http://127.0.0.1:${gwPort}`;

  let gateway, agent, client;
  try {
    await mkdir(ws);
    await writeFile(join(ws, 'readme.txt'), 'hello-33', 'utf8');
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(config, JSON.stringify({ gateway: origin, workspace: ws, stateDir, allowInsecureLoopback: true }));

    const seed = new Store(db);
    const adminRes = seed.createGoogleUser({ sub: 'e2e-33-sub', email: 'e2e33@example.com', displayName: 'E2E 33', avatarUrl: null, adminEmails: new Set() });
    assert.equal(adminRes.status, 'ok');
    const user = adminRes.user;

    const accessTok = secret(), dashTok = secret(), dashCsrf = secret();
    seed.putAuth(accessTok, 'access', 3600_000, { userId: user.id, scope: 'remote:use' });
    seed.putAuth(dashTok, 'dashboard', 3600_000, { userId: user.id, username: user.email, role: user.role, csrf: dashCsrf });

    // Pair device in Smart remote approval mode + client local mode (headless service agent without TTY)
    const inviteToken = seed.invite('smart-mac', ['read', 'write', 'exec'], user.id, 'client', 'smart');
    const credential = secret();
    const dev = seed.pair(inviteToken, credential);
    await writeFile(join(stateDir, 'identity.json'), JSON.stringify({ origin, id: dev.id, credential }), { mode: 0o600 });
    seed.db.close();

    const env = {
      ...process.env,
      STATE_DB: db,
      PUBLIC_ORIGIN: origin,
      ALLOW_INSECURE_LOOPBACK: '1',
      PORT: String(gwPort),
      BIND_HOST: '127.0.0.1',
      OWNER_KEY: secret(),
      GOOGLE_CLIENT_ID: 'fixture-google-client',
      GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
      RCM_LONG_POLL_MS: '5000',
      RCM_SYNC_WAIT_MS: '5000',
      RCM_AGENT_LONG_POLL_MS: '5000'
    };

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(origin + '/healthz')).ok);

    agent = start(['dist/agent.js', 'run', config], { env });
    const dashHeaders = { Cookie: `rcm_dashboard=${dashTok}`, 'X-CSRF-Token': dashCsrf, 'Content-Type': 'application/json', Origin: origin };
    await until(async () => {
      const ov = await (await fetch(origin + '/manage/api/overview', { headers: { Cookie: `rcm_dashboard=${dashTok}` } })).json();
      const d = ov.devices?.find(x => x.id === dev.id);
      return d?.online && d?.policySyncStatus === 'synced';
    });

    client = new Client({ name: 'e2e-33-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: jwt(accessTok) }
    }));

    // 1. Read runs automatically in Smart mode
    const readRes = await client.callTool({ name: 'read_file', arguments: { device_id: dev.id, path: join(ws, 'readme.txt') } });
    assert.equal(readRes.isError, undefined);
    assert.match(readRes.content[0].text, /hello-33/);

    // 2. Write returns awaiting_approval + /approve/<id> approval_url without touching disk; show_approval_card returns authoritative details; deny leaves zero side effects
    const denyTarget = join(ws, 'should-not-exist.txt');
    const writePending1 = JSON.parse((await client.callTool({ name: 'write_file', arguments: { device_id: dev.id, path: denyTarget, content: 'nope' } })).content[0].text);
    assert.equal(writePending1.status, 'awaiting_approval');
    assert.equal(writePending1.approval_source, 'remote');
    assert.equal(writePending1.approval_url, `${origin}/approve/${writePending1.call_id}`);

    const cardRes = await client.callTool({ name: 'show_approval_card', arguments: { call_id: writePending1.call_id } });
    assert.equal(cardRes.isError, undefined);
    assert.match(cardRes.content[0].text, /do not repeat/i);
    assert.equal(cardRes.content[0].text.includes(writePending1.approval_url), false);
    assert.equal(cardRes.structuredContent.call_id, writePending1.call_id);
    assert.equal(cardRes.structuredContent.approval_url, `${origin}/approve/${writePending1.call_id}`);
    assert.equal(cardRes.structuredContent.args_digest, writePending1.args_digest);
    assert.equal(cardRes.structuredContent.tool_name, 'write_file');
    assert.equal(cardRes.structuredContent.outside_workspace, false);
    assert.equal(cardRes.structuredContent.arguments.path, denyTarget);

    const approvePageRes = await fetch(writePending1.approval_url);
    assert.equal(approvePageRes.status, 200);
    assert.match(await approvePageRes.text(), /approve\.js/);

    const badDigestDecide = await client.callTool({
      name: 'decide_remote_approval',
      arguments: { call_id: writePending1.call_id, decision: 'approve', digest: 'wrong-digest' }
    });
    assert.equal(badDigestDecide.isError, true);

    const denyHttp = await fetch(`${origin}/manage/api/tasks/${writePending1.call_id}/deny`, {
      method: 'POST', headers: dashHeaders, body: JSON.stringify({ digest: writePending1.args_digest })
    });
    assert.equal(denyHttp.status, 200);
    const deniedOutcome = JSON.parse((await client.callTool({ name: 'get_tool_result', arguments: { call_id: writePending1.call_id } })).content[0].text);
    assert.equal(deniedOutcome.status, 'denied');
    await assert.rejects(readFile(denyTarget, 'utf8'));

    // 3. Second write approved remotely via /manage/api/tasks/:id/approve wakes agent, executes once, and finishes
    const approveTarget = join(ws, 'approved-once.txt');
    const writePending2 = JSON.parse((await client.callTool({ name: 'write_file', arguments: { device_id: dev.id, path: approveTarget, content: 'approved-33' } })).content[0].text);
    const appHttp = await fetch(`${origin}/manage/api/tasks/${writePending2.call_id}/approve`, {
      method: 'POST', headers: dashHeaders, body: JSON.stringify({ digest: writePending2.args_digest })
    });
    assert.equal(appHttp.status, 200);
    await until(async () => {
      const check = await client.callTool({ name: 'get_tool_result', arguments: { call_id: writePending2.call_id } });
      return check.content?.[0]?.text?.includes('Successfully wrote');
    });
    assert.equal(await readFile(approveTarget, 'utf8'), 'approved-33');

    // 3b. Approval card inline tool (decide_remote_approval) can both approve execution and deny safely
    const cardTarget = join(ws, 'approved-via-card.txt');
    const writePendingCard = JSON.parse((await client.callTool({ name: 'write_file', arguments: { device_id: dev.id, path: cardTarget, content: 'card-ok' } })).content[0].text);
    const cardApproveRes = await client.callTool({
      name: 'decide_remote_approval',
      arguments: { call_id: writePendingCard.call_id, decision: 'approve', digest: writePendingCard.args_digest }
    });
    assert.equal(cardApproveRes.isError, undefined);
    assert.equal(cardApproveRes.structuredContent.status, 'queued');
    await until(async () => {
      const check = await client.callTool({ name: 'get_tool_result', arguments: { call_id: writePendingCard.call_id } });
      return check.content?.[0]?.text?.includes('Successfully wrote');
    });
    assert.equal(await readFile(cardTarget, 'utf8'), 'card-ok');

    const cardDenyTarget = join(ws, 'denied-via-card.txt');
    const writePendingDenyCard = JSON.parse((await client.callTool({ name: 'write_file', arguments: { device_id: dev.id, path: cardDenyTarget, content: 'card-nope' } })).content[0].text);
    const cardDenyRes = await client.callTool({
      name: 'decide_remote_approval',
      arguments: { call_id: writePendingDenyCard.call_id, decision: 'deny', digest: writePendingDenyCard.args_digest }
    });
    assert.equal(cardDenyRes.isError, undefined);
    assert.equal(cardDenyRes.structuredContent.status, 'denied');
    await assert.rejects(readFile(cardDenyTarget, 'utf8'));

    // 4. Enable local strict mode, trigger local awaiting_approval, then tighten device to read-only -> Agent cancels local approval and even calling decide approve cannot run it!
    assert.equal((await fetch(`${origin}/manage/api/devices/${dev.id}/policy`, {
      method: 'POST', headers: dashHeaders,
      body: JSON.stringify({ capabilities: ['read', 'write', 'exec'], approvalMode: 'strict', remoteApprovalMode: 'full' })
    })).status, 200);
    await until(async () => {
      const ov = await (await fetch(origin + '/manage/api/overview', { headers: { Cookie: `rcm_dashboard=${dashTok}` } })).json();
      const d = ov.devices.find(x => x.id === dev.id);
      return d?.approvalMode === 'strict' && d?.policySyncStatus === 'synced';
    });

    const tightenedTarget = join(ws, 'tightened.txt');
    const localPending = JSON.parse((await client.callTool({
      name: 'write_file', arguments: { device_id: dev.id, path: tightenedTarget, content: 'should-not-write' }
    })).content[0].text);
    assert.equal(localPending.status, 'awaiting_approval');

    assert.equal((await fetch(`${origin}/manage/api/devices/${dev.id}/policy`, {
      method: 'POST', headers: dashHeaders,
      body: JSON.stringify({ capabilities: ['read'], approvalMode: 'strict', remoteApprovalMode: 'full' })
    })).status, 200);

    await until(async () => {
      const r = await fetch(`${origin}/manage/api/tasks/${localPending.call_id}`, { headers: { Cookie: `rcm_dashboard=${dashTok}` } });
      const b = await r.json();
      return b.status === 'denied';
    });
    await assert.rejects(readFile(tightenedTarget, 'utf8'));
  } finally {
    await client?.close().catch(() => {});
    await Promise.all([stop(agent), stop(gateway)]);
    await rm(temp, { recursive: true, force: true });
  }
});

test('Gateway advertises built-in serverInfo.icons and validates optional MCP_ICON_URL override', { timeout: 30000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-e2e-icons-'));
  let gateway, customGateway, client, customClient;
  try {
    const gwPort = await port();
    const origin = `http://127.0.0.1:${gwPort}`;
    const db = join(temp, 'default-gateway.sqlite');
    const seed = new Store(db);
    const created = seed.createGoogleUser({ sub: 'e2e-icon-sub', email: 'icon@example.com', displayName: 'Icon Admin', avatarUrl: null, adminEmails: new Set() });
    assert.equal(created.status, 'ok');
    const accessTok = secret();
    seed.putAuth(accessTok, 'access', 3600_000, { userId: created.user.id, scope: 'remote:use' });
    seed.db.close();

    const baseEnv = {
      ...process.env,
      PUBLIC_ORIGIN: origin,
      ALLOW_INSECURE_LOOPBACK: '1',
      PORT: String(gwPort),
      BIND_HOST: '127.0.0.1',
      OWNER_KEY: secret(),
      GOOGLE_CLIENT_ID: 'fixture-google-client',
      GOOGLE_CLIENT_SECRET: 'fixture-google-secret'
    };
    gateway = start(['dist/gateway.js'], { env: { ...baseEnv, STATE_DB: db } });
    await until(async () => (await fetch(origin + '/healthz')).ok);

    client = new Client({ name: 'e2e-icon-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: jwt(accessTok) }
    }));
    const defaultInfo = client.getServerVersion();
    assert.equal(defaultInfo?.name, 'remote-command');
    assert.equal(defaultInfo?.websiteUrl, origin);
    assert.deepEqual(defaultInfo?.icons, [
      { src: `${origin}/icon.png`, mimeType: 'image/png', sizes: ['256x256'] },
      { src: `${origin}/favicon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] }
    ]);

    const iconPngRes = await fetch(origin + '/icon.png');
    assert.equal(iconPngRes.status, 200);
    assert.equal(iconPngRes.headers.get('content-type'), 'image/png');
    const iconPngBuf = Buffer.from(await iconPngRes.arrayBuffer());
    assert.equal(iconPngBuf.readUInt32BE(16), 256);
    assert.equal(iconPngBuf.readUInt32BE(20), 256);
    assert.equal((await fetch(origin + '/favicon.svg')).status, 200);
    assert.equal((await fetch(origin + '/favicon.ico')).status, 200);

    const customPort = await port();
    const customOrigin = `http://127.0.0.1:${customPort}`;
    const customDb = join(temp, 'custom-gateway.sqlite');
    const customSeed = new Store(customDb);
    const customUser = customSeed.createGoogleUser({ sub: 'e2e-icon-sub2', email: 'icon2@example.com', displayName: 'Icon Admin 2', avatarUrl: null, adminEmails: new Set() });
    assert.equal(customUser.status, 'ok');
    const customTok = secret();
    customSeed.putAuth(customTok, 'access', 3600_000, { userId: customUser.user.id, scope: 'remote:use' });
    customSeed.db.close();

    customGateway = start(['dist/gateway.js'], {
      env: {
        ...baseEnv,
        STATE_DB: customDb,
        PUBLIC_ORIGIN: customOrigin,
        PORT: String(customPort),
        MCP_ICON_URL: 'https://cdn.example.com/custom.png'
      }
    });
    await until(async () => (await fetch(customOrigin + '/healthz')).ok);
    customClient = new Client({ name: 'e2e-custom-icon-client', version: '1.0.0' });
    await customClient.connect(new StreamableHTTPClientTransport(new URL(customOrigin + '/mcp'), {
      requestInit: { headers: jwt(customTok) }
    }));
    const customInfo = customClient.getServerVersion();
    assert.equal(customInfo?.websiteUrl, customOrigin);
    assert.deepEqual(customInfo?.icons, [
      { src: 'https://cdn.example.com/custom.png', mimeType: 'image/png' }
    ]);

    for (const badUrl of ['javascript:alert(1)', 'http://evil.example/icon.png', 'https://user:pass@cdn.example.com/icon.png']) {
      const badProc = start(['dist/gateway.js'], {
        env: { ...baseEnv, STATE_DB: join(temp, 'bad.sqlite'), MCP_ICON_URL: badUrl }
      });
      const [exitCode] = await once(badProc, 'exit');
      assert.notEqual(exitCode, 0, `Expected non-zero exit for bad MCP_ICON_URL=${badUrl}`);
      assert.match(badProc.output(), /invalid MCP_ICON_URL/);
    }
  } finally {
    await customClient?.close().catch(() => {});
    await client?.close().catch(() => {});
    await Promise.all([stop(customGateway), stop(gateway)]);
    await rm(temp, { recursive: true, force: true });
  }
});

test('Unified workspace, symlink escalation, internal stateDir/configFile hard block, and full/smart/ask mode switching', { timeout: 45000 }, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'rcm-e2e-unified-')));
  const ws = join(temp, 'workspace');
  const outsideDir = join(temp, 'outside');
  const stateDir = join(temp, 'agent-state');
  const db = join(temp, 'gateway.sqlite');
  const config = join(temp, 'agent.local.json');
  const p = await port();
  const origin = `http://127.0.0.1:${p}`;

  let gateway, agent, client;
  try {
    await mkdir(ws, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(stateDir, { mode: 0o700, recursive: true });
    await writeFile(join(ws, 'inside.txt'), 'inside-content');
    await writeFile(join(outsideDir, 'secret.txt'), 'outside-secret');
    await symlink(join(outsideDir, 'secret.txt'), join(ws, 'link-outside.txt'));
    await writeFile(config, JSON.stringify({ gateway: origin, workspace: ws, stateDir, allowInsecureLoopback: true }));

    const seed = new Store(db);
    const adminRes = seed.createGoogleUser({ sub: 'e2e-unified-sub', email: 'unified-e2e@example.com', displayName: 'Unified E2E', avatarUrl: null, adminEmails: new Set() });
    assert.equal(adminRes.status, 'ok');
    const user = adminRes.user;

    const accessTok = secret(), dashTok = secret(), dashCsrf = secret();
    seed.putAuth(accessTok, 'access', 3600_000, { userId: user.id, scope: 'remote:use' });
    seed.putAuth(dashTok, 'dashboard', 3600_000, { userId: user.id, username: user.email, role: user.role, csrf: dashCsrf });
    seed.db.close();

    const env = {
      ...process.env,
      STATE_DB: db,
      PUBLIC_ORIGIN: origin,
      ALLOW_INSECURE_LOOPBACK: '1',
      PORT: String(p),
      BIND_HOST: '127.0.0.1',
      OWNER_KEY: secret(),
      GOOGLE_CLIENT_ID: 'fixture-google-client',
      GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
      RCM_LONG_POLL_MS: '5000',
      RCM_SYNC_WAIT_MS: '5000',
      RCM_AGENT_LONG_POLL_MS: '5000'
    };

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(origin + '/healthz')).ok);

    const dashHeaders = { Cookie: `rcm_dashboard=${dashTok}`, 'X-CSRF-Token': dashCsrf, 'Content-Type': 'application/json', Origin: origin };

    // Pair via dashboard invites API omitting capabilities -> defaults to ['read', 'write', 'exec']
    const invRes = await fetch(`${origin}/manage/api/invites`, {
      method: 'POST',
      headers: dashHeaders,
      body: JSON.stringify({ name: 'unified-box', remoteApprovalMode: 'smart' })
    });
    assert.equal(invRes.status, 201);
    const { token: inviteToken } = await invRes.json();

    const credential = secret();
    const pairRes = await fetch(`${origin}/device/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invite: inviteToken, credential })
    });
    assert.equal(pairRes.status, 201);
    const { id: devId } = await pairRes.json();
    await writeFile(join(stateDir, 'identity.json'), JSON.stringify({ origin, id: devId, credential }), { mode: 0o600 });

    agent = start(['dist/agent.js', 'run', config], { env });
    await until(async () => {
      const ov = await (await fetch(origin + '/manage/api/overview', { headers: { Cookie: `rcm_dashboard=${dashTok}` } })).json();
      const d = ov.devices?.find(x => x.id === devId);
      return d?.online && d?.policySyncStatus === 'synced';
    });

    client = new Client({ name: 'e2e-unified-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: jwt(accessTok) }
    }));

    // 1. Smart mode: reading inside workspace succeeds automatically
    const insideRes = await client.callTool({ name: 'read_file', arguments: { device_id: devId, path: join(ws, 'inside.txt') } });
    assert.equal(insideRes.isError, undefined);
    assert.match(insideRes.content[0].text, /inside-content/);

    // 2. Smart mode: reading symlink inside workspace pointing outside escalates via Agent realpath check -> approve (remember: true) -> executes once without saving rule
    const symlinkCall = JSON.parse((await client.callTool({
      name: 'read_file',
      arguments: { device_id: devId, path: join(ws, 'link-outside.txt') }
    })).content[0].text);
    const escTask = await until(async () => {
      const r = await fetch(`${origin}/manage/api/tasks/${symlinkCall.call_id}`, { headers: { Cookie: `rcm_dashboard=${dashTok}` } });
      const b = await r.json();
      return b.status === 'awaiting_approval' && b.approvalSource === 'remote' ? b : undefined;
    });
    assert.equal(escTask.approvalOutsideWorkspace, true);
    assert.equal(escTask.approvalRememberCandidate, null);

    const escApprove = await fetch(`${origin}/manage/api/tasks/${symlinkCall.call_id}/approve`, {
      method: 'POST',
      headers: dashHeaders,
      body: JSON.stringify({ digest: escTask.approvalDigest, remember: true })
    });
    assert.equal(escApprove.status, 200);
    await until(async () => {
      const r = await client.callTool({ name: 'get_tool_result', arguments: { call_id: symlinkCall.call_id } });
      return r.content?.[0]?.text?.includes('outside-secret');
    });
    const ovAfterEsc = await (await fetch(origin + '/manage/api/overview', { headers: { Cookie: `rcm_dashboard=${dashTok}` } })).json();
    assert.equal(ovAfterEsc.devices.find(d => d.id === devId)?.approvalRules.length, 0);

    // 3. Switch to full mode: outside directory read succeeds directly without approval, while Agent stateDir/configFile remain hard-blocked
    assert.equal((await fetch(`${origin}/manage/api/devices/${devId}/remote-approval-mode`, {
      method: 'POST',
      headers: dashHeaders,
      body: JSON.stringify({ remoteApprovalMode: 'full' })
    })).status, 200);

    const directOutside = await client.callTool({ name: 'read_file', arguments: { device_id: devId, path: join(outsideDir, 'secret.txt') } });
    assert.equal(directOutside.isError, undefined);
    assert.match(directOutside.content[0].text, /outside-secret/);

    const blockedIdentity = JSON.parse((await client.callTool({ name: 'read_file', arguments: { device_id: devId, path: join(stateDir, 'identity.json') } })).content[0].text);
    assert.equal(blockedIdentity.status, 'failed');
    assert.match(blockedIdentity.output, /forbidden/i);

    const blockedConfig = JSON.parse((await client.callTool({ name: 'read_file', arguments: { device_id: devId, path: config } })).content[0].text);
    assert.equal(blockedConfig.status, 'failed');
    assert.match(blockedConfig.output, /forbidden/i);

    // 4. Switch to ask mode: inside workspace read requires remote approval
    assert.equal((await fetch(`${origin}/manage/api/devices/${devId}/remote-approval-mode`, {
      method: 'POST',
      headers: dashHeaders,
      body: JSON.stringify({ remoteApprovalMode: 'ask' })
    })).status, 200);
    const askPending = JSON.parse((await client.callTool({
      name: 'read_file',
      arguments: { device_id: devId, path: join(ws, 'inside.txt') }
    })).content[0].text);
    assert.equal(askPending.status, 'awaiting_approval');
    assert.equal(askPending.approval_source, 'remote');
  } finally {
    await client?.close().catch(() => {});
    await Promise.all([stop(agent), stop(gateway)]);
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('MCP session isolation keeps concurrent select_device targets separate across one OAuth grant', { timeout: 45000 }, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'rcm-e2e-mcp-session-')));
  const wsA = join(temp, 'ws-a'), wsB = join(temp, 'ws-b');
  const stateA = join(temp, 'state-a'), stateB = join(temp, 'state-b');
  const cfgA = join(temp, 'agent-a.local.json'), cfgB = join(temp, 'agent-b.local.json');
  const db = join(temp, 'gateway.sqlite');
  const p = await port();
  const origin = `http://127.0.0.1:${p}`;

  let gateway, agentA, agentB, clientA, clientB, transportA, transportB;
  try {
    await Promise.all([
      mkdir(wsA, { recursive: true }),
      mkdir(wsB, { recursive: true }),
      mkdir(stateA, { mode: 0o700, recursive: true }),
      mkdir(stateB, { mode: 0o700, recursive: true })
    ]);
    await writeFile(join(wsA, 'device-marker.txt'), 'marker-from-device-a');
    await writeFile(join(wsB, 'device-marker.txt'), 'marker-from-device-b');
    await writeFile(cfgA, JSON.stringify({ gateway: origin, workspace: wsA, stateDir: stateA, allowInsecureLoopback: true }));
    await writeFile(cfgB, JSON.stringify({ gateway: origin, workspace: wsB, stateDir: stateB, allowInsecureLoopback: true }));

    const oauthClientSecret = secret();
    const oauthSessionId = randomUUID();
    const accessTok = secret(), refreshTok = secret(), dashTok = secret(), dashCsrf = secret();

    const seed = new Store(db);
    const adminRes = seed.createGoogleUser({ sub: 'e2e-mcp-session-sub', email: 'session-e2e@example.com', displayName: 'Session E2E', avatarUrl: null, adminEmails: new Set() });
    assert.equal(adminRes.status, 'ok');
    const user = adminRes.user;
    seed.putAuth(accessTok, 'access', 3600_000, { userId: user.id, clientId: 'fixture_client', sessionId: oauthSessionId, scope: 'remote:use' });
    seed.putAuth(refreshTok, 'refresh', 3600_000, { userId: user.id, clientId: 'fixture_client', sessionId: oauthSessionId, scope: 'remote:use' });
    seed.putAuth(dashTok, 'dashboard', 3600_000, { userId: user.id, username: user.email, role: user.role, csrf: dashCsrf });
    seed.db.close();

    const env = {
      ...process.env,
      STATE_DB: db,
      PUBLIC_ORIGIN: origin,
      ALLOW_INSECURE_LOOPBACK: '1',
      PORT: String(p),
      BIND_HOST: '127.0.0.1',
      OWNER_KEY: secret(),
      OAUTH_CLIENT_ID: 'fixture_client',
      OAUTH_CLIENT_SECRET: oauthClientSecret,
      OAUTH_REDIRECT_URIS: 'http://127.0.0.1:9990/callback',
      GOOGLE_CLIENT_ID: 'fixture-google-client',
      GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
      RCM_LONG_POLL_MS: '5000',
      RCM_SYNC_WAIT_MS: '5000',
      RCM_AGENT_LONG_POLL_MS: '5000'
    };

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(origin + '/healthz')).ok);

    const dashHeaders = { Cookie: `rcm_dashboard=${dashTok}`, 'X-CSRF-Token': dashCsrf, 'Content-Type': 'application/json', Origin: origin };
    const pairDevice = async (name, stateDir) => {
      const invRes = await fetch(`${origin}/manage/api/invites`, {
        method: 'POST',
        headers: dashHeaders,
        body: JSON.stringify({ name, remoteApprovalMode: 'smart' })
      });
      assert.equal(invRes.status, 201);
      const { token: invite } = await invRes.json();
      const credential = secret();
      const pairRes = await fetch(`${origin}/device/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invite, credential })
      });
      assert.equal(pairRes.status, 201);
      const { id } = await pairRes.json();
      await writeFile(join(stateDir, 'identity.json'), JSON.stringify({ origin, id, credential }), { mode: 0o600 });
      return id;
    };

    const devA = await pairDevice('box-alpha', stateA);
    const devB = await pairDevice('box-beta', stateB);

    agentA = start(['dist/agent.js', 'run', cfgA], { env });
    agentB = start(['dist/agent.js', 'run', cfgB], { env });
    await until(async () => {
      const ov = await (await fetch(origin + '/manage/api/overview', { headers: { Cookie: `rcm_dashboard=${dashTok}` } })).json();
      const a = ov.devices?.find(d => d.id === devA);
      const b = ov.devices?.find(d => d.id === devB);
      return a?.online && a?.policySyncStatus === 'synced' && b?.online && b?.policySyncStatus === 'synced';
    });

    clientA = new Client({ name: 'session-client-a', version: '1.0.0' });
    clientB = new Client({ name: 'session-client-b', version: '1.0.0' });
    transportA = new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: jwt(accessTok) } });
    transportB = new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: jwt(accessTok) } });
    await Promise.all([clientA.connect(transportA), clientB.connect(transportB)]);

    assert.ok(transportA.sessionId && transportB.sessionId);
    assert.notEqual(transportA.sessionId, transportB.sessionId);

    const selA = JSON.parse((await clientA.callTool({ name: 'select_device', arguments: { device_id: devA } })).content[0].text);
    const selB = JSON.parse((await clientB.callTool({ name: 'select_device', arguments: { device_id: devB } })).content[0].text);
    assert.equal(selA.selectedDevice, devA);
    assert.equal(selA.scope, 'session');
    assert.equal(selB.selectedDevice, devB);
    assert.equal(selB.scope, 'session');

    // Concurrent tool calls & who_am_i without device_id hit each session's target without overwriting
    const [whoA, whoB, readA, readB] = await Promise.all([
      clientA.callTool({ name: 'who_am_i', arguments: {} }).then(r => JSON.parse(r.content[0].text)),
      clientB.callTool({ name: 'who_am_i', arguments: {} }).then(r => JSON.parse(r.content[0].text)),
      clientA.callTool({ name: 'read_file', arguments: { path: join(wsA, 'device-marker.txt') } }),
      clientB.callTool({ name: 'read_file', arguments: { path: join(wsB, 'device-marker.txt') } })
    ]);
    assert.equal(whoA.devices.selectedDevice?.id, devA);
    assert.equal(whoB.devices.selectedDevice?.id, devB);
    assert.equal(readA.isError, undefined, JSON.stringify(readA));
    assert.equal(readB.isError, undefined, JSON.stringify(readB));
    assert.match(readA.content[0].text, /marker-from-device-a/);
    assert.match(readB.content[0].text, /marker-from-device-b/);

    // Resources without explicit device_id also route per session
    const resources = await clientA.listResources();
    const dcRes = resources.resources.find(
      r => r.uri.startsWith('ui://remote-command/file-preview') || r.uri.startsWith('ui://remote-command/config-editor')
    );
    assert.ok(dcRes);
    await Promise.all([
      clientA.readResource({ uri: dcRes.uri }),
      clientB.readResource({ uri: dcRes.uri })
    ]);
    const checkStore = new Store(db);
    try {
      const aResTasks = checkStore.recentTaskSummaries(10, devA, user.id).filter(t => t.operation === 'dc_resource');
      const bResTasks = checkStore.recentTaskSummaries(10, devB, user.id).filter(t => t.operation === 'dc_resource');
      assert.ok(aResTasks.length >= 1);
      assert.ok(bResTasks.length >= 1);
    } finally {
      checkStore.db.close();
    }

    // Legacy client omitting Mcp-Session-Id falls back to token-level selectedDevice without disturbing active sessions
    const rawMcp = async (token, method, params, sessionId) => {
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + token,
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
      };
      const res = await fetch(origin + '/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      });
      assert.equal(res.status, 200);
      const rpc = await res.json();
      assert.equal(rpc.error, undefined, JSON.stringify(rpc));
      return JSON.parse(rpc.result.content[0].text);
    };

    const legacySel = await rawMcp(accessTok, 'tools/call', { name: 'select_device', arguments: { device_id: devA } });
    assert.equal(legacySel.selectedDevice, devA);
    assert.equal(legacySel.scope, 'token');
    const legacyWho = await rawMcp(accessTok, 'tools/call', { name: 'who_am_i', arguments: {} });
    assert.equal(legacyWho.devices.selectedDevice?.id, devA);
    // Session B still retains devB despite token-level update
    const whoBStill = JSON.parse((await clientB.callTool({ name: 'who_am_i', arguments: {} })).content[0].text);
    assert.equal(whoBStill.devices.selectedDevice?.id, devB);

    // OAuth refresh_token rotation preserves session B's device binding via oauthSessionId
    const refreshed = await (await fetch(origin + '/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshTok,
        client_id: 'fixture_client',
        client_secret: oauthClientSecret,
        resource: origin + '/mcp'
      })
    })).json();
    assert.ok(refreshed.access_token);
    const whoBAfterRefresh = await rawMcp(refreshed.access_token, 'tools/call', { name: 'who_am_i', arguments: {} }, transportB.sessionId);
    assert.equal(whoBAfterRefresh.devices.selectedDevice?.id, devB);

    // DELETE /mcp terminates session B binding and falls back to token default (devA)
    const delRes = await fetch(origin + '/mcp', {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer ' + refreshed.access_token,
        'Mcp-Session-Id': transportB.sessionId
      }
    });
    assert.equal(delRes.status, 200);
    const whoBAfterDelete = await rawMcp(refreshed.access_token, 'tools/call', { name: 'who_am_i', arguments: {} }, transportB.sessionId);
    assert.equal(whoBAfterDelete.devices.selectedDevice?.id, devA);

    // Revoking devA invalidates clientA's session binding immediately
    const revokeRes = await fetch(`${origin}/manage/api/devices/${devA}/revoke`, {
      method: 'POST',
      headers: dashHeaders,
      body: '{}'
    });
    assert.equal(revokeRes.status, 200);
    const whoAAfterRevoke = await rawMcp(refreshed.access_token, 'tools/call', { name: 'who_am_i', arguments: {} }, transportA.sessionId);
    assert.equal(whoAAfterRevoke.devices.selectedDevice, null);
  } finally {
    await clientA?.close().catch(() => {});
    await clientB?.close().catch(() => {});
    await Promise.all([stop(agentA), stop(agentB), stop(gateway)]);
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('get_tool_result reports _meta.remoteCommand across failed, cancelled, expired, and unknown calls (#64)', { timeout: 45000 }, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'rcm-e2e-64-')));
  const ws = join(temp, 'ws');
  const stateDir = join(temp, 'state');
  const cfg = join(temp, 'agent.local.json');
  const db = join(temp, 'gateway.sqlite');
  const p = await port();
  const origin = `http://127.0.0.1:${p}`;

  let gateway, agent, client;
  try {
    await Promise.all([
      mkdir(ws, { recursive: true }),
      mkdir(stateDir, { mode: 0o700, recursive: true })
    ]);
    await writeFile(cfg, JSON.stringify({ gateway: origin, workspace: ws, stateDir, allowInsecureLoopback: true }));

    const accessTok = secret(), dashTok = secret(), dashCsrf = secret();
    const seed = new Store(db);
    const created = seed.createGoogleUser({ sub: 'e2e-64-sub', email: 'e2e64@example.com', displayName: 'E2E 64', avatarUrl: null, adminEmails: new Set() });
    assert.equal(created.status, 'ok');
    const user = created.user;
    seed.putAuth(accessTok, 'access', 3600_000, { userId: user.id, scope: 'remote:use' });
    seed.putAuth(dashTok, 'dashboard', 3600_000, { userId: user.id, username: user.email, role: user.role, csrf: dashCsrf });
    seed.db.close();

    const env = {
      ...process.env,
      STATE_DB: db,
      PUBLIC_ORIGIN: origin,
      ALLOW_INSECURE_LOOPBACK: '1',
      PORT: String(p),
      BIND_HOST: '127.0.0.1',
      OWNER_KEY: secret(),
      GOOGLE_CLIENT_ID: 'fixture-google-client',
      GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
      RCM_LONG_POLL_MS: '5000',
      RCM_SYNC_WAIT_MS: '5000',
      RCM_AGENT_LONG_POLL_MS: '5000'
    };

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(origin + '/healthz')).ok);

    const dashHeaders = { Cookie: `rcm_dashboard=${dashTok}`, 'X-CSRF-Token': dashCsrf, 'Content-Type': 'application/json', Origin: origin };
    const invRes = await fetch(`${origin}/manage/api/invites`, {
      method: 'POST',
      headers: dashHeaders,
      body: JSON.stringify({ name: 'box-64', remoteApprovalMode: 'ask' })
    });
    assert.equal(invRes.status, 201);
    const { token: invite } = await invRes.json();
    const credential = secret();
    const pairRes = await fetch(`${origin}/device/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invite, credential })
    });
    assert.equal(pairRes.status, 201);
    const { id: devId } = await pairRes.json();
    await writeFile(join(stateDir, 'identity.json'), JSON.stringify({ origin, id: devId, credential }), { mode: 0o600 });

    agent = start(['dist/agent.js', 'run', cfg], { env });
    await until(async () => {
      const ov = await (await fetch(origin + '/manage/api/overview', { headers: { Cookie: `rcm_dashboard=${dashTok}` } })).json();
      const d = ov.devices?.find(x => x.id === devId);
      return d?.online && d?.policySyncStatus === 'synced';
    });

    client = new Client({ name: 'e2e-64-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: jwt(accessTok) } }));

    // 1. Web approval followed by immediate tool execution failure preserves isError=true and reports status='failed' in _meta.remoteCommand
    const failPending = JSON.parse((await client.callTool({
      name: 'read_file',
      arguments: { device_id: devId, path: join(ws, 'does-not-exist-64.txt') }
    })).content[0].text);
    assert.equal(failPending.status, 'awaiting_approval');
    const approveFailRes = await fetch(`${origin}/manage/api/tasks/${failPending.call_id}/approve`, {
      method: 'POST',
      headers: dashHeaders,
      body: JSON.stringify({ digest: failPending.args_digest })
    });
    assert.equal(approveFailRes.status, 200);
    const failedResult = await until(async () => {
      const r = await client.callTool({ name: 'get_tool_result', arguments: { call_id: failPending.call_id } });
      return r._meta?.remoteCommand?.status === 'failed' ? r : null;
    });
    assert.equal(failedResult.isError, true);
    assert.equal(failedResult._meta?.remoteCommand?.call_id, failPending.call_id);
    assert.equal(failedResult._meta?.remoteCommand?.status, 'failed');

    // 2. Cancelled pending task reports status='cancelled'
    const cancelPending = JSON.parse((await client.callTool({
      name: 'read_file',
      arguments: { device_id: devId, path: join(ws, 'cancel-64.txt') }
    })).content[0].text);
    assert.equal(cancelPending.status, 'awaiting_approval');
    await client.callTool({ name: 'cancel_tool_call', arguments: { call_id: cancelPending.call_id } });
    const cancelledRes = await client.callTool({ name: 'get_tool_result', arguments: { call_id: cancelPending.call_id } });
    assert.equal(cancelledRes._meta?.remoteCommand?.status, 'cancelled');

    // 3. Expired pending task reports status='denied' + outcome_reason='approval_expired'
    const expirePending = JSON.parse((await client.callTool({
      name: 'read_file',
      arguments: { device_id: devId, path: join(ws, 'expire-64.txt') }
    })).content[0].text);
    const patchStore = new Store(db);
    try {
      patchStore.db.prepare('UPDATE tasks SET approval_expires_at=? WHERE id=?').run(Date.now() - 1_000, expirePending.call_id);
    } finally {
      patchStore.db.close();
    }
    const expireApproveRes = await fetch(`${origin}/manage/api/tasks/${expirePending.call_id}/approve`, {
      method: 'POST',
      headers: dashHeaders,
      body: JSON.stringify({ digest: expirePending.args_digest })
    });
    assert.equal(expireApproveRes.status, 409);
    const expiredDetail = await (await fetch(`${origin}/manage/api/tasks/${expirePending.call_id}`, { headers: { Cookie: `rcm_dashboard=${dashTok}` } })).json();
    assert.equal(expiredDetail.status, 'denied');
    assert.equal(expiredDetail.outcome?.reason, 'approval_expired');
    const expiredCard = await client.callTool({ name: 'show_approval_card', arguments: { call_id: expirePending.call_id } });
    assert.equal(expiredCard.structuredContent.status, 'denied');
    assert.equal(expiredCard.structuredContent.outcome_reason, 'approval_expired');
    const expiredRes = await client.callTool({ name: 'get_tool_result', arguments: { call_id: expirePending.call_id } });
    assert.equal(expiredRes._meta?.remoteCommand?.status, 'denied');
    assert.equal(expiredRes._meta?.remoteCommand?.outcome_reason, 'approval_expired');

    // 4. Unknown call_id returns lookup_error=true
    const missingRes = await client.callTool({ name: 'get_tool_result', arguments: { call_id: randomUUID() } });
    assert.equal(missingRes.isError, true);
    assert.equal(missingRes._meta?.remoteCommand?.lookup_error, true);
  } finally {
    await client?.close().catch(() => {});
    await Promise.all([stop(agent), stop(gateway)]);
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('MCP resources/read resumes approved requests without duplicate approvals across modes, sessions, and devices (#65)', { timeout: 60000 }, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'rcm-e2e-65-')));
  const wsA = join(temp, 'ws-a'), wsB = join(temp, 'ws-b');
  const stateA = join(temp, 'state-a'), stateB = join(temp, 'state-b');
  const cfgA = join(temp, 'agent-a.local.json'), cfgB = join(temp, 'agent-b.local.json');
  const db = join(temp, 'gateway.sqlite');
  const p = await port();
  const origin = `http://127.0.0.1:${p}`;

  let gateway, agentA, agentB, clientA, clientA2, clientB;
  try {
    await Promise.all([
      mkdir(wsA, { recursive: true }),
      mkdir(wsB, { recursive: true }),
      mkdir(stateA, { mode: 0o700, recursive: true }),
      mkdir(stateB, { mode: 0o700, recursive: true })
    ]);
    await writeFile(cfgA, JSON.stringify({ gateway: origin, workspace: wsA, stateDir: stateA, allowInsecureLoopback: true }));
    await writeFile(cfgB, JSON.stringify({ gateway: origin, workspace: wsB, stateDir: stateB, allowInsecureLoopback: true }));

    const accessTok = secret(), dashTok = secret(), dashCsrf = secret();
    const seed = new Store(db);
    const created = seed.createGoogleUser({ sub: 'e2e-65-sub', email: 'e2e65@example.com', displayName: 'E2E 65', avatarUrl: null, adminEmails: new Set() });
    assert.equal(created.status, 'ok');
    const user = created.user;
    seed.putAuth(accessTok, 'access', 3600_000, { userId: user.id, scope: 'remote:use' });
    seed.putAuth(dashTok, 'dashboard', 3600_000, { userId: user.id, username: user.email, role: user.role, csrf: dashCsrf });
    seed.db.close();

    const env = {
      ...process.env,
      STATE_DB: db,
      PUBLIC_ORIGIN: origin,
      ALLOW_INSECURE_LOOPBACK: '1',
      PORT: String(p),
      BIND_HOST: '127.0.0.1',
      OWNER_KEY: secret(),
      GOOGLE_CLIENT_ID: 'fixture-google-client',
      GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
      RCM_LONG_POLL_MS: '5000',
      RCM_SYNC_WAIT_MS: '5000',
      RCM_AGENT_LONG_POLL_MS: '5000'
    };

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(origin + '/healthz')).ok);

    const dashHeaders = { Cookie: `rcm_dashboard=${dashTok}`, 'X-CSRF-Token': dashCsrf, 'Content-Type': 'application/json', Origin: origin };
    const pairDevice = async (name, stateDir, remoteApprovalMode) => {
      const invRes = await fetch(`${origin}/manage/api/invites`, {
        method: 'POST',
        headers: dashHeaders,
        body: JSON.stringify({ name, remoteApprovalMode })
      });
      assert.equal(invRes.status, 201);
      const { token: invite } = await invRes.json();
      const credential = secret();
      const pairRes = await fetch(`${origin}/device/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invite, credential })
      });
      assert.equal(pairRes.status, 201);
      const { id } = await pairRes.json();
      await writeFile(join(stateDir, 'identity.json'), JSON.stringify({ origin, id, credential }), { mode: 0o600 });
      return id;
    };

    const devA = await pairDevice('box-65-a', stateA, 'full');
    const devB = await pairDevice('box-65-b', stateB, 'ask');

    agentA = start(['dist/agent.js', 'run', cfgA], { env });
    agentB = start(['dist/agent.js', 'run', cfgB], { env });
    await until(async () => {
      const ov = await (await fetch(origin + '/manage/api/overview', { headers: { Cookie: `rcm_dashboard=${dashTok}` } })).json();
      const a = ov.devices?.find(d => d.id === devA);
      const b = ov.devices?.find(d => d.id === devB);
      return a?.online && a?.policySyncStatus === 'synced' && b?.online && b?.policySyncStatus === 'synced';
    });

    clientA = new Client({ name: 'res-client-a', version: '1.0.0' });
    clientA2 = new Client({ name: 'res-client-a2', version: '1.0.0' });
    clientB = new Client({ name: 'res-client-b', version: '1.0.0' });
    await Promise.all([
      clientA.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: jwt(accessTok) } })),
      clientA2.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: jwt(accessTok) } })),
      clientB.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: jwt(accessTok) } }))
    ]);
    await clientA.callTool({ name: 'select_device', arguments: { device_id: devA } });
    await clientA2.callTool({ name: 'select_device', arguments: { device_id: devA } });
    await clientB.callTool({ name: 'select_device', arguments: { device_id: devB } });

    const listRes = await clientA.listResources();
    const filePreviewUri = listRes.resources.find(r => r.uri.startsWith('ui://remote-command/file-preview'))?.uri;
    const configEditorUri = listRes.resources.find(r => r.uri.startsWith('ui://remote-command/config-editor'))?.uri;
    assert.ok(filePreviewUri && configEditorUri);

    const countResourceTasks = deviceId => {
      const s = new Store(db);
      try {
        return s.recentTaskSummaries(100, deviceId, user.id).filter(t => t.operation === 'dc_resource').length;
      } finally {
        s.db.close();
      }
    };
    const extractApprovalTaskId = err => {
      const match = /\/approve\/([0-9a-f-]{36})/i.exec(String(err?.message ?? err));
      assert.ok(match, `Expected approval URL in error, got: ${err?.message ?? err}`);
      return match[1];
    };
    const approveTaskAndWait = async taskId => {
      const detail = await (await fetch(`${origin}/manage/api/tasks/${taskId}`, { headers: { Cookie: `rcm_dashboard=${dashTok}` } })).json();
      const approveRes = await fetch(`${origin}/manage/api/tasks/${taskId}/approve`, {
        method: 'POST',
        headers: dashHeaders,
        body: JSON.stringify({ digest: detail.approvalDigest })
      });
      assert.equal(approveRes.status, 200);
      await until(async () => {
        const updated = await (await fetch(`${origin}/manage/api/tasks/${taskId}`, { headers: { Cookie: `rcm_dashboard=${dashTok}` } })).json();
        return updated.status === 'succeeded';
      });
    };

    // 1. Full mode: both resources succeed directly
    const fullPreview = await clientA.readResource({ uri: filePreviewUri });
    assert.equal(fullPreview.contents[0].uri, filePreviewUri);
    assert.ok(fullPreview.contents[0].text.length > 40000);
    const fullConfig = await clientA.readResource({ uri: configEditorUri });
    assert.equal(fullConfig.contents[0].uri, configEditorUri);

    // 2. Smart mode: both read-only resources succeed without approval
    assert.equal((await fetch(`${origin}/manage/api/devices/${devA}/remote-approval-mode`, {
      method: 'POST', headers: dashHeaders, body: JSON.stringify({ remoteApprovalMode: 'smart' })
    })).status, 200);
    const smartPreview = await clientA.readResource({ uri: filePreviewUri });
    assert.equal(smartPreview.contents[0].uri, filePreviewUri);
    const smartConfig = await clientA.readResource({ uri: configEditorUri });
    assert.equal(smartConfig.contents[0].uri, configEditorUri);

    // 3. Ask mode: file-preview and config-editor require approval once, resume without creating a duplicate task, and never widen future authorization
    assert.equal((await fetch(`${origin}/manage/api/devices/${devA}/remote-approval-mode`, {
      method: 'POST', headers: dashHeaders, body: JSON.stringify({ remoteApprovalMode: 'ask' })
    })).status, 200);

    const beforeAskCount = countResourceTasks(devA);
    let err1;
    await assert.rejects(() => clientA.readResource({ uri: filePreviewUri }), e => { err1 = e; return true; });
    const taskId1 = extractApprovalTaskId(err1);
    assert.equal(countResourceTasks(devA), beforeAskCount + 1);

    // Retry before approval returns the exact same taskId without creating Task B
    let errRetryBefore;
    await assert.rejects(() => clientA.readResource({ uri: filePreviewUri }), e => { errRetryBefore = e; return true; });
    assert.equal(extractApprovalTaskId(errRetryBefore), taskId1);
    assert.equal(countResourceTasks(devA), beforeAskCount + 1);

    await approveTaskAndWait(taskId1);
    const resumedPreview = await clientA.readResource({ uri: filePreviewUri });
    assert.equal(resumedPreview.contents[0].uri, filePreviewUri);
    assert.ok(resumedPreview.contents[0].text.length > 40000);
    assert.equal(countResourceTasks(devA), beforeAskCount + 1);

    // Next fresh read of the same resource requires its own independent approval
    let err2;
    await assert.rejects(() => clientA.readResource({ uri: filePreviewUri }), e => { err2 = e; return true; });
    const taskId2 = extractApprovalTaskId(err2);
    assert.notEqual(taskId2, taskId1);
    assert.equal(countResourceTasks(devA), beforeAskCount + 2);
    await approveTaskAndWait(taskId2);
    const resumedPreview2 = await clientA.readResource({ uri: filePreviewUri });
    assert.equal(resumedPreview2.contents[0].uri, filePreviewUri);

    // Config-editor resource also resumes without duplicating tasks
    let errCfg;
    await assert.rejects(() => clientA.readResource({ uri: configEditorUri }), e => { errCfg = e; return true; });
    const cfgTaskId = extractApprovalTaskId(errCfg);
    const countAfterCfgSubmit = countResourceTasks(devA);
    await approveTaskAndWait(cfgTaskId);
    const resumedCfg = await clientA.readResource({ uri: configEditorUri });
    assert.equal(resumedCfg.contents[0].uri, configEditorUri);
    assert.equal(countResourceTasks(devA), countAfterCfgSubmit);

    // 4. Denied and expired resource requests report outcome on retry without spawning duplicate approvals
    let errDeny;
    await assert.rejects(() => clientA.readResource({ uri: filePreviewUri }), e => { errDeny = e; return true; });
    const denyTaskId = extractApprovalTaskId(errDeny);
    const denyDetail = await (await fetch(`${origin}/manage/api/tasks/${denyTaskId}`, { headers: { Cookie: `rcm_dashboard=${dashTok}` } })).json();
    assert.equal((await fetch(`${origin}/manage/api/tasks/${denyTaskId}/deny`, {
      method: 'POST', headers: dashHeaders, body: JSON.stringify({ digest: denyDetail.approvalDigest })
    })).status, 200);
    const countBeforeDenyRetry = countResourceTasks(devA);
    await assert.rejects(() => clientA.readResource({ uri: filePreviewUri }), /denied/i);
    assert.equal(countResourceTasks(devA), countBeforeDenyRetry);

    let errExp;
    await assert.rejects(() => clientA.readResource({ uri: filePreviewUri }), e => { errExp = e; return true; });
    const expTaskId = extractApprovalTaskId(errExp);
    const expStore = new Store(db);
    try {
      expStore.db.prepare('UPDATE tasks SET approval_expires_at=? WHERE id=?').run(Date.now() - 1_000, expTaskId);
    } finally {
      expStore.db.close();
    }
    const expDetail = await (await fetch(`${origin}/manage/api/tasks/${expTaskId}`, { headers: { Cookie: `rcm_dashboard=${dashTok}` } })).json();
    assert.equal((await fetch(`${origin}/manage/api/tasks/${expTaskId}/approve`, {
      method: 'POST', headers: dashHeaders, body: JSON.stringify({ digest: expDetail.approvalDigest })
    })).status, 409);
    const countBeforeExpRetry = countResourceTasks(devA);
    await assert.rejects(() => clientA.readResource({ uri: filePreviewUri }), /expired/i);
    assert.equal(countResourceTasks(devA), countBeforeExpRetry);

    // 5. Session & device isolation + single-use concurrent retry protection
    let errIso;
    await assert.rejects(() => clientA.readResource({ uri: filePreviewUri }), e => { errIso = e; return true; });
    const isoTaskId = extractApprovalTaskId(errIso);
    await approveTaskAndWait(isoTaskId);

    // Different MCP session on the same device (clientA2) and different device (clientB) cannot steal isoTaskId
    let errA2, errB;
    await assert.rejects(() => clientA2.readResource({ uri: filePreviewUri }), e => { errA2 = e; return true; });
    await assert.rejects(() => clientB.readResource({ uri: filePreviewUri }), e => { errB = e; return true; });
    assert.notEqual(extractApprovalTaskId(errA2), isoTaskId);
    assert.notEqual(extractApprovalTaskId(errB), isoTaskId);

    // Concurrent retries on clientA deliver isoTaskId strictly once; the second request requires its own approval
    const concurrent = await Promise.allSettled([
      clientA.readResource({ uri: filePreviewUri }),
      clientA.readResource({ uri: filePreviewUri })
    ]);
    const fulfilled = concurrent.filter(r => r.status === 'fulfilled');
    const rejected = concurrent.filter(r => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(fulfilled[0].value.contents[0].uri, filePreviewUri);
    assert.match(String(rejected[0].reason?.message ?? rejected[0].reason), /Approval required/);
  } finally {
    await clientA?.close().catch(() => {});
    await clientA2?.close().catch(() => {});
    await clientB?.close().catch(() => {});
    await Promise.all([stop(agentA), stop(agentB), stop(gateway)]);
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('Agent expired pending-result upload records pending_result_expired without false recovery and stops retrying (#63)', { timeout: 45000 }, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'rcm-e2e-63-')));
  const ws = join(temp, 'ws');
  const stateDir = join(temp, 'state');
  const pendingDir = join(stateDir, 'pending-results');
  const cfg = join(temp, 'agent.local.json');
  const db = join(temp, 'gateway.sqlite');
  const p = await port();
  const origin = `http://127.0.0.1:${p}`;

  let gateway, agent;
  try {
    await Promise.all([
      mkdir(ws, { recursive: true }),
      mkdir(pendingDir, { mode: 0o700, recursive: true })
    ]);
    await writeFile(cfg, JSON.stringify({ gateway: origin, workspace: ws, stateDir, allowInsecureLoopback: true }));

    const seed = new Store(db, { limits: { defaultResultTtlMinutes: 1 } });
    const created = seed.createGoogleUser({ sub: 'e2e-63-sub', email: 'e2e63@example.com', displayName: 'E2E 63', avatarUrl: null, adminEmails: new Set() });
    assert.equal(created.status, 'ok');
    const user = created.user;
    const devCred = secret();
    const dev = seed.pair(seed.invite('box-63', ['read', 'write'], user.id, 'client'), devCred);
    assert.ok(dev);
    const oldBoot = randomUUID();
    seed.sync(dev.id, oldBoot, process.platform, []);
    const submitted = seed.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: join(ws, 'expired.txt'), content: 'x' } }, user.id);
    assert.equal(seed.sync(dev.id, oldBoot, process.platform, []).jobs.length, 1);
    seed.markOffline(dev.id, oldBoot);

    // Age the interrupted task beyond the 1-minute retention window (90s ago)
    const ninetySecondsAgo = Date.now() - 90_000;
    seed.db.prepare('UPDATE tasks SET changed=? WHERE id=?').run(ninetySecondsAgo, submitted.id);
    seed.db.close();

    await writeFile(join(stateDir, 'identity.json'), JSON.stringify({ origin, id: dev.id, credential: devCred }), { mode: 0o600 });
    await writeFile(join(pendingDir, `${submitted.id}.json`), JSON.stringify({
      deviceId: dev.id,
      origin,
      boot: oldBoot,
      savedAt: ninetySecondsAgo,
      update: {
        id: submitted.id,
        seq: 2,
        status: 'succeeded',
        output: 'wrote expired.txt',
        result: { content: [{ type: 'text', text: 'wrote expired.txt' }] },
        boot: oldBoot
      }
    }), { mode: 0o600 });

    const env = {
      ...process.env,
      STATE_DB: db,
      PUBLIC_ORIGIN: origin,
      ALLOW_INSECURE_LOOPBACK: '1',
      PORT: String(p),
      BIND_HOST: '127.0.0.1',
      OWNER_KEY: secret(),
      GOOGLE_CLIENT_ID: 'fixture-google-client',
      GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
      RCM_RESULT_TTL_MINUTES: '1',
      RCM_LONG_POLL_MS: '5000',
      RCM_SYNC_WAIT_MS: '5000',
      RCM_AGENT_LONG_POLL_MS: '5000'
    };

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(origin + '/healthz')).ok);

    agent = start(['dist/agent.js', 'run', cfg], { env });
    const eventsFile = join(stateDir, 'client-events.jsonl');

    await until(async () => {
      const files = await readdir(pendingDir).catch(() => []);
      const evText = await readFile(eventsFile, 'utf8').catch(() => '');
      return !files.includes(`${submitted.id}.json`) && evText.includes('pending_result_expired');
    });

    const events = (await readFile(eventsFile, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    const expiredEvt = events.find(e => e.event === 'pending_result_expired' && e.taskId === submitted.id);
    const recoveredEvt = events.find(e => e.event === 'pending_result_recovered' && e.taskId === submitted.id);
    assert.ok(expiredEvt);
    assert.ok(expiredEvt.code === 'payload_purged' || expiredEvt.code === 'retention_expired', `Unexpected code: ${expiredEvt.code}`);
    assert.equal(recoveredEvt, undefined);
    assert.match(agent.output(), /Discarded buffered result.*retention window expired/i);

    const checkStore = new Store(db);
    try {
      const task = checkStore.task(submitted.id, user.id);
      assert.equal(task?.status, 'interrupted');
      assert.equal(task?.payload_purged, 1);
      assert.equal(task?.output, null);
      assert.equal(task?.mcp_result, null);
      assert.equal(checkStore.getUserPlanStatus(user.id).used, 0);
    } finally {
      checkStore.db.close();
    }
  } finally {
    await Promise.all([stop(agent), stop(gateway)]);
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('Gateway resolves tools against the explicit or session-selected device catalog instead of another device (#72)', { timeout: 45000 }, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'rcm-e2e-72-')));
  const wsA = join(temp, 'ws-a'), wsB = join(temp, 'ws-b');
  const stateA = join(temp, 'state-a'), stateB = join(temp, 'state-b');
  const cfgA = join(temp, 'agent-a.local.json'), cfgB = join(temp, 'agent-b.local.json');
  const db = join(temp, 'gateway.sqlite');
  const p = await port();
  const origin = `http://127.0.0.1:${p}`;

  let gateway, agentA, agentB, client;
  try {
    await Promise.all([
      mkdir(wsA, { recursive: true }),
      mkdir(wsB, { recursive: true }),
      mkdir(stateA, { mode: 0o700, recursive: true }),
      mkdir(stateB, { mode: 0o700, recursive: true })
    ]);
    await writeFile(join(wsA, 'hello-72.txt'), 'content-from-dev-a');
    await writeFile(cfgA, JSON.stringify({ gateway: origin, workspace: wsA, stateDir: stateA, allowInsecureLoopback: true }));
    await writeFile(cfgB, JSON.stringify({ gateway: origin, workspace: wsB, stateDir: stateB, allowInsecureLoopback: true }));

    const accessTok = secret(), dashTok = secret(), dashCsrf = secret();
    const seed = new Store(db);
    const created = seed.createGoogleUser({ sub: 'e2e-72-sub', email: 'e2e72@example.com', displayName: 'E2E 72', avatarUrl: null, adminEmails: new Set() });
    assert.equal(created.status, 'ok');
    const user = created.user;
    seed.putAuth(accessTok, 'access', 3600_000, { userId: user.id, scope: 'remote:use' });
    seed.putAuth(dashTok, 'dashboard', 3600_000, { userId: user.id, username: user.email, role: user.role, csrf: dashCsrf });
    seed.db.close();

    const env = {
      ...process.env,
      STATE_DB: db,
      PUBLIC_ORIGIN: origin,
      ALLOW_INSECURE_LOOPBACK: '1',
      PORT: String(p),
      BIND_HOST: '127.0.0.1',
      OWNER_KEY: secret(),
      GOOGLE_CLIENT_ID: 'fixture-google-client',
      GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
      RCM_LONG_POLL_MS: '5000',
      RCM_SYNC_WAIT_MS: '5000',
      RCM_AGENT_LONG_POLL_MS: '5000'
    };

    gateway = start(['dist/gateway.js'], { env });
    await until(async () => (await fetch(origin + '/healthz')).ok);

    const dashHeaders = { Cookie: `rcm_dashboard=${dashTok}`, 'X-CSRF-Token': dashCsrf, 'Content-Type': 'application/json', Origin: origin };
    const pairDevice = async (name, stateDir) => {
      const invRes = await fetch(`${origin}/manage/api/invites`, {
        method: 'POST',
        headers: dashHeaders,
        body: JSON.stringify({ name, remoteApprovalMode: 'full' })
      });
      assert.equal(invRes.status, 201);
      const { token: invite } = await invRes.json();
      const credential = secret();
      const pairRes = await fetch(`${origin}/device/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invite, credential })
      });
      assert.equal(pairRes.status, 201);
      const { id } = await pairRes.json();
      await writeFile(join(stateDir, 'identity.json'), JSON.stringify({ origin, id, credential }), { mode: 0o600 });
      return id;
    };

    const devA = await pairDevice('box-72-a', stateA);
    const devB = await pairDevice('box-72-b', stateB);

    agentA = start(['dist/agent.js', 'run', cfgA], { env });
    agentB = start(['dist/agent.js', 'run', cfgB], { env });
    await until(async () => {
      const ov = await (await fetch(origin + '/manage/api/overview', { headers: { Cookie: `rcm_dashboard=${dashTok}` } })).json();
      const a = ov.devices?.find(d => d.id === devA);
      const b = ov.devices?.find(d => d.id === devB);
      return a?.online && a?.policySyncStatus === 'synced' && b?.online && b?.policySyncStatus === 'synced';
    });

    // Restrict devB's catalog to ONLY get_config and make devB the most recently seen device
    const patchStore = new Store(db);
    try {
      const fullCat = patchStore.catalog(devA, user.id);
      const slimCat = {
        tools: fullCat.tools.filter(t => t.name === 'get_config'),
        resources: fullCat.resources
      };
      patchStore.db.prepare('INSERT OR REPLACE INTO device_catalog(device, catalog) VALUES(?, ?)').run(devB, JSON.stringify(slimCat));
      patchStore.db.prepare('UPDATE devices SET last_seen=?, seen=? WHERE id=?').run(Date.now() + 60_000, Date.now() + 60_000, devB);
    } finally {
      patchStore.db.close();
    }

    client = new Client({ name: 'e2e-72-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: jwt(accessTok) } }));

    // 1. Even though devB is most recently active and lacks read_file, explicit device_id=devA resolves against devA's catalog
    const explicitRead = await client.callTool({
      name: 'read_file',
      arguments: { device_id: devA, path: join(wsA, 'hello-72.txt') }
    });
    assert.equal(explicitRead.isError, undefined, JSON.stringify(explicitRead));
    assert.match(explicitRead.content[0].text, /content-from-dev-a/);

    // 2. Selecting devA advertises devA's tools and allows read_file without device_id
    await client.callTool({ name: 'select_device', arguments: { device_id: devA } });
    const toolsA = await client.listTools();
    assert.ok(toolsA.tools.some(t => t.name === 'read_file'));
    const sessionRead = await client.callTool({
      name: 'read_file',
      arguments: { path: join(wsA, 'hello-72.txt') }
    });
    assert.equal(sessionRead.isError, undefined);
    assert.match(sessionRead.content[0].text, /content-from-dev-a/);

    // 3. Selecting devB reflects devB's catalog and rejects read_file on devB cleanly
    await client.callTool({ name: 'select_device', arguments: { device_id: devB } });
    const toolsB = await client.listTools();
    assert.equal(toolsB.tools.some(t => t.name === 'read_file'), false);
    assert.ok(toolsB.tools.some(t => t.name === 'get_config'));
    const rejectedB = await client.callTool({
      name: 'read_file',
      arguments: { path: join(wsB, 'any.txt') }
    });
    assert.equal(rejectedB.isError, true);
    assert.match(rejectedB.content[0].text, /does not expose this tool/);
  } finally {
    await client?.close().catch(() => {});
    await Promise.all([stop(agentA), stop(agentB), stop(gateway)]);
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('Gateway logs 4xx/MCP errors by default and emits sanitized HTTP/MCP debug logs under RCM_DEBUG=1', { timeout: 30000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-e2e-debug-'));
  const db = join(temp, 'gw.sqlite');
  const p = await port();
  const origin = `http://127.0.0.1:${p}`;
  let gateway;
  let client;
  try {
    const seedStore = new Store(db);
    const uRes = seedStore.createGoogleUser({
      sub: 'e2e-dbg-u1',
      email: 'dbg1@example.com',
      displayName: 'Debug User',
      avatarUrl: null,
      adminEmails: new Set(['dbg1@example.com'])
    });
    assert.equal(uRes.status, 'ok');
    const accessTok = secret();
    seedStore.putAuth(accessTok, 'access', 3_600_000, { userId: uRes.user.id, scope: 'remote:use' });
    seedStore.db.close();

    gateway = start(['dist/gateway.js'], {
      env: {
        ...process.env,
        STATE_DB: db,
        PUBLIC_ORIGIN: origin,
        ALLOW_INSECURE_LOOPBACK: '1',
        PORT: String(p),
        BIND_HOST: '127.0.0.1',
        OWNER_KEY: secret(),
        GOOGLE_CLIENT_ID: 'fixture-google-client',
        GOOGLE_CLIENT_SECRET: 'fixture-google-secret',
        RCM_DEBUG: '1'
      }
    });
    await until(async () => (await fetch(`${origin}/readyz`)).ok);
    await fetch(`${origin}/healthz`);

    const blocked = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
        Authorization: `Bearer ${accessTok}`
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    });
    assert.equal(blocked.status, 403);

    client = new Client({ name: 'e2e-dbg-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${accessTok}` } }
    }));

    await client.listTools();
    await client.readResource({ uri: 'ui://remote-command/approval-card.html' });
    await assert.rejects(client.readResource({ uri: 'ui://remote-command/approval-card.html?secret=supersecret' }));
    await client.callTool({ name: 'list_devices', arguments: {} });
    const missingCard = await client.callTool({
      name: 'show_approval_card',
      arguments: { call_id: '11111111-1111-4111-8111-111111111111' }
    });
    assert.equal(missingCard.isError, true);

    await until(() => gateway.output().includes('MCP tool error'));
    const out = gateway.output();
    assert.match(out, /\[DEBUG\] Gateway debug logging enabled \(RCM_DEBUG=1;/);
    assert.match(out, /HTTP 403 POST \/mcp .*origin=https:\/\/evil\.example/);
    assert.match(out, /\[DEBUG\] MCP tools\/list /);
    assert.match(out, /\[DEBUG\] MCP resources\/read ok .*uri=ui:\/\/remote-command\/approval-card\.html/);
    assert.match(out, /MCP resource error .*uri=ui:\/\/remote-command\/approval-card\.html/);
    assert.match(out, /MCP tool error .*tool=show_approval_card/);
    assert.equal(out.includes('HTTP 200 GET /healthz'), false);
    assert.equal(out.includes('HTTP 200 GET /readyz'), false);
    assert.equal(out.includes(accessTok), false);
    assert.equal(out.includes('supersecret'), false);
  } finally {
    await client?.close().catch(() => {});
    await stop(gateway);
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
});
