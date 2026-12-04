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
import { Store } from '../dist/store.js';
import { secret } from '../dist/protocol.js';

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

async function launchChromeCdp() {
  const chromePath = findChromeBinary();
  if (!chromePath) return null;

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

  let port = '';
  let stderrLog = '';
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timed out waiting for Chrome DevTools port.\n${stderrLog}`)), 10000);
    proc.on('exit', code => {
      clearTimeout(timeout);
      reject(new Error(`Chrome exited early (${code}).\n${stderrLog}`));
    });
    proc.stderr.on('data', chunk => {
      stderrLog += chunk.toString();
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrLog);
      if (match) {
        port = match[1];
        proc.stderr.destroy();
        clearTimeout(timeout);
        resolve();
      }
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let targets = await (await fetch(`${baseUrl}/json/list`)).json();
  let pageTarget = targets.find(t => t.type === 'page');
  if (!pageTarget) {
    const newTargetRes = await fetch(`${baseUrl}/json/new?about:blank`, { method: 'PUT' });
    pageTarget = await newTargetRes.json();
  }
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const pageErrors = [];
  ws.addEventListener('message', event => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
      else resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const desc = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'Uncaught runtime exception';
      pageErrors.push(desc);
    }
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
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
    while (Date.now() - start < timeoutMs) {
      if (pageErrors.length) {
        throw new Error(`Browser page exception: ${pageErrors.join(' | ')}`);
      }
      const value = await evalJs(expression);
      if (value) return value;
      await new Promise(r => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for ${label}`);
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
      await send('Browser.close').catch(() => {});
      try { ws.close(); } catch {}
      try { proc.stderr?.destroy(); } catch {}
      try { proc.kill('SIGKILL'); } catch {}
      try { proc.unref(); } catch {}
      await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

test('dashboard browser behavior: preserve edits across polls, recover failed saves, and update open task detail live', async t => {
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
    await cdp.send('Network.setCookie', {
      url: origin,
      name: 'rcm_dashboard',
      value: sessionToken,
      httpOnly: true,
      sameSite: 'Strict'
    });
    await cdp.send('Page.navigate', { url: origin + '/manage' });

    await cdp.waitFor(
      '!document.getElementById("app-view").hidden && document.getElementById("last-refresh").textContent.includes("更新于")',
      'dashboard boot'
    );

    // Scenario 1: Preserve unsaved edits in #admin-policy-form across multiple automatic polls, then reset to baseline.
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
      'document.getElementById("admin-policy-state").classList.contains("saved") && document.getElementById("admin-policy-feedback").textContent.includes("已保存并立即生效")',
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
    await cdp.evalJs('document.querySelector("#tasks tr button").click()');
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

    // Offline smartDev shows 等待设备同步; after reconnect ack it becomes 已生效
    const syncStateOffline = await cdp.evalJs(`(() => {
      const items = Array.from(document.querySelectorAll("#devices .device-item"));
      const item = items.find(el => el.textContent.includes("Offline Smart Mac"));
      return item ? item.querySelector(".sync-pill-pending")?.textContent || "" : "";
    })()`);
    assert.equal(syncStateOffline, '等待设备同步');

    const newSmartBoot = randomUUID();
    const syncRes1 = store.sync(smartDev.id, newSmartBoot, 'darwin', [], undefined, true, undefined, '1.0.0');
    store.sync(smartDev.id, newSmartBoot, 'darwin', [], undefined, true, undefined, '1.0.0', syncRes1.policyRevision);
    const pollBaseSync = await cdp.evalJs('window.__pollCount');
    await cdp.waitFor(`window.__pollCount >= ${pollBaseSync + 2}`, 'poll refreshes sync pill');
    const syncStateOnline = await cdp.evalJs(`(() => {
      const items = Array.from(document.querySelectorAll("#devices .device-item"));
      const item = items.find(el => el.textContent.includes("Offline Smart Mac"));
      return item ? item.querySelector(".sync-pill-synced")?.textContent || "" : "";
    })()`);
    assert.equal(syncStateOnline, '已生效');

    // Switch ReadOnly Device from 'ask' to 'full' in UI; read-only capability must remain ['read']
    await cdp.evalJs(`(() => {
      const items = Array.from(document.querySelectorAll("#devices .device-item"));
      const roItem = items.find(el => el.textContent.includes("ReadOnly Device"));
      const sel = roItem.querySelector("select.approval-select");
      sel.value = "full";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await cdp.waitFor(`(() => {
      const items = Array.from(document.querySelectorAll("#devices .device-item"));
      const roItem = items.find(el => el.textContent.includes("ReadOnly Device"));
      return roItem && roItem.textContent.includes("审批模式：完全访问");
    })()`, 'readonly device mode switched to full');
    assert.deepEqual(store.devices(admin.id).find(d => d.id === roDev.id)?.capabilities, ['read']);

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

    // Expand Offline Smart Mac drawer -> open Advanced Settings -> remove remembered rule
    await cdp.evalJs(`(() => {
      const items = Array.from(document.querySelectorAll("#devices .device-item"));
      const item = items.find(el => el.textContent.includes("Offline Smart Mac"));
      item.querySelector("button").click();
    })()`);
    await cdp.waitFor('document.querySelector(".approval-rule-row button") !== null', 'remembered rule visible in drawer');
    await cdp.evalJs('document.querySelector(".approval-rule-row button").click()');
    await cdp.waitFor('document.querySelector(".approval-rule-row") === null', 'remembered rule deleted via UI');
    assert.equal(store.devices(admin.id).find(d => d.id === smartDev.id)?.approvalRules.length, 0);

    assert.deepEqual(cdp.getPageErrors(), []);
  } finally {
    await cdp.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
});
