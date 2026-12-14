import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, describeTaskOutcome, evaluateMonthlySoftQuota } from '../dist/store.js';
import { compareSemver, coreResult, coreResultBytes, describeApprovalRuleCandidate, devicePolicy, endpoint, evaluateVersionStatus, extractSafeCommandPrefix, hash, maxCoreResultBytes, parseSemver, projectVersion, secret, syncReply } from '../dist/protocol.js';

test('store: invites, capability checks, lost responses, replacement, terminal acknowledgement and revocation', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rcm-store-'));
  const db = new Store(join(tmp, 'state.sqlite'));
  try {
    const invite = db.invite('test', ['read']);
    const credential = secret(), agent = db.pair(invite, credential);
    assert.ok(agent);
    assert.equal(db.pair(invite, secret()), undefined);
    const expired = db.invite('unused', ['read']);
    db.db.exec('UPDATE invites SET expires=0');
    assert.equal(db.pair(expired, secret()), undefined);
    assert.throws(() => db.submit(agent.id, 'dc_call', { tool: 'read_file', arguments: { path: 'file' } }), /offline/);
    const boot = randomUUID();
    db.sync(agent.id, boot, 'darwin', []);
    assert.throws(() => db.submit(agent.id, 'dc_call', { tool: 'write_file', arguments: {} }), /not paired/);
    const a = db.submit(agent.id, 'dc_call', { tool: 'read_file', arguments: { path: 'file' } });
    const b = db.submit(agent.id, 'dc_call', { tool: 'read_file', arguments: { path: 'other' } });
    const c = db.submit(agent.id, 'dc_call', { tool: 'read_file', arguments: { path: 'never' } });
    assert.equal(db.cancel(c.id).status, 'cancelled');
    let reply = db.sync(agent.id, boot, 'darwin', []);
    assert.deepEqual(new Set(reply.jobs.map(j => j.id)), new Set([a.id, b.id]));
    assert.deepEqual(db.sync(agent.id, boot, 'darwin', []), reply);
    db.sync(agent.id, boot, 'darwin', [{ id: a.id, seq: 3, status: 'running', output: 'in progress' }]);
    db.sync(agent.id, boot, 'darwin', [{ id: a.id, seq: 2, status: 'running', output: 'stale' }]);
    assert.equal(db.task(a.id).output, 'in progress');
    const done = { id: a.id, seq: 4, status: 'succeeded', output: 'done' };
    assert.deepEqual(db.sync(agent.id, boot, 'darwin', [done]).ack, [a.id]);
    assert.deepEqual(db.sync(agent.id, boot, 'darwin', [done]).ack, [a.id]);
    const newBoot = randomUUID();
    assert.deepEqual(db.sync(agent.id, newBoot, 'darwin', []).jobs, []);
    assert.equal(db.task(b.id).status, 'interrupted');
    assert.equal(db.sync(agent.id, boot, 'darwin', []), undefined);
    assert.equal(db.revoke(agent.id), true);
    assert.equal(db.deviceByToken(credential), undefined);
    const audit = JSON.stringify(db.db.prepare('SELECT * FROM audit').all());
    assert.match(audit, /task_dispatched/);
    assert.doesNotMatch(audit, /"path"|in progress|never/);
    assert.equal(audit.includes(credential), false);
    assert.equal(db.totalCalls(), 3);
    db.db.exec('UPDATE audit SET at=0');
    db.maintain();
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM audit').get().n, 0);
    assert.equal(db.totalCalls(), 3);
  } finally { db.db.close(); rmSync(tmp, { recursive: true, force: true }); }
});
test('endpoint: HTTPS and explicit IPv4 loopback only', () => {
  assert.equal(endpoint('https://example.com').origin, 'https://example.com');
  assert.equal(endpoint('http://127.0.0.1:8181', true).origin, 'http://127.0.0.1:8181');
  for (const s of ['http://127.0.0.1:8181/path', 'http://example.com', 'https://x@y.com', 'https://example.com/?q=secret'])
    assert.throws(() => endpoint(s, true), /HTTPS origin/);
});

test('task history upgrade preserves existing devices and results', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rcm-history-'));
  const file = join(tmp, 'state.sqlite');
  let store = new Store(file);
  try {
    const credential = secret();
    const { id: device } = store.pair(store.invite('fixture', ['read']), credential);
    store.sync(device, randomUUID(), 'linux', []);
    const lastSeen = store.devices()[0].lastSeen;
    const task = store.submit(device, 'dc_call', { tool: 'read_file', arguments: { path: 'hello.txt' } });
    store.finish(task.id, 'succeeded', 'retained output');
    store.db.exec('ALTER TABLE tasks DROP COLUMN tool_name; ALTER TABLE tasks DROP COLUMN background; ALTER TABLE devices DROP COLUMN last_seen');
    store.db.close();

    store = new Store(file);
    assert.equal(store.deviceByToken(credential).id, device);
    assert.equal(store.devices()[0].lastSeen, lastSeen);
    assert.equal(store.view(store.task(task.id)).output, 'retained output');
    assert.deepEqual(store.backgroundCalls(10), []);
  } finally { store.db.close(); rmSync(tmp, { recursive: true, force: true }); }
});

test('unready executors hold queued tasks and an old boot cannot mark its replacement offline', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-readiness-'));
  const store = new Store(join(folder, 'gateway.sqlite'));
  try {
    const credential = secret();
    const device = store.pair(store.invite('ready-device', ['read']), credential).id;
    const oldBoot = randomUUID();
    const boot = randomUUID();
    store.sync(device, oldBoot, 'darwin', []);
    store.sync(device, boot, 'darwin', []);
    store.markOffline(device, oldBoot);
    assert.equal(store.devices()[0].online, true);

    const job = store.submit(device, 'dc_call', { tool: 'read_file', arguments: { path: 'hello.txt' } });
    assert.deepEqual(store.sync(device, boot, 'darwin', [], undefined, false).jobs, []);
    assert.equal(store.devices()[0].online, false);
    assert.ok(store.devices()[0].lastSeen);
    assert.equal(store.task(job.id).status, 'queued');
    assert.deepEqual(store.sync(device, boot, 'darwin', []).jobs.map(task => task.id), [job.id]);
    const lastSeen = store.devices()[0].lastSeen;
    store.markOffline(device, boot);
    assert.equal(store.devices()[0].online, false);
    assert.equal(store.devices()[0].lastSeen, lastSeen);
    assert.equal(store.task(job.id).status, 'interrupted');
  } finally { store.db.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('unsupported stored tasks never block current Agent work or erase completed results', () => {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-unsupported-task-'));
  const store = new Store(join(folder, 'gateway.sqlite'));
  try {
    const device = store.pair(store.invite('fixture', ['read']), secret()).id;
    const boot = randomUUID();
    store.sync(device, boot, 'linux', []);
    const args = { tool: 'read_file', arguments: { path: 'hello.txt' } };
    const queued = store.submit(device, 'dc_call', args);
    const dispatched = store.submit(device, 'dc_call', args);
    const completed = store.submit(device, 'dc_call', args);
    const current = store.submit(device, 'dc_call', args);
    store.finish(completed.id, 'succeeded', 'retained');
    store.db.prepare('UPDATE tasks SET op=? WHERE id IN (?,?,?)').run('unknown_operation', queued.id, dispatched.id, completed.id);
    store.db.prepare("UPDATE tasks SET status='dispatched',boot=? WHERE id=?").run(boot, dispatched.id);

    const reply = syncReply.parse(store.sync(device, boot, 'linux', []));
    assert.equal(reply.deviceName, 'fixture');
    assert.deepEqual(reply.jobs.map(job => job.id), [current.id]);
    assert.equal(store.task(queued.id).status, 'interrupted');
    assert.equal(store.task(dispatched.id).status, 'interrupted');
    assert.equal(store.task(completed.id).output, 'retained');
  } finally { store.db.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('sync includes deviceName and owner userEmail on non-fast-path responses', () => {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-sync-meta-'));
  const store = new Store(join(folder, 'gateway.sqlite'));
  try {
    const created = store.createGoogleUser({
      sub: 'sub-sync-meta',
      email: 'owner@example.com',
      displayName: 'Owner',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(created.status, 'ok');
    const device = store.pair(store.invite('macbook-pro', ['read', 'exec'], created.user.id), secret(), created.user.id).id;
    const boot = randomUUID();
    const reply = syncReply.parse(store.sync(device, boot, 'darwin', []));
    assert.equal(reply.deviceName, 'macbook-pro');
    assert.equal(reply.userEmail, 'owner@example.com');
    assert.deepEqual(reply.capabilities, ['read', 'exec']);
  } finally { store.db.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('schema v1->v2 migration backfills duration_ms and desensitized usage_events', () => {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-v2-migrate-'));
  const file = join(folder, 'gateway.sqlite');
  let store = new Store(file);
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 5);
    const created = store.createGoogleUser({
      sub: 'sub-migrate-v2',
      email: 'migrate@example.com',
      displayName: 'Migrator',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(created.status, 'ok');
    const dev = store.pair(store.invite('box', ['read'], created.user.id), secret());
    store.sync(dev.id, randomUUID(), 'linux', []);
    const t = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: '/secret/top.txt' } }, created.user.id);
    store.finish(t.id, 'succeeded', 'SECRET_OUTPUT_CONTENT');

    // Simulate a v1 database snapshot before closing
    store.db.exec('DROP INDEX IF EXISTS tasks_payload_purge; DROP TABLE usage_events; ALTER TABLE tasks DROP COLUMN duration_ms; ALTER TABLE tasks DROP COLUMN payload_purged; ALTER TABLE tasks DROP COLUMN payload_purged_at; PRAGMA user_version = 1;');
    store.db.close();

    store = new Store(file);
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 5);
    const cols = store.db.prepare('PRAGMA table_info(usage_events)').all().map(c => c.name);
    assert.equal(cols.includes('args'), false);
    assert.equal(cols.includes('output'), false);
    assert.equal(cols.includes('mcp_result'), false);

    const migratedRow = store.db.prepare('SELECT * FROM usage_events WHERE task_id=?').get(t.id);
    assert.equal(migratedRow.tool_name, 'read_file');
    assert.equal(migratedRow.status, 'succeeded');
    assert.ok(migratedRow.duration_ms >= 0);
    assert.equal(store.monthlyCalls(created.user.id), 1);
  } finally { store.db.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('usageAnalytics aggregates trends, tools, devices and survives task retention cleanup, plus soft quota evaluation', () => {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-usage-analytics-'));
  const store = new Store(join(folder, 'gateway.sqlite'));
  try {
    const u = store.createGoogleUser({
      sub: 'sub-usage',
      email: 'usage@example.com',
      displayName: 'Usage User',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(u.status, 'ok');
    const userId = u.user.id;
    const dev1 = store.pair(store.invite('MacBook', ['read', 'write'], userId), secret());
    const dev2 = store.pair(store.invite('Linux-VM', ['read', 'write', 'exec'], userId), secret());
    store.sync(dev1.id, randomUUID(), 'darwin', []);
    store.sync(dev2.id, randomUUID(), 'linux', []);

    const t1 = store.submit(dev1.id, 'dc_call', { tool: 'read_file', arguments: { path: 'a.txt' } }, userId);
    store.finish(t1.id, 'succeeded', 'ok-1');
    const t2 = store.submit(dev1.id, 'dc_call', { tool: 'read_file', arguments: { path: 'b.txt' } }, userId);
    store.finish(t2.id, 'failed', 'err-2');
    const t3 = store.submit(dev2.id, 'dc_call', { tool: 'write_file', arguments: { path: 'c.txt' } }, userId);
    store.finish(t3.id, 'succeeded', 'ok-3');
    const t4 = store.submit(dev2.id, 'dc_call', { tool: 'start_process', arguments: { command: 'ls' } }, userId);
    store.finish(t4.id, 'denied', 'denied-4');

    // Revoke and delete dev2 to verify distribution falls back cleanly while keeping counts
    assert.equal(store.revoke(dev2.id, userId), true);
    assert.equal(store.deleteRevokedDevice(dev2.id, userId), true);

    // Backdate t1 to 10 days ago (still in same month if now is 20th, and >7d task retention)
    const now = Date.UTC(2026, 10, 20, 12, 0, 0);
    const tenDaysAgo = now - 10 * 86400000;
    const twoMonthsAgo = Date.UTC(2026, 8, 15, 10, 0, 0);
    store.db.prepare('UPDATE tasks SET created=?, changed=?, duration_ms=? WHERE id=?').run(tenDaysAgo, tenDaysAgo + 250, 250, t1.id);
    store.db.prepare('UPDATE usage_events SET created_at=?, finished_at=?, duration_ms=? WHERE task_id=?').run(tenDaysAgo, tenDaysAgo + 250, 250, t1.id);
    store.db.prepare('UPDATE tasks SET created=?, changed=?, duration_ms=? WHERE id IN (?,?,?)').run(now - 3600000, now - 3599000, 1000, t2.id, t3.id, t4.id);
    store.db.prepare('UPDATE usage_events SET created_at=?, finished_at=?, duration_ms=? WHERE task_id IN (?,?,?)').run(now - 3600000, now - 3599000, 1000, t2.id, t3.id, t4.id);

    // Insert a historical event from 2 months ago directly into usage_events
    store.db.prepare(
      "INSERT INTO usage_events(task_id,user_id,device_id,tool_name,op,status,created_at,finished_at,duration_ms) VALUES(?,?,?,?,?,?,?,?,?)"
    ).run(randomUUID(), userId, dev1.id, 'read_file', 'dc_call', 'succeeded', twoMonthsAgo, twoMonthsAgo + 100, 100);

    // Run maintain(7): t1 should be purged from tasks, but usageAnalytics still retains it!
    store.maintain(7);
    assert.equal(store.task(t1.id, userId), undefined);

    const analytics = store.usageAnalytics(userId, { now });
    assert.equal(analytics.summary.monthCalls, 4);
    assert.equal(analytics.summary.last30dCalls, 4);
    assert.equal(analytics.summary.terminalCalls30d, 4);
    assert.equal(analytics.summary.succeededCalls30d, 2);
    assert.equal(analytics.summary.failedCalls30d, 1);
    assert.equal(analytics.summary.deniedOrCancelledCalls30d, 1);
    assert.equal(analytics.summary.successRate30d, 50);
    assert.equal(analytics.summary.avgDurationMs30d, 813);
    assert.equal(analytics.monthlyTrend.length, 6);
    assert.equal(analytics.monthlyTrend[3].month, '2026-09');
    assert.equal(analytics.monthlyTrend[3].calls, 1);
    assert.equal(analytics.monthlyTrend[5].month, '2026-11');
    assert.equal(analytics.monthlyTrend[5].calls, 4);
    assert.equal(analytics.dailyTrend.length, 30);
    assert.equal(analytics.topTools[0].toolName, 'read_file');
    assert.equal(analytics.topTools[0].calls, 2);
    assert.equal(analytics.deviceDistribution.length, 2);
    const dev2Entry = analytics.deviceDistribution.find(d => d.deviceId === dev2.id);
    assert.equal(dev2Entry.deleted, true);
    assert.equal(dev2Entry.calls, 2);
    assert.equal(dev2Entry.sharePercent, 50);

    // Soft quota evaluator boundary checks
    assert.equal(evaluateMonthlySoftQuota(10, null, now), null);
    assert.equal(evaluateMonthlySoftQuota(10, 0, now), null);
    const okQuota = evaluateMonthlySoftQuota(3, 5, now);
    assert.equal(okQuota.status, 'ok');
    assert.equal(okQuota.warning, false);
    assert.equal(okQuota.blocking, false);
    const warnQuota = evaluateMonthlySoftQuota(4, 5, now);
    assert.equal(warnQuota.status, 'warning');
    assert.equal(warnQuota.percent, 80);
    assert.equal(warnQuota.warning, true);
    assert.equal(warnQuota.blocking, false);
    assert.match(warnQuota.message, /80% soft quota/);
    const exceededQuota = evaluateMonthlySoftQuota(6, 5, now);
    assert.equal(exceededQuota.status, 'exceeded');
    assert.equal(exceededQuota.percent, 120);
    assert.equal(exceededQuota.warning, true);
    assert.equal(exceededQuota.blocking, false);
  } finally { store.db.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('schema v2->v3 migration and short-lived relay payload purge preserve metadata and usage analytics', () => {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-payload-ttl-'));
  const file = join(folder, 'gateway.sqlite');
  let store = new Store(file);
  try {
    const u = store.createGoogleUser({
      sub: 'sub-ttl',
      email: 'ttl@example.com',
      displayName: 'TTL User',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(u.status, 'ok');
    const userId = u.user.id;
    const dev = store.pair(store.invite('TTL-Box', ['read', 'write'], userId), secret());
    const boot = randomUUID();
    store.sync(dev.id, boot, 'darwin', []);

    const expiredDone = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: '/secret/a.txt' } }, userId);
    store.finish(expiredDone.id, 'succeeded', 'SECRET_OUTPUT_OLD', { content: [{ type: 'text', text: 'SECRET_MCP_OLD' }] });

    const freshDone = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: '/secret/b.txt' } }, userId);
    store.finish(freshDone.id, 'succeeded', 'FRESH_OUTPUT', { content: [{ type: 'text', text: 'FRESH_MCP' }] });

    const activeTask = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: '/secret/c.txt', content: 'keep-me' } }, userId);

    // Simulate v2 DB snapshot and verify v2 -> v3 migration
    store.db.exec('DROP INDEX IF EXISTS tasks_payload_purge; ALTER TABLE tasks DROP COLUMN payload_purged; ALTER TABLE tasks DROP COLUMN payload_purged_at; PRAGMA user_version = 2;');
    store.db.close();

    store = new Store(file);
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 5);

    const now = Date.now();
    // Backdate expiredDone to 31m ago, freshDone to 5m ago, activeTask to 40m ago (with future deadline)
    store.db.prepare('UPDATE tasks SET created=?, changed=? WHERE id=?').run(now - 31 * 60_000 - 150, now - 31 * 60_000, expiredDone.id);
    store.db.prepare('UPDATE tasks SET created=?, changed=? WHERE id=?').run(now - 5 * 60_000 - 80, now - 5 * 60_000, freshDone.id);
    store.db.prepare('UPDATE tasks SET created=?, changed=?, deadline=? WHERE id=?').run(now - 40 * 60_000, now - 40 * 60_000, now + 600_000, activeTask.id);

    // resultTtlMinutes = 0 disables early payload purge
    assert.equal(store.purgeExpiredPayloads(0, now), 0);
    assert.equal(store.task(expiredDone.id).output, 'SECRET_OUTPUT_OLD');

    // Default 30m TTL purges only expiredDone, keeping freshDone and activeTask untouched
    store.maintain(7, 90, 30, 210, 30);

    const purgedRow = store.task(expiredDone.id);
    assert.equal(purgedRow.args, '{}');
    assert.equal(purgedRow.output, null);
    assert.equal(purgedRow.mcp_result, null);
    assert.equal(purgedRow.payload_purged, 1);
    assert.ok(purgedRow.payload_purged_at > 0);

    const purgedView = store.view(purgedRow);
    assert.equal(purgedView.payloadPurged, true);
    assert.ok(purgedView.payloadPurgedAt);
    assert.equal(purgedView.output, null);
    assert.equal(Object.hasOwn(purgedView, 'result'), false);
    assert.equal(purgedView.toolName, 'read_file');
    assert.equal(purgedView.status, 'succeeded');
    assert.ok(purgedView.durationMs >= 0);

    const freshView = store.view(store.task(freshDone.id));
    assert.equal(freshView.payloadPurged, false);
    assert.equal(freshView.output, 'FRESH_OUTPUT');
    assert.equal(freshView.result.content[0].text, 'FRESH_MCP');

    const activeRow = store.task(activeTask.id);
    assert.equal(activeRow.payload_purged, 0);
    assert.match(activeRow.args, /keep-me/);

    // Metadata & usage analytics remain completely intact after payload purge
    assert.equal(store.monthlyCalls(userId), 3);
    const analytics = store.usageAnalytics(userId);
    assert.equal(analytics.summary.monthCalls, 3);
    assert.equal(analytics.summary.succeededCalls30d, 2);
  } finally { store.db.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('schema v3->v4 migration, billable monthly metering, redeem codes, idempotency, stacking, and expiry downgrade', () => {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-plan-quota-'));
  const file = join(folder, 'gateway.sqlite');
  let store = new Store(file);
  try {
    const adminRes = store.createGoogleUser({
      sub: 'sub-plan-admin',
      email: 'plan-admin@example.com',
      displayName: 'Plan Admin',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(adminRes.status, 'ok');
    store.setRegistrationMode('open');
    const freeRes = store.createGoogleUser({
      sub: 'sub-plan-free',
      email: 'plan-free@example.com',
      displayName: 'Free User',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(freeRes.status, 'ok');
    assert.equal(freeRes.user.plan, 'free');
    const freeId = freeRes.user.id;
    const dev = store.pair(store.invite('Free-Box', ['read', 'write', 'exec'], freeId), secret());
    store.sync(dev.id, randomUUID(), 'linux', []);

    // Billable metering: succeeded & failed dc_call count once; denied/cancelled/timed_out/disconnect do not
    const tSucc = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'a.txt' } }, freeId);
    store.finish(tSucc.id, 'succeeded', 'ok');
    store.finish(tSucc.id, 'succeeded', 'duplicate'); // duplicate finish does not double-bill
    const tFail = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'missing.txt' } }, freeId);
    store.finish(tFail.id, 'failed', 'ENOENT');
    const tDeny = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'x.txt', content: '1' } }, freeId);
    store.finish(tDeny.id, 'denied', 'denied');
    const tCancel = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'c.txt' } }, freeId);
    store.cancel(tCancel.id, freeId);
    const tDisc = store.submit(dev.id, 'disconnect', {}, freeId);
    store.finish(tDisc.id, 'succeeded', 'bye');

    assert.equal(store.billableMonthlyCalls(freeId), 2);

    // Simulate v3 DB and verify v3 -> v4 migration backfills usage_monthly
    store.db.exec('DELETE FROM usage_monthly; PRAGMA user_version = 3;');
    store.db.close();
    store = new Store(file);
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 5);
    assert.equal(store.billableMonthlyCalls(freeId), 2);

    // Next UTC month automatically resets billableMonthlyCalls to 0
    const now = Date.now();
    const d = new Date(now);
    const nextMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 2);
    assert.equal(store.billableMonthlyCalls(freeId, nextMonth), 0);

    // Quota status thresholds at 80% and 100%
    store.db.prepare('UPDATE users SET custom_monthly_quota=2 WHERE id=?').run(freeId);
    const exceeded = store.getUserPlanStatus(freeId, now);
    assert.equal(exceeded.status, 'exceeded');
    assert.equal(exceeded.exceeded, true);
    assert.equal(exceeded.remaining, 0);

    // Create & redeem monthly + quarterly stacking, single-use exhaustion, idempotency, revoke, lifetime & downgrade
    const monthCode = store.createRedeemCode(adminRes.user.id, { tier: 'monthly', maxUses: 1, note: 'month' });
    const quarterCode = store.createRedeemCode(adminRes.user.id, { tier: 'quarterly', maxUses: 1 });
    const revokedCode = store.createRedeemCode(adminRes.user.id, { tier: 'monthly', maxUses: 1 });
    assert.equal(store.revokeRedeemCode(hash(revokedCode.code), adminRes.user.id), true);
    assert.equal(store.redeemProCode(freeId, revokedCode.code, now).status, 'revoked');
    assert.equal(store.redeemProCode(freeId, 'PRO-NOPE-00000-00000', now).status, 'invalid');

    const r1 = store.redeemProCode(freeId, monthCode.code.toLowerCase(), now);
    assert.equal(r1.status, 'ok');
    assert.equal(r1.tier, 'monthly');
    assert.equal(r1.planQuota.plan, 'pro');
    assert.equal(r1.planQuota.status, 'unlimited');
    assert.equal(store.redeemProCode(freeId, monthCode.code, now).status, 'already_redeemed');

    // Second user cannot consume single-use exhausted code
    const secondRes = store.createGoogleUser({
      sub: 'sub-plan-second',
      email: 'plan-second@example.com',
      displayName: 'Second User',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(store.redeemProCode(secondRes.user.id, monthCode.code, now).status, 'exhausted');

    // Stacking quarterly on top of active monthly extends by 90 days
    const r2 = store.redeemProCode(freeId, quarterCode.code, now);
    assert.equal(r2.status, 'ok');
    const expectedStacked = now + (30 + 90) * 86400000;
    assert.equal(new Date(r2.planQuota.planExpiresAt).getTime(), expectedStacked);

    // Expiry triggers automatic downgrade back to Free
    const afterExpiry = expectedStacked + 1000;
    const downgraded = store.getUserPlanStatus(freeId, afterExpiry);
    assert.equal(downgraded.plan, 'free');
    assert.equal(downgraded.planExpiresAt, null);
    assert.equal(store.recentAudit(10, freeId).some(a => a.event === 'plan_expired_downgraded'), true);

    // Lifetime Pro refuses timed codes without wasting them
    const lifeCode = store.createRedeemCode(adminRes.user.id, { tier: 'lifetime', maxUses: 1 });
    const extraMonth = store.createRedeemCode(adminRes.user.id, { tier: 'monthly', maxUses: 1 });
    const rLife = store.redeemProCode(freeId, lifeCode.code, afterExpiry);
    assert.equal(rLife.status, 'ok');
    assert.equal(rLife.planQuota.planExpiresAt, null);
    assert.equal(store.redeemProCode(freeId, extraMonth.code, afterExpiry).status, 'already_lifetime');
    // extraMonth wasn't wasted, so secondRes can still redeem it
    assert.equal(store.redeemProCode(secondRes.user.id, extraMonth.code, afterExpiry).status, 'ok');

    // grantUserPlan extension point downgrades or extends cleanly
    const granted = store.grantUserPlan(secondRes.user.id, { plan: 'free', source: 'webhook_cancel', externalRef: 'sub_123', now: afterExpiry });
    assert.equal(granted.plan, 'free');
    assert.equal(store.userRedemptions(freeId, 10).length, 3);
    // Ensure plaintext codes never appear in audit logs
    const auditText = JSON.stringify(store.recentAudit(50));
    assert.equal(auditText.includes(monthCode.code), false);
    assert.equal(auditText.includes(lifeCode.code), false);
  } finally { store.db.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('Store admin governance covers overview, users, sessions, plans, codes, fleet devices, audit, and live policies', () => {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-admin-store-'));
  const store = new Store(join(folder, 'gateway.sqlite'));
  try {
    const admin = store.createGoogleUser({
      sub: 'sub-adm',
      email: 'admin@example.com',
      displayName: 'Admin',
      avatarUrl: null,
      adminEmails: new Set()
    }).user;
    store.setRegistrationMode('open', admin.id);
    const bob = store.createGoogleUser({
      sub: 'sub-bob',
      email: 'bob@example.com',
      displayName: 'Bob',
      avatarUrl: null,
      adminEmails: new Set()
    }).user;

    store.putAuth(secret(), 'dashboard', 3600000, { csrf: secret(), userId: bob.id, role: bob.role });
    store.putAuth(secret(), 'access', 3600000, { userId: bob.id, clientId: 'c1' });
    const devBob = store.pair(store.invite('Bob-PC', ['read'], bob.id), secret());
    store.sync(devBob.id, randomUUID(), 'win32', []);

    const inv = store.createRegistrationInvite(admin.id, { note: 'team', maxUses: 2 });
    const red = store.createRedeemCode(admin.id, { tier: 'monthly', maxUses: 1, note: 'promo' });

    const ov = store.adminOverview();
    assert.equal(ov.users.total, 2);
    assert.equal(ov.devices.online, 1);
    assert.equal(ov.codes.activeInvites, 1);
    assert.equal(ov.codes.activeRedeemCodes, 1);

    const listedUsers = store.adminListUsers({ search: 'bob' });
    assert.equal(listedUsers.length, 1);
    assert.equal(listedUsers[0].deviceCount, 1);

    assert.throws(() => store.adminSetUserStatus(admin.id, 'disabled', admin.id), /Cannot disable your own/);
    const disabled = store.adminSetUserStatus(bob.id, 'disabled', admin.id);
    assert.equal(disabled.user.status, 'disabled');
    assert.equal(disabled.revokedSessions, 2);
    assert.equal(store.adminSetUserStatus(bob.id, 'active', admin.id).user.status, 'active');

    store.putAuth(secret(), 'dashboard', 3600000, { csrf: secret(), userId: bob.id, role: bob.role });
    assert.equal(store.adminForceLogoutUser(bob.id, admin.id).revokedSessions, 1);

    const updatedPlan = store.adminUpdateUserPlan(bob.id, { plan: 'pro', durationDays: 30, customMonthlyQuota: 50000 }, admin.id);
    assert.equal(updatedPlan.plan, 'pro');
    assert.ok(updatedPlan.planExpiresAt);
    assert.equal(store.findUserById(bob.id).customMonthlyQuota, 50000);

    const invites = store.adminListRegistrationInvites();
    assert.equal(invites.length, 1);
    assert.equal(store.revokeRegistrationInvite(invites[0].codeHash, admin.id), true);
    assert.equal(store.adminListRegistrationInvites()[0].revoked, true);

    assert.equal(store.redeemProCode(bob.id, red.code).status, 'ok');
    assert.equal(store.adminListRedeemCodes().length, 1);
    assert.equal(store.adminListRedemptions().length, 1);

    const fleet = store.adminListDevices({ status: 'online' });
    assert.equal(fleet.length, 1);
    assert.equal(fleet[0].ownerEmail, 'bob@example.com');
    assert.equal(store.adminRevokeDevice(devBob.id, admin.id), true);
    assert.equal(store.devices(bob.id)[0].revoked, true);

    const policies = store.updateSystemPolicies({ registrationMode: 'closed', freeMonthlyQuota: 20000, resultTtlMinutes: 12 }, admin.id, 30);
    assert.deepEqual(policies, { registrationMode: 'closed', freeMonthlyQuota: 20000, resultTtlMinutes: 12 });
    assert.equal(store.getResultTtlMinutes(30), 12);

    const globalAudit = store.adminRecentAudit({ search: 'admin_' });
    assert.equal(globalAudit.some(r => r.event === 'admin_device_revoked'), true);
    assert.equal(globalAudit.some(r => r.event === 'admin_system_policies_updated'), true);
  } finally { store.db.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('Store enforces strict CAS, lease renewal, pre-retirement terminal buffering, and per-user backpressure hooks', () => {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-lp-store-'));
  const wokenDevices = [];
  const taskEvents = [];
  const connected = new Set();
  const baseNow = Date.now();
  const store = new Store(join(folder, 'gateway.sqlite'), {
    hooks: {
      isDeviceConnected: (deviceId) => connected.has(deviceId),
      onDeviceWake: (deviceId) => wokenDevices.push(deviceId),
      onTaskEvent: (taskId) => taskEvents.push(taskId)
    },
    limits: {
      maxUserActive: 2,
      maxUserWaiting: 3,
      taskLeaseMs: 5000,
      maxTaskLifetimeMs: 25000
    }
  });
  try {
    const user = store.createGoogleUser({
      sub: 'sub-lp-store',
      email: 'lp@example.com',
      displayName: 'LP User',
      avatarUrl: null,
      adminEmails: new Set()
    }).user;

    const devA = store.pair(store.invite('Dev-A', ['read', 'write'], user.id, 'strict'), secret());
    const devB = store.pair(store.invite('Dev-B', ['read', 'write'], user.id), secret());
    const bootA1 = randomUUID();
    const bootB1 = randomUUID();
    store.sync(devA.id, bootA1, 'darwin', []);
    store.sync(devB.id, bootB1, 'linux', []);

    // Long-poll connection hook preserves online status beyond offlineMs when active
    store.markOffline(devA.id, bootA1);
    assert.equal(store.devices(user.id).find(d => d.id === devA.id).online, false);
    connected.add(devA.id);
    assert.equal(store.devices(user.id).find(d => d.id === devA.id).online, true);
    store.sync(devA.id, bootA1, 'darwin', []);

    // Clear hooks from setup
    wokenDevices.length = 0;
    taskEvents.length = 0;

    // Submit wakes target device and per-user waiting queue cap (maxUserWaiting=3) is enforced across devices
    const t1 = store.submit(devA.id, 'dc_call', { tool: 'write_file', arguments: { path: '1.txt', content: '1' } }, user.id);
    assert.deepEqual(wokenDevices.slice(-1), [devA.id]);
    const t2 = store.submit(devB.id, 'dc_call', { tool: 'read_file', arguments: { path: '2.txt' } }, user.id);
    const t3 = store.submit(devB.id, 'dc_call', { tool: 'read_file', arguments: { path: '3.txt' } }, user.id);
    assert.throws(
      () => store.submit(devB.id, 'dc_call', { tool: 'read_file', arguments: { path: '4.txt' } }, user.id),
      /account task queue is full/
    );

    // Per-user active cap (maxUserActive=2): devA takes t1, devB takes t2 (leaves t3 queued!)
    assert.deepEqual(store.sync(devA.id, bootA1, 'darwin', []).jobs.map(j => j.id), [t1.id]);
    assert.deepEqual(store.sync(devB.id, bootB1, 'linux', []).jobs.map(j => j.id), [t2.id]);
    assert.equal(store.task(t3.id).status, 'queued');

    // CAS & task events: awaiting_approval fires onTaskEvent immediately, backward running -> awaiting_approval ignored
    taskEvents.length = 0;
    store.sync(devA.id, bootA1, 'darwin', [{ id: t1.id, seq: 1, status: 'awaiting_approval', output: 'confirm?' }]);
    assert.equal(store.task(t1.id).status, 'awaiting_approval');
    assert.equal(taskEvents.includes(t1.id), true);

    // Lease renewal increases deadline (capped at created + maxTaskLifetimeMs)
    const beforeDeadline = Number(store.task(t1.id).deadline);
    store.db.prepare('UPDATE tasks SET deadline=? WHERE id=?').run(Date.now() + 500, t1.id);
    store.sync(devA.id, bootA1, 'darwin', [{ id: t1.id, seq: 2, status: 'running', output: 'step 1' }]);
    assert.ok(Number(store.task(t1.id).deadline) >= beforeDeadline);
    // Reject illegal backward transition running -> awaiting_approval even with higher seq
    store.sync(devA.id, bootA1, 'darwin', [{ id: t1.id, seq: 3, status: 'awaiting_approval', output: 'bad' }]);
    assert.equal(store.task(t1.id).status, 'running');
    assert.equal(store.task(t1.id).seq, 2);

    // Reject wrong boot without finishing t1
    const wrongBoot = randomUUID();
    store.sync(devA.id, bootA1, 'darwin', [{ id: t1.id, seq: 4, status: 'succeeded', output: 'spoof', boot: wrongBoot }]);
    assert.equal(store.task(t1.id).status, 'running');

    // Finishing t1 triggers onTaskEvent(t1) AND wakes devB because devB has queued task t3
    wokenDevices.length = 0;
    taskEvents.length = 0;
    const ackReply = store.sync(devA.id, bootA1, 'darwin', [{ id: t1.id, seq: 4, status: 'succeeded', output: 'done-1' }]);
    assert.deepEqual(ackReply.ack, [t1.id]);
    assert.equal(store.task(t1.id).status, 'succeeded');
    assert.equal(taskEvents.includes(t1.id), true);
    assert.equal(wokenDevices.includes(devB.id), true);

    // Freed user slot dispatches t3 alongside unacknowledged dispatched t2; then simulate devB crash & reboot with buffered terminal t2+t3
    assert.deepEqual(new Set(store.sync(devB.id, bootB1, 'linux', []).jobs.map(j => j.id)), new Set([t2.id, t3.id]));
    const bootB2 = randomUUID();
    const rebootReply = store.sync(devB.id, bootB2, 'linux', [
      { id: t2.id, boot: bootB1, seq: 2, status: 'succeeded', output: 'buffered-2' },
      { id: t3.id, boot: bootB1, seq: 2, status: 'failed', output: 'buffered-3' }
    ]);
    assert.deepEqual(new Set(rebootReply.ack), new Set([t2.id, t3.id]));
    assert.equal(store.task(t2.id).status, 'succeeded');
    assert.equal(store.task(t2.id).output, 'buffered-2');
    assert.equal(store.task(t3.id).status, 'failed');
    assert.equal(store.task(t3.id).output, 'buffered-3');

    // Old bootB1 is retired
    assert.equal(store.sync(devB.id, bootB1, 'linux', []), undefined);
  } finally { store.db.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('store: device policy persistence, fast-path preservation, migration, schema bounds, and admin isolation', () => {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-device-policy-'));
  const file = join(folder, 'gateway.sqlite');
  let store = new Store(file);
  try {
    const user = store.createGoogleUser({
      sub: 'sub-policy-user',
      email: 'policy@example.com',
      displayName: 'Policy User',
      avatarUrl: null,
      adminEmails: new Set()
    }).user;
    const paired = store.pair(store.invite('Policy Box', ['read', 'write'], user.id, 'exec-only'), secret());
    const boot = randomUUID();

    // Schema rejects unknown keys and oversized blockedCommandsPreview
    assert.throws(() => devicePolicy.parse({
      workspace: '/tmp/ws',
      allowedDirectories: ['/tmp/ws'],
      blockedCommandsCount: 1,
      blockedCommandsPreview: ['sudo'],
      capabilities: ['read'],
      extra: 'forbidden'
    }));
    assert.throws(() => devicePolicy.parse({
      workspace: '/tmp/ws',
      allowedDirectories: ['/tmp/ws'],
      blockedCommandsCount: 65,
      blockedCommandsPreview: Array.from({ length: 65 }, (_, i) => `c${i}`),
      capabilities: ['read']
    }));

    const policy = {
      workspace: '/tmp/ws',
      allowedDirectories: ['/tmp/ws', '/tmp/ws/sub'],
      blockedCommandsCount: 2,
      blockedCommandsPreview: ['sudo', 'mkfs'],
      capabilities: ['read', 'write'],
      approvalMode: 'exec-only'
    };
    store.sync(paired.id, boot, 'linux', [], undefined, true, policy);

    const listed = store.devices(user.id).find(d => d.id === paired.id);
    assert.ok(listed.policy);
    assert.equal(listed.policy.workspace, '/tmp/ws');
    assert.deepEqual(listed.policy.allowedDirectories, ['/tmp/ws', '/tmp/ws/sub']);
    assert.equal(listed.policy.blockedCommandsCount, 2);
    assert.deepEqual(listed.policy.blockedCommandsPreview, ['sudo', 'mkfs']);
    assert.deepEqual(listed.policy.capabilities, ['read', 'write']);
    assert.equal(listed.policy.approvalMode, 'exec-only');
    assert.ok(listed.policy.updatedAt);

    // Steady fast-path heartbeat without policy preserves stored policy
    store.sync(paired.id, boot, 'linux', []);
    const afterFast = store.devices(user.id).find(d => d.id === paired.id);
    assert.deepEqual(afterFast.policy, listed.policy);

    // Cross-tenant admin fleet list omits user local filesystem policy
    const adminFleet = store.adminListDevices();
    assert.equal(adminFleet.length, 1);
    assert.equal(Object.hasOwn(adminFleet[0], 'policy'), false);

    // Upgrade migration restores missing policy columns cleanly
    store.db.exec('ALTER TABLE devices DROP COLUMN policy; ALTER TABLE devices DROP COLUMN policy_updated_at');
    store.db.close();
    store = new Store(file);
    assert.equal(store.devices(user.id)[0].policy, null);
    store.sync(paired.id, boot, 'linux', [], undefined, true, policy);
    assert.equal(store.devices(user.id)[0].policy.workspace, '/tmp/ws');
  } finally { store.db.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('semver helpers and store agentVersion persistence/fast-path compatibility', () => {
  assert.deepEqual(parseSemver('1.2.3-rc.1'), { major: 1, minor: 2, patch: 3, prerelease: 'rc.1' });
  assert.equal(parseSemver('invalid'), null);
  assert.equal(compareSemver('0.5.3', '0.6.0'), -1);
  assert.equal(compareSemver('0.6.0', '0.6.0-beta.1'), 1);
  assert.equal(compareSemver('0.6.0-beta.2', '0.6.0-beta.10'), -1);
  assert.equal(compareSemver('0.6.1', '0.6.1'), 0);

  assert.equal(evaluateVersionStatus('0.6.0', '0.6.0'), 'current');
  assert.equal(evaluateVersionStatus('0.6.1', '0.6.0'), 'ahead');
  assert.equal(evaluateVersionStatus('0.6.0', '0.6.1'), 'patch_behind');
  assert.equal(evaluateVersionStatus('0.5.3', '0.6.0'), 'minor_or_major_behind');
  assert.equal(evaluateVersionStatus('0.9.0', '1.0.0'), 'minor_or_major_behind');
  assert.equal(evaluateVersionStatus(null, '0.6.0'), 'unknown');

  const folder = mkdtempSync(join(tmpdir(), 'rcm-ver-'));
  const file = join(folder, 'state.sqlite');
  let store = new Store(file);
  try {
    const { user } = store.createGoogleUser({
      sub: 'ver-sub',
      email: 'ver@example.com',
      displayName: 'Ver',
      avatarUrl: null,
      adminEmails: new Set()
    });
    const paired = store.pair(store.invite('VerMac', ['read'], user.id), secret());
    const boot = randomUUID();

    // First sync with explicit agentVersion persists it and returns gatewayVersion
    const r1 = store.sync(paired.id, boot, 'darwin', [], undefined, true, undefined, '0.5.1');
    assert.equal(r1.gatewayVersion, projectVersion);
    assert.equal(store.devices(user.id)[0].agentVersion, '0.5.1');

    // Steady heartbeat with same version takes fast path and keeps version
    const r2 = store.sync(paired.id, boot, 'darwin', [], undefined, true, undefined, '0.5.1');
    assert.equal(r2.gatewayVersion, projectVersion);
    assert.equal(store.devices(user.id)[0].agentVersion, '0.5.1');

    // Newer version reported triggers update instead of stale fast path
    store.sync(paired.id, boot, 'darwin', [], undefined, true, undefined, '0.5.3');
    assert.equal(store.devices(user.id)[0].agentVersion, '0.5.3');

    // Upgrade migration restores missing agent_version column
    store.db.exec('ALTER TABLE devices DROP COLUMN agent_version');
    store.db.close();
    store = new Store(file);
    assert.equal(store.devices(user.id)[0].agentVersion, null);
  } finally {
    store.db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('store: disconnect recovery, deduplication, uncertain outcomes, and non-recoverable boundaries', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rcm-store-outcome-'));
  const db = new Store(join(tmp, 'state.sqlite'), { limits: { taskLeaseMs: 1000, maxTaskLifetimeMs: 60000 } });
  try {
    const userRes = db.createGoogleUser({
      sub: 'sub-outcome-user',
      email: 'outcome@example.com',
      displayName: 'Outcome User',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(userRes.status, 'ok');
    const userId = userRes.user.id;
    const dev = db.pair(db.invite('OutcomeBox', ['read', 'write'], userId), secret());
    const boot1 = randomUUID();
    db.sync(dev.id, boot1, 'linux', []);

    // 1. Provisional disconnect ('disconnected') recovers when same or next boot delivers buffered terminal update
    const tDisconnect = db.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'a.txt', content: '1' } }, userId);
    db.sync(dev.id, boot1, 'linux', []);
    db.markOffline(dev.id, boot1);
    const offlineView = db.view(db.task(tDisconnect.id, userId));
    assert.equal(offlineView.status, 'interrupted');
    assert.equal(offlineView.outcome.certainty, 'uncertain');
    assert.equal(offlineView.outcome.execution, 'unknown');
    assert.equal(offlineView.outcome.recoverable, true);
    assert.equal(offlineView.outcome.reason, 'disconnected');
    assert.match(offlineView.outcome.advisory, /check the target file/i);

    // 2. Provisional lease expiry ('lease_expired') also marks uncertain+recoverable and recovers without double billing
    db.sync(dev.id, boot1, 'linux', []);
    const tLease = db.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'b.txt', content: '2' } }, userId);
    db.sync(dev.id, boot1, 'linux', []);
    db.db.prepare('UPDATE tasks SET deadline=? WHERE id=?').run(Date.now() - 1000, tLease.id);
    db.maintain();
    const leaseView = db.view(db.task(tLease.id, userId));
    assert.equal(leaseView.status, 'interrupted');
    assert.equal(leaseView.outcome.certainty, 'uncertain');
    assert.equal(leaseView.outcome.recoverable, true);
    assert.equal(leaseView.outcome.reason, 'lease_expired');

    // 3. Unbuffered task on restart stays uncertain & non-recoverable, and is NOT re-dispatched
    const tLost = db.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'c.txt', content: '3' } }, userId);
    db.sync(dev.id, boot1, 'linux', []);

    // Restart with boot2 carrying ONLY tDisconnect (flushed on transition) and tLease (recovered on second sync!)
    const boot2 = randomUUID();
    const reply1 = db.sync(dev.id, boot2, 'linux', [
      { id: tDisconnect.id, seq: 2, status: 'succeeded', boot: boot1, output: 'wrote a.txt', result: { content: [{ type: 'text', text: 'wrote a.txt' }] } }
    ]);
    assert.ok(reply1.ack.includes(tDisconnect.id));
    assert.equal(reply1.jobs.length, 0);

    const recovered1 = db.view(db.task(tDisconnect.id, userId));
    assert.equal(recovered1.status, 'succeeded');
    assert.equal(recovered1.outcome.certainty, 'known');
    assert.equal(recovered1.outcome.execution, 'executed');
    assert.equal(recovered1.outcome.recovered, true);

    const lostView = db.view(db.task(tLost.id, userId));
    assert.equal(lostView.status, 'interrupted');
    assert.equal(lostView.outcome.certainty, 'uncertain');
    assert.equal(lostView.outcome.recoverable, false);
    assert.equal(lostView.outcome.reason, 'agent_restarted');
    assert.match(lostView.outcome.advisory, /NOT replayed automatically/i);

    // Second sync from boot2 recovers tLease from previous boot1 AND deduplicates replay of tDisconnect
    const reply2 = db.sync(dev.id, boot2, 'linux', [
      { id: tDisconnect.id, seq: 2, status: 'succeeded', boot: boot1, output: 'duplicate', result: { content: [{ type: 'text', text: 'duplicate' }] } },
      { id: tLease.id, seq: 2, status: 'succeeded', boot: boot1, output: 'wrote b.txt', result: { content: [{ type: 'text', text: 'wrote b.txt' }] } }
    ]);
    assert.ok(reply2.ack.includes(tDisconnect.id));
    assert.ok(reply2.ack.includes(tLease.id));
    assert.equal(db.view(db.task(tDisconnect.id, userId)).output, 'wrote a.txt');
    assert.equal(db.view(db.task(tLease.id, userId)).status, 'succeeded');
    assert.equal(db.view(db.task(tLease.id, userId)).outcome.recovered, true);
    assert.equal(db.getUserPlanStatus(userId).used, 2);

    // Duplicate replay again does not increment billable_calls beyond 2
    db.sync(dev.id, boot2, 'linux', [
      { id: tLease.id, seq: 2, status: 'succeeded', boot: boot1, output: 'wrote b.txt' }
    ]);
    assert.equal(db.getUserPlanStatus(userId).used, 2);

    // 4. Queued timeout, denial, and cancellation classify as known / not_executed
    assert.deepEqual(describeTaskOutcome({ status: 'timed_out', output: 'Expired before dispatch.', outcome_reason: 'queued_expired', result_recovered: 0 }), {
      certainty: 'known', execution: 'not_executed', recoverable: false, recovered: false, reason: 'queued_expired'
    });
    assert.deepEqual(describeTaskOutcome({ status: 'denied', output: 'Denied', outcome_reason: null, result_recovered: 0 }), {
      certainty: 'known', execution: 'not_executed', recoverable: false, recovered: false
    });
    assert.deepEqual(describeTaskOutcome({ status: 'denied', output: 'Remote approval expired.', outcome_reason: 'approval_expired', result_recovered: 0 }), {
      certainty: 'known', execution: 'not_executed', recoverable: false, recovered: false, reason: 'approval_expired'
    });

    // 5. Revoked device tasks cannot be reconciled
    const tRevoked = db.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'd.txt', content: '4' } }, userId);
    db.sync(dev.id, boot2, 'linux', []);
    db.revoke(dev.id, userId);
    const revokedView = db.view(db.task(tRevoked.id, userId));
    assert.equal(revokedView.outcome.certainty, 'uncertain');
    assert.equal(revokedView.outcome.recoverable, false);
    assert.equal(revokedView.outcome.reason, 'device_revoked');
  } finally {
    db.db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('store: WAL PRAGMAs, auth/task indexes, recentTaskSummaries without payload parsing, and batched maintain', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rcm-store-perf-'));
  const db = new Store(join(tmp, 'state.sqlite'));
  try {
    assert.equal(Number(db.db.prepare('PRAGMA synchronous').get().synchronous), 1);
    assert.equal(Number(db.db.prepare('PRAGMA temp_store').get().temp_store), 2);
    assert.equal(Number(db.db.prepare('PRAGMA journal_size_limit').get().journal_size_limit), 67108864);

    const planAuthUser = db.db.prepare(
      "EXPLAIN QUERY PLAN SELECT digest, kind, expires, data FROM auth WHERE kind IN ('access','refresh') AND expires>? AND json_extract(data,'$.userId')=?"
    ).all(Date.now(), 'u1').map(r => String(r.detail)).join(' | ');
    assert.match(planAuthUser, /USING INDEX auth_kind_user/);

    const planAuthClient = db.db.prepare(
      "EXPLAIN QUERY PLAN DELETE FROM auth WHERE kind IN ('access','code','refresh') AND json_extract(data,'$.userId')=? AND json_extract(data,'$.clientId')=?"
    ).all('u1', 'c1').map(r => String(r.detail)).join(' | ');
    assert.match(planAuthClient, /USING INDEX auth_kind_user_client/);

    const planAuthSession = db.db.prepare(
      "EXPLAIN QUERY PLAN SELECT digest,data FROM auth WHERE kind IN ('access','refresh') AND expires>? AND json_extract(data,'$.sessionId')=?"
    ).all(Date.now(), 's1').map(r => String(r.detail)).join(' | ');
    assert.match(planAuthSession, /USING INDEX auth_kind_session/);

    const planTasksDeadline = db.db.prepare(
      "EXPLAIN QUERY PLAN SELECT id,user_id,status FROM tasks WHERE status NOT IN ('succeeded','failed','denied','cancelled','timed_out','interrupted') AND deadline<? LIMIT 500"
    ).all(Date.now()).map(r => String(r.detail)).join(' | ');
    assert.match(planTasksDeadline, /USING INDEX tasks_active_deadline/);

    const planTasksChanged = db.db.prepare(
      "EXPLAIN QUERY PLAN SELECT rowid FROM tasks WHERE status IN ('succeeded','failed','denied','cancelled','timed_out','interrupted') AND changed<? LIMIT 500"
    ).all(Date.now()).map(r => String(r.detail)).join(' | ');
    assert.match(planTasksChanged, /USING INDEX tasks_done_changed/);

    const user = db.createGoogleUser({
      sub: 'sub-summary-test',
      email: 'summary@example.com',
      displayName: 'Summary User',
      avatarUrl: null,
      adminEmails: new Set()
    });
    assert.equal(user.status, 'ok');
    const dev = db.pair(db.invite('SummaryBox', ['read', 'write'], user.user.id), secret());
    const boot = randomUUID();
    db.sync(dev.id, boot, 'linux', []);

    const okTask = db.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'a.txt' } }, user.user.id);
    db.sync(dev.id, boot, 'linux', []);
    db.sync(dev.id, boot, 'linux', [{ id: okTask.id, seq: 2, status: 'succeeded', output: 'full text', result: { content: [{ type: 'text', text: 'full text' }] } }]);
    // Corrupt mcp_result directly in SQLite to prove recentTaskSummaries never reads or JSON.parses mcp_result
    db.db.prepare('UPDATE tasks SET mcp_result=? WHERE id=?').run('{corrupt-json', okTask.id);

    const legacyInterrupted = db.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'b.txt', content: 'b' } }, user.user.id);
    db.sync(dev.id, boot, 'linux', []);
    db.db.prepare("UPDATE tasks SET status='interrupted', outcome_reason=NULL, output='Agent restarted mid-flight.' WHERE id=?").run(legacyInterrupted.id);

    const summaries = db.recentTaskSummaries(20, dev.id, user.user.id);
    const sOk = summaries.find(item => item.id === okTask.id);
    const sLegacy = summaries.find(item => item.id === legacyInterrupted.id);
    assert.ok(sOk);
    assert.equal(sOk.output, undefined);
    assert.equal(sOk.result, undefined);
    assert.equal(sOk.outcome.certainty, 'known');
    assert.ok(sLegacy);
    assert.equal(sLegacy.output, undefined);
    assert.equal(sLegacy.outcome.certainty, 'uncertain');
    assert.equal(sLegacy.outcome.reason, 'agent_restarted');

    // Batched maintain deletes 500 expired auth rows per tick without throwing
    const past = Date.now() - 60_000;
    const insertAuth = db.db.prepare("INSERT INTO auth(digest, kind, expires, data) VALUES(?, 'access', ?, '{}')");
    db.tx(() => {
      for (let i = 0; i < 650; i++) insertAuth.run(hash(`batch-tok-${i}`), past);
    });
    db.maintain(7, 90, 30, 210, 30);
    assert.equal(Number(db.db.prepare('SELECT count(*) AS n FROM auth').get().n), 150);
    db.maintain(7, 90, 30, 210, 30);
    assert.equal(Number(db.db.prepare('SELECT count(*) AS n FROM auth').get().n), 0);
  } finally {
    db.db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('protocol: extractSafeCommandPrefix and describeApprovalRuleCandidate reject chaining and allow simple commands', () => {
  assert.equal(extractSafeCommandPrefix('ls -la'), 'ls');
  assert.equal(extractSafeCommandPrefix('git status -s'), 'git status');
  assert.equal(extractSafeCommandPrefix('npm test -- --grep foo'), 'npm test');
  assert.equal(extractSafeCommandPrefix('/usr/bin/python3 -m unittest'), '/usr/bin/python3');

  // Shell metacharacters / chaining / redirection / subshells / quotes must be rejected
  for (const unsafe of [
    '',
    '   ',
    'npm test && rm -rf /',
    'git status; id',
    'ls | grep secret',
    'cat a.txt > b.txt',
    'echo $(whoami)',
    'echo `id`',
    'npm test\nrm -rf /',
    'sh -c "rm -rf /"',
    "python3 -c 'import os'"
  ]) {
    assert.equal(extractSafeCommandPrefix(unsafe), null, `Expected unsafe prefix null for: ${unsafe}`);
  }

  assert.deepEqual(describeApprovalRuleCandidate('dc_call', { tool: 'move_file', arguments: { source: 'a', destination: 'b' } }), {
    kind: 'tool',
    pattern: 'move_file',
    label: '工具 move_file'
  });
  assert.deepEqual(describeApprovalRuleCandidate('dc_call', { tool: 'start_process', arguments: { command: 'npm test' } }), {
    kind: 'command_prefix',
    pattern: 'npm test',
    label: '命令前缀 npm test'
  });
  assert.equal(describeApprovalRuleCandidate('dc_call', { tool: 'start_process', arguments: { command: 'npm test && whoami' } }), null);
  assert.equal(describeApprovalRuleCandidate('dc_call', { tool: 'kill_process', arguments: { pid: 123 } }), null);
  assert.equal(describeApprovalRuleCandidate('disconnect', {}), null);
});

test('store: remote approval modes (full/smart/ask), single-use binding, remembered rules, tightening rechecks, and offline sync status', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rcm-store-approval-'));
  const dbPath = join(tmp, 'gateway.sqlite');
  let store = new Store(dbPath);
  try {
    const admin = store.createGoogleUser({ sub: 'sub-33-a', email: 'a33@example.com', displayName: 'A', avatarUrl: null, adminEmails: new Set() });
    assert.equal(admin.status, 'ok');
    const userId = admin.user.id;

    // Pair device in full mode, start online and ack initial policy revision
    const dev = store.pair(store.invite('mac-33', ['read', 'write', 'exec'], userId, 'client', 'full'), secret());
    const otherDev = store.pair(store.invite('other-33', ['read', 'write'], userId, 'exec-only', 'smart'), secret());
    const boot = randomUUID();
    const r1 = store.sync(dev.id, boot, 'darwin', []);
    assert.equal(r1.policyRevision, 1);
    store.sync(dev.id, boot, 'darwin', [], undefined, true, undefined, undefined, r1.policyRevision);
    assert.equal(store.devices(userId).find(d => d.id === dev.id)?.policySyncStatus, 'synced');

    // Compare directory listing across all 3 modes: full/smart skip approval, ask requires approval
    const readFull = store.submit(dev.id, 'dc_call', { tool: 'list_directory', arguments: { path: '.' } }, userId);
    assert.equal(readFull.status, 'queued');
    store.cancel(readFull.id, userId);

    assert.equal(store.setDeviceRemoteApprovalMode(dev.id, 'smart', userId), true);
    const readSmart = store.submit(dev.id, 'dc_call', { tool: 'list_directory', arguments: { path: '.' } }, userId);
    assert.equal(readSmart.status, 'queued');
    store.cancel(readSmart.id, userId);

    // Smart requires approval for write/delete/exec and cannot execute before approval
    const writeSmart = store.submit(dev.id, 'dc_call', { tool: 'move_file', arguments: { source: 'a.txt', destination: 'b.txt' } }, userId);
    assert.equal(writeSmart.status, 'awaiting_approval');
    assert.equal(writeSmart.approvalSource, 'remote');
    assert.equal(store.sync(dev.id, boot, 'darwin', []).jobs.length, 0);

    // Mismatched digest is rejected; valid approve queues once & prevents replay
    assert.throws(() => store.decideRemoteApproval(writeSmart.id, 'approve', userId, { digest: 'wrong-digest' }), /do not match/);
    const approved = store.decideRemoteApproval(writeSmart.id, 'approve', userId, {
      digest: writeSmart.approvalDigest,
      remember: true
    });
    assert.equal(approved.status, 'queued');
    assert.throws(() => store.decideRemoteApproval(writeSmart.id, 'approve', userId), /already been resolved/);

    // Subsequent move_file on smart mode reuses remembered rule
    const secondWrite = store.submit(dev.id, 'dc_call', { tool: 'move_file', arguments: { source: 'c.txt', destination: 'd.txt' } }, userId);
    assert.equal(secondWrite.status, 'queued');
    store.cancel(secondWrite.id, userId);

    // Remembered start_process prefix skips safe invocations while rejecting chained commands
    const exec1 = store.submit(dev.id, 'dc_call', { tool: 'start_process', arguments: { command: 'npm test' } }, userId);
    assert.equal(exec1.status, 'awaiting_approval');
    store.decideRemoteApproval(exec1.id, 'approve', userId, { digest: exec1.approvalDigest, remember: true });
    const exec2 = store.submit(dev.id, 'dc_call', { tool: 'start_process', arguments: { command: 'npm test -- --concurrency=1' } }, userId);
    assert.equal(exec2.status, 'queued');
    store.cancel(exec2.id, userId);
    const execChained = store.submit(dev.id, 'dc_call', { tool: 'start_process', arguments: { command: 'npm test && id' } }, userId);
    assert.equal(execChained.status, 'awaiting_approval');
    const denied = store.decideRemoteApproval(execChained.id, 'deny', userId, { digest: execChained.approvalDigest });
    assert.equal(denied.status, 'denied');
    assert.equal(denied.outcome.execution, 'not_executed');

    // Removing remembered rule restores prompting
    const rules = store.devices(userId).find(d => d.id === dev.id)?.approvalRules ?? [];
    assert.equal(rules.length, 2);
    for (const rule of rules) assert.equal(store.deleteDeviceApprovalRule(dev.id, rule.id, userId), true);
    const writeAfterDelete = store.submit(dev.id, 'dc_call', { tool: 'move_file', arguments: { source: 'e', destination: 'f' } }, userId);
    assert.equal(writeAfterDelete.status, 'awaiting_approval');

    // Ask mode prompts even for list_directory & verifies expiration handling
    assert.equal(store.setDeviceRemoteApprovalMode(dev.id, 'ask', userId), true);
    const readAsk = store.submit(dev.id, 'dc_call', { tool: 'list_directory', arguments: { path: '.' } }, userId);
    assert.equal(readAsk.status, 'awaiting_approval');
    store.db.prepare('UPDATE tasks SET approval_expires_at=? WHERE id=?').run(Date.now() - 1000, readAsk.id);
    assert.throws(() => store.decideRemoteApproval(readAsk.id, 'approve', userId), /expired/);
    assert.equal(store.task(readAsk.id)?.status, 'denied');

    // Tightening to read-only immediately rejects queued/awaiting writes and leaves other device intact
    const queuedExec = store.submit(dev.id, 'dc_call', { tool: 'start_process', arguments: { command: 'echo hi' } }, userId);
    assert.equal(queuedExec.status, 'awaiting_approval');
    assert.equal(store.setDevicePolicy(dev.id, ['read'], 'client', userId, 'full'), true);
    assert.equal(store.task(writeAfterDelete.id)?.status, 'denied');
    assert.equal(store.task(queuedExec.id)?.status, 'denied');
    assert.throws(() => store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'x', content: 'y' } }, userId), /not paired/);
    assert.deepEqual(store.devices(userId).find(d => d.id === otherDev.id)?.capabilities, ['read', 'write']);

    // Offline edit shows pending until reconnect sync acknowledges appliedPolicyRevision
    store.markOffline(dev.id, boot);
    assert.equal(store.setDevicePolicy(dev.id, ['read', 'write'], 'strict', userId, 'smart'), true);
    const pendingView = store.devices(userId).find(d => d.id === dev.id);
    assert.equal(pendingView?.policySyncStatus, 'pending');
    const boot2 = randomUUID();
    const reconn = store.sync(dev.id, boot2, 'darwin', []);
    store.sync(dev.id, boot2, 'darwin', [], undefined, true, undefined, undefined, reconn.policyRevision);
    assert.equal(store.devices(userId).find(d => d.id === dev.id)?.policySyncStatus, 'synced');

    // Simulate v4 -> v5 upgrade retaining existing strict local approvalMode
    store.db.exec('PRAGMA user_version = 4;');
    store.db.close();
    store = new Store(dbPath);
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 5);
    const migratedDev = store.devices(userId).find(d => d.id === dev.id);
    assert.equal(migratedDev?.approvalMode, 'strict');
    assert.equal(migratedDev?.remoteApprovalMode, 'smart');
  } finally {
    store.db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('store: pre-assigned paired device ID, pending enrollments, OAuth client count, and per-device onboarding summaries (#36)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rcm-onboarding-store-'));
  const store = new Store(join(tmp, 'state.sqlite'));
  try {
    store.setRegistrationMode('open');
    const alice = store.createGoogleUser({
      sub: 'sub-onboard-alice',
      email: 'alice-onboard@example.com',
      displayName: 'Alice',
      avatarUrl: null,
      adminEmails: new Set()
    }).user;
    const bob = store.createGoogleUser({
      sub: 'sub-onboard-bob',
      email: 'bob-onboard@example.com',
      displayName: 'Bob',
      avatarUrl: null,
      adminEmails: new Set()
    }).user;

    const fixedId = randomUUID();
    const devA = store.pair(store.invite('Device A', ['read', 'write', 'exec'], alice.id), secret());
    const devB = store.createPairedDevice('Device B', secret(), ['read', 'write', 'exec'], alice.id, 'client', 'full', fixedId);
    assert.equal(devB.id, fixedId);

    const bootA = randomUUID();
    const bootB = randomUUID();
    store.sync(devA.id, bootA, 'darwin', []);
    store.sync(devB.id, bootB, 'linux', []);

    // Succeeded call and disconnect on Device A must not affect Device B's onboarding summary
    const taskA = store.submit(devA.id, 'dc_call', { tool: 'list_directory', arguments: { path: '.' } }, alice.id);
    store.sync(devA.id, bootA, 'darwin', []);
    store.sync(devA.id, bootA, 'darwin', [{ id: taskA.id, seq: 2, status: 'succeeded', boot: bootA, output: 'ok' }]);

    const disconnectB = store.submit(devB.id, 'disconnect', {}, alice.id);
    store.sync(devB.id, bootB, 'linux', []);
    store.sync(devB.id, bootB, 'linux', [{ id: disconnectB.id, seq: 2, status: 'succeeded', boot: bootB, output: 'bye' }]);

    let summaries = store.deviceCallSummaries(alice.id);
    assert.ok(summaries[devA.id]?.firstSucceededAt);
    assert.equal(summaries[devA.id]?.firstSucceededTool, 'list_directory');
    assert.equal(summaries[devB.id], undefined);

    // Failed call on Device B records sanitized first-line errorSummary without marking firstSucceededAt
    const failB = store.submit(devB.id, 'dc_call', { tool: 'read_file', arguments: { path: 'missing.txt' } }, alice.id);
    store.sync(devB.id, bootB, 'linux', []);
    store.sync(devB.id, bootB, 'linux', [{ id: failB.id, seq: 2, status: 'failed', boot: bootB, output: 'ENOENT:\u0007 file not found\nstack trace line 2' }]);

    summaries = store.deviceCallSummaries(alice.id);
    assert.equal(summaries[devB.id]?.firstSucceededAt, null);
    assert.equal(summaries[devB.id]?.lastCall?.status, 'failed');
    assert.equal(summaries[devB.id]?.lastCall?.tool, 'read_file');
    assert.equal(summaries[devB.id]?.lastCall?.errorSummary, 'ENOENT: file not found');

    // Subsequent succeeded read-only call on Device B populates firstSucceededAt while tenant isolation holds
    const okB = store.submit(devB.id, 'dc_call', { tool: 'read_file', arguments: { path: 'README.md' } }, alice.id);
    store.sync(devB.id, bootB, 'linux', []);
    store.sync(devB.id, bootB, 'linux', [{ id: okB.id, seq: 2, status: 'succeeded', boot: bootB, output: '# Readme' }]);

    summaries = store.deviceCallSummaries(alice.id);
    assert.ok(summaries[devB.id]?.firstSucceededAt);
    assert.equal(summaries[devB.id]?.firstSucceededTool, 'read_file');
    assert.equal(summaries[devB.id]?.lastCall?.status, 'succeeded');
    assert.deepEqual(store.deviceCallSummaries(bob.id), {});

    // OAuth client counting & pending approved enrollment scoping
    assert.equal(store.countAuthorizedOAuthClients(alice.id), 0);
    store.putAuth(secret(), 'access', 60_000, { userId: alice.id, clientId: 'c_alice_1', sessionId: 's1' });
    store.putAuth(secret(), 'refresh', 60_000, { userId: alice.id, clientId: 'c_alice_1', sessionId: 's1' });
    store.putAuth(secret(), 'access', 60_000, { userId: bob.id, clientId: 'c_bob_1', sessionId: 's2' });
    assert.equal(store.countAuthorizedOAuthClients(alice.id), 1);
    assert.equal(store.countAuthorizedOAuthClients(bob.id), 1);

    const pendingId = randomUUID();
    store.putAuth(secret(), 'device-enrollment', 60_000, {
      code: 'ABCDE12345',
      name: 'Pending B',
      challenge: hash(secret()),
      lastPoll: 0,
      status: 'approved',
      deviceId: pendingId,
      userId: alice.id
    });
    const alicePending = store.listPendingDeviceEnrollments(alice.id);
    assert.equal(alicePending.length, 1);
    assert.equal(alicePending[0]?.deviceId, pendingId);
    assert.equal(alicePending[0]?.deviceName, 'Pending B');
    assert.equal(store.listPendingDeviceEnrollments(bob.id).length, 0);

    // Storage watermark stats (#17)
    const storage = store.storageStats();
    assert.equal(storage.ok, true);
    assert.equal(storage.journalMode, 'wal');
    assert.ok(storage.dbBytes > 0);
    assert.ok(storage.walBytes >= 0);
    assert.equal(storage.totalBytes, storage.dbBytes + storage.walBytes + storage.shmBytes);
  } finally {
    store.db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('store: unified full/smart/ask workspace & trusted-dir approval rules, escalation ack, seq=0 reset, and admin version counts', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rcm-unified-approval-store-'));
  const store = new Store(join(tmp, 'state.sqlite'));
  try {
    const admin = store.createGoogleUser({
      sub: 'sub-unified-admin',
      email: 'unified-admin@example.com',
      displayName: 'Unified Admin',
      avatarUrl: null,
      adminEmails: new Set()
    }).user;

    const fullDev = store.pair(store.invite('FullBox', ['read', 'write', 'exec'], admin.id, 'client', 'full'), secret());
    const smartDev = store.pair(store.invite('SmartBox', ['read', 'write', 'exec'], admin.id, 'client', 'smart'), secret());
    const askDev = store.pair(store.invite('AskBox', ['read', 'write', 'exec'], admin.id, 'client', 'ask'), secret());

    const fullBoot = randomUUID();
    const smartBoot = randomUUID();
    const askBoot = randomUUID();
    const policy = {
      workspace: '/Users/alice/ws',
      allowedDirectories: ['/Users/alice/ws', '/Users/alice/trusted'],
      blockedCommandsCount: 0,
      blockedCommandsPreview: [],
      capabilities: ['read', 'write', 'exec'],
      approvalMode: 'client'
    };

    store.sync(fullDev.id, fullBoot, 'darwin', [], undefined, true, policy, '0.7.3');
    store.sync(smartDev.id, smartBoot, 'darwin', [], undefined, true, policy, '0.0.1');
    store.sync(askDev.id, askBoot, 'darwin', [], undefined, true, policy, undefined);

    // 1. full mode: inside and outside workspace auto-queue and dispatch allowOutsideWorkspace: true
    const fullInside = store.submit(fullDev.id, 'dc_call', { tool: 'write_file', arguments: { path: '/Users/alice/ws/a.txt', content: 'ok' } }, admin.id);
    const fullOutside = store.submit(fullDev.id, 'dc_call', { tool: 'read_file', arguments: { path: '/etc/hosts' } }, admin.id);
    assert.equal(fullInside.status, 'queued');
    assert.equal(fullOutside.status, 'queued');
    const fullReply = store.sync(fullDev.id, fullBoot, 'darwin', []);
    assert.equal(fullReply.jobs.length, 2);
    assert.equal(fullReply.jobs[0].allowOutsideWorkspace, true);
    assert.equal(fullReply.jobs[1].allowOutsideWorkspace, true);

    // 2. smart mode:
    // - read inside workspace or trusted dir auto-queues
    const smartReadWs = store.submit(smartDev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'src/index.ts' } }, admin.id);
    const smartReadTrusted = store.submit(smartDev.id, 'dc_call', { tool: 'read_file', arguments: { path: '/Users/alice/trusted/notes.txt' } }, admin.id);
    assert.equal(smartReadWs.status, 'queued');
    assert.equal(smartReadTrusted.status, 'queued');

    // - write inside workspace awaits approval WITH approvalRememberCandidate, and remember saves rule
    const smartWriteWs = store.submit(smartDev.id, 'dc_call', { tool: 'write_file', arguments: { path: '/Users/alice/ws/out.txt', content: 'hi' } }, admin.id);
    assert.equal(smartWriteWs.status, 'awaiting_approval');
    assert.equal(smartWriteWs.approvalOutsideWorkspace, false);
    assert.equal(smartWriteWs.approvalRememberCandidate?.pattern, 'write_file');
    const approvedWs = store.decideRemoteApproval(smartWriteWs.id, 'approve', admin.id, { digest: smartWriteWs.approvalDigest, remember: true });
    assert.equal(approvedWs.status, 'queued');
    assert.equal(store.devices(admin.id).find(d => d.id === smartDev.id)?.approvalRules.length, 1);

    // - outside-workspace write/read still requires approval even with write_file remembered, suppresses remember, and never saves rule
    const smartReadOut = store.submit(smartDev.id, 'dc_call', { tool: 'read_file', arguments: { path: '/outside/secret.txt' } }, admin.id);
    const smartWriteOut = store.submit(smartDev.id, 'dc_call', { tool: 'write_file', arguments: { path: '/outside/out.txt', content: 'hi' } }, admin.id);
    assert.equal(smartReadOut.status, 'awaiting_approval');
    assert.equal(smartReadOut.approvalOutsideWorkspace, true);
    assert.equal(smartReadOut.approvalRememberCandidate, null);
    assert.equal(smartWriteOut.status, 'awaiting_approval');
    assert.equal(smartWriteOut.approvalOutsideWorkspace, true);
    assert.equal(smartWriteOut.approvalRememberCandidate, null);
    store.decideRemoteApproval(smartReadOut.id, 'approve', admin.id, { digest: smartReadOut.approvalDigest, remember: true });
    assert.equal(store.devices(admin.id).find(d => d.id === smartDev.id)?.approvalRules.length, 1);

    // Drain previous queued jobs so maxActive slots are free for escalation test
    const drained = store.sync(smartDev.id, smartBoot, 'darwin', []);
    assert.equal(drained.jobs.length, 4);
    store.sync(smartDev.id, smartBoot, 'darwin', drained.jobs.map(j => ({ id: j.id, seq: 1, status: 'succeeded', boot: smartBoot, output: 'done' })));

    // 3. Escalation handshake via applyTaskUpdate + seq=0 reset + allowOutsideWorkspace re-dispatch
    const escalatedTask = store.submit(smartDev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'link-outside.txt' } }, admin.id);
    assert.equal(escalatedTask.status, 'queued');
    const firstSync = store.sync(smartDev.id, smartBoot, 'darwin', []);
    assert.ok(firstSync.jobs.some(j => j.id === escalatedTask.id));
    assert.equal(firstSync.jobs.find(j => j.id === escalatedTask.id)?.allowOutsideWorkspace, undefined);

    const escReply = store.sync(smartDev.id, smartBoot, 'darwin', [
      { id: escalatedTask.id, seq: 1, status: 'awaiting_approval', boot: smartBoot, output: 'Target path is outside the workspace (/outside/real.txt).', escalateRemoteApproval: true }
    ]);
    assert.equal(escReply.ack.includes(escalatedTask.id), true);
    const awaitedView = store.task(escalatedTask.id);
    const awaitingView = awaitedView ? store.view(awaitedView) : null;
    assert.equal(awaitingView?.status, 'awaiting_approval');
    assert.equal(awaitingView?.approvalSource, 'remote');
    assert.equal(awaitingView?.approvalOutsideWorkspace, true);
    assert.equal(awaitingView?.approvalRememberCandidate, null);

    store.decideRemoteApproval(escalatedTask.id, 'approve', admin.id, { digest: awaitingView?.approvalDigest, remember: true });
    assert.equal(store.task(escalatedTask.id)?.seq, 0);
    const redispatch = store.sync(smartDev.id, smartBoot, 'darwin', []);
    const reJob = redispatch.jobs.find(j => j.id === escalatedTask.id);
    assert.ok(reJob);
    assert.equal(reJob.allowOutsideWorkspace, true);
    // Re-dispatched agent starts again at seq=1 after seq=0 reset; verify update is accepted
    const doneReply = store.sync(smartDev.id, smartBoot, 'darwin', [
      { id: escalatedTask.id, seq: 1, status: 'succeeded', boot: smartBoot, output: 'real secret' }
    ]);
    assert.equal(doneReply.ack.includes(escalatedTask.id), true);
    assert.equal(store.task(escalatedTask.id)?.status, 'succeeded');

    // 4. ask mode: both inside and outside workspace require approval
    const askInside = store.submit(askDev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'inside.txt' } }, admin.id);
    const askOutside = store.submit(askDev.id, 'dc_call', { tool: 'read_file', arguments: { path: '/etc/hosts' } }, admin.id);
    assert.equal(askInside.status, 'awaiting_approval');
    assert.equal(askOutside.status, 'awaiting_approval');

    // 5. adminOverview().devices reports version breakdown counts
    const ov = store.adminOverview();
    assert.equal(ov.devices.total, 3);
    assert.equal(typeof ov.devices.currentVersion, 'number');
    assert.equal(typeof ov.devices.outdated, 'number');
    assert.equal(typeof ov.devices.unknownVersion, 'number');
    assert.equal(ov.devices.outdated >= 1, true);
    assert.equal(ov.devices.unknownVersion >= 1, true);
  } finally {
    store.db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('store: sync ackResults distinguishes accepted, duplicate, expired, and unrecoverable across retention windows (#63)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rcm-store-63-'));
  let now = 1_700_000_000_000;
  const store = new Store(join(tmp, 'state.sqlite'), {
    now: () => now,
    limits: { defaultResultTtlMinutes: 1 }
  });
  try {
    const owner = store.createGoogleUser({
      sub: 'sub-63',
      email: 'u63@example.com',
      displayName: 'User 63',
      avatarUrl: null,
      adminEmails: new Set(['u63@example.com'])
    });
    assert.equal(owner.status, 'ok');
    const userId = owner.user.id;
    const dev = store.pair(store.invite('Box-63', ['read', 'write'], userId, 'client'), secret());
    assert.ok(dev);
    const boot1 = randomUUID();
    store.sync(dev.id, boot1, 'linux', []);

    // 1. Expired upload after 90s under 1-minute retention (before maintain() runs)
    const tExpiredLive = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'a.txt', content: '1' } }, userId);
    assert.equal(store.sync(dev.id, boot1, 'linux', []).jobs.length, 1);
    store.markOffline(dev.id, boot1);

    now += 90_000;
    const boot2 = randomUUID();
    const expiredReply = store.sync(dev.id, boot2, 'linux', [
      { id: tExpiredLive.id, seq: 2, status: 'succeeded', boot: boot1, output: 'wrote a.txt', result: { content: [{ type: 'text', text: 'wrote a.txt' }] } }
    ]);
    assert.deepEqual(expiredReply.ack, [tExpiredLive.id]);
    assert.deepEqual(expiredReply.ackResults, [{ id: tExpiredLive.id, status: 'expired', reason: 'retention_expired' }]);
    const expiredRow = store.task(tExpiredLive.id, userId);
    assert.equal(expiredRow?.status, 'interrupted');
    assert.equal(expiredRow?.payload_purged, 1);
    assert.equal(expiredRow?.output, null);
    assert.equal(expiredRow?.mcp_result, null);
    assert.equal(store.getUserPlanStatus(userId, now).used, 0);

    // 2. Expired upload when purgeExpiredPayloads() already ran
    const tPurged = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'b.txt', content: '2' } }, userId);
    assert.equal(store.sync(dev.id, boot2, 'linux', []).jobs.length, 1);
    store.markOffline(dev.id, boot2);
    now += 90_000;
    assert.equal(store.purgeExpiredPayloads(1, now), 1);
    const boot3 = randomUUID();
    const purgedReply = store.sync(dev.id, boot3, 'linux', [
      { id: tPurged.id, seq: 2, status: 'succeeded', boot: boot2, output: 'wrote b.txt' }
    ]);
    assert.deepEqual(purgedReply.ackResults, [{ id: tPurged.id, status: 'expired', reason: 'payload_purged' }]);
    assert.equal(store.task(tPurged.id, userId)?.status, 'interrupted');
    assert.equal(store.getUserPlanStatus(userId, now).used, 0);

    // 3. In-window recovery (+30s under 1-minute retention across restart) succeeds once; duplicate does not double-count
    const tInWindow = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'c.txt', content: '3' } }, userId);
    assert.equal(store.sync(dev.id, boot3, 'linux', []).jobs.length, 1);
    store.markOffline(dev.id, boot3);
    now += 30_000;
    const boot4 = randomUUID();
    const okReply = store.sync(dev.id, boot4, 'linux', [
      { id: tInWindow.id, seq: 2, status: 'succeeded', boot: boot3, output: 'wrote c.txt', result: { content: [{ type: 'text', text: 'wrote c.txt' }] } }
    ]);
    assert.deepEqual(okReply.ackResults, [{ id: tInWindow.id, status: 'accepted' }]);
    assert.equal(store.task(tInWindow.id, userId)?.status, 'succeeded');
    assert.equal(store.task(tInWindow.id, userId)?.result_recovered, 1);
    assert.equal(store.getUserPlanStatus(userId, now).used, 1);

    const dupReply = store.sync(dev.id, boot4, 'linux', [
      { id: tInWindow.id, seq: 2, status: 'succeeded', boot: boot3, output: 'wrote c.txt' }
    ]);
    assert.deepEqual(dupReply.ackResults, [{ id: tInWindow.id, status: 'duplicate', reason: 'already_terminal' }]);
    assert.equal(store.getUserPlanStatus(userId, now).used, 1);

    // 4. Retention disabled (0 minutes) allows recovery even after 2 hours
    store.updateSystemPolicies({ resultTtlMinutes: 0 }, userId);
    const tNoTtl = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'd.txt', content: '4' } }, userId);
    assert.equal(store.sync(dev.id, boot4, 'linux', []).jobs.length, 1);
    store.markOffline(dev.id, boot4);
    now += 2 * 3_600_000;
    const boot5 = randomUUID();
    const noTtlReply = store.sync(dev.id, boot5, 'linux', [
      { id: tNoTtl.id, seq: 2, status: 'succeeded', boot: boot4, output: 'wrote d.txt' }
    ]);
    assert.deepEqual(noTtlReply.ackResults, [{ id: tNoTtl.id, status: 'accepted' }]);
    assert.equal(store.task(tNoTtl.id, userId)?.status, 'succeeded');
    assert.equal(store.getUserPlanStatus(userId, now).used, 2);

    // 5. Unrecoverable reasons (non-recoverable interrupt reason & mismatched boot)
    const tUnrec = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'e.txt', content: '5' } }, userId);
    assert.equal(store.sync(dev.id, boot5, 'linux', []).jobs.length, 1);
    store.finish(tUnrec.id, 'interrupted', 'Restored DB', undefined, 'database_restored', now);
    const mismatchReply = store.sync(dev.id, boot5, 'linux', [
      { id: tUnrec.id, seq: 2, status: 'succeeded', boot: boot4, output: 'wrote e.txt' }
    ]);
    assert.equal(mismatchReply.ackResults?.[0]?.status, 'unrecoverable');
    assert.equal(mismatchReply.ackResults?.[0]?.reason, 'boot_mismatch');

    const unrecReply = store.sync(dev.id, boot5, 'linux', [
      { id: tUnrec.id, seq: 2, status: 'succeeded', boot: boot5, output: 'wrote e.txt' }
    ]);
    assert.equal(unrecReply.ackResults?.[0]?.status, 'unrecoverable');
    assert.equal(unrecReply.ackResults?.[0]?.reason, 'database_restored');
    assert.equal(store.task(tUnrec.id, userId)?.status, 'interrupted');
    assert.equal(store.getUserPlanStatus(userId, now).used, 2);
  } finally {
    store.db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('protocol: coreResult enforces exact 4 MiB serialized UTF-8 byte boundary across ASCII, Chinese, emoji, and escaped characters (#74)', () => {
  const wrap = text => ({ content: [{ type: 'text', text }] });
  const overhead = coreResultBytes(wrap(''));
  const makeAtTotalBytes = (unit, totalBytes) => {
    const unitBytes = Buffer.byteLength(JSON.stringify(unit).slice(1, -1), 'utf8');
    const targetTextBytes = totalBytes - overhead;
    const count = Math.floor(targetTextBytes / unitBytes);
    const rem = targetTextBytes - count * unitBytes;
    const payload = wrap(unit.repeat(count) + 'a'.repeat(rem));
    assert.equal(coreResultBytes(payload), totalBytes);
    return payload;
  };

  for (const [label, unit] of [['ascii', 'a'], ['chinese', '中'], ['emoji', '😀'], ['escaped_newline', '\n'], ['escaped_quote', '"']]) {
    const minusOne = makeAtTotalBytes(unit, maxCoreResultBytes - 1);
    const exact = makeAtTotalBytes(unit, maxCoreResultBytes);
    const plusOne = makeAtTotalBytes(unit, maxCoreResultBytes + 1);

    assert.equal(coreResult.safeParse(minusOne).success, true, `${label} at limit-1`);
    assert.equal(coreResult.safeParse(exact).success, true, `${label} at exact limit`);
    const over = coreResult.safeParse(plusOne);
    assert.equal(over.success, false, `${label} at limit+1`);
    assert.match(over.error.issues[0]?.message ?? '', /Result exceeds 4 MiB\. Read a smaller range or fewer pages\./);
    if (label === 'chinese') {
      assert.ok(JSON.stringify(plusOne).length < maxCoreResultBytes, 'UTF-16 length was under 4 MiB while UTF-8 exceeded 4 MiB');
    }
  }

  // An oversized failed task syncs cleanly alongside another succeeded task in the same batch
  const tmp = mkdtempSync(join(tmpdir(), 'rcm-store-74-'));
  const store = new Store(join(tmp, 'state.sqlite'));
  try {
    const dev = store.pair(store.invite('Box-74', ['read']), secret());
    assert.ok(dev);
    const boot = randomUUID();
    store.sync(dev.id, boot, 'linux', []);
    const tOver = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'big.txt' } });
    const tOk = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'small.txt' } });
    assert.equal(store.sync(dev.id, boot, 'linux', []).jobs.length, 2);

    const batchReply = store.sync(dev.id, boot, 'linux', [
      { id: tOver.id, seq: 1, status: 'failed', boot, output: 'Result exceeds 4 MiB. Read a smaller range or fewer pages.' },
      { id: tOk.id, seq: 1, status: 'succeeded', boot, output: 'ok', result: wrap('ok') }
    ]);
    assert.deepEqual(batchReply.ack.sort(), [tOver.id, tOk.id].sort());
    assert.equal(store.task(tOver.id)?.status, 'failed');
    assert.match(store.task(tOver.id)?.output ?? '', /Read a smaller range or fewer pages/);
    assert.equal(store.task(tOk.id)?.status, 'succeeded');
  } finally {
    store.db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('store: deviceCallSummaries uses indexed per-device lookups (#68), recentTaskSummaries filters before limit (#69), and quota percent avoids premature 100% (#71)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rcm-store-batch2-'));
  const store = new Store(join(tmp, 'state.sqlite'));
  try {
    const owner = store.createGoogleUser({
      sub: 'sub-b2',
      email: 'b2@example.com',
      displayName: 'Batch 2',
      avatarUrl: null,
      adminEmails: new Set(['b2@example.com'])
    });
    assert.equal(owner.status, 'ok');
    const userId = owner.user.id;
    const devA = store.pair(store.invite('Dev-A', ['read', 'write'], userId, 'client'), secret());
    const devB = store.pair(store.invite('Dev-B', ['read', 'write'], userId, 'client'), secret());
    assert.ok(devA && devB);
    const bootA = randomUUID();
    const bootB = randomUUID();
    store.sync(devA.id, bootA, 'linux', []);
    store.sync(devB.id, bootB, 'linux', []);

    // #68: Insert 1,200 historical usage_events across devA and devB and verify indexed query plan + exact summary
    const now = Date.now();
    const insertTask = store.db.prepare(
      "INSERT INTO tasks(id,user_id,device,op,args,status,created,changed,deadline,tool_name,output) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
    );
    const insertEvent = store.db.prepare(
      'INSERT INTO usage_events(task_id,user_id,device_id,tool_name,op,status,created_at,finished_at,duration_ms) VALUES(?,?,?,?,?,?,?,?,?)'
    );
    store.tx(() => {
      for (let i = 0; i < 600; i++) {
        const tsA = now - (700 - i) * 1000;
        const idA = randomUUID();
        insertTask.run(idA, userId, devA.id, 'dc_call', '{}', 'succeeded', tsA, tsA + 10, tsA + 1000, i === 0 ? 'list_directory' : 'read_file', 'ok');
        insertEvent.run(idA, userId, devA.id, i === 0 ? 'list_directory' : 'read_file', 'dc_call', 'succeeded', tsA, tsA + 10, 10);

        const tsB = now - (700 - i) * 1000;
        const idB = randomUUID();
        const isLastB = i === 599;
        insertTask.run(idB, userId, devB.id, 'dc_call', '{}', isLastB ? 'failed' : 'succeeded', tsB, tsB + 20, tsB + 1000, isLastB ? 'write_file' : 'get_config', isLastB ? 'disk full' : 'ok');
        insertEvent.run(idB, userId, devB.id, isLastB ? 'write_file' : 'get_config', 'dc_call', isLastB ? 'failed' : 'succeeded', tsB, tsB + 20, 20);
      }
    });

    const summaries = store.deviceCallSummaries(userId);
    assert.equal(summaries[devA.id]?.firstSucceededTool, 'list_directory');
    assert.equal(summaries[devA.id]?.lastCall?.tool, 'read_file');
    assert.equal(summaries[devA.id]?.lastCall?.status, 'succeeded');
    assert.equal(summaries[devB.id]?.firstSucceededTool, 'get_config');
    assert.equal(summaries[devB.id]?.lastCall?.tool, 'write_file');
    assert.equal(summaries[devB.id]?.lastCall?.status, 'failed');
    assert.equal(summaries[devB.id]?.lastCall?.errorSummary, 'disk full');

    const planFirst = store.db.prepare(
      "EXPLAIN QUERY PLAN SELECT tool_name, op, COALESCE(finished_at, created_at) AS completed_at FROM usage_events WHERE user_id=? AND device_id=? AND status='succeeded' AND op IN ('dc_call','dc_resource') ORDER BY COALESCE(finished_at, created_at) ASC, created_at ASC LIMIT 1"
    ).all(userId, devA.id).map(r => String(r.detail)).join(' | ');
    assert.match(planFirst, /USING INDEX usage_events_device_first_ok/);

    const planLatest = store.db.prepare(
      "EXPLAIN QUERY PLAN SELECT u.task_id FROM usage_events u WHERE u.user_id=? AND u.device_id=? AND u.op IN ('dc_call','dc_resource') ORDER BY u.created_at DESC, COALESCE(u.finished_at, u.created_at) DESC LIMIT 1"
    ).all(userId, devA.id).map(r => String(r.detail)).join(' | ');
    assert.match(planLatest, /USING INDEX usage_events_device_latest/);

    // #69: Older running task buried behind >60 newer succeeded tasks is still returned when filtering by 'active'
    const oldRunningId = randomUUID();
    const olderTs = now - 10_000_000;
    insertTask.run(oldRunningId, userId, devA.id, 'dc_call', '{}', 'running', olderTs, olderTs, olderTs + 60_000, 'start_process', null);
    const activeOnly = store.recentTaskSummaries(60, undefined, userId, 'active');
    assert.ok(activeOnly.some(t => t.id === oldRunningId && t.status === 'running'));
    const failedOnly = store.recentTaskSummaries(60, devB.id, userId, 'failed');
    assert.equal(failedOnly.length, 1);
    assert.equal(failedOnly[0]?.status, 'failed');

    // #71: 9,950 / 10,000 does not round up to 100% while not exceeded
    store.setRegistrationMode('open');
    const freeRes = store.createGoogleUser({
      sub: 'sub-b2-free',
      email: 'b2-free@example.com',
      displayName: 'Free User',
      avatarUrl: null,
      adminEmails: new Set(['b2@example.com'])
    });
    assert.equal(freeRes.status, 'ok');
    const freeUserId = freeRes.user.id;
    const month = `${new Date(now).getUTCFullYear()}-${String(new Date(now).getUTCMonth() + 1).padStart(2, '0')}`;
    store.db.prepare(
      'INSERT INTO usage_monthly(user_id,month,billable_calls,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id,month) DO UPDATE SET billable_calls=excluded.billable_calls'
    ).run(freeUserId, month, 9950, now);
    const nearFull = store.getUserPlanStatus(freeUserId, now);
    assert.equal(nearFull?.exceeded, false);
    assert.equal(nearFull?.warning, true);
    assert.equal(nearFull?.percent, 99);

    const softNearFull = evaluateMonthlySoftQuota(9950, 10000, now);
    assert.equal(softNearFull?.status, 'warning');
    assert.equal(softNearFull?.percent, 99);

    store.db.prepare(
      'UPDATE usage_monthly SET billable_calls=10000 WHERE user_id=? AND month=?'
    ).run(freeUserId, month);
    const atFull = store.getUserPlanStatus(freeUserId, now);
    assert.equal(atFull?.exceeded, true);
    assert.equal(atFull?.percent, 100);
  } finally {
    store.db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Issue #70 & #75: billable quota matrix, cross-month accounting, and argument vs result retention', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rcm-store-70-75-'));
  const file = join(tmp, 'state.sqlite');
  let now = Date.UTC(2026, 2, 31, 23, 59, 0); // 2026-03-31 23:59:00 UTC
  let store = new Store(file, { now: () => now, limits: { defaultResultTtlMinutes: 30 } });
  try {
    const adminRes = store.createGoogleUser({
      sub: 'sub-admin-70',
      email: 'admin-70@example.com',
      displayName: 'Admin 70',
      avatarUrl: null,
      adminEmails: new Set(['admin-70@example.com'])
    });
    assert.equal(adminRes.status, 'ok');
    store.setRegistrationMode('open');
    const freeRes = store.createGoogleUser({
      sub: 'sub-free-70',
      email: 'free-70@example.com',
      displayName: 'Free 70',
      avatarUrl: null,
      adminEmails: new Set(['admin-70@example.com'])
    });
    assert.equal(freeRes.status, 'ok');
    assert.equal(freeRes.user.plan, 'free');
    const freeId = freeRes.user.id;

    const dev = store.pair(store.invite('Box-70', ['read', 'write', 'exec'], freeId, 'client'), secret());
    assert.ok(dev);
    const boot1 = randomUUID();
    store.sync(dev.id, boot1, 'linux', []);

    // 1. Billable terminal statuses (+4): dc_call succeeded/failed, dc_resource succeeded/failed
    const callSucc = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'ok.txt' } }, freeId);
    const callFail = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'missing.txt' } }, freeId);
    const resSucc = store.submit(dev.id, 'dc_resource', { uri: 'file:///ok.txt' }, freeId);
    const resFail = store.submit(dev.id, 'dc_resource', { uri: 'file:///missing.txt' }, freeId);
    const dispatched = store.sync(dev.id, boot1, 'linux', []);
    assert.equal(dispatched.jobs.length, 4);

    const terminalReply = store.sync(dev.id, boot1, 'linux', [
      { id: callSucc.id, seq: 1, status: 'succeeded', output: 'ok-body', result: { content: [{ type: 'text', text: 'ok-body' }] } },
      { id: callFail.id, seq: 1, status: 'failed', output: 'ENOENT' },
      { id: resSucc.id, seq: 1, status: 'succeeded', output: 'res-body', result: { contents: [{ uri: 'file:///ok.txt', text: 'res-body' }] } },
      { id: resFail.id, seq: 1, status: 'failed', output: 'resource error' }
    ]);
    assert.deepEqual(terminalReply.ackResults?.map(r => r.status), ['accepted', 'accepted', 'accepted', 'accepted']);

    // Duplicate terminal updates (sync + finish) do not double-bill
    const dupReply = store.sync(dev.id, boot1, 'linux', [
      { id: callSucc.id, seq: 1, status: 'succeeded', output: 'ok-body' },
      { id: callFail.id, seq: 1, status: 'failed', output: 'ENOENT' }
    ]);
    assert.deepEqual(dupReply.ackResults?.map(r => r.status), ['duplicate', 'duplicate']);
    store.finish(callFail.id, 'failed', 'dup-finish');

    // Non-billable outcomes (+0): denied, cancelled, timed_out, unrecovered interrupted, control op disconnect
    const tDeny = store.submit(dev.id, 'dc_call', { tool: 'write_file', arguments: { path: 'deny.txt', content: 'x' } }, freeId);
    store.finish(tDeny.id, 'denied', 'denied by policy');
    const tCancel = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'cancel.txt' } }, freeId);
    store.cancel(tCancel.id, freeId);
    const tTimedOut = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'timeout.txt' } }, freeId);
    store.finish(tTimedOut.id, 'timed_out', 'Expired before dispatch.', undefined, 'queued_expired');
    const tUnrecInt = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'lost.txt' } }, freeId);
    store.finish(tUnrecInt.id, 'interrupted', 'Device disconnected.', undefined, 'disconnected');
    const tCtrl = store.submit(dev.id, 'disconnect', {}, freeId);
    store.finish(tCtrl.id, 'succeeded', 'bye');

    // Interrupted -> recovered succeeded & failed (+2)
    const recSucc = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'rec-ok.txt' } }, freeId);
    const recFail = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'rec-fail.txt' } }, freeId);
    assert.equal(store.sync(dev.id, boot1, 'linux', []).jobs.length, 2);
    store.markOffline(dev.id, boot1);

    const boot2 = randomUUID();
    now += 10_000; // still 2026-03-31 23:59:10 UTC
    const recReply = store.sync(dev.id, boot2, 'linux', [
      { id: recSucc.id, seq: 2, status: 'succeeded', boot: boot1, output: 'recovered ok', result: { content: [{ type: 'text', text: 'recovered ok' }] } },
      { id: recFail.id, seq: 2, status: 'failed', boot: boot1, output: 'recovered fail' }
    ]);
    assert.deepEqual(recReply.ackResults?.map(r => r.status), ['accepted', 'accepted']);
    // Duplicate recovery upload does not double-bill
    const recDup = store.sync(dev.id, boot2, 'linux', [
      { id: recSucc.id, seq: 2, status: 'succeeded', boot: boot1, output: 'recovered ok' }
    ]);
    assert.deepEqual(recDup.ackResults?.map(r => r.status), ['duplicate']);

    assert.equal(store.billableMonthlyCalls(freeId, now), 6);

    // 2. Cross-UTC-month completion & v3 -> v4 backfill attribution (COALESCE(finished_at, created_at))
    const crossMonthTask = store.submit(dev.id, 'dc_call', { tool: 'read_file', arguments: { path: 'cross.txt' } }, freeId);
    assert.equal(store.sync(dev.id, boot2, 'linux', []).jobs.length, 1);
    const apr = Date.UTC(2026, 3, 1, 0, 0, 10); // 2026-04-01 00:00:10 UTC
    now = apr;
    store.finish(crossMonthTask.id, 'failed', 'failed across UTC midnight', undefined, null, apr);

    const marTs = Date.UTC(2026, 2, 15, 0, 0, 0);
    assert.equal(store.billableMonthlyCalls(freeId, marTs), 6);
    assert.equal(store.billableMonthlyCalls(freeId, apr), 1);

    store.db.exec('DELETE FROM usage_monthly; PRAGMA user_version = 3;');
    store.db.close();
    store = new Store(file, { now: () => now, limits: { defaultResultTtlMinutes: 30 } });
    assert.equal(store.billableMonthlyCalls(freeId, marTs), 6);
    assert.equal(store.billableMonthlyCalls(freeId, apr), 1);

    // 3. #75: args cleared immediately across completion, cancellation, and recovery; TTL=0 disables result body purge only
    const rowSucc = store.task(callSucc.id, freeId);
    assert.equal(rowSucc?.args, '{}');
    assert.equal(rowSucc?.output, 'ok-body');
    assert.ok(rowSucc?.mcp_result);
    assert.equal(rowSucc?.payload_purged, 0);

    const rowCancel = store.task(tCancel.id, freeId);
    assert.equal(rowCancel?.args, '{}');
    assert.equal(rowCancel?.output, 'Cancelled before dispatch.');
    assert.equal(rowCancel?.payload_purged, 0);

    const rowRecovered = store.task(recSucc.id, freeId);
    assert.equal(rowRecovered?.args, '{}');
    assert.equal(rowRecovered?.output, 'recovered ok');
    assert.ok(rowRecovered?.mcp_result);
    assert.equal(rowRecovered?.payload_purged, 0);

    const future = apr + 2 * 3_600_000;
    assert.equal(store.purgeExpiredPayloads(0, future), 0);
    assert.equal(store.task(callSucc.id, freeId)?.args, '{}');
    assert.equal(store.task(callSucc.id, freeId)?.output, 'ok-body');
    assert.equal(store.task(tCancel.id, freeId)?.output, 'Cancelled before dispatch.');
    assert.equal(store.task(recSucc.id, freeId)?.output, 'recovered ok');
    assert.equal(store.task(callSucc.id, freeId)?.payload_purged, 0);

    assert.ok(store.purgeExpiredPayloads(30, future) >= 3);
    const purgedSucc = store.task(callSucc.id, freeId);
    assert.equal(purgedSucc?.payload_purged, 1);
    assert.equal(purgedSucc?.args, '{}');
    assert.equal(purgedSucc?.output, null);
    assert.equal(purgedSucc?.mcp_result, null);
    assert.equal(purgedSucc?.tool_name, 'read_file');
    assert.equal(purgedSucc?.status, 'succeeded');
  } finally {
    store.db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
