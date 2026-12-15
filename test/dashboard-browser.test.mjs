import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Dashboard } from '../dist/dashboard.js';
import { DeviceFlow } from '../dist/device-flow.js';
import { OAuth } from '../dist/oauth.js';
import { Store } from '../dist/store.js';
import { hash, secret } from '../dist/protocol.js';

function findChromeBinary() {
  const candidates = [
    process.env.RCM_TEST_CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  for (const cmd of ['google-chrome', 'chromium', 'chromium-browser']) {
    try {
      const resolved = execFileSync('which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (resolved) return resolved;
    } catch {
      // keep searching
    }
  }
  return '';
}

async function launchChromeCdpOnce(chromePath, startTimeoutMs = 25000) {
  const userDataDir = await mkdtemp(join(tmpdir(), 'rcm-chrome-'));
  const proc = spawn(chromePath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let ws;
  let closed = false;
  const pending = new Map();
  const pageErrors = [];
  function rejectPending(error) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  async function cleanup() {
    closed = true;
    rejectPending(new Error('Chrome DevTools closed.'));
    try { ws?.close(); } catch {}
    try { proc.stderr?.destroy(); } catch {}
    try { proc.kill('SIGKILL'); } catch {}
    try { proc.unref(); } catch {}
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }

  try {
    let port = '';
    let stderrLog = '';
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Timed out waiting for Chrome DevTools port.\n${stderrLog}`)), startTimeoutMs);
      timeout.unref?.();
      function onExit(code) {
        clearTimeout(timeout);
        reject(new Error(`Chrome exited early (${code}).\n${stderrLog}`));
      }
      proc.once('exit', onExit);
      proc.stderr.on('data', chunk => {
        stderrLog += chunk.toString();
        const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrLog);
        if (match) {
          port = match[1];
          proc.off('exit', onExit);
          proc.stderr.destroy();
          clearTimeout(timeout);
          resolve();
        }
      });
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    const targets = await (await fetch(`${baseUrl}/json/list`)).json();
    let pageTarget = targets.find(t => t.type === 'page');
    if (!pageTarget) {
      const newTargetRes = await fetch(`${baseUrl}/json/new?about:blank`, { method: 'PUT' });
      pageTarget = await newTargetRes.json();
    }
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const wsTimeout = setTimeout(() => reject(new Error('Timed out opening Chrome DevTools WebSocket.')), 10000);
      wsTimeout.unref?.();
      function onOpen() {
        clearTimeout(wsTimeout);
        ws.removeEventListener('error', onError);
        resolve();
      }
      function onError() {
        clearTimeout(wsTimeout);
        ws.removeEventListener('open', onOpen);
        reject(new Error('Chrome DevTools WebSocket failed to open.'));
      }
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onError, { once: true });
    });

    let nextId = 1;
    ws.addEventListener('close', () => {
      closed = true;
      rejectPending(new Error('Chrome DevTools WebSocket closed.'));
    });
    ws.addEventListener('error', () => {
      closed = true;
      rejectPending(new Error('Chrome DevTools WebSocket error.'));
    });
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const desc = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'Uncaught runtime exception';
        pageErrors.push(desc);
      }
    });

    function send(method, params = {}, timeoutMs = 8000) {
      if (closed) return Promise.reject(new Error('Chrome DevTools WebSocket closed.'));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, { resolve, reject, timer });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (err) {
          pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    }

    async function evalJs(expression) {
      const res = await send('Runtime.evaluate', {
        expression: `(async () => { return (${expression}); })()`,
        awaitPromise: true,
        returnByValue: true
      });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Runtime.evaluate error');
      }
      return res.result?.value;
    }

    async function waitFor(expression, label = 'condition', timeoutMs = 6000) {
      const start = Date.now();
      let lastEvalError = '';
      while (Date.now() - start < timeoutMs) {
        if (pageErrors.length) {
          throw new Error(`Browser page exception: ${pageErrors.join(' | ')}`);
        }
        // Right after Page.navigate / reload the expression can run before the new document has
        // its elements (or still in the previous document); treat that as "not ready yet".
        let value;
        try {
          value = await evalJs(expression);
        } catch (error) {
          lastEvalError = error instanceof Error ? error.message : String(error);
        }
        if (value) return value;
        await new Promise(r => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for ${label}${lastEvalError ? ` (last evaluation error: ${lastEvalError.split('\n')[0]})` : ''}`);
    }

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');

    return {
      send,
      evalJs,
      waitFor,
      getPageErrors: () => [...pageErrors],
      async close() {
        await send('Browser.close', {}, 1500).catch(() => {});
        await cleanup();
      }
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

async function launchChromeCdp() {
  const chromePath = findChromeBinary();
  if (!chromePath) return null;
  try {
    return await launchChromeCdpOnce(chromePath, 25000);
  } catch {
    return await launchChromeCdpOnce(chromePath, 25000);
  }
}

test('dashboard browser behavior: preserve edits across polls, recover failed saves, and update open task detail live', { timeout: 75_000 }, async t => {
  const cdp = await launchChromeCdp();
  if (!cdp) {
    t.skip('Chrome/Chromium binary not installed in this environment.');
    return;
  }

  const temp = await mkdtemp(join(tmpdir(), 'rcm-dash-browser-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const adminCreated = store.createGoogleUser({
    sub: 'sub-browser-admin',
    email: 'browser-admin@example.com',
    displayName: 'Browser Admin',
    avatarUrl: null,
    adminEmails: new Set()
  });
  assert.equal(adminCreated.status, 'ok');
  const admin = adminCreated.user;

  store.setRegistrationMode('open');
  const memberRes = store.createGoogleUser({
    sub: 'sub-browser-user',
    email: 'member@example.com',
    displayName: 'Member One',
    avatarUrl: null,
    adminEmails: new Set()
  });
  assert.equal(memberRes.status, 'ok');
  const member = memberRes.user;
  store.setRegistrationMode('invite_only');

  const sessionToken = secret();
  store.putAuth(sessionToken, 'dashboard', 3600_000, {
    csrf: secret(),
    userId: admin.id,
    username: admin.email,
    role: admin.role
  });

  const dev = store.pair(store.invite('Browser Test Mac', ['read', 'write', 'exec'], admin.id), secret());
  const boot = randomUUID();
  store.sync(dev.id, boot, 'darwin', [], { agentVersion: '1.0.0' }, true, undefined, '1.0.0', 1);
  const roDev = store.pair(store.invite('ReadOnly Device', ['read'], admin.id, 'client', 'ask'), secret());
  store.sync(roDev.id, randomUUID(), 'linux', [], { agentVersion: '1.0.0' }, true, undefined, '1.0.0', 1);
  // Offline smart device with pending remote approval + offline capability edit
  const smartDev = store.pair(store.invite('Offline Smart Mac', ['read', 'write'], admin.id, 'client', 'smart'), secret());
  const smartBoot = randomUUID();
  store.sync(smartDev.id, smartBoot, 'darwin', [], { agentVersion: '1.0.0' }, true, undefined, '1.0.0', 1);
  const smartPendingTask = store.submit(smartDev.id, 'dc_call', { tool: 'move_file', arguments: { source: 'demo.txt', destination: 'demo2.txt' } }, admin.id);
  store.markOffline(smartDev.id, smartBoot);
  store.setDevicePolicy(smartDev.id, ['read', 'write', 'exec'], 'client', admin.id, 'smart');

  let failNextSettingsPost = false;
  let failNextPlanPost = false;
  let dashboard;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      if (req.method === 'POST' && url.pathname === '/manage/api/admin/settings' && failNextSettingsPost) {
        failNextSettingsPost = false;
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Simulated settings save failure' }));
        return;
      }
      if (req.method === 'POST' && /^\/manage\/api\/admin\/users\/[^/]+\/plan$/.test(url.pathname) && failNextPlanPost) {
        failNextPlanPost = false;
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Simulated plan update failure' }));
        return;
      }
      if (!await dashboard.route(req, res, url)) {
        res.writeHead(404).end();
      }
    } catch {
      res.writeHead(500).end('Internal failure');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  dashboard = new Dashboard(store, { origin });

  try {
    // Speed up only the 5s dashboard background poll interval to 200ms in browser tests.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const origSetInterval = window.setInterval.bind(window);
        window.__pollCount = 0;
        window.setInterval = (fn, ms, ...args) => {
          if (ms >= 1000) {
            return origSetInterval(() => {
              window.__pollCount += 1;
              return fn();
            }, 200, ...args);
          }
          return origSetInterval(fn, ms, ...args);
        };
      })();`
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Network.setCookie', {
      url: origin,
      name: 'rcm_dashboard',
      value: sessionToken,
      httpOnly: true,
      sameSite: 'Strict'
    });
    await cdp.send('Network.setCookie', {
      url: origin,
      name: 'rcm_lang',
      value: 'zh-CN',
      path: '/',
      sameSite: 'Lax'
    });
    await cdp.send('Page.navigate', { url: origin + '/manage' });

    await cdp.waitFor(
      '!document.getElementById("app-view").hidden && document.getElementById("last-refresh").textContent.includes("更新于")',
      'dashboard boot'
    );

    // Scenario 1: User device card is streamlined (no Gateway health pill / CLI report clutter on card; low-freq actions inside Settings drawer footer);
    // CLI diagnostics live inside collapsible 高级设置, client guide auto-collapses when devices exist, and Admin overview renders 3x2 health grid
    assert.equal(await cdp.evalJs('document.getElementById("gateway-health-pill")'), null);
    assert.equal(await cdp.evalJs('document.getElementById("client-connect-body").hidden'), true);
    assert.equal(await cdp.evalJs('document.getElementById("prompt-library-body").hidden'), true);
    await cdp.evalJs('document.getElementById("toggle-prompt-library").click()');
    assert.equal(await cdp.evalJs('document.getElementById("prompt-library-body").hidden'), false);
    await cdp.evalJs('document.getElementById("toggle-prompt-library").click()');
    assert.equal(await cdp.evalJs('document.getElementById("prompt-library-body").hidden'), true);

    const panelTopBeforeToast = await cdp.evalJs('document.getElementById("panel-devices").getBoundingClientRect().top');
    await cdp.evalJs(`(() => {
      const items = Array.from(document.querySelectorAll("#devices .device-item"));
      const item = items.find(el => el.textContent.includes("Offline Smart Mac"));
      const rowActionsText = item.querySelector(".device-actions")?.textContent || "";
      window.__rowHasRenameOrRevoke = rowActionsText.includes("重命名") || rowActionsText.includes("停用") || rowActionsText.includes("移除");
      item.querySelector(".device-settings-btn").click();
    })()`);
    assert.equal(await cdp.evalJs('window.__rowHasRenameOrRevoke'), false);
    await cdp.waitFor('document.querySelector(".advanced-settings-box summary") !== null', 'settings drawer opened');
    const drawerFooterText = await cdp.evalJs('document.querySelector(".policy-drawer-footer")?.textContent || ""');
    assert.match(drawerFooterText, /重命名/);
    assert.match(drawerFooterText, /移除|停用/);
    const drawerDiagText = await cdp.evalJs(`(() => {
      const adv = document.querySelector(".advanced-settings-box");
      adv.open = true;
      return adv.textContent || "";
    })()`);
    assert.match(drawerDiagText, /remote-command remote --report/);
    assert.equal(drawerDiagText.includes('设备能力限制'), false);
    assert.equal(drawerDiagText.includes('本机终端确认'), false);
    const btnAlignment = await cdp.evalJs(`(() => {
      const items = Array.from(document.querySelectorAll("#devices .device-item"));
      const item = items.find(el => el.textContent.includes("Offline Smart Mac"));
      const trigger = item.querySelector(".approval-trigger").getBoundingClientRect();
      const settings = item.querySelector(".device-settings-btn").getBoundingClientRect();
      return { triggerHeight: trigger.height, settingsHeight: settings.height };
    })()`);
    assert.ok(Math.abs(btnAlignment.triggerHeight - btnAlignment.settingsHeight) <= 1, `Button height mismatch: ${JSON.stringify(btnAlignment)}`);

    const columnAlign = await cdp.evalJs(`(() => {
      const rows = Array.from(document.querySelectorAll("#devices .device-item")).filter(el => el.querySelector(".approval-trigger"));
      const settingsRights = rows.map(el => el.querySelector(".device-settings-btn").getBoundingClientRect().right);
      const triggerRights = rows.map(el => el.querySelector(".approval-trigger").getBoundingClientRect().right);
      const reconnectRights = rows.map(el => el.querySelector(".device-reconnect-btn").getBoundingClientRect().right);
      const onlineBtn = rows.find(el => el.textContent.includes("Browser Test Mac")).querySelector(".device-reconnect-btn");
      const offlineBtn = rows.find(el => el.textContent.includes("Offline Smart Mac")).querySelector(".device-reconnect-btn");
      const maxDiff = arr => Math.max(...arr) - Math.min(...arr);
      return {
        settingsDiff: maxDiff(settingsRights),
        triggerDiff: maxDiff(triggerRights),
        reconnectDiff: maxDiff(reconnectRights),
        onlineDisabled: onlineBtn.disabled,
        offlineDisabled: offlineBtn.disabled
      };
    })()`);
    assert.ok(
      columnAlign.settingsDiff <= 1 && columnAlign.triggerDiff <= 1 && columnAlign.reconnectDiff <= 1 &&
      columnAlign.onlineDisabled === true && columnAlign.offlineDisabled === false,
      `Device action columns misaligned or wrong reconnect state: ${JSON.stringify(columnAlign)}`
    );

    // Triggering a floating toast notification must not shift main page content vertically
    await cdp.evalJs('document.getElementById("quick-copy-mcp").click()');
    await cdp.waitFor('!document.getElementById("notice").hidden', 'floating toast shown');
    const panelTopAfterToast = await cdp.evalJs('document.getElementById("panel-devices").getBoundingClientRect().top');
    assert.ok(Math.abs(panelTopBeforeToast - panelTopAfterToast) <= 0.5, `Floating toast shifted content: before=${panelTopBeforeToast}, after=${panelTopAfterToast}`);
    await cdp.evalJs('document.querySelector(".device-settings-btn[aria-expanded=\\"true\\"]")?.click()');

    // Verify Plan redeem row input & submit button heights match
    await cdp.evalJs('document.querySelector("[data-panel=\\"plan\\"]").click()');
    await cdp.waitFor('!document.getElementById("panel-plan").hidden', 'plan panel open');
    const redeemAlign = await cdp.evalJs(`(() => {
      const inp = document.getElementById("redeem-code-input").getBoundingClientRect();
      const btn = document.getElementById("redeem-submit-btn").getBoundingClientRect();
      return { inpHeight: inp.height, btnHeight: btn.height };
    })()`);
    assert.ok(Math.abs(redeemAlign.inpHeight - redeemAlign.btnHeight) <= 1, `Redeem row height mismatch: ${JSON.stringify(redeemAlign)}`);

    await cdp.evalJs('document.querySelector("[data-panel=\\"admin-overview\\"]").click()');
    await cdp.waitFor(
      '!document.getElementById("panel-admin-overview").hidden && document.getElementById("admin-health-grid").textContent.includes("SQLite 存储占用")',
      'admin health watermark card rendered'
    );
    const healthGridCols = await cdp.evalJs('getComputedStyle(document.getElementById("admin-health-grid")).gridTemplateColumns.split(" ").length');
    assert.equal(healthGridCols, 3);
    assert.equal(await cdp.evalJs('document.querySelector(".admin-quick-grid")'), null);
    const adminHealthText = await cdp.evalJs('document.getElementById("admin-health-card").textContent');
    assert.match(adminHealthText, /设备长轮询连接/);
    assert.match(adminHealthText, /客户端版本分布/);
    assert.match(adminHealthText, /事件循环延迟/);
    assert.match(adminHealthText, /限流拦截次数/);

    // Scenario 2: Preserve unsaved edits in #admin-policy-form across multiple automatic polls, then reset to baseline.
    await cdp.evalJs('document.querySelector("[data-panel=\\"admin-policy\\"]").click()');
    await cdp.waitFor(
      '!document.getElementById("panel-admin-policy").hidden && document.getElementById("policy-free-quota").value === "10000"',
      'admin policy initial load'
    );

    await cdp.evalJs(`(() => {
      const reg = document.getElementById("policy-reg-mode");
      const quota = document.getElementById("policy-free-quota");
      reg.value = "open";
      reg.dispatchEvent(new Event("change", { bubbles: true }));
      quota.value = "25000";
      quota.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);

    const stateAfterEdit = await cdp.evalJs('({ cls: document.getElementById("admin-policy-state").className, resetHidden: document.getElementById("admin-policy-reset").hidden })');
    assert.match(stateAfterEdit.cls, /\bediting\b/);
    assert.equal(stateAfterEdit.resetHidden, false);

    // Change server-side settings behind the scenes so a naive refresh would overwrite user input.
    store.setRegistrationMode('closed');
    store.setSetting('free_monthly_quota', '15000');

    const pollBaseline1 = await cdp.evalJs('window.__pollCount');
    await cdp.waitFor(`window.__pollCount >= ${pollBaseline1 + 2}`, 'two background polls during policy editing');

    const preservedValues = await cdp.evalJs('({ reg: document.getElementById("policy-reg-mode").value, quota: document.getElementById("policy-free-quota").value, cls: document.getElementById("admin-policy-state").className })');
    assert.equal(preservedValues.reg, 'open');
    assert.equal(preservedValues.quota, '25000');
    assert.match(preservedValues.cls, /\bediting\b/);

    // Reset draft restores the server baseline.
    await cdp.evalJs('document.getElementById("admin-policy-reset").click()');
    const afterReset = await cdp.evalJs('({ reg: document.getElementById("policy-reg-mode").value, quota: document.getElementById("policy-free-quota").value, resetHidden: document.getElementById("admin-policy-reset").hidden })');
    assert.equal(afterReset.reg, 'closed');
    assert.equal(afterReset.quota, '15000');
    assert.equal(afterReset.resetHidden, true);

    // Scenario 2: Failed save keeps form values across polls, surfaces inline error, and retries cleanly.
    await cdp.evalJs(`(() => {
      const quota = document.getElementById("policy-free-quota");
      const ttl = document.getElementById("policy-result-ttl");
      quota.value = "30000";
      quota.dispatchEvent(new Event("input", { bubbles: true }));
      ttl.value = "45";
      ttl.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);

    failNextSettingsPost = true;
    await cdp.evalJs('document.getElementById("admin-policy-submit").click()');
    await cdp.waitFor('document.getElementById("admin-policy-state").classList.contains("error")', 'policy error state');

    const errSnapshot = await cdp.evalJs('({ feedback: document.getElementById("admin-policy-feedback").textContent, quota: document.getElementById("policy-free-quota").value, ttl: document.getElementById("policy-result-ttl").value })');
    assert.match(errSnapshot.feedback, /Simulated settings save failure/);
    assert.equal(errSnapshot.quota, '30000');
    assert.equal(errSnapshot.ttl, '45');

    const pollBaseline2 = await cdp.evalJs('window.__pollCount');
    await cdp.waitFor(`window.__pollCount >= ${pollBaseline2 + 2}`, 'two polls while policy error draft stays preserved');
    const preservedOnError = await cdp.evalJs('({ quota: document.getElementById("policy-free-quota").value, ttl: document.getElementById("policy-result-ttl").value, isError: document.getElementById("admin-policy-state").classList.contains("error") })');
    assert.equal(preservedOnError.quota, '30000');
    assert.equal(preservedOnError.ttl, '45');
    assert.equal(preservedOnError.isError, true);

    await cdp.evalJs('document.getElementById("admin-policy-submit").click()');
    await cdp.waitFor(
      'document.getElementById("admin-policy-state").classList.contains("saved") && document.getElementById("admin-policy-feedback").textContent.includes("已保存并生效")',
      'policy retry success'
    );
    assert.equal(store.getDefaultFreeMonthlyQuota(), 30000);
    assert.equal(store.getResultTtlMinutes(), 45);

    // Also verify #admin-plan-dialog preserves input and stays open on failure, then succeeds on retry.
    await cdp.evalJs('document.querySelector("[data-panel=\\"admin-users\\"]").click()');
    await cdp.waitFor('document.querySelectorAll("#admin-users-list .device-row").length >= 2', 'admin users loaded');
    await cdp.evalJs(`(() => {
      const rows = Array.from(document.querySelectorAll("#admin-users-list .device-row"));
      const memberRow = rows.find(r => r.textContent.includes(${JSON.stringify(member.email)}));
      memberRow.querySelector("button").click();
    })()`);
    await cdp.waitFor('document.getElementById("admin-plan-dialog").open', 'admin plan dialog opened');
    await cdp.evalJs(`(() => {
      const q = document.getElementById("admin-plan-custom-quota");
      q.value = "8888";
      q.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    const choosePlan = value => cdp.evalJs(`(() => {
      const plan = document.getElementById('admin-plan-select');
      plan.value = '${value}';
      plan.dispatchEvent(new Event('change'));
      return document.getElementById('admin-plan-form').checkValidity();
    })()`);
    assert.equal(await choosePlan('pro'), false, 'explicit duration required for an upgrade');
    assert.equal(await cdp.evalJs('document.getElementById("admin-plan-custom-quota").disabled'), true);
    assert.equal(await choosePlan('free'), true, 'hidden duration does not prevent a Free quota update');
    failNextPlanPost = true;
    await cdp.evalJs('document.getElementById("admin-plan-submit").click()');
    await cdp.waitFor('!document.getElementById("admin-plan-feedback").hidden && document.getElementById("admin-plan-feedback").textContent.includes("Simulated plan update failure")', 'plan error shown');
    assert.equal(await cdp.evalJs('document.getElementById("admin-plan-dialog").open'), true);
    assert.equal(await cdp.evalJs('document.getElementById("admin-plan-custom-quota").value'), '8888');

    await cdp.evalJs('document.getElementById("admin-plan-submit").click()');
    await cdp.waitFor('!document.getElementById("admin-plan-dialog").open', 'plan retry closes modal');
    assert.equal(store.findUserById(member.id)?.customMonthlyQuota, 8888);

    // Scenario 3: Open #task-dialog auto-updates live from running -> succeeded and running -> failed.
    const t1 = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'a.txt' } }, admin.id);
    store.sync(dev.id, boot, 'darwin', []);
    store.sync(dev.id, boot, 'darwin', [{ id: t1.id, seq: 1, status: 'running', boot, output: 'step 1...' }]);

    await cdp.evalJs('document.querySelector("[data-panel=\\"activity\\"]").click()');
    await cdp.waitFor('document.querySelector("#tasks button") !== null', 'tasks list rendered');
    const filterRowAlign = await cdp.evalJs(`(() => {
      const devSel = document.getElementById("task-device").getBoundingClientRect();
      const statusSel = document.getElementById("task-status").getBoundingClientRect();
      return { topDiff: Math.abs(devSel.top - statusSel.top), sameLine: devSel.right <= statusSel.left };
    })()`);
    assert.ok(filterRowAlign.topDiff <= 2 && filterRowAlign.sameLine, `Activity filter controls wrapped unexpectedly: ${JSON.stringify(filterRowAlign)}`);
    assert.match(await cdp.evalJs('document.querySelector("#tasks tr").textContent'), /去审批/);
    await cdp.evalJs('Array.from(document.querySelectorAll("#tasks tr")).find(row => row.textContent.includes("read_file")).querySelector("button").click()');
    await cdp.waitFor('document.getElementById("task-dialog").open', 'task dialog open for t1');

    const initialT1 = await cdp.evalJs('({ status: document.getElementById("task-detail-status").textContent, output: document.getElementById("task-output").textContent, cancelHidden: document.getElementById("cancel-task").hidden })');
    assert.equal(initialT1.status, '运行中');
    assert.equal(initialT1.output, 'step 1...');
    assert.equal(initialT1.cancelHidden, false);

    store.sync(dev.id, boot, 'darwin', [{ id: t1.id, seq: 2, status: 'succeeded', boot, output: 'final success result' }]);
    await cdp.waitFor(
      'document.getElementById("task-detail-status").textContent === "已完成" && document.getElementById("task-output").textContent === "final success result"',
      't1 live update to succeeded'
    );
    assert.equal(await cdp.evalJs('document.getElementById("cancel-task").hidden'), true);

    await cdp.evalJs('document.getElementById("task-dialog").close()');

    // Repeat with running -> failed transition.
    const t2 = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'b.txt' } }, admin.id);
    store.sync(dev.id, boot, 'darwin', []);
    store.sync(dev.id, boot, 'darwin', [{ id: t2.id, seq: 1, status: 'running', boot, output: 'running t2...' }]);

    await cdp.waitFor('Array.from(document.querySelectorAll("#tasks tr")).some(r => r.textContent.includes("write_file"))', 't2 appears in task list');
    await cdp.evalJs(`(() => {
      const rows = Array.from(document.querySelectorAll("#tasks tr"));
      const t2Row = rows.find(r => r.textContent.includes("write_file"));
      t2Row.querySelector("button").click();
    })()`);
    await cdp.waitFor('document.getElementById("task-dialog").open && document.getElementById("task-output").textContent === "running t2..."', 'task dialog open for t2');

    store.sync(dev.id, boot, 'darwin', [{ id: t2.id, seq: 2, status: 'failed', boot, output: 'boom error text' }]);
    await cdp.waitFor(
      'document.getElementById("task-detail-status").textContent === "失败" && document.getElementById("task-output").textContent === "boom error text"',
      't2 live update to failed'
    );
    assert.equal(await cdp.evalJs('document.getElementById("cancel-task").hidden'), true);

    // Scenario 4 (#33): Pending sync indicator -> synced after reconnect; mode select does not expand read-only caps; ?approve=<taskId> remote 1-click approval + remember rule deletion
    await cdp.evalJs('document.querySelector("[data-panel=\\"devices\\"]").click()');
    await cdp.waitFor('!document.getElementById("panel-devices").hidden', 'devices panel open');

    // Offline smartDev shows 同步中; after reconnect ack it clears
    const syncStateOffline = await cdp.evalJs(`(() => {
      const items = Array.from(document.querySelectorAll("#devices .device-item"));
      const item = items.find(el => el.textContent.includes("Offline Smart Mac"));
      return item ? item.querySelector(".sync-pill-pending")?.textContent || "" : "";
    })()`);
    assert.equal(syncStateOffline, '同步中');

    const newSmartBoot = randomUUID();
    const syncRes1 = store.sync(smartDev.id, newSmartBoot, 'darwin', [], undefined, true, undefined, '1.0.0');
    store.sync(smartDev.id, newSmartBoot, 'darwin', [], undefined, true, undefined, '1.0.0', syncRes1.policyRevision);
    const pollBaseSync = await cdp.evalJs('window.__pollCount');
    await cdp.waitFor(`window.__pollCount >= ${pollBaseSync + 2}`, 'poll refreshes sync pill');
    const syncStateOnline = await cdp.evalJs(`(() => {
      const items = Array.from(document.querySelectorAll("#devices .device-item"));
      const item = items.find(el => el.textContent.includes("Offline Smart Mac"));
      return item ? item.querySelector(".sync-pill-pending") === null : false;
    })()`);
    assert.equal(syncStateOnline, true);

    // Switch ReadOnly Device from 'ask' to 'full' via custom .approval-dropdown; read-only capability must remain ['read']
    await cdp.evalJs(`(() => {
      const items = Array.from(document.querySelectorAll("#devices .device-item"));
      const roItem = items.find(el => el.textContent.includes("ReadOnly Device"));
      roItem.querySelector(".approval-trigger").click();
    })()`);
    await cdp.waitFor('document.querySelector(".approval-dropdown.is-open [role=\\"listbox\\"]") !== null', 'custom approval dropdown opened');
    await cdp.evalJs('document.querySelector(".approval-dropdown.is-open .approval-option[data-mode=\\"full\\"]").click()');
    await cdp.waitFor(`(() => {
      const items = Array.from(document.querySelectorAll("#devices .device-item"));
      const roItem = items.find(el => el.textContent.includes("ReadOnly Device"));
      return roItem && roItem.querySelector(".approval-trigger-label")?.textContent === "完全访问";
    })()`, 'readonly device mode switched to full');
    assert.deepEqual(store.devices(admin.id).find(d => d.id === roDev.id)?.capabilities, ['read']);

    const legacyRestrictions = await cdp.evalJs(`(async () => {
      const { renderDevicePolicyDrawer } = await import('/manage/assets/dashboard/devices.js');
      return ['exec-only', 'strict'].map(approvalMode =>
        renderDevicePolicyDrawer({ capabilities: ['read'], approvalMode }).querySelector('.advanced-settings-box').textContent);
    })()`);
    assert.match(legacyRestrictions[0], /允许的操作：读取。执行命令前还需在设备终端确认/);
    assert.match(legacyRestrictions[1], /允许的操作：读取。写入和执行命令前还需在设备终端确认/);

    // Open /manage?approve=<smartPendingTask.id> directly, check remember rule, approve, and remove remembered rule in drawer
    await cdp.send('Page.navigate', { url: `${origin}/manage?approve=${smartPendingTask.id}` });
    await cdp.waitFor(
      'document.getElementById("remote-approval-dialog").open && document.getElementById("remote-approval-args").textContent.includes("demo2.txt")',
      'remote approval dialog opened from query param'
    );
    await cdp.evalJs('document.getElementById("remote-approval-remember").click()');
    await cdp.evalJs('document.getElementById("remote-approval-approve").click()');
    await cdp.waitFor('!document.getElementById("remote-approval-dialog").open', 'remote approval submitted and closed');
    assert.equal(store.task(smartPendingTask.id)?.status, 'queued');
    assert.equal(store.devices(admin.id).find(d => d.id === smartDev.id)?.approvalRules.length, 1);

    // Expand Offline Smart Mac settings drawer -> remove remembered rule
    await cdp.evalJs(`(() => {
      const items = Array.from(document.querySelectorAll("#devices .device-item"));
      const item = items.find(el => el.textContent.includes("Offline Smart Mac"));
      item.querySelector(".device-settings-btn").click();
    })()`);
    await cdp.waitFor('document.querySelector(".approval-rule-row button") !== null', 'remembered rule visible in drawer');
    await cdp.evalJs('document.querySelector(".approval-rule-row button").click()');
    await cdp.waitFor('document.querySelector(".approval-rule-row") === null', 'remembered rule deleted via UI');
    assert.equal(store.devices(admin.id).find(d => d.id === smartDev.id)?.approvalRules.length, 0);

    const deviceNames = ['admin', 'open', 'full', 'smart'];
    for (const name of deviceNames) store.audit('device_renamed', { name, remoteApprovalMode: 'smart' }, admin.id);

    // Verify audit log table renders localized Chinese event names (not raw snake_case keys)
    await cdp.evalJs('document.querySelector("[data-panel=\\"activity\\"]").click()');
    await cdp.evalJs('document.querySelector("[data-activity=\\"audit\\"]").click()');
    await cdp.waitFor('document.querySelectorAll("#audit .audit-event").length > 0', 'localized audit table rendered');
    const auditEvents = await cdp.evalJs('Array.from(document.querySelectorAll("#audit .audit-event")).map(el => el.textContent)');
    assert.ok(auditEvents.every(txt => !/^[a-z0-9_]+$/.test(txt)), `Unexpected raw audit event label: ${JSON.stringify(auditEvents)}`);

    for (const table of ['audit', 'admin-audit-tbody']) {
      if (table === 'admin-audit-tbody') {
        await cdp.evalJs('document.querySelector("[data-panel=admin-fleet]").click(), document.querySelector("[data-admin-fleet=audit]").click()');
      }
      for (const name of deviceNames) {
        await cdp.waitFor(`document.getElementById("${table}").textContent.includes("名称：${name} · 审批方式：帮我审批")`, 'preserve literal names in ' + table);
      }
    }

    // Check the actual layout with a long device name in light and dark mode.
    store.renameDevice(roDev.id, '测试设备' + 'long-name-'.repeat(7), admin.id);
    await cdp.evalJs('document.querySelector("[data-panel=devices]").click()');
    await cdp.waitFor('document.getElementById("devices").textContent.includes("long-name-")', 'long device name');
    for (const [width, height] of [[320, 568], [390, 844], [768, 1024], [1024, 768], [1440, 900]]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 768 });
      for (const theme of ['light', 'dark']) {
        await cdp.evalJs(`document.querySelector('[data-theme-choice="${theme}"]').click()`);
        await cdp.waitFor(`getComputedStyle(document.documentElement).colorScheme === "${theme}"`, 'theme changed');
        assert.equal(await cdp.evalJs('document.documentElement.scrollWidth <= innerWidth'), true, `overflow at ${width} ${theme}`);
        assert.equal(await cdp.evalJs(`Array.from(document.querySelectorAll('#devices .device-row')).every(row => {
          const info = row.querySelector('.device-main').getBoundingClientRect();
          const buttons = row.querySelector('.device-actions').getBoundingClientRect();
          return (info.right <= buttons.left || info.bottom <= buttons.top) && buttons.right <= innerWidth;
        })`), true, `device actions at ${width} ${theme}`);
      }
    }
    await cdp.evalJs('document.querySelector("#devices .device-settings-btn").click(), document.querySelector(".advanced-settings-box").open = true');
    const settingsPoll = await cdp.evalJs('window.__pollCount');
    await cdp.waitFor(`window.__pollCount > ${settingsPoll + 1}`, 'settings poll');
    assert.equal(await cdp.evalJs('document.querySelector(".advanced-settings-box").open'), true);

    // Verify mobile viewport off-canvas drawer opens & closes cleanly
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp.waitFor('getComputedStyle(document.querySelector(".mobile-topbar")).display !== "none"', 'mobile topbar visible');
    await cdp.waitFor('document.getElementById("app-sidebar").getBoundingClientRect().right <= 1', 'sidebar off-canvas on mobile');
    await cdp.evalJs('document.getElementById("mobile-menu-toggle").click()');
    await cdp.waitFor('document.getElementById("app-sidebar").classList.contains("is-mobile-open") && !document.getElementById("sidebar-backdrop").hidden && document.getElementById("app-sidebar").getBoundingClientRect().left >= -1', 'mobile drawer opened');
    await cdp.evalJs('document.getElementById("sidebar-backdrop").click()');
    await cdp.waitFor('!document.getElementById("app-sidebar").classList.contains("is-mobile-open") && document.getElementById("sidebar-backdrop").hidden', 'mobile drawer closed');
    await cdp.evalJs('document.getElementById("mobile-menu-toggle").click()');
    await cdp.waitFor('document.activeElement.matches("#app-sidebar [aria-current]")', 'mobile nav focus');
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' });
    await cdp.waitFor('document.activeElement.id === "mobile-menu-toggle" && !document.getElementById("console-main").inert', 'drawer focus restored');

    await cdp.evalJs('document.querySelector("[data-panel=usage]").click()');
    await cdp.waitFor('document.querySelectorAll(".bar-hit").length > 1', 'usage chart loaded');
    await cdp.evalJs('document.querySelector(".bar-hit").focus()');
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight' });
    await cdp.waitFor('document.activeElement === document.querySelectorAll(".bar-hit")[1]', 'keyboard chart navigation');
    assert.equal(await cdp.evalJs('document.querySelector(".usage-chart-tooltip").textContent'), await cdp.evalJs('document.activeElement.getAttribute("aria-label")'));
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' });
    assert.equal(await cdp.evalJs('document.querySelector(".usage-chart-tooltip").hidden'), true);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    // A decision on another surface must be reconciled using a read of the original task.
    const approvalTarget = store.pair(store.invite('审批测试', ['read'], admin.id, 'client', 'ask'), secret());
    store.sync(approvalTarget.id, randomUUID(), 'linux', []);
    const pending = store.submit(approvalTarget.id, 'dc_call', { tool: 'read_file', arguments: { path: 'demo.txt' } }, admin.id);
    await cdp.send('Page.navigate', { url: origin + '/approve/' + pending.id });
    await cdp.waitFor('document.querySelector("#approve-confirm-btn:enabled") && !document.querySelector("#approve-card").hidden', 'approval page ready');
    await cdp.evalJs(`(() => { window.originalFetch = window.fetch;
      window.posts = 0;
      window.fetch = async (url, options) => {
        if (options?.method === 'POST') window.posts++;
        throw new Error('offline');
      };
      document.dispatchEvent(new Event('visibilitychange')); })()`);
    await cdp.waitFor('document.querySelector("#approve-status-pill").textContent === "状态待核实"', 'offline state');
    assert.equal(await cdp.evalJs('document.querySelector("#approve-confirm-btn").disabled'), true);
    await cdp.evalJs(`(() => { window.fetch = async (url, options) => {
      if (options?.method === 'POST') window.posts++;
      const original = await window.originalFetch(url);
      return Response.json({ ...await original.json(), status: 'succeeded' });
    };
    document.getElementById('approve-check').click(); })()`);
    await cdp.waitFor('document.querySelector("#approve-status-pill").textContent === "已完成"', 'recover original result');
    assert.equal(await cdp.evalJs('window.posts'), 0);
    assert.equal(await cdp.evalJs('document.getElementById("approve-actions").hidden'), true);
    assert.deepEqual(cdp.getPageErrors(), []);
  } finally {
    await cdp.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
});

test('dashboard browser behavior (#36): isolate new device B from online device A, show diagnostics, persist across reload, and support skipping', { timeout: 75_000 }, async t => {
  const cdp = await launchChromeCdp();
  if (!cdp) {
    t.skip('Chrome/Chromium binary not installed in this environment.');
    return;
  }

  const temp = await mkdtemp(join(tmpdir(), 'rcm-dash-onboarding-browser-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const admin = store.createGoogleUser({
    sub: 'sub-onboard-browser',
    email: 'onboard-browser@example.com',
    displayName: 'Onboarding Browser User',
    avatarUrl: null,
    adminEmails: new Set()
  }).user;

  const sessionToken = secret();
  store.putAuth(sessionToken, 'dashboard', 3600_000, {
    csrf: secret(),
    userId: admin.id,
    username: admin.email,
    role: admin.role
  });

  // Device A is already online and running commands before adding Device B
  const devA = store.pair(store.invite('Device A', ['read', 'write', 'exec'], admin.id), secret());
  const bootA = randomUUID();
  store.sync(devA.id, bootA, 'darwin', [], { agentVersion: '1.0.0' }, true, undefined, '1.0.0', 1);

  let dashboard;
  let deviceFlow;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      if (await deviceFlow.route(req, res, url)) return;
      if (!await dashboard.route(req, res, url)) {
        res.writeHead(404).end();
      }
    } catch {
      res.writeHead(500).end('Internal failure');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  deviceFlow = new DeviceFlow(store, origin);
  dashboard = new Dashboard(store, { origin }, deviceFlow);

  try {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const origSetInterval = window.setInterval.bind(window);
        window.__pollCount = 0;
        window.setInterval = (fn, ms, ...args) => {
          if (ms >= 1000) {
            return origSetInterval(() => {
              window.__pollCount += 1;
              return fn();
            }, 200, ...args);
          }
          return origSetInterval(fn, ms, ...args);
        };
      })();`
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Network.setCookie', {
      url: origin,
      name: 'rcm_dashboard',
      value: sessionToken,
      httpOnly: true,
      sameSite: 'Strict'
    });
    await cdp.send('Network.setCookie', {
      url: origin,
      name: 'rcm_lang',
      value: 'zh-CN',
      path: '/',
      sameSite: 'Lax'
    });
    await cdp.send('Page.navigate', { url: `${origin}/manage` });
    await cdp.waitFor(
      '!document.getElementById("app-view").hidden && document.getElementById("devices").textContent.includes("Device A")',
      'dashboard loaded with Device A online'
    );

    // 1. Open "+ 添加设备" while Device A flaps offline->online and executes a call: wizard must NOT close early
    await cdp.evalJs('document.getElementById("new-device").click()');
    await cdp.waitFor('document.getElementById("start-device-dialog").open', 'add device dialog opened');
    const cmdCopyMetrics = await cdp.evalJs(`(() => {
      const codeEl = document.getElementById("device-start-sh");
      const btnEl = document.getElementById("copy-device-sh");
      return {
        whiteSpace: getComputedStyle(codeEl).whiteSpace,
        height: codeEl.getBoundingClientRect().height,
        hasIcon: Boolean(btnEl.querySelector("svg.icon-copy")),
        ariaLabel: btnEl.getAttribute("aria-label")
      };
    })()`);
    assert.equal(cmdCopyMetrics.whiteSpace, 'nowrap');
    assert.ok(cmdCopyMetrics.height <= 36, `Expected single-line command height <= 36, got ${cmdCopyMetrics.height}`);
    assert.equal(cmdCopyMetrics.hasIcon, true);
    assert.equal(cmdCopyMetrics.ariaLabel, '复制命令');
    store.markOffline(devA.id, bootA);
    const bootA2 = randomUUID();
    store.sync(devA.id, bootA2, 'darwin', [], { agentVersion: '1.0.0' }, true, undefined, '1.0.0', 1);
    const callA1 = store.submit(devA.id, 'dc_call', { tool: 'list_directory', arguments: { path: '.' } }, admin.id);
    store.sync(devA.id, bootA2, 'darwin', []);
    store.sync(devA.id, bootA2, 'darwin', [{ id: callA1.id, seq: 2, status: 'succeeded', boot: bootA2, output: 'dir ok' }]);

    const pollBase1 = await cdp.evalJs('window.__pollCount');
    await cdp.waitFor(`window.__pollCount >= ${pollBase1 + 3}`, 'wizard stayed open across A reconnect & call');
    assert.equal(await cdp.evalJs('document.getElementById("start-device-dialog").open'), true);
    assert.equal(await cdp.evalJs('document.getElementById("device-onboarding-card").hidden'), true);

    // 2. Device B starts pairing; simulate approval (as if approved in verification tab) while add-device dialog watches
    const proofB = secret(), credB = secret();
    const offerB = deviceFlow.start('New Device B', hash(proofB), '/Users/test/ProjectB');
    const verifiedB = deviceFlow.verify(offerB.user_code, 'New Device B', ['read', 'write'], true, admin.id, 'client', 'full');
    assert.ok(verifiedB.deviceId);

    // Wizard sees exact pending Device B, moves to step 3 + status note, and stays open until B polls & syncs
    await cdp.waitFor(
      'document.getElementById("step-3").classList.contains("active") && !document.getElementById("add-device-watch-status").hidden && document.getElementById("add-device-watch-status").textContent.includes("New Device B")',
      'wizard bound to exact Device B'
    );
    assert.equal(await cdp.evalJs('document.getElementById("start-device-dialog").open'), true);
    assert.equal(await cdp.evalJs('document.getElementById("device-onboarding-card").hidden'), false);

    // Reload browser while B is paired but not yet online -> card persists accurately
    await cdp.send('Page.reload', { ignoreCache: true });
    await cdp.waitFor(
      '!document.getElementById("device-onboarding-card").hidden && document.getElementById("device-onboarding-card").textContent.includes("New Device B")',
      'onboarding card restored after reload'
    );
    const afterReloadWait = await cdp.evalJs('document.getElementById("device-onboarding-card").textContent');
    assert.match(afterReloadWait, /已完成/);
    assert.match(afterReloadWait, /连接中/);

    // 3. Complete Device B poll + offline/online check + OAuth missing diagnostic
    const rowB = store.db.prepare('SELECT data FROM auth WHERE digest=?').get(hash(offerB.device_code));
    const parsedB = JSON.parse(rowB.data);
    parsedB.lastPoll = 0;
    store.db.prepare('UPDATE auth SET data=? WHERE digest=?').run(JSON.stringify(parsedB), hash(offerB.device_code));
    const polledB = deviceFlow.poll(offerB.device_code, proofB, credB);
    assert.equal(polledB.device_id, verifiedB.deviceId);

    // While B has polled but not yet sent heartbeat -> offline diagnostic shown
    await cdp.waitFor(
      'document.getElementById("device-onboarding-card").textContent.includes("当前离线")',
      'card shows offline cause before first heartbeat'
    );

    // Send B's heartbeat -> Step 2 becomes done, and with 0 OAuth clients it prompts to complete OAuth
    const bootB = randomUUID();
    store.sync(verifiedB.deviceId, bootB, 'linux', [], { agentVersion: '1.0.0' }, true, undefined, '1.0.0', 1);
    await cdp.waitFor(
      'document.getElementById("device-onboarding-card").textContent.includes("尚未连接 AI 客户端")',
      'card shows OAuth incomplete cause once B is online'
    );

    const openGuide = 'Array.from(document.querySelectorAll("#device-onboarding-card button")).find(b => b.textContent === "查看连接步骤").click()';
    for (const open of [true, false, true]) {
      await cdp.evalJs(open ? openGuide : 'document.getElementById("toggle-client-connect").click()');
      const previous = await cdp.evalJs('window.__pollCount');
      await cdp.waitFor(`window.__pollCount >= ${previous + 2}`, 'two guide refreshes');
      assert.equal(await cdp.evalJs('document.getElementById("client-connect-body").hidden'), !open);
      assert.equal(await cdp.evalJs('document.getElementById("toggle-client-connect").getAttribute("aria-expanded")'), String(open));
      assert.equal(await cdp.evalJs('document.getElementById("toggle-client-connect").textContent'), open ? '收起教程' : '展开教程');
    }

    // 4. Add OAuth authorization, then simulate failed call on B -> failure cause + task detail button
    store.putAuth(secret(), 'access', 60_000, { userId: admin.id, clientId: 'chatgpt_client', sessionId: 'sess-b' });
    const failB = store.submit(verifiedB.deviceId, 'dc_call', { tool: 'read_file', arguments: { path: '/no/such/file' } }, admin.id);
    store.sync(verifiedB.deviceId, bootB, 'linux', []);
    store.sync(verifiedB.deviceId, bootB, 'linux', [{ id: failB.id, seq: 2, status: 'failed', boot: bootB, output: 'Permission denied on workspace boundary\ndetail line 2' }]);
    await cdp.waitFor(
      'document.getElementById("device-onboarding-card").textContent.includes("Permission denied on workspace boundary") && document.getElementById("device-onboarding-card").textContent.includes("查看调用详情")',
      'card displays failure cause and view-task action'
    );

    // 5. Another succeeded call on Device A must NOT mark Device B's Step 3 as done
    const callA2 = store.submit(devA.id, 'dc_call', { tool: 'read_file', arguments: { path: 'index.ts' } }, admin.id);
    store.sync(devA.id, bootA2, 'darwin', []);
    store.sync(devA.id, bootA2, 'darwin', [{ id: callA2.id, seq: 2, status: 'succeeded', boot: bootA2, output: 'ok' }]);
    const pollBase2 = await cdp.evalJs('window.__pollCount');
    await cdp.waitFor(`window.__pollCount >= ${pollBase2 + 2}`, 'wait polls after Device A call');
    const step3AfterA = await cdp.evalJs('document.querySelectorAll("#device-onboarding-card .onboarding-step")[2].className');
    assert.equal(step3AfterA.includes('is-done'), false);

    // 6. Succeeded read-only call on Device B completes Step 3 and persists across page reload
    const okB = store.submit(verifiedB.deviceId, 'dc_call', { tool: 'list_directory', arguments: { path: '.' } }, admin.id);
    store.sync(verifiedB.deviceId, bootB, 'linux', []);
    store.sync(verifiedB.deviceId, bootB, 'linux', [{ id: okB.id, seq: 2, status: 'succeeded', boot: bootB, output: 'src/' }]);
    await cdp.waitFor(
      'document.querySelectorAll("#device-onboarding-card .onboarding-step")[2].classList.contains("is-done") && document.getElementById("device-onboarding-card").textContent.includes("list_directory")',
      'Step 3 succeeded on Device B call'
    );

    await cdp.send('Page.reload', { ignoreCache: true });
    await cdp.waitFor(
      '!document.getElementById("device-onboarding-card").hidden && document.querySelectorAll("#device-onboarding-card .onboarding-step")[2].classList.contains("is-done")',
      'Step 3 completion preserved after reload'
    );

    // 7. Clicking dismiss hides card and keeps it dismissed after reload
    await cdp.evalJs('document.getElementById("onboarding-dismiss-btn").click()');
    await cdp.waitFor('document.getElementById("device-onboarding-card").hidden', 'card dismissed');
    await cdp.send('Page.reload', { ignoreCache: true });
    await cdp.waitFor('!document.getElementById("app-view").hidden && document.getElementById("devices").textContent.includes("New Device B")', 'reloaded after dismiss');
    assert.equal(await cdp.evalJs('document.getElementById("device-onboarding-card").hidden'), true);

    assert.deepEqual(cdp.getPageErrors(), []);
  } finally {
    await cdp.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
});

test('dashboard browser bilingual flow: auto-detects en, switches live zh-CN <-> en, persists across reload, covers /approve and /oauth/authorize, and verifies layout invariants', { timeout: 75_000 }, async t => {
  const cdp = await launchChromeCdp();
  if (!cdp) {
    t.skip('Chrome/Chromium binary not installed in this environment.');
    return;
  }

  const temp = await mkdtemp(join(tmpdir(), 'rcm-dash-bilingual-'));
  const store = new Store(join(temp, 'gateway.sqlite'));
  const adminCreated = store.createGoogleUser({
    sub: 'sub-bilingual-admin',
    email: 'bilingual-admin@example.com',
    displayName: 'Bilingual Admin',
    avatarUrl: null,
    adminEmails: new Set()
  });
  assert.equal(adminCreated.status, 'ok');
  const admin = adminCreated.user;

  const sessionToken = secret();
  store.putAuth(sessionToken, 'dashboard', 3600_000, {
    csrf: secret(),
    userId: admin.id,
    username: admin.email,
    role: admin.role
  });

  const devOnline = store.pair(store.invite('MacBook Pro Work', ['read', 'write', 'exec'], admin.id, 'client', 'full'), secret());
  store.sync(devOnline.id, randomUUID(), 'darwin', [], { agentVersion: '1.0.0' }, true, undefined, '1.0.0', 1);

  const devAsk = store.pair(store.invite('Linux Workstation', ['read', 'write', 'exec'], admin.id, 'client', 'ask'), secret());
  const askBoot = randomUUID();
  store.sync(devAsk.id, askBoot, 'linux', [], { agentVersion: '1.0.0' }, true, undefined, '1.0.0', 1);
  const pendingTask = store.submit(devAsk.id, 'dc_call', { tool: 'write_file', arguments: { path: 'notes.txt', content: 'hi' } }, admin.id);
  store.sync(devAsk.id, askBoot, 'linux', []);

  let origin = '';
  let dashboard;
  let oauth;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      if (await oauth.route(req, res, url)) return;
      if (!await dashboard.route(req, res, url)) res.writeHead(404).end();
    } catch {
      res.writeHead(500).end('Internal failure');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  dashboard = new Dashboard(store, { origin });
  oauth = new OAuth(store, { origin, ownerKey: secret(), googleEnabled: true });

  try {
    const reg = await (await fetch(origin + '/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT Browser Test',
        redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect']
      })
    })).json();
    // Emulate an en-US browser deterministically regardless of host OS locale
    await cdp.send('Network.setExtraHTTPHeaders', { headers: { 'Accept-Language': 'en-US,en;q=0.9' } });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        Object.defineProperty(navigator, 'language', { configurable: true, get: () => 'en-US' });
        Object.defineProperty(navigator, 'languages', { configurable: true, get: () => ['en-US', 'en'] });
      })();`
    });

    // 1. Fresh Chrome (en-US): landing page auto-detects English and toggles cleanly
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: origin + '/' });
    await cdp.waitFor('document.documentElement.lang === "en" && document.querySelector(".hero h1")?.textContent.includes("ChatGPT")', 'landing defaults to English');
    const landingH1En = await cdp.evalJs('document.querySelector(".hero h1").textContent');
    assert.match(landingH1En, /Access your computer from ChatGPT/);
    assert.equal(await cdp.evalJs('document.documentElement.scrollWidth <= window.innerWidth + 1'), true);

    await cdp.evalJs('document.getElementById("lang-toggle").click()');
    await cdp.waitFor('document.documentElement.lang === "zh-CN"', 'landing toggled to zh-CN');
    assert.match(await cdp.evalJs('document.querySelector(".hero h1").textContent'), /用 ChatGPT 访问你的电脑/);

    // Reset back to system/auto via clearing storage + cookies before console test
    await cdp.evalJs('(() => { localStorage.removeItem("rcm_lang"); document.cookie = "rcm_lang=; Path=/; Max-Age=0"; })()');
    await cdp.send('Network.setCookie', {
      url: origin,
      name: 'rcm_dashboard',
      value: sessionToken,
      httpOnly: true,
      sameSite: 'Strict'
    });

    // 2. Console auto-detects English, renders aligned 3-column device buttons & zero overflow across 1440/390/320
    await cdp.send('Page.navigate', { url: origin + '/manage' });
    await cdp.waitFor('!document.getElementById("app-view").hidden && document.getElementById("page-title").textContent === "My Devices" && document.getElementById("devices").textContent.includes("MacBook Pro Work")', 'console auto-detects English');

    const deviceRowLayout = await cdp.evalJs(`(() => {
      const item = Array.from(document.querySelectorAll('#devices .device-item')).find(el => el.textContent.includes('MacBook Pro Work'));
      const trig = item.querySelector('.approval-trigger').getBoundingClientRect();
      const setBtn = item.querySelector('.device-settings-btn').getBoundingClientRect();
      const recBtn = item.querySelector('.device-reconnect-btn').getBoundingClientRect();
      return {
        fullOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        modeLabel: item.querySelector('.approval-trigger-label').textContent,
        settingsLabel: item.querySelector('.device-settings-btn').textContent,
        reconnectLabel: item.querySelector('.device-reconnect-btn').textContent,
        reconnectDisabled: item.querySelector('.device-reconnect-btn').disabled,
        reconnectHasSvg: Boolean(item.querySelector('.device-reconnect-btn svg')),
        alignedY: Math.abs(trig.top - setBtn.top) <= 2 && Math.abs(setBtn.top - recBtn.top) <= 2
      };
    })()`);
    assert.equal(deviceRowLayout.fullOverflow, false);
    assert.equal(deviceRowLayout.modeLabel, 'Full Access');
    assert.equal(deviceRowLayout.settingsLabel, 'Settings');
    assert.equal(deviceRowLayout.reconnectLabel, 'Reconnect');
    assert.equal(deviceRowLayout.reconnectDisabled, true);
    assert.equal(deviceRowLayout.reconnectHasSvg, false);
    assert.equal(deviceRowLayout.alignedY, true);

    for (const width of [390, 320]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: true });
      const overflow = await cdp.evalJs('document.documentElement.scrollWidth > window.innerWidth + 1');
      assert.equal(overflow, false, `English console should have zero horizontal overflow at ${width}px`);
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // 3. Live switch in Settings: en -> zh-CN -> en, persisted across reload
    await cdp.evalJs('document.querySelector(\'.nav-link[data-panel="settings"]\').click()');
    await cdp.waitFor('document.getElementById("page-title").textContent === "Settings"', 'opened Settings in English');
    await cdp.evalJs('document.querySelector(\'[data-lang-choice="zh-CN"]\').click()');
    await cdp.waitFor('document.documentElement.lang === "zh-CN" && document.getElementById("page-title").textContent === "账号设置"', 'live switch to zh-CN');
    assert.equal(await cdp.evalJs('localStorage.getItem("rcm_lang")'), 'zh-CN');

    await cdp.evalJs('document.querySelector(\'[data-lang-choice="en"]\').click()');
    await cdp.waitFor('document.documentElement.lang === "en" && document.getElementById("page-title").textContent === "Settings"', 'live switch back to en');
    assert.equal(await cdp.evalJs('localStorage.getItem("rcm_lang")'), 'en');
    assert.match(await cdp.evalJs('document.cookie'), /rcm_lang=en/);

    await cdp.send('Page.reload', { ignoreCache: true });
    await cdp.waitFor('document.documentElement.lang === "en" && document.getElementById("page-title").textContent === "My Devices"', 'en persists after reload');

    // 4. Standalone /approve/<uuid> renders English and toggles live
    await cdp.send('Page.navigate', { url: `${origin}/approve/${pendingTask.id}` });
    await cdp.waitFor('!document.getElementById("approve-card").hidden && document.getElementById("approve-confirm-btn").textContent === "Approve"', 'standalone approve renders in English');
    assert.equal(await cdp.evalJs('document.getElementById("approve-deny-btn").textContent'), 'Deny');
    await cdp.evalJs('document.getElementById("approve-lang-toggle").click()');
    await cdp.waitFor('document.documentElement.lang === "zh-CN" && document.getElementById("approve-confirm-btn").textContent === "批准执行"', 'approve toggles to zh-CN');
    await cdp.evalJs('document.getElementById("approve-lang-toggle").click()');
    await cdp.waitFor('document.documentElement.lang === "en" && document.getElementById("approve-confirm-btn").textContent === "Approve"', 'approve toggles back to en');

    // 5. Server-rendered /oauth/authorize respects rcm_lang=en and toggles via ?lang=zh-CN link
    const oauthParams = new URLSearchParams({
      client_id: reg.client_id,
      redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      response_type: 'code',
      code_challenge: hash(secret() + secret()),
      code_challenge_method: 'S256',
      state: 'st-e2e-lang',
      resource: origin + '/mcp',
      scope: 'remote:use'
    });
    await cdp.send('Page.navigate', { url: `${origin}/oauth/authorize?${oauthParams.toString()}` });
    await cdp.waitFor('document.documentElement.lang === "en" && document.querySelector(".login-card h1")?.textContent === "Authorize AI Client"', 'OAuth consent renders in English');
    await cdp.evalJs('document.querySelector(".login-footer-link a[href*=\\"lang=zh-CN\\"]").click()');
    await cdp.waitFor('document.documentElement.lang === "zh-CN" && document.querySelector(".login-card h1")?.textContent === "授权 AI 客户端"', 'OAuth consent toggles to zh-CN');

    assert.deepEqual(cdp.getPageErrors(), []);
  } finally {
    await cdp.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
});
