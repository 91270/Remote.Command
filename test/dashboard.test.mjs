import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { Dashboard } from '../dist/dashboard.js';
import { GoogleAuth, sanitizeReturnTo } from '../dist/google-auth.js';
import { OAuth } from '../dist/oauth.js';
import { RateLimiter } from '../dist/rate-limit.js';
import { Store } from '../dist/store.js';
import { secret, hash, projectVersion } from '../dist/protocol.js';

test('management dashboard Google session auth, CSRF, pairing, rename, tasks, audit, revocation and logout', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-dashboard-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const created = store.createGoogleUser({
    sub: 'sub-dashboard-admin',
    email: 'admin@example.com',
    displayName: 'Admin',
    avatarUrl: null,
    adminEmails: new Set()
  });
  assert.equal(created.status, 'ok');
  const admin = created.user;
  let dashboard;
  const server = createServer(async (req, res) => {
    try {
      if (!await dashboard.route(req, res, new URL(req.url, origin))) res.writeHead(404).end();
    } catch { res.writeHead(500).end('Internal failure'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const verifications = [];
  dashboard = new Dashboard(store, { origin }, { preview(code) {
    if (code === 'ABCD-EFGH') return { deviceName: 'Desktop device', expiresAt: '2026-11-18T10:10:00Z' };
  }, verify(code, name, caps, approve) {
    if (code !== 'ABCD-EFGH') throw new Error('Unknown device code.');
    verifications.push({ code, name, caps, approve });
    return { status: approve ? 'approved' : 'denied', deviceName: name || 'Desktop device' };
  } });
  let cookie = '', csrf = '';
  const request = (path, data, overrides = {}) => fetch(origin + '/manage' + path, {
    ...(data !== undefined && { method: 'POST', body: JSON.stringify(data) }),
    headers: { ...(data !== undefined && { Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }),
      ...(cookie && { Cookie: cookie }), ...overrides }
  });
  try {
    const landing = await fetch(origin + '/');
    assert.equal(landing.status, 200);
    const landingHtml = await landing.text();
    assert.match(landingHtml, /Remote\.Command/);
    assert.match(landingHtml, /<link rel="icon" href="\/favicon\.svg"/);
    assert.match(landingHtml, /<link rel="icon" href="\/icon\.png"/);
    assert.equal(landingHtml.includes('/healthz'), false);
    assert.match(landing.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal((await fetch(origin + '/assets/landing.css')).status, 200);
    assert.equal((await fetch(origin + '/assets/landing.js')).status, 200);
    for (const [iconPath, expectedType, checkBytes] of [
      ['/favicon.ico', 'image/x-icon', buf => buf.subarray(0, 4).toString('hex') === '00000100'],
      ['/favicon.svg', 'image/svg+xml', buf => buf.toString('utf8').includes('<svg')],
      ['/icon.png', 'image/png', buf => buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && buf.readUInt32BE(16) === 256 && buf.readUInt32BE(20) === 256],
      ['/apple-touch-icon.png', 'image/png', buf => buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && buf.readUInt32BE(16) === 256 && buf.readUInt32BE(20) === 256]
    ]) {
      const iconRes = await fetch(origin + iconPath);
      assert.equal(iconRes.status, 200, `${iconPath} should return 200`);
      assert.equal(iconRes.headers.get('content-type'), expectedType);
      const etag = iconRes.headers.get('etag');
      assert.ok(etag, `${iconPath} should set ETag`);
      if (expectedType === 'image/svg+xml') {
        assert.equal(iconRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
      }
      const iconBuf = Buffer.from(await iconRes.arrayBuffer());
      assert.equal(checkBytes(iconBuf), true, `${iconPath} should return valid asset bytes`);
      const notModified = await fetch(origin + iconPath, { headers: { 'If-None-Match': etag } });
      assert.equal(notModified.status, 304, `${iconPath} should honor If-None-Match`);
    }
    const page = await request('');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<title[^>]*>Remote\.Command · 控制台<\/title>/);
    assert.match(html, /<link rel="icon" href="\/favicon\.svg"/);
    assert.match(html, /<link rel="icon" href="\/icon\.png"/);
    assert.match(html, /id="google-login-btn"/);
    assert.doesNotMatch(html, /type="password"/);
    assert.doesNotMatch(html, /password-login-fields/);
    assert.match(html, /id="device-start-ps"/);
    assert.match(html, /id="device-start-sh"/);
    assert.match(html, /id="prompt-library"/);
    assert.match(html, /data-prompt-cat="inspect"/);
    assert.match(html, /data-prompt-cat="files"/);
    assert.match(html, /data-prompt-cat="debug"/);
    assert.match(html, /data-prompt-cat="ops"/);
    assert.match(html, /id="chatgpt-troubleshoot"/);
    assert.match(html, /id="chatgpt-custom-instructions"/);
    assert.match(html, /id="usage-top-tools"/);
    assert.match(html, /id="usage-devices"/);
    assert.match(html, /id="usage-success-rate"/);
    assert.match(html, /id="usage-avg-duration"/);
    assert.match(html, /id="task-purged-notice"/);
    assert.match(html, /id="redeem-form"/);
    assert.match(html, /id="redeem-code-input"/);
    assert.match(html, /id="panel-admin-overview"/);
    assert.match(html, /id="panel-admin-users"/);
    assert.match(html, /id="panel-admin-codes"/);
    assert.match(html, /id="panel-admin-fleet"/);
    assert.match(html, /id="panel-admin-policy"/);
    assert.match(html, /class="tasks-table"/);
    assert.match(html, /class="audit-table"/);
    assert.match(html, /id="device-install-service"/);
    assert.match(html, /id="download-device-cmd"/);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    const dashboardCssRes = await request('/assets/dashboard.css');
    assert.equal(dashboardCssRes.status, 200);
    const dashboardCss = await dashboardCssRes.text();
    assert.equal(dashboardCss.includes('grid-template-columns: minmax(0, 1fr)'), true);
    assert.equal(dashboardCss.includes('overflow-wrap: anywhere'), true);
    assert.equal(dashboardCss.includes('.audit-details'), true);
    assert.equal(dashboardCss.includes('repeat(3, minmax(0, 1fr))'), true);
    for (const name of ['tokens.css', 'components.css']) {
      const asset = await request('/assets/' + name);
      assert.equal(asset.status, 200);
      assert.match(asset.headers.get('content-type'), /text\/css/);
      assert.ok(landingHtml.includes('/manage/assets/' + name) && html.includes('/manage/assets/' + name));
      assert.match(await asset.text(), name === 'tokens.css' ? /--control: 44px/ : /:focus-visible/);
    }
    assert.equal(dashboardCss.includes('.toast-floating'), true);
    for (const deadCss of ['.approval-select', '.policy-controls-grid', '.policy-cap-row', '.offline-troubleshoot', '.admin-quick-grid']) {
      assert.equal(dashboardCss.includes(deadCss), false, `dashboard.css retains dead selector ${deadCss}`);
    }
    const themeInitRes = await request('/assets/theme-init.js');
    assert.equal(themeInitRes.status, 200);
    assert.match(themeInitRes.headers.get('content-type') || '', /javascript/);
    const jsPaths = [
      '/assets/i18n.js',
      '/assets/locales/zh-CN.js',
      '/assets/locales/en.js',
      '/assets/dashboard.js',
      '/assets/dashboard/state.js',
      '/assets/dashboard/core.js',
      '/assets/dashboard/devices.js',
      '/assets/dashboard/usage.js',
      '/assets/dashboard/tasks.js',
      '/assets/dashboard/admin.js'
    ];
    let combinedJs = '';
    for (const jsPath of jsPaths) {
      const modRes = await request(jsPath);
      assert.equal(modRes.status, 200, `${jsPath} should return 200`);
      assert.match(modRes.headers.get('content-type') || '', /javascript/);
      combinedJs += '\n' + await modRes.text();
    }
    for (const key of ['renderPromptLibrary', 'inspect', 'files', 'debug', 'ops', 'updateDeviceStartCommands', '--install-service', 'install.ps1?service=1', 'download-device-cmd', '/install/remote-windows.cmd', 'renderDevicePolicyDrawer', 'expandedPolicyDevices', 'allowedDirectories', 'blockedCommands', 'evaluateDeviceVersion', 'version-outdated', 'remote-command upgrade', 'approval-dropdown', 'approval-trigger', 'approval-option', 'remoteApprovalModeOptions', 'advanced-settings-box', 'remote-approval-outside']) {
      assert.equal(combinedJs.includes(key), true, `dashboard modules missing ${key}`);
    }
    for (const removed of ['gateway-health-pill', '设备能力限制', '本机终端确认', 'capabilityProfiles', 'approvalModeLabels']) {
      assert.equal(html.includes(removed), false, `html unexpectedly contains ${removed}`);
      assert.equal(combinedJs.includes(removed), false, `dashboard modules unexpectedly contain ${removed}`);
    }
    assert.equal(dashboardCss.includes('.approval-dropdown'), true);
    assert.equal(dashboardCss.includes('.approval-menu'), true);
    assert.equal(dashboardCss.includes('.version-outdated'), true);
    assert.equal(combinedJs.includes('innerHTML'), false);
    assert.equal(combinedJs.includes('/manage/api/login'), false);
    const authConfig = await (await request('/api/auth-config')).json();
    assert.deepEqual(authConfig, {
      googleEnabled: true,
      registrationMode: 'invite_only',
      initialized: true
    });
    assert.equal((await request('/api/overview')).status, 401);
    assert.equal((await request('/api/devices/revoke-all', {})).status, 401);
    assert.equal((await request('/api/login', { username: 'admin', password: 'wrong123' })).status, 401);
    const sessionToken = secret();
    csrf = secret();
    store.putAuth(sessionToken, 'dashboard', 3600000, {
      csrf,
      userId: admin.id,
      username: admin.email,
      role: admin.role
    });
    cookie = `rcm_dashboard=${sessionToken}`;
    assert.equal(store.db.prepare("SELECT kind FROM auth").get().kind, 'dashboard');
    assert.equal(store.db.prepare('SELECT digest FROM auth').get().digest, hash(sessionToken));
    assert.equal((await request('/api/login', { username: 'admin', password: 'wrong123' })).status, 404);
    const overview = await (await request('/api/overview')).json();
    assert.equal(overview.devices.length, 0);
    assert.equal(overview.totalCalls, 0);
    assert.equal(overview.gatewayVersion, projectVersion);
    const redeemErrEn = await request('/api/plan/redeem', { code: 'NONEXISTENT-CODE' }, { Cookie: `${cookie}; rcm_lang=en` });
    assert.equal(redeemErrEn.status, 400);
    assert.deepEqual(await redeemErrEn.json(), { error: 'Invalid redeem code. Check the code and try again.', code: 'invalid' });
    const redeemErrZh = await request('/api/plan/redeem', { code: 'NONEXISTENT-CODE' }, { Cookie: `${cookie}; rcm_lang=zh-CN` });
    assert.equal(redeemErrZh.status, 400);
    assert.deepEqual(await redeemErrZh.json(), { error: '兑换码无效，请核对后重试。', code: 'invalid' });
    const inviteData = { name: 'Laptop', capabilities: ['read', 'write'] };
    assert.equal((await request('/api/invites', inviteData, { 'X-CSRF-Token': secret() })).status, 403);
    assert.equal((await request('/api/invites', { ...inviteData, capabilities: ['read', 'read'] })).status, 400);
    const verification = { user_code: 'ABCD-EFGH', capabilities: ['read', 'write'], approve: true };
    assert.equal((await request('/api/device-preview', { user_code: verification.user_code }, { 'X-CSRF-Token': secret() })).status, 403);
    const preview = await request('/api/device-preview', { user_code: verification.user_code });
    assert.deepEqual(await preview.json(), { deviceName: 'Desktop device', expiresAt: '2026-11-18T10:10:00Z' });
    assert.equal(verifications.length, 0);
    assert.equal((await request('/api/device-preview', { user_code: 'UNKN-OWNX' })).status, 404);
    assert.equal((await request('/api/device-verify', verification, { 'X-CSRF-Token': secret() })).status, 403);
    assert.equal((await request('/api/device-verify', { ...verification, user_code: 'UNKN-OWNX' })).status, 400);
    assert.equal((await request('/api/device-verify', verification)).status, 200);
    assert.deepEqual(verifications[0], { code: 'ABCD-EFGH', name: undefined, caps: ['read', 'write'], approve: true });
    assert.equal((await request('/api/device-verify', { ...verification, approve: false })).status, 200);
    assert.equal(verifications[1].approve, false);
    const invitation = await request('/api/invites', inviteData);
    assert.equal(invitation.status, 201);
    const { token } = await invitation.json();
    const credential = secret();
    const paired = store.pair(token, credential);
    assert.ok(paired);
    store.sync(paired.id, randomUUID(), 'linux', []);
    assert.equal((await request('/api/devices/' + paired.id + '/rename', { name: 'Build machine' })).status, 200);
    assert.equal(store.devices()[0].name, 'Build machine');
    const task = store.submit(paired.id, 'dc_call', { tool: 'read_file', arguments: { path: 'hello.txt' } });
    const listed = await (await request('/api/tasks?device=' + paired.id)).json();
    assert.equal(listed.tasks[0].id, task.id);
    assert.equal(Object.hasOwn(listed.tasks[0], 'output'), false);
    assert.equal((await request('/api/tasks/' + task.id + '/cancel', {})).status, 200);
    const cancelled = await (await request('/api/tasks/' + task.id)).json();
    assert.equal(cancelled.status, 'cancelled');
    assert.match(cancelled.output, /Cancelled before dispatch/);
    assert.equal((await request('/api/devices/' + paired.id + '/revoke', {})).status, 200);
    assert.equal(store.devices()[0].revoked, true);
    assert.equal((await request('/api/devices/' + paired.id + '/rename', { name: 'Again' })).status, 404);
    const secondCredential = secret();
    const second = store.pair(store.invite('Second', ['read']), secondCredential);
    store.sync(second.id, randomUUID(), 'linux', []);
    const thirdCredential = secret();
    const third = store.pair(store.invite('Third', ['read']), thirdCredential);
    const pendingTask = store.submit(second.id, 'dc_call', { tool: 'read_file', arguments: { path: 'pending.txt' } });
    const pendingInvite = store.invite('Pending', ['read']);
    store.db.prepare('INSERT INTO auth VALUES(?,?,?,?)').run(hash(secret()), 'device-enrollment', Date.now() + 60000, '{}');
    store.db.prepare('INSERT INTO auth VALUES(?,?,?,?)').run(hash(secret()), 'access', Date.now() + 60000, '{}');
    assert.equal((await request('/api/devices/revoke-all', {}, { 'X-CSRF-Token': secret() })).status, 403);
    assert.equal((await request('/api/devices/revoke-all', {}, { Origin: 'https://elsewhere.example' })).status, 403);
    const revoked = await request('/api/devices/revoke-all', {});
    assert.equal(revoked.status, 200);
    assert.deepEqual(await revoked.json(), { revokedDevices: 2, invalidatedPairings: 2 });
    assert.equal(store.deviceByToken(secondCredential), undefined);
    assert.equal(store.deviceByToken(thirdCredential), undefined);
    assert.equal(store.devices().find(device => device.id === third.id).revoked, true);
    assert.equal(store.pair(pendingInvite, secret()), undefined);
    assert.equal(store.task(pendingTask.id).status, 'interrupted');
    assert.equal(store.task(task.id).status, 'cancelled');
    assert.equal((await request('/api/session')).status, 200);
    assert.equal(Number(store.db.prepare("SELECT count(*) AS n FROM auth WHERE kind='access'").get().n), 1);
    assert.deepEqual(await (await request('/api/devices/revoke-all', {})).json(), { revokedDevices: 0, invalidatedPairings: 0 });
    assert.equal((await request('/api/oauth/revoke', {})).status, 200);
    assert.equal(Number(store.db.prepare("SELECT count(*) AS n FROM auth WHERE kind='access'").get().n), 0);
    const audit = await (await request('/api/audit')).json();
    const serialized = JSON.stringify(audit);
    assert.match(serialized, /devices_revoked_all/);
    for (const sensitive of [token, credential, csrf]) assert.equal(serialized.includes(sensitive), false);
    assert.equal((await request('/api/logout', {})).status, 200);
    assert.equal((await request('/api/session')).status, 401);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('dashboard lists connected OAuth clients, tracks per-tenant activity, binds refresh tokens, and revokes per client', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-oauth-clients-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const staticClientId = 'static_mcp_client_1';
  const staticClientSecret = secret();
  const staticRedirect = 'https://chatgpt.com/static_connector_cb';
  let dashboard;
  let oauth;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      if (url.pathname === '/probe-mcp') {
        const auth = oauth.authenticateAccess(req);
        if (!auth) {
          oauth.challenge(res);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, userId: auth.userId ?? null }));
        return;
      }
      if (await oauth.route(req, res, url)) return;
      if (await dashboard.route(req, res, url)) return;
      res.writeHead(404).end();
    } catch {
      res.writeHead(500).end('Internal failure');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  oauth = new OAuth(store, {
    origin,
    ownerKey: secret(),
    clientId: staticClientId,
    clientSecret: staticClientSecret,
    redirects: new Set([staticRedirect]),
    googleEnabled: true
  });
  dashboard = new Dashboard(store, { origin, googleEnabled: true });

  const mintSession = user => {
    const token = secret();
    const csrf = secret();
    store.putAuth(token, 'dashboard', 3600000, {
      csrf,
      userId: user.id,
      username: user.email ?? user.username,
      role: user.role
    });
    const cookie = `rcm_dashboard=${token}`;
    const apiReq = (path, data, overrides = {}) => fetch(origin + '/manage' + path, {
      ...(data !== undefined && { method: 'POST', body: JSON.stringify(data) }),
      headers: {
        Cookie: cookie,
        ...(data !== undefined && { Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }),
        ...overrides
      }
    });
    return { cookie, csrf, apiReq };
  };

  const authorizeWithSession = async (cookie, clientId, clientSecret, redirectUri) => {
    const verifier = secret() + secret();
    const challenge = hash(verifier);
    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'st-' + secret().slice(0, 8),
      resource: origin + '/mcp',
      scope: 'remote:use'
    });
    const getRes = await fetch(origin + '/oauth/authorize?' + query.toString(), {
      headers: { Cookie: cookie }
    });
    assert.equal(getRes.status, 200);
    const html = await getRes.text();
    const hiddenInputs = [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]+)">/g)];
    const formData = new URLSearchParams();
    for (const [, k, v] of hiddenInputs) formData.set(k, v);
    assert.equal(formData.get('session_auth'), '1');

    const postRes = await fetch(origin + '/oauth/authorize', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookie
      },
      body: formData
    });
    assert.equal(postRes.status, 303);
    const code = new URL(postRes.headers.get('location')).searchParams.get('code');
    assert.ok(code);

    const tokenRes = await fetch(origin + '/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: verifier,
        resource: origin + '/mcp'
      })
    });
    assert.equal(tokenRes.status, 200);
    return tokenRes.json();
  };

  try {
    const aliceRes = store.createGoogleUser({
      sub: 'sub-alice-oauth',
      email: 'alice@example.com',
      displayName: 'Alice',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(aliceRes.status, 'ok');
    const invite = store.createRegistrationInvite(aliceRes.user.id, { maxUses: 1 });
    const bobRes = store.createGoogleUser({
      sub: 'sub-bob-oauth',
      email: 'bob@example.com',
      displayName: 'Bob',
      avatarUrl: null,
      adminEmails: new Set(),
      inviteCode: invite.code
    });
    assert.equal(bobRes.status, 'ok');

    const alice = mintSession(aliceRes.user);
    const bob = mintSession(bobRes.user);

    const regChatGPT = await (await fetch(origin + '/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT',
        redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect']
      })
    })).json();
    const regCodex = await (await fetch(origin + '/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Codex',
        redirect_uris: ['http://127.0.0.1:4567/callback']
      })
    })).json();

    const aliceChatGPT = await authorizeWithSession(
      alice.cookie,
      regChatGPT.client_id,
      regChatGPT.client_secret,
      'https://chatgpt.com/connector_platform_oauth_redirect'
    );
    const aliceCodex = await authorizeWithSession(
      alice.cookie,
      regCodex.client_id,
      regCodex.client_secret,
      'http://127.0.0.1:4567/callback'
    );
    const aliceStatic = await authorizeWithSession(
      alice.cookie,
      staticClientId,
      staticClientSecret,
      staticRedirect
    );

    const list1 = await (await alice.apiReq('/api/oauth/clients')).json();
    assert.equal(list1.clients.length, 3);
    const chatgptEntry1 = list1.clients.find(c => c.clientId === regChatGPT.client_id);
    const codexEntry1 = list1.clients.find(c => c.clientId === regCodex.client_id);
    const staticEntry1 = list1.clients.find(c => c.clientId === staticClientId);
    assert.equal(chatgptEntry1.clientName, 'ChatGPT');
    assert.deepEqual(chatgptEntry1.redirectOrigins, ['https://chatgpt.com']);
    assert.equal(chatgptEntry1.activeSessions, 1);
    assert.ok(chatgptEntry1.authorizedAt);
    assert.ok(chatgptEntry1.lastActiveAt);
    assert.ok(chatgptEntry1.expiresAt);
    assert.equal(codexEntry1.clientName, 'Codex');
    assert.deepEqual(codexEntry1.redirectOrigins, ['http://127.0.0.1:4567']);
    assert.equal(staticEntry1.clientName, 'Configured MCP Client');
    assert.deepEqual(staticEntry1.redirectOrigins, ['https://chatgpt.com']);

    // Activity via Bearer call updates lastActiveAt while keeping authorizedAt stable
    await new Promise(r => setTimeout(r, 20));
    const probeRes = await fetch(origin + '/probe-mcp', {
      headers: { Authorization: `Bearer ${aliceChatGPT.access_token}` }
    });
    assert.equal(probeRes.status, 200);
    assert.equal((await probeRes.json()).userId, aliceRes.user.id);

    // Refresh updates lastActiveAt for Codex while keeping authorizedAt constant
    await new Promise(r => setTimeout(r, 20));
    const wrongRefresh = await fetch(origin + '/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: aliceChatGPT.refresh_token,
        client_id: regCodex.client_id,
        client_secret: regCodex.client_secret,
        resource: origin + '/mcp'
      })
    });
    assert.equal(wrongRefresh.status, 400);
    assert.equal((await wrongRefresh.json()).error, 'invalid_grant');

    const codexRefreshedRes = await fetch(origin + '/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: aliceCodex.refresh_token,
        client_id: regCodex.client_id,
        client_secret: regCodex.client_secret,
        resource: origin + '/mcp'
      })
    });
    assert.equal(codexRefreshedRes.status, 200);
    const codexRefreshed = await codexRefreshedRes.json();

    const list2 = await (await alice.apiReq('/api/oauth/clients')).json();
    const chatgptEntry2 = list2.clients.find(c => c.clientId === regChatGPT.client_id);
    const codexEntry2 = list2.clients.find(c => c.clientId === regCodex.client_id);
    assert.equal(chatgptEntry2.authorizedAt, chatgptEntry1.authorizedAt);
    assert.ok(Date.parse(chatgptEntry2.lastActiveAt) > Date.parse(chatgptEntry1.lastActiveAt));
    assert.equal(codexEntry2.authorizedAt, codexEntry1.authorizedAt);
    assert.ok(Date.parse(codexEntry2.lastActiveAt) > Date.parse(codexEntry1.lastActiveAt));

    // OAuth authorize GET exposes deny option and POST with decision=deny redirects with error=access_denied
    const denyQuery = new URLSearchParams({
      client_id: regChatGPT.client_id,
      redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      response_type: 'code',
      code_challenge: hash(secret() + secret()),
      code_challenge_method: 'S256',
      state: 'st-deny-check',
      resource: origin + '/mcp',
      scope: 'remote:use'
    });
    const denyGetRes = await fetch(origin + '/oauth/authorize?' + denyQuery.toString(), {
      headers: { Cookie: bob.cookie }
    });
    assert.equal(denyGetRes.status, 200);
    const denyHtml = await denyGetRes.text();
    assert.match(denyHtml, /value="deny"/);
    assert.match(denyHtml, /theme-init\.js/);
    const denyHidden = [...denyHtml.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]+)">/g)];
    const denyForm = new URLSearchParams();
    for (const [, k, v] of denyHidden) denyForm.set(k, v);
    denyForm.set('decision', 'deny');
    const denyPostRes = await fetch(origin + '/oauth/authorize', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: bob.cookie },
      body: denyForm
    });
    assert.equal(denyPostRes.status, 303);
    const denyRedirect = new URL(denyPostRes.headers.get('location'));
    assert.equal(denyRedirect.searchParams.get('error'), 'access_denied');
    assert.equal(denyRedirect.searchParams.get('state'), 'st-deny-check');
    assert.equal(denyRedirect.searchParams.get('iss'), origin);
    assert.ok(store.recentAudit(20).some(a => a.event === 'oauth_denied'));

    // Bob authorizes shared ChatGPT client
    const bobChatGPT = await authorizeWithSession(
      bob.cookie,
      regChatGPT.client_id,
      regChatGPT.client_secret,
      'https://chatgpt.com/connector_platform_oauth_redirect'
    );
    const bobList1 = await (await bob.apiReq('/api/oauth/clients')).json();
    assert.deepEqual(bobList1.clients.map(c => c.clientId), [regChatGPT.client_id]);

    // Alice activity on shared ChatGPT does not bleed into Bob's lastActiveAt
    await new Promise(r => setTimeout(r, 20));
    assert.equal((await fetch(origin + '/probe-mcp', {
      headers: { Authorization: `Bearer ${aliceChatGPT.access_token}` }
    })).status, 200);
    const bobList2 = await (await bob.apiReq('/api/oauth/clients')).json();
    assert.equal(bobList2.clients[0].lastActiveAt, bobList1.clients[0].lastActiveAt);

    // Bob cannot revoke Alice's Codex client
    assert.equal((await bob.apiReq(`/api/oauth/clients/${regCodex.client_id}/revoke`, {})).status, 404);

    // Validation & CSRF/Origin guards on per-client revoke
    assert.equal((await alice.apiReq(`/api/oauth/clients/${regChatGPT.client_id}/revoke`, {}, { 'X-CSRF-Token': secret() })).status, 403);
    assert.equal((await alice.apiReq(`/api/oauth/clients/${regChatGPT.client_id}/revoke`, {}, { Origin: 'https://elsewhere.example' })).status, 403);
    assert.equal((await alice.apiReq('/api/oauth/clients/bad!id/revoke', {})).status, 400);
    assert.equal((await alice.apiReq('/api/oauth/clients/unknown_client_id/revoke', {})).status, 404);

    // Bob revokes shared ChatGPT -> invalidates only Bob's tokens; Alice stays valid
    const bobRevoke = await bob.apiReq(`/api/oauth/clients/${regChatGPT.client_id}/revoke`, {});
    assert.equal(bobRevoke.status, 200);
    assert.deepEqual(await bobRevoke.json(), { ok: true, revokedTokens: 2 });
    assert.equal((await (await bob.apiReq('/api/oauth/clients')).json()).clients.length, 0);
    assert.equal((await fetch(origin + '/probe-mcp', {
      headers: { Authorization: `Bearer ${bobChatGPT.access_token}` }
    })).status, 401);
    assert.equal((await fetch(origin + '/probe-mcp', {
      headers: { Authorization: `Bearer ${aliceChatGPT.access_token}` }
    })).status, 200);

    // Alice revokes ChatGPT -> invalidates Alice's ChatGPT tokens while Codex & static client stay active
    const aliceRevoke = await alice.apiReq(`/api/oauth/clients/${regChatGPT.client_id}/revoke`, {});
    assert.equal(aliceRevoke.status, 200);
    assert.deepEqual(await aliceRevoke.json(), { ok: true, revokedTokens: 2 });
    assert.equal((await alice.apiReq(`/api/oauth/clients/${regChatGPT.client_id}/revoke`, {})).status, 404);
    assert.equal((await fetch(origin + '/probe-mcp', {
      headers: { Authorization: `Bearer ${aliceChatGPT.access_token}` }
    })).status, 401);
    const aliceRefreshRevoked = await fetch(origin + '/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: aliceChatGPT.refresh_token,
        client_id: regChatGPT.client_id,
        client_secret: regChatGPT.client_secret,
        resource: origin + '/mcp'
      })
    });
    assert.equal(aliceRefreshRevoked.status, 400);
    assert.equal((await aliceRefreshRevoked.json()).error, 'invalid_grant');

    assert.equal((await fetch(origin + '/probe-mcp', {
      headers: { Authorization: `Bearer ${codexRefreshed.access_token}` }
    })).status, 200);
    assert.equal((await fetch(origin + '/probe-mcp', {
      headers: { Authorization: `Bearer ${aliceStatic.access_token}` }
    })).status, 200);

    const remainingList = await (await alice.apiReq('/api/oauth/clients')).json();
    assert.equal(remainingList.clients.length, 2);
    assert.equal(remainingList.clients.some(c => c.clientId === regChatGPT.client_id), false);

    // Audit records oauth_client_revoked without leaking tokens or secrets
    const audit = await (await alice.apiReq('/api/audit')).json();
    const revokeEvent = audit.records.find(r => r.event === 'oauth_client_revoked');
    assert.ok(revokeEvent);
    assert.equal(revokeEvent.details.clientId, regChatGPT.client_id);
    assert.equal(revokeEvent.details.clientName, 'ChatGPT');
    assert.equal(revokeEvent.details.revokedTokens, 2);
    const serializedAudit = JSON.stringify(audit);
    for (const sensitive of [
      aliceChatGPT.access_token,
      aliceChatGPT.refresh_token,
      bobChatGPT.access_token,
      regChatGPT.client_secret,
      staticClientSecret
    ]) {
      assert.equal(serializedAudit.includes(sensitive), false);
    }

    // maintain() flushes live OAuth activity cleanly
    store.maintain();
    const persistedClient = store.findOAuthClient(regCodex.client_id);
    assert.ok(persistedClient?.lastUsedAt && persistedClient.lastUsedAt > 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('dashboard deletes individual revoked devices and clears revoked devices per tenant without touching active or task records', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-clear-revoked-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const aliceRes = store.createGoogleUser({
    sub: 'sub-alice-clear',
    email: 'alice-clear@example.com',
    displayName: 'Alice',
    avatarUrl: null,
    adminEmails: new Set()
  });
  store.setRegistrationMode('open');
  const bobRes = store.createGoogleUser({
    sub: 'sub-bob-clear',
    email: 'bob-clear@example.com',
    displayName: 'Bob',
    avatarUrl: null,
    adminEmails: new Set()
  });
  assert.equal(aliceRes.status, 'ok');
  assert.equal(bobRes.status, 'ok');
  const alice = aliceRes.user;
  const bob = bobRes.user;

  const dashboard = new Dashboard(store, { origin: 'http://127.0.0.1' });
  const server = createServer(async (req, res) => {
    try {
      const origin = 'http://127.0.0.1:' + server.address().port;
      const d = new Dashboard(store, { origin });
      if (!await d.route(req, res, new URL(req.url, origin))) res.writeHead(404).end();
    } catch {
      res.writeHead(500).end('Internal failure');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;

  const sessionToken = secret();
  const csrf = secret();
  store.putAuth(sessionToken, 'dashboard', 3600000, {
    csrf,
    userId: alice.id,
    username: alice.email,
    role: alice.role
  });
  const reqAsAlice = (path, data, overrides = {}) => fetch(origin + '/manage' + path, {
    ...(data !== undefined && { method: 'POST', body: JSON.stringify(data) }),
    headers: {
      ...(data !== undefined && { Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }),
      Cookie: `rcm_dashboard=${sessionToken}`,
      ...overrides
    }
  });

  try {
    void dashboard;
    const activeDev = store.pair(store.invite('Alice-Active', ['read'], alice.id), secret());
    const revokedOne = store.pair(store.invite('Alice-Revoked-1', ['read'], alice.id), secret());
    const revokedTwo = store.pair(store.invite('Alice-Revoked-2', ['read'], alice.id), secret());
    const bobRevoked = store.pair(store.invite('Bob-Revoked', ['read'], bob.id), secret());

    // Populate retired_boots, device_catalog, and task history on revokedOne
    const bootId = randomUUID();
    store.sync(revokedOne.id, bootId, 'darwin', [], { tools: [], resources: [] });
    const oldTask = store.submit(revokedOne.id, 'dc_call', { tool: 'read_file', arguments: { path: 'a.txt' } }, alice.id);
    store.cancel(oldTask.id, alice.id);

    store.revoke(revokedOne.id, alice.id);
    store.revoke(revokedTwo.id, alice.id);
    store.revoke(bobRevoked.id, bob.id);

    // Auth & CSRF guards
    assert.equal((await fetch(origin + '/manage/api/devices/clear-revoked', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: '{}'
    })).status, 401);
    assert.equal((await reqAsAlice('/api/devices/clear-revoked', {}, { 'X-CSRF-Token': secret() })).status, 403);

    // Active device or another user's revoked device cannot be deleted
    assert.equal((await reqAsAlice(`/api/devices/${activeDev.id}/delete`, {})).status, 404);
    assert.equal((await reqAsAlice(`/api/devices/${bobRevoked.id}/delete`, {})).status, 404);

    // Delete one revoked device cleanly
    assert.equal((await reqAsAlice(`/api/devices/${revokedOne.id}/delete`, {})).status, 200);
    assert.equal(store.devices(alice.id).some(d => d.id === revokedOne.id), false);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM device_catalog WHERE device=?').get(revokedOne.id).n, 0);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM retired_boots WHERE device=?').get(revokedOne.id).n, 0);
    assert.equal(store.task(oldTask.id, alice.id)?.status, 'cancelled');

    // Deleting already-deleted device returns 404
    assert.equal((await reqAsAlice(`/api/devices/${revokedOne.id}/delete`, {})).status, 404);

    // Clear remaining revoked devices for Alice only
    const clearedRes = await reqAsAlice('/api/devices/clear-revoked', {});
    assert.equal(clearedRes.status, 200);
    assert.deepEqual(await clearedRes.json(), { ok: true, deletedDevices: 1 });

    // Alice keeps her active device; Bob keeps his revoked device
    assert.deepEqual(store.devices(alice.id).map(d => d.id), [activeDev.id]);
    assert.deepEqual(store.devices(bob.id).map(d => d.id), [bobRevoked.id]);

    // Clearing again when none left returns 0
    const clearedAgain = await (await reqAsAlice('/api/devices/clear-revoked', {})).json();
    assert.deepEqual(clearedAgain, { ok: true, deletedDevices: 0 });

    const audit = await (await reqAsAlice('/api/audit')).json();
    assert.equal(audit.records.some(r => r.event === 'device_deleted' && r.details.device === revokedOne.id), true);
    assert.equal(audit.records.some(r => r.event === 'devices_revoked_cleared' && r.details.deletedDevices === 1), true);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('dashboard sets approvalMode at invite/pairing time and switches it live per device with tenant isolation', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-approval-mode-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const aliceRes = store.createGoogleUser({ sub: 'sub-alice-am', email: 'alice-am@example.com', displayName: 'Alice', avatarUrl: null, adminEmails: new Set() });
  store.setRegistrationMode('open');
  const bobRes = store.createGoogleUser({ sub: 'sub-bob-am', email: 'bob-am@example.com', displayName: 'Bob', avatarUrl: null, adminEmails: new Set() });
  const alice = aliceRes.user;
  const bob = bobRes.user;
  const verified = [];
  const server = createServer(async (req, res) => {
    try {
      const origin = 'http://127.0.0.1:' + server.address().port;
      const d = new Dashboard(store, { origin }, {
        preview() { return undefined; },
        verify(code, name, caps, approve, userId, approvalMode) {
          verified.push({ code, approvalMode });
          return { status: 'approved', deviceName: name || 'Device' };
        }
      });
      if (!await d.route(req, res, new URL(req.url, origin))) res.writeHead(404).end();
    } catch { res.writeHead(500).end('Internal failure'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const session = user => {
    const token = secret();
    const csrf = secret();
    store.putAuth(token, 'dashboard', 3600000, { csrf, userId: user.id, username: user.email, role: user.role });
    return (path, data, overrides = {}) => fetch(origin + '/manage' + path, {
      ...(data !== undefined && { method: 'POST', body: JSON.stringify(data) }),
      headers: {
        ...(data !== undefined && { Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }),
        Cookie: `rcm_dashboard=${token}`,
        ...overrides
      }
    });
  };
  const asAlice = session(alice);
  const asBob = session(bob);
  try {
    // Pairing-time selection through device-verify
    assert.equal((await asAlice('/api/device-verify', { user_code: 'ABCD-EFGH', capabilities: ['read'], approve: true, approvalMode: 'exec-only' })).status, 200);
    assert.equal(verified[0].approvalMode, 'exec-only');
    assert.equal((await asAlice('/api/device-verify', { user_code: 'ABCD-EFGH', capabilities: ['read'], approve: true, approvalMode: 'nonsense' })).status, 400);
    assert.equal((await asAlice('/api/device-verify', { user_code: 'ABCD-EFGH', capabilities: ['read'], approve: true })).status, 200);
    assert.equal(verified[1].approvalMode, 'client');

    // Invite-time selection persists onto the paired device
    const invite = await (await asAlice('/api/invites', { name: 'Strict box', capabilities: ['read', 'write'], approvalMode: 'strict' })).json();
    assert.equal(invite.approvalMode, 'strict');
    const paired = store.pair(invite.token, secret());
    assert.equal(paired.approvalMode, 'strict');
    assert.equal(store.devices(alice.id).find(d => d.id === paired.id).approvalMode, 'strict');

    // Live switching is reflected on both the heartbeat fast path and the full sync path
    const boot = randomUUID();
    assert.equal(store.sync(paired.id, boot, 'linux', []).approvalMode, 'strict');
    assert.equal(store.sync(paired.id, boot, 'linux', []).approvalMode, 'strict');
    assert.equal((await asAlice(`/api/devices/${paired.id}/approval-mode`, { approvalMode: 'client' }, { 'X-CSRF-Token': secret() })).status, 403);
    assert.equal((await asAlice(`/api/devices/${paired.id}/approval-mode`, { approvalMode: 'bogus' })).status, 400);
    const switched = await asAlice(`/api/devices/${paired.id}/approval-mode`, { approvalMode: 'client' });
    assert.equal(switched.status, 200);
    assert.deepEqual(await switched.json(), { ok: true, approvalMode: 'client' });
    assert.equal(store.sync(paired.id, boot, 'linux', []).approvalMode, 'client');
    assert.equal(store.devices(alice.id).find(d => d.id === paired.id).approvalMode, 'client');

    // Unified device policy endpoint switches capabilities + approvalMode live on fast path too
    assert.equal((await asAlice(`/api/devices/${paired.id}/policy`, { capabilities: ['read', 'read'], approvalMode: 'client' })).status, 400);
    const readonlyPolicy = await asAlice(`/api/devices/${paired.id}/policy`, { capabilities: ['read'], approvalMode: 'client' });
    assert.equal(readonlyPolicy.status, 200);
    assert.deepEqual(await readonlyPolicy.json(), { ok: true, capabilities: ['read'], approvalMode: 'client' });
    const fastSyncReadonly = store.sync(paired.id, boot, 'linux', []);
    assert.deepEqual(fastSyncReadonly.capabilities, ['read']);
    assert.equal(fastSyncReadonly.approvalMode, 'client');

    const safePolicy = await asAlice(`/api/devices/${paired.id}/policy`, { capabilities: ['read', 'write', 'exec'], approvalMode: 'exec-only' });
    assert.equal(safePolicy.status, 200);
    const fastSyncSafe = store.sync(paired.id, boot, 'linux', []);
    assert.deepEqual(fastSyncSafe.capabilities, ['read', 'write', 'exec']);
    assert.equal(fastSyncSafe.approvalMode, 'exec-only');

    // Overview returns read-only device policy synced from Agent, while remote edits to workspace/allowedDirectories/blockedCommands are rejected
    const reportedPolicy = {
      workspace: '/Users/alice/Project',
      allowedDirectories: ['/Users/alice/Project'],
      blockedCommandsCount: 2,
      blockedCommandsPreview: ['sudo', 'dd'],
      capabilities: ['read', 'write', 'exec'],
      approvalMode: 'exec-only'
    };
    store.sync(paired.id, boot, 'linux', [], undefined, true, reportedPolicy);
    const overviewAfterPolicy = await (await asAlice('/api/overview')).json();
    const overviewDevice = overviewAfterPolicy.devices.find(d => d.id === paired.id);
    assert.equal(overviewDevice.policy.workspace, '/Users/alice/Project');
    assert.deepEqual(overviewDevice.policy.allowedDirectories, ['/Users/alice/Project']);
    assert.equal(overviewDevice.policy.blockedCommandsCount, 2);
    assert.deepEqual(overviewDevice.policy.blockedCommandsPreview, ['sudo', 'dd']);
    assert.ok(overviewDevice.policy.updatedAt);
    assert.equal((await asAlice(`/api/devices/${paired.id}/policy`, {
      capabilities: ['read'],
      approvalMode: 'client',
      workspace: '/tmp/hacked',
      allowedDirectories: ['/'],
      blockedCommands: []
    })).status, 400);

    // Tenant isolation and revoked devices
    assert.equal((await asBob(`/api/devices/${paired.id}/approval-mode`, { approvalMode: 'strict' })).status, 404);
    assert.equal((await asBob(`/api/devices/${paired.id}/policy`, { capabilities: ['read'], approvalMode: 'client' })).status, 404);
    assert.equal(store.devices(alice.id).find(d => d.id === paired.id).approvalMode, 'exec-only');
    store.revoke(paired.id, alice.id);
    assert.equal((await asAlice(`/api/devices/${paired.id}/approval-mode`, { approvalMode: 'strict' })).status, 404);
    assert.equal((await asAlice(`/api/devices/${paired.id}/policy`, { capabilities: ['read'], approvalMode: 'client' })).status, 404);

    const audit = await (await asAlice('/api/audit')).json();
    assert.equal(audit.records.some(r => r.event === 'device_approval_mode_updated' && r.details.approvalMode === 'client'), true);
    assert.equal(audit.records.some(r => r.event === 'device_policy_updated' && r.details.approvalMode === 'exec-only'), true);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('dashboard /manage/api/usage enforces tenant isolation, desensitization, and 80% monthly soft quota alerts', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-usage-api-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const aliceRes = store.createGoogleUser({ sub: 'sub-alice-u', email: 'alice-u@example.com', displayName: 'Alice', avatarUrl: null, adminEmails: new Set() });
  store.setRegistrationMode('open');
  const bobRes = store.createGoogleUser({ sub: 'sub-bob-u', email: 'bob-u@example.com', displayName: 'Bob', avatarUrl: null, adminEmails: new Set() });
  const alice = aliceRes.user;
  const bob = bobRes.user;
  const server = createServer(async (req, res) => {
    try {
      const origin = 'http://127.0.0.1:' + server.address().port;
      const d = new Dashboard(store, { origin, monthlySoftQuota: 5 });
      if (!await d.route(req, res, new URL(req.url, origin))) res.writeHead(404).end();
    } catch { res.writeHead(500).end('Internal failure'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const session = user => {
    const token = secret();
    const csrf = secret();
    store.putAuth(token, 'dashboard', 3600000, { csrf, userId: user.id, username: user.email, role: user.role });
    return path => fetch(origin + '/manage' + path, { headers: { Cookie: `rcm_dashboard=${token}` } });
  };
  const asAlice = session(alice);
  const asBob = session(bob);
  try {
    assert.equal((await fetch(origin + '/manage/api/usage')).status, 401);

    const devA = store.pair(store.invite('Alice-Mac', ['read', 'write'], alice.id), secret());
    const devB = store.pair(store.invite('Bob-PC', ['read'], bob.id), secret());
    store.sync(devA.id, randomUUID(), 'darwin', []);
    store.sync(devB.id, randomUUID(), 'win32', []);

    // 3 calls (< 80% of 5)
    for (let i = 0; i < 3; i++) {
      const task = store.submit(devA.id, 'dc_call', { tool: 'read_file', arguments: { path: `/secret/file-${i}.txt` } }, alice.id);
      store.finish(task.id, 'succeeded', `SENSITIVE_RESULT_${i}`);
    }
    const taskB = store.submit(devB.id, 'dc_call', { tool: 'list_directory', arguments: { path: '/bob' } }, bob.id);
    store.finish(taskB.id, 'failed', 'BOB_FAILURE');

    const okUsage = await (await asAlice('/api/usage')).json();
    assert.equal(okUsage.summary.monthCalls, 3);
    assert.equal(okUsage.summary.successRate30d, 100);
    assert.equal(okUsage.softQuota.status, 'ok');
    assert.equal(okUsage.softQuota.warning, false);
    assert.equal(okUsage.softQuota.blocking, false);
    const serialized = JSON.stringify(okUsage);
    assert.equal(serialized.includes('SENSITIVE_RESULT'), false);
    assert.equal(serialized.includes('/secret/file'), false);
    assert.equal(serialized.includes('BOB_FAILURE'), false);
    assert.equal(serialized.includes(devB.id), false);

    // 4th call reaches 80% soft warning threshold
    const task4 = store.submit(devA.id, 'dc_call', { tool: 'write_file', arguments: { path: '/secret/w.txt', content: 'hi' } }, alice.id);
    store.finish(task4.id, 'succeeded', 'ok');
    const warnOverview = await (await asAlice('/api/overview')).json();
    assert.equal(warnOverview.monthlyCalls, 4);
    assert.equal(warnOverview.softQuota.status, 'warning');
    assert.equal(warnOverview.softQuota.percent, 80);
    assert.equal(warnOverview.softQuota.warning, true);
    assert.equal(warnOverview.softQuota.blocking, false);

    // 5th call reaches 100% soft quota exceeded (still non-blocking)
    const task5 = store.submit(devA.id, 'dc_call', { tool: 'read_file', arguments: { path: '/secret/5.txt' } }, alice.id);
    store.finish(task5.id, 'failed', 'err');
    const exceededUsage = await (await asAlice('/api/usage')).json();
    assert.equal(exceededUsage.summary.monthCalls, 5);
    assert.equal(exceededUsage.topTools[0].toolName, 'read_file');
    assert.equal(exceededUsage.topTools[0].calls, 4);
    assert.equal(exceededUsage.deviceDistribution[0].deviceId, devA.id);
    assert.equal(exceededUsage.softQuota.status, 'exceeded');
    assert.equal(exceededUsage.softQuota.percent, 100);
    assert.equal(exceededUsage.softQuota.warning, true);
    assert.equal(exceededUsage.softQuota.blocking, false);

    // Bob's quota and usage remain isolated
    const bobUsage = await (await asBob('/api/usage')).json();
    assert.equal(bobUsage.summary.monthCalls, 1);
    assert.equal(bobUsage.summary.failedCalls30d, 1);
    assert.equal(bobUsage.softQuota.status, 'ok');
    assert.deepEqual(bobUsage.deviceDistribution.map(d => d.deviceId), [devB.id]);

    // Task detail endpoint reports payloadPurged cleanly after TTL purge without leaking prior output
    store.db.prepare('UPDATE tasks SET changed=? WHERE id=?').run(Date.now() - 45 * 60_000, task4.id);
    store.maintain(7, 90, 30, 210, 30);
    const purgedTaskRes = await asAlice('/api/tasks/' + task4.id);
    assert.equal(purgedTaskRes.status, 200);
    const purgedTask = await purgedTaskRes.json();
    assert.equal(purgedTask.id, task4.id);
    assert.equal(purgedTask.toolName, 'write_file');
    assert.equal(purgedTask.status, 'succeeded');
    assert.equal(purgedTask.payloadPurged, true);
    assert.ok(purgedTask.payloadPurgedAt);
    assert.equal(purgedTask.output, null);
    assert.equal(Object.hasOwn(purgedTask, 'result'), false);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('dashboard /manage/api/plan and /manage/api/plan/redeem enforce CSRF, rate limiting, and instant Free->Pro upgrade', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-plan-api-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const rateLimiter = new RateLimiter({ rules: { redeem_code: { max: 3, windowMs: 60_000 } } });
  const adminRes = store.createGoogleUser({ sub: 'sub-p-admin', email: 'p-admin@example.com', displayName: 'Admin', avatarUrl: null, adminEmails: new Set() });
  store.setRegistrationMode('open');
  const userRes = store.createGoogleUser({ sub: 'sub-p-user', email: 'p-user@example.com', displayName: 'User', avatarUrl: null, adminEmails: new Set() });
  const user = userRes.user;
  const server = createServer(async (req, res) => {
    try {
      const origin = 'http://127.0.0.1:' + server.address().port;
      const d = new Dashboard(store, { origin, rateLimiter });
      if (!await d.route(req, res, new URL(req.url, origin))) res.writeHead(404).end();
    } catch { res.writeHead(500).end('Internal failure'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const token = secret();
  const csrf = secret();
  store.putAuth(token, 'dashboard', 3600000, { csrf, userId: user.id, username: user.email, role: user.role });
  const callApi = (path, data, overrides = {}) => fetch(origin + '/manage' + path, {
    ...(data !== undefined && { method: 'POST', body: JSON.stringify(data) }),
    headers: {
      Cookie: `rcm_dashboard=${token}`,
      ...(data !== undefined && { Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }),
      ...overrides
    }
  });
  try {
    const plan1 = await (await callApi('/api/plan')).json();
    assert.equal(plan1.planQuota.plan, 'free');
    assert.equal(plan1.planQuota.limit, 10000);
    assert.deepEqual(plan1.redemptions, []);

    // CSRF protection
    assert.equal((await callApi('/api/plan/redeem', { code: 'PRO-AAAAA-BBBBB-CCCCC' }, { 'X-CSRF-Token': secret() })).status, 403);

    const validCode = store.createRedeemCode(adminRes.user.id, { tier: 'yearly', maxUses: 1 });

    // Invalid attempts count against rate limit
    assert.equal((await callApi('/api/plan/redeem', { code: 'PRO-BAD01-BAD02-BAD03' })).status, 400);
    assert.equal((await callApi('/api/plan/redeem', { code: 'PRO-BAD04-BAD05-BAD06' })).status, 400);

    // 3rd request succeeds and upgrades immediately
    const okRes = await callApi('/api/plan/redeem', { code: validCode.code });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.tier, 'yearly');
    assert.equal(okBody.durationDays, 365);
    assert.equal(okBody.planQuota.plan, 'pro');
    assert.ok(okBody.planQuota.planExpiresAt);
    assert.equal(okBody.redemptions.length, 1);
    assert.equal(okBody.redemptions[0].codePrefix, validCode.prefix);
    assert.equal(JSON.stringify(okBody).includes(validCode.code), false);

    // Session and overview reflect live Pro upgrade immediately
    const sessionBody = await (await callApi('/api/session')).json();
    assert.equal(sessionBody.plan, 'pro');
    assert.ok(sessionBody.planExpiresAt);
    const overviewBody = await (await callApi('/api/overview')).json();
    assert.equal(overviewBody.planQuota.plan, 'pro');

    // 4th attempt hits rate limit 429 with Retry-After
    const rlRes = await callApi('/api/plan/redeem', { code: validCode.code });
    assert.equal(rlRes.status, 429);
    assert.ok(Number(rlRes.headers.get('retry-after')) >= 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('dashboard /manage/api/admin/* strictly enforces 403 for regular users and full CRUD governance for admins', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-admin-api-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const adminRes = store.createGoogleUser({ sub: 'sub-adm-api', email: 'adm-api@example.com', displayName: 'Admin', avatarUrl: null, adminEmails: new Set() });
  store.setRegistrationMode('open');
  const userRes = store.createGoogleUser({ sub: 'sub-usr-api', email: 'usr-api@example.com', displayName: 'User', avatarUrl: null, adminEmails: new Set() });
  const admin = adminRes.user;
  const user = userRes.user;

  const server = createServer(async (req, res) => {
    try {
      const origin = 'http://127.0.0.1:' + server.address().port;
      const d = new Dashboard(store, { origin, defaultResultTtlMinutes: 30 });
      if (!await d.route(req, res, new URL(req.url, origin))) res.writeHead(404).end();
    } catch { res.writeHead(500).end('Internal failure'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;

  const mint = u => {
    const token = secret();
    const csrf = secret();
    store.putAuth(token, 'dashboard', 3600000, { csrf, userId: u.id, username: u.email, role: u.role });
    return (path, data, overrides = {}) => fetch(origin + '/manage' + path, {
      ...(data !== undefined && { method: 'POST', body: JSON.stringify(data) }),
      headers: {
        Cookie: `rcm_dashboard=${token}`,
        ...(data !== undefined && { Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }),
        ...overrides
      }
    });
  };

  let asAdmin = mint(admin);
  let asUser = mint(user);

  try {
    const userDev = store.pair(store.invite('User-Mac', ['read'], user.id), secret());
    store.sync(userDev.id, randomUUID(), 'darwin', []);

    // Regular user MUST receive 403 Forbidden on every /manage/api/admin/* route
    const forbiddenChecks = [
      ['/api/admin/overview'],
      ['/api/admin/users'],
      [`/api/admin/users/${user.id}/status`, { status: 'disabled' }],
      [`/api/admin/users/${user.id}/force-logout`, {}],
      [`/api/admin/users/${user.id}/plan`, { plan: 'pro', durationDays: 30 }],
      ['/api/admin/invites'],
      ['/api/admin/invites', { maxUses: 1 }],
      ['/api/admin/redeem-codes'],
      ['/api/admin/redeem-codes', { tier: 'monthly', count: 1 }],
      ['/api/admin/devices'],
      [`/api/admin/devices/${userDev.id}/revoke`, {}],
      ['/api/admin/audit'],
      ['/api/admin/settings'],
      ['/api/admin/settings', { registrationMode: 'closed' }]
    ];
    for (const [path, body] of forbiddenChecks) {
      const res = await asUser(path, body);
      assert.equal(res.status, 403, `Expected 403 for regular user on ${path}, got ${res.status}`);
    }

    // Admin overview & user search
    const ov = await (await asAdmin('/api/admin/overview')).json();
    assert.equal(ov.users.total, 2);
    assert.equal(ov.devices.online, 1);

    const searched = await (await asAdmin('/api/admin/users?q=usr-api')).json();
    assert.equal(searched.users.length, 1);
    assert.equal(searched.users[0].id, user.id);

    // Self-disable forbidden (400)
    assert.equal((await asAdmin(`/api/admin/users/${admin.id}/status`, { status: 'disabled' })).status, 400);

    // Disable regular user -> existing session immediately invalidates (401)
    const disableRes = await asAdmin(`/api/admin/users/${user.id}/status`, { status: 'disabled' });
    assert.equal(disableRes.status, 200);
    assert.equal((await asUser('/api/session')).status, 401);

    // Re-enable user, mint fresh session, then force-logout -> session returns 401
    assert.equal((await asAdmin(`/api/admin/users/${user.id}/status`, { status: 'active' })).status, 200);
    asUser = mint(user);
    assert.equal((await asUser('/api/session')).status, 200);
    const forceRes = await asAdmin(`/api/admin/users/${user.id}/force-logout`, {});
    assert.equal(forceRes.status, 200);
    assert.equal((await forceRes.json()).revokedSessions, 1);
    assert.equal((await asUser('/api/session')).status, 401);

    // Admin upgrades user to Pro + custom monthly quota, then downgrades back to Free
    const upRes = await asAdmin(`/api/admin/users/${user.id}/plan`, { plan: 'pro', durationDays: 90, customMonthlyQuota: 25000 });
    assert.equal(upRes.status, 200);
    assert.equal((await upRes.json()).planQuota.plan, 'pro');
    const downRes = await asAdmin(`/api/admin/users/${user.id}/plan`, { plan: 'free', customMonthlyQuota: 25000 });
    assert.equal(downRes.status, 200);
    assert.equal((await downRes.json()).planQuota.limit, 25000);

    // Registration invite create & revoke
    const invCreate = await (await asAdmin('/api/admin/invites', { note: 'qa', maxUses: 2, expiresInDays: 7 })).json();
    assert.ok(invCreate.invite.code);
    const invList = await (await asAdmin('/api/admin/invites')).json();
    assert.equal(invList.invites.length, 1);
    assert.equal(JSON.stringify(invList).includes(invCreate.invite.code), false);
    assert.equal((await asAdmin(`/api/admin/invites/${invList.invites[0].codeHash}/revoke`, {})).status, 200);

    // Batch generate 2 Pro redeem codes, revoke 1, user redeems the other
    const batch = await (await asAdmin('/api/admin/redeem-codes', { tier: 'monthly', count: 2, maxUses: 1, note: 'vip' })).json();
    assert.equal(batch.codes.length, 2);
    const codeList = await (await asAdmin('/api/admin/redeem-codes')).json();
    assert.equal(codeList.codes.length, 2);
    const targetRevoke = codeList.codes.find(c => c.prefix === batch.codes[0].prefix);
    assert.equal((await asAdmin(`/api/admin/redeem-codes/${targetRevoke.codeHash}/revoke`, {})).status, 200);

    asUser = mint(user);
    assert.equal((await asUser('/api/plan/redeem', { code: batch.codes[1].code })).status, 200);
    const codeListAfter = await (await asAdmin('/api/admin/redeem-codes')).json();
    assert.equal(codeListAfter.redemptions.length, 1);
    assert.equal(codeListAfter.redemptions[0].userEmail, 'usr-api@example.com');

    // Cross-tenant fleet device inspection & emergency revoke
    const fleet = await (await asAdmin('/api/admin/devices?status=online')).json();
    assert.equal(fleet.devices.length, 1);
    assert.equal(fleet.devices[0].ownerEmail, 'usr-api@example.com');
    assert.equal((await asAdmin(`/api/admin/devices/${userDev.id}/revoke`, {})).status, 200);
    assert.equal(store.devices(user.id)[0].revoked, true);

    // Update live system policies & check reflection in /api/auth-config and Store
    const settingsRes = await asAdmin('/api/admin/settings', { registrationMode: 'invite_only', freeMonthlyQuota: 15000, resultTtlMinutes: 10 });
    assert.equal(settingsRes.status, 200);
    assert.deepEqual(await settingsRes.json(), { registrationMode: 'invite_only', freeMonthlyQuota: 15000, resultTtlMinutes: 10 });
    assert.equal((await (await fetch(origin + '/manage/api/auth-config')).json()).registrationMode, 'invite_only');
    assert.equal(store.getResultTtlMinutes(30), 10);

    // Global audit log records admin governance actions
    const audit = await (await asAdmin('/api/admin/audit?q=admin_')).json();
    for (const ev of ['admin_user_status_updated', 'admin_user_force_logout', 'admin_user_plan_updated', 'admin_device_revoked', 'admin_system_policies_updated']) {
      assert.equal(audit.records.some(r => r.event === ev), true, `Missing audit event ${ev}`);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('dashboard tasks API and web assets distinguish known, recovered, and uncertain task outcomes', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-dashboard-outcome-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const created = store.createGoogleUser({
    sub: 'sub-outcome-dash',
    email: 'dash-outcome@example.com',
    displayName: 'Dash Outcome',
    avatarUrl: null,
    adminEmails: new Set()
  });
  assert.equal(created.status, 'ok');
  const user = created.user;
  const token = secret();
  const csrf = secret();
  store.putAuth(token, 'dashboard', 3600000, { csrf, userId: user.id, username: user.email, role: user.role });

  const server = createServer(async (req, res) => {
    try {
      const origin = 'http://127.0.0.1:' + server.address().port;
      const d = new Dashboard(store, { origin });
      if (!await d.route(req, res, new URL(req.url, origin))) res.writeHead(404).end();
    } catch { res.writeHead(500).end('Internal failure'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;

  try {
    const dev = store.pair(store.invite('Outcome-Mac', ['read', 'write'], user.id), secret());
    const boot1 = randomUUID();
    store.sync(dev.id, boot1, 'darwin', []);

    const tDisconnect = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'x.txt', content: 'x' } }, user.id);
    const tRecovered = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'y.txt', content: 'y' } }, user.id);
    store.sync(dev.id, boot1, 'darwin', []);
    store.markOffline(dev.id, boot1);

    const beforeRestartList = await (await fetch(origin + '/manage/api/tasks', { headers: { Cookie: `rcm_dashboard=${token}` } })).json();
    const beforeUncertain = beforeRestartList.tasks.find(t => t.id === tDisconnect.id);
    assert.equal(beforeUncertain.outcome.certainty, 'uncertain');
    assert.equal(beforeUncertain.outcome.recoverable, true);
    assert.equal(beforeUncertain.outcome.reason, 'disconnected');

    // Reconnect on boot2: recover tRecovered and submit a fresh task that is interrupted by a crash/restart (boot3)
    const boot2 = randomUUID();
    store.sync(dev.id, boot2, 'darwin', [
      { id: tRecovered.id, seq: 2, status: 'succeeded', boot: boot1, output: 'recovered y' }
    ]);
    const tUncertain = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'z.txt', content: 'z' } }, user.id);
    store.sync(dev.id, boot2, 'darwin', []);
    const boot3 = randomUUID();
    store.sync(dev.id, boot3, 'darwin', []);

    const listRes = await (await fetch(origin + '/manage/api/tasks', { headers: { Cookie: `rcm_dashboard=${token}` } })).json();
    const itemUncertain = listRes.tasks.find(t => t.id === tUncertain.id);
    const itemRecovered = listRes.tasks.find(t => t.id === tRecovered.id);
    assert.equal(itemUncertain.outcome.certainty, 'uncertain');
    assert.equal(itemUncertain.outcome.recoverable, false);
    assert.equal(itemUncertain.outcome.reason, 'agent_restarted');
    assert.equal(itemRecovered.outcome.certainty, 'known');
    assert.equal(itemRecovered.outcome.recovered, true);

    const detailUncertain = await (await fetch(origin + `/manage/api/tasks/${tUncertain.id}`, {
      headers: { Cookie: `rcm_dashboard=${token}` }
    })).json();
    assert.equal(detailUncertain.outcome.certainty, 'uncertain');
    assert.match(detailUncertain.outcome.advisory, /Check the target file/i);

    const [indexHtml, dashJs, tasksJs, i18nJs, zhLocaleJs, dashCss] = await Promise.all([
      readFile('web/index.html', 'utf8'),
      readFile('web/dashboard.js', 'utf8'),
      readFile('web/dashboard/tasks.js', 'utf8'),
      readFile('web/i18n.js', 'utf8'),
      readFile('web/locales/zh-CN.js', 'utf8'),
      readFile('web/dashboard.css', 'utf8')
    ]);
    const combinedTaskUiJs = dashJs + '\n' + tasksJs + '\n' + i18nJs + '\n' + zhLocaleJs;
    assert.match(indexHtml, /id="task-outcome-notice"/);
    assert.match(indexHtml, /id="refresh-task-detail"/);
    assert.match(indexHtml, /id="remote-approval-dialog"/);
    assert.match(indexHtml, /id="remote-approval-outside"/);
    assert.match(indexHtml, /id="verify-workspace"/);
    assert.match(indexHtml, /三种审批方式分别是如何工作的/);
    assert.doesNotMatch(indexHtml, /gateway-health-pill/);
    assert.match(combinedTaskUiJs, /renderTaskStatusCell/);
    assert.match(combinedTaskUiJs, /结果未确认/);
    assert.match(combinedTaskUiJs, /结果无法确认/);
    assert.match(combinedTaskUiJs, /结果已恢复/);
    assert.match(dashCss, /\.pill\.uncertain/);
    assert.match(dashCss, /\.pill\.recovered/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('dashboard caches static assets with ETag/304/gzip and isolates per-tenant dashboard_user rate limits', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-dash-cache-rl-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const u1Res = store.createGoogleUser({ sub: 'sub-d-1', email: 'u1@example.com', displayName: 'U1', avatarUrl: null, adminEmails: new Set() });
  assert.equal(u1Res.status, 'ok');
  store.setRegistrationMode('open');
  const u2Res = store.createGoogleUser({ sub: 'sub-d-2', email: 'u2@example.com', displayName: 'U2', avatarUrl: null, adminEmails: new Set() });
  assert.equal(u2Res.status, 'ok');
  const u1 = u1Res.user;
  const u2 = u2Res.user;
  const tok1 = secret(), tok2 = secret();
  store.putAuth(tok1, 'dashboard', 3600000, { csrf: secret(), userId: u1.id, username: u1.email, role: u1.role });
  store.putAuth(tok2, 'dashboard', 3600000, { csrf: secret(), userId: u2.id, username: u2.email, role: u2.role });
  const limiter = new RateLimiter({ rules: { dashboard_user: { max: 2, windowMs: 60_000 } } });

  let origin = '';
  let dash;
  const server = createServer(async (req, res) => {
    try {
      if (!await dash.route(req, res, new URL(req.url, origin))) res.writeHead(404).end();
    } catch { res.writeHead(500).end('Internal failure'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  dash = new Dashboard(store, { origin, rateLimiter: limiter });

  try {
    const jsRes = await fetch(origin + '/manage/assets/dashboard.js');
    assert.equal(jsRes.status, 200);
    const etag = jsRes.headers.get('etag');
    assert.ok(etag);
    assert.equal(jsRes.headers.get('cache-control'), 'public, no-cache');
    assert.match(jsRes.headers.get('vary') ?? '', /Accept-Encoding/);
    const rawJs = await jsRes.text();

    const notModified = await fetch(origin + '/manage/assets/dashboard.js', { headers: { 'If-None-Match': etag } });
    assert.equal(notModified.status, 304);
    await notModified.body?.cancel();

    const { request } = await import('node:http');
    const gzBytes = await new Promise((resolve, reject) => {
      const r = request(origin + '/manage/assets/dashboard.js', { headers: { 'Accept-Encoding': 'gzip' } }, resp => {
        assert.equal(resp.statusCode, 200);
        assert.equal(resp.headers['content-encoding'], 'gzip');
        const chunks = [];
        resp.on('data', c => chunks.push(c));
        resp.on('end', () => resolve(Buffer.concat(chunks)));
      });
      r.on('error', reject);
      r.end();
    });
    assert.equal(gunzipSync(gzBytes).toString('utf8'), rawJs);

    assert.equal((await fetch(origin + '/manage/api/overview', { headers: { Cookie: `rcm_dashboard=${tok1}` } })).status, 200);
    assert.equal((await fetch(origin + '/manage/api/overview', { headers: { Cookie: `rcm_dashboard=${tok1}` } })).status, 200);
    const limited = await fetch(origin + '/manage/api/overview', { headers: { Cookie: `rcm_dashboard=${tok1}` } });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);

    assert.equal((await fetch(origin + '/manage/api/overview', { headers: { Cookie: `rcm_dashboard=${tok2}` } })).status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('dashboard remote approval API, orthogonal mode switching, rule deletion, and /device/start workspace preview', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-dash-remote-approval-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const aliceRes = store.createGoogleUser({ sub: 'sub-ra-alice', email: 'ra-alice@example.com', displayName: 'Alice', avatarUrl: null, adminEmails: new Set() });
  assert.equal(aliceRes.status, 'ok');
  store.setRegistrationMode('open');
  const bobRes = store.createGoogleUser({ sub: 'sub-ra-bob', email: 'ra-bob@example.com', displayName: 'Bob', avatarUrl: null, adminEmails: new Set() });
  assert.equal(bobRes.status, 'ok');
  const alice = aliceRes.user;
  const bob = bobRes.user;

  const aliceTok = secret(), aliceCsrf = secret();
  const bobTok = secret(), bobCsrf = secret();
  store.putAuth(aliceTok, 'dashboard', 3600_000, { csrf: aliceCsrf, userId: alice.id, username: alice.email, role: alice.role });
  store.putAuth(bobTok, 'dashboard', 3600_000, { csrf: bobCsrf, userId: bob.id, username: bob.email, role: bob.role });

  const { DeviceFlow } = await import('../dist/device-flow.js');
  let serverOrigin = '';
  const deviceFlow = new DeviceFlow(store, 'http://127.0.0.1');
  let dash;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, serverOrigin);
      if (await deviceFlow.route(req, res, url)) return;
      if (!await dash.route(req, res, url)) res.writeHead(404).end();
    } catch {
      res.writeHead(500).end('Internal error');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  serverOrigin = 'http://127.0.0.1:' + server.address().port;
  dash = new Dashboard(store, { origin: serverOrigin }, deviceFlow);

  const asAlice = (path, body, extra = {}) => fetch(serverOrigin + '/manage' + path, {
    ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
    headers: {
      ...(body !== undefined ? { Origin: serverOrigin, 'Content-Type': 'application/json', 'X-CSRF-Token': aliceCsrf } : {}),
      Cookie: `rcm_dashboard=${aliceTok}`,
      ...extra
    }
  });
  const asBob = (path, body) => fetch(serverOrigin + '/manage' + path, {
    ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
    headers: {
      ...(body !== undefined ? { Origin: serverOrigin, 'Content-Type': 'application/json', 'X-CSRF-Token': bobCsrf } : {}),
      Cookie: `rcm_dashboard=${bobTok}`
    }
  });

  try {
    // 1. /device/start propagates workspace into /manage/api/device-preview
    const started = await (await fetch(serverOrigin + '/device/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'remote-command-agent',
        device_name: 'Workstation',
        code_challenge: secret(),
        code_challenge_method: 'S256',
        workspace: '/Users/alice/Project'
      })
    })).json();
    const previewRes = await asAlice('/api/device-preview', { user_code: started.user_code });
    assert.equal(previewRes.status, 200);
    assert.equal((await previewRes.json()).workspace, '/Users/alice/Project');

    // 2. Switching remoteApprovalMode on a read-only device never expands capabilities
    const roDev = store.pair(store.invite('RO Box', ['read'], alice.id, 'client', 'ask'), secret());
    const boot = randomUUID();
    store.sync(roDev.id, boot, 'linux', []);
    const swRes = await asAlice(`/api/devices/${roDev.id}/remote-approval-mode`, { remoteApprovalMode: 'full' });
    assert.equal(swRes.status, 200);
    assert.equal(store.devices(alice.id).find(d => d.id === roDev.id)?.remoteApprovalMode, 'full');
    assert.deepEqual(store.devices(alice.id).find(d => d.id === roDev.id)?.capabilities, ['read']);

    // 3. Full device in smart mode creates awaiting remote approval task; enforces 401/403/404 and single-use remember flow
    const dev = store.pair(store.invite('Smart Box', ['read', 'write', 'exec'], alice.id, 'client', 'smart'), secret());
    store.sync(dev.id, randomUUID(), 'darwin', []);
    const pendingTask = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'a.txt', content: 'hi' } }, alice.id);
    assert.equal(pendingTask.status, 'awaiting_approval');
    assert.equal(pendingTask.approvalSource, 'remote');
    assert.ok(pendingTask.approvalDigest);
    assert.equal(pendingTask.approvalRememberCandidate?.pattern, 'write_file');

    // Auth / CSRF / tenant boundaries
    assert.equal((await fetch(`${serverOrigin}/manage/api/tasks/${pendingTask.id}/approve`, {
      method: 'POST', headers: { Origin: serverOrigin, 'Content-Type': 'application/json' }, body: '{}'
    })).status, 401);
    assert.equal((await asAlice(`/api/tasks/${pendingTask.id}/approve`, {}, { 'X-CSRF-Token': secret() })).status, 403);
    assert.equal((await asBob(`/api/tasks/${pendingTask.id}/approve`, {})).status, 404);

    // Approve + remember succeeds once and cannot be replayed
    const approveRes = await asAlice(`/api/tasks/${pendingTask.id}/approve`, { digest: pendingTask.approvalDigest, remember: true });
    assert.equal(approveRes.status, 200);
    const approvedBody = await approveRes.json();
    assert.equal(approvedBody.status, 'queued');
    assert.equal((await asAlice(`/api/tasks/${pendingTask.id}/approve`, { digest: pendingTask.approvalDigest })).status, 409);

    // Remembered rule is listed and can be deleted cleanly (and cross-tenant delete returns 404)
    const rules = store.devices(alice.id).find(d => d.id === dev.id)?.approvalRules ?? [];
    assert.equal(rules.length, 1);
    assert.equal(rules[0].pattern, 'write_file');
    assert.equal((await asBob(`/api/devices/${dev.id}/approval-rules/${rules[0].id}/delete`, {})).status, 404);
    assert.equal((await asAlice(`/api/devices/${dev.id}/approval-rules/${rules[0].id}/delete`, {})).status, 200);
    assert.equal(store.devices(alice.id).find(d => d.id === dev.id)?.approvalRules.length, 0);

    // Deny leaves zero side effects
    const pendingDeny = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'b.txt', content: 'no' } }, alice.id);
    const denyRes = await asAlice(`/api/tasks/${pendingDeny.id}/deny`, { digest: pendingDeny.approvalDigest });
    assert.equal(denyRes.status, 200);
    assert.equal((await denyRes.json()).status, 'denied');

    // 4 (#36). device-verify returns pre-assigned deviceId on approve, omits on deny,
    // exposes pendingEnrollments in /manage/api/overview until polled, and isolates deviceOnboarding
    const proofDeny = secret();
    const denyStart = await (await fetch(serverOrigin + '/device/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: 'remote-command-agent', device_name: 'Declined Box', code_challenge: hash(proofDeny), code_challenge_method: 'S256' })
    })).json();
    const denyVerify = await (await asAlice('/api/device-verify', {
      user_code: denyStart.user_code,
      capabilities: ['read'],
      approve: false
    })).json();
    assert.equal(denyVerify.status, 'denied');
    assert.equal(denyVerify.deviceId, undefined);

    const proofB = secret(), credB = secret();
    const bStart = await (await fetch(serverOrigin + '/device/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: 'remote-command-agent', device_name: 'Device B', code_challenge: hash(proofB), code_challenge_method: 'S256' })
    })).json();
    const bVerify = await (await asAlice('/api/device-verify', {
      user_code: bStart.user_code,
      capabilities: ['read'],
      approve: true,
      remoteApprovalMode: 'full'
    })).json();
    assert.equal(bVerify.status, 'approved');
    assert.match(bVerify.deviceId, /^[0-9a-f-]{36}$/);

    // Overview lists B in pendingEnrollments for Alice (and not Bob) before poll
    const ovAlice1 = await (await asAlice('/api/overview')).json();
    const ovBob1 = await (await asBob('/api/overview')).json();
    assert.equal(ovAlice1.oauthClientCount, 0);
    assert.ok(ovAlice1.pendingEnrollments.some(e => e.deviceId === bVerify.deviceId && e.deviceName === 'Device B'));
    assert.equal(ovBob1.pendingEnrollments.length, 0);

    // Poll creates Device B with the exact pre-assigned deviceId and clears pendingEnrollments
    const pollRes = await (await fetch(serverOrigin + '/device/poll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: 'remote-command-agent', device_code: bStart.device_code, code_verifier: proofB, credential: credB })
    })).json();
    assert.equal(pollRes.device_id, bVerify.deviceId);
    const ovAlice2 = await (await asAlice('/api/overview')).json();
    assert.equal(ovAlice2.pendingEnrollments.some(e => e.deviceId === bVerify.deviceId), false);
    assert.ok(ovAlice2.devices.some(d => d.id === bVerify.deviceId && d.online === false));

    // 5 (#17). Overview exposes minimal gatewayHealth without internal metrics;
    // /manage/api/admin/health rejects regular users with 403 and serves runtime telemetry to admin.
    assert.equal(ovAlice2.gatewayHealth?.status, 'ok');
    assert.equal(ovAlice2.gatewayHealth?.dbOk, true);
    assert.equal(typeof ovAlice2.gatewayHealth?.uptimeSec, 'number');
    assert.equal(ovAlice2.gatewayHealth?.sqlite, undefined);
    assert.equal(ovBob1.gatewayHealth?.status, 'ok');
    assert.equal((await asBob('/api/admin/health')).status, 403);
    const adminHealth = await (await asAlice('/api/admin/health')).json();
    assert.equal(adminHealth.status, 'ok');
    assert.equal(adminHealth.sqlite.ok, true);
    assert.ok(adminHealth.sqlite.dbBytes > 0);
    assert.equal(typeof adminHealth.syncHub.activeLongPolls, 'number');
    assert.equal(typeof adminHealth.eventLoop.p99Ms, 'number');
    assert.equal(typeof adminHealth.rateLimiter.totalHits, 'number');
    // Omitting capabilities in invite/verify defaults to full ['read', 'write', 'exec']
    const defaultInvite = await asAlice('/api/invites', { name: 'DefaultCapsBox', remoteApprovalMode: 'smart' });
    assert.equal(defaultInvite.status, 201);
    const { token: defaultToken } = await defaultInvite.json();
    const defaultPaired = store.pair(defaultToken, secret());
    assert.ok(defaultPaired);
    assert.deepEqual(store.devices(alice.id).find(d => d.id === defaultPaired.id)?.capabilities, ['read', 'write', 'exec']);

    // Out-of-workspace read in smart mode exposes approvalOutsideWorkspace & suppresses remember candidate
    store.sync(dev.id, randomUUID(), 'darwin', [], {
      workspace: '/Users/alice/Project',
      allowedDirectories: ['/Users/alice/Project'],
      blockedCommandsCount: 0,
      blockedCommandsPreview: [],
      capabilities: ['read', 'write', 'exec'],
      approvalMode: 'client'
    });
    const outsideTask = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: '/etc/hosts' } }, alice.id);
    assert.equal(outsideTask.status, 'awaiting_approval');
    assert.equal(outsideTask.approvalOutsideWorkspace, true);
    assert.equal(outsideTask.approvalRememberCandidate, null);
    assert.deepEqual(outsideTask.approvalPaths, ['/etc/hosts']);
    const outsideDetail = await (await asAlice(`/api/tasks/${outsideTask.id}`)).json();
    assert.equal(outsideDetail.approvalOutsideWorkspace, true);
    assert.equal(outsideDetail.approvalRememberCandidate, null);
    const outsideApproved = await (await asAlice(`/api/tasks/${outsideTask.id}/approve`, { digest: outsideTask.approvalDigest, remember: true })).json();
    assert.equal(outsideApproved.status, 'queued');
    assert.equal(store.devices(alice.id).find(d => d.id === dev.id)?.approvalRules.length, 0);

    const adminOv = await (await asAlice('/api/admin/overview')).json();
    assert.equal(adminOv.health?.sqlite?.ok, true);
    assert.equal(typeof adminOv.devices?.currentVersion, 'number');
    assert.equal(typeof adminOv.devices?.outdated, 'number');
    assert.equal(typeof adminOv.devices?.unknownVersion, 'number');
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('dedicated /approve/<uuid> page, assets, and Google OAuth return_to sanitization (#59)', async () => {
  const validId = randomUUID();
  assert.equal(sanitizeReturnTo(`/approve/${validId}`), `/approve/${validId}`);
  assert.equal(sanitizeReturnTo(`/approve/${validId.toUpperCase()}`), `/approve/${validId.toUpperCase()}`);
  assert.equal(sanitizeReturnTo('/approve/not-a-uuid'), '/manage');
  assert.equal(sanitizeReturnTo(`/approve/${validId}/extra`), '/manage');
  assert.equal(sanitizeReturnTo(`//evil.example/approve/${validId}`), '/manage');
  assert.equal(sanitizeReturnTo(`/approve/${validId}?foo=bar`), '/manage');

  const temp = await mkdtemp(join(tmpdir(), 'rcm-approve-page-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const server = createServer(async (req, res) => {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const d = new Dashboard(store, { origin });
    if (!await d.route(req, res, new URL(req.url, origin))) res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;

  try {
    const pageRes = await fetch(`${origin}/approve/${validId}`);
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.headers.get('content-type') || '', /text\/html/);
    assert.match(pageRes.headers.get('content-security-policy') || '', /script-src 'self'/);
    const html = await pageRes.text();
    assert.match(html, /\/manage\/assets\/approve\.js/);
    assert.match(html, /\/manage\/assets\/approve\.css/);
    assert.match(html, /批准执行/);
    assert.match(html, /拒绝执行/);

    const jsRes = await fetch(`${origin}/manage/assets/approve.js`);
    assert.equal(jsRes.status, 200);
    assert.match(await jsRes.text(), /\/auth\/google\/start\?return_to=/);

    const cssRes = await fetch(`${origin}/manage/assets/approve.css`);
    assert.equal(cssRes.status, 200);
    assert.match(await cssRes.text(), /\.approve-card/);

    assert.equal((await fetch(`${origin}/approve/not-a-uuid`)).status, 404);
    assert.equal((await fetch(`${origin}/approve/${validId}/extra`)).status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('dashboard /manage/api/tasks filters by status before pagination and rejects invalid filters (#69)', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-dash-tasks-filter-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const userRes = store.createGoogleUser({ sub: 'sub-tf', email: 'tf@example.com', displayName: 'Task Filter', avatarUrl: null, adminEmails: new Set() });
  assert.equal(userRes.status, 'ok');
  const user = userRes.user;
  const tok = secret(), csrf = secret();
  store.putAuth(tok, 'dashboard', 3600_000, { csrf, userId: user.id, username: user.email, role: user.role });

  const dev = store.pair(store.invite('Filter-Box', ['read'], user.id, 'client'), secret());
  assert.ok(dev);
  const now = Date.now();
  const oldRunningId = randomUUID();
  const insertTask = store.db.prepare(
    "INSERT INTO tasks(id,user_id,device,op,args,status,created,changed,deadline,tool_name) VALUES(?,?,?,?,?,?,?,?,?,?)"
  );
  store.tx(() => {
    insertTask.run(oldRunningId, user.id, dev.id, 'dc_call', '{}', 'running', now - 200_000, now - 200_000, now + 60_000, 'start_process');
    for (let i = 0; i < 65; i++) {
      const ts = now - (65 - i) * 1000;
      insertTask.run(randomUUID(), user.id, dev.id, 'dc_call', '{}', 'succeeded', ts, ts + 10, ts + 60_000, 'read_file');
    }
  });

  let origin = '';
  let dash;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    if (!await dash.route(req, res, url)) res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  dash = new Dashboard(store, { origin });

  try {
    const defaultRes = await fetch(`${origin}/manage/api/tasks`, { headers: { Cookie: `rcm_dashboard=${tok}` } });
    assert.equal(defaultRes.status, 200);
    const defaultBody = await defaultRes.json();
    assert.equal(defaultBody.tasks.length, 60);
    assert.equal(defaultBody.tasks.some(t => t.id === oldRunningId), false);

    const activeRes = await fetch(`${origin}/manage/api/tasks?status=active`, { headers: { Cookie: `rcm_dashboard=${tok}` } });
    assert.equal(activeRes.status, 200);
    const activeBody = await activeRes.json();
    assert.equal(activeBody.tasks.length, 1);
    assert.equal(activeBody.tasks[0].id, oldRunningId);

    const badRes = await fetch(`${origin}/manage/api/tasks?status=not_a_real_status`, { headers: { Cookie: `rcm_dashboard=${tok}` } });
    assert.equal(badRes.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('OAuth and GoogleAuth render bilingual HTML honoring ?lang= > rcm_lang > Accept-Language > en', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-server-i18n-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const uRes = store.createGoogleUser({ sub: 'sub-i18n-1', email: 'i18n@example.com', displayName: 'I18n', avatarUrl: null, adminEmails: new Set() });
  assert.equal(uRes.status, 'ok');
  const sessionToken = secret();
  store.putAuth(sessionToken, 'dashboard', 3600_000, {
    csrf: secret(),
    userId: uRes.user.id,
    username: uRes.user.email,
    role: uRes.user.role
  });

  let origin = '';
  let oauth;
  let googleAuth;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    if (await googleAuth.route(req, res, url)) return;
    if (await oauth.route(req, res, url)) return;
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  oauth = new OAuth(store, { origin, ownerKey: secret(), googleEnabled: true });
  googleAuth = new GoogleAuth(store, { origin, clientId: 'cid-i18n', clientSecret: 'sec-i18n' });

  try {
    const reg = await (await fetch(origin + '/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT Bilingual Test',
        redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect']
      })
    })).json();
    const qs = new URLSearchParams({
      client_id: reg.client_id,
      redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      response_type: 'code',
      code_challenge: hash(secret() + secret()),
      code_challenge_method: 'S256',
      state: 'st-bilingual',
      resource: origin + '/mcp',
      scope: 'remote:use'
    });

    // 1. Unsupported / absent Accept-Language defaults to en
    const resEn = await fetch(`${origin}/oauth/authorize?${qs.toString()}`, {
      headers: { Cookie: `rcm_dashboard=${sessionToken}`, 'Accept-Language': 'fr-FR,ja;q=0.8' }
    });
    assert.equal(resEn.status, 200);
    const htmlEn = await resEn.text();
    assert.match(htmlEn, /<html lang="en">/);
    assert.match(htmlEn, /Authorize AI Client/);

    // 2. Accept-Language zh-CN renders Chinese
    const resZhAccept = await fetch(`${origin}/oauth/authorize?${qs.toString()}`, {
      headers: { Cookie: `rcm_dashboard=${sessionToken}`, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' }
    });
    assert.match(await resZhAccept.text(), /<html lang="zh-CN">[\s\S]*授权 AI 客户端/);

    // 3. rcm_lang cookie overrides Accept-Language
    const resZhCookie = await fetch(`${origin}/oauth/authorize?${qs.toString()}`, {
      headers: { Cookie: `rcm_dashboard=${sessionToken}; rcm_lang=zh-CN`, 'Accept-Language': 'en-US' }
    });
    assert.match(await resZhCookie.text(), /<html lang="zh-CN">[\s\S]*授权 AI 客户端/);

    // 4. ?lang=en overrides rcm_lang=zh-CN cookie and sets Set-Cookie: rcm_lang=en
    const resQueryEn = await fetch(`${origin}/oauth/authorize?${qs.toString()}&lang=en`, {
      headers: { Cookie: `rcm_dashboard=${sessionToken}; rcm_lang=zh-CN`, 'Accept-Language': 'zh-CN' }
    });
    assert.equal(resQueryEn.status, 200);
    assert.match(resQueryEn.headers.get('set-cookie') || '', /rcm_lang=en/);
    assert.match(await resQueryEn.text(), /<html lang="en">[\s\S]*Authorize AI Client/);

    // 5. GoogleAuth error pages respect Accept-Language / rcm_lang cookie
    const gEn = await fetch(`${origin}/auth/google/callback?error=access_denied`, {
      headers: { 'Accept-Language': 'en-US' }
    });
    assert.equal(gEn.status, 400);
    assert.match(await gEn.text(), /<html lang="en">[\s\S]*Unable to Sign In[\s\S]*access_denied/);

    const gZh = await fetch(`${origin}/auth/google/callback?error=access_denied`, {
      headers: { Cookie: 'rcm_lang=zh-CN', 'Accept-Language': 'en-US' }
    });
    assert.equal(gZh.status, 400);
    assert.match(await gZh.text(), /<html lang="zh-CN">[\s\S]*无法完成登录[\s\S]*access_denied/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});
