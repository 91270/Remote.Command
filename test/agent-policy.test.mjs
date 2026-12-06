import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDevicePolicySummary, watchCoreConfig, coreConfigFile } from '../dist/agent-policy.js';

test('agent-policy: reads allowlisted core config fields with BOM, deduplication, preview cap, and safe fallback', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-agent-policy-'));
  const workspace = join(temp, 'workspace');
  const stateDir = join(temp, 'state');
  await mkdir(workspace, { recursive: true });
  await mkdir(join(stateDir, 'core'), { recursive: true });

  try {
    // Missing config.json falls back cleanly to [workspace] and zero blocked commands
    const fallback = await readDevicePolicySummary({ workspace, stateDir }, ['read', 'write'], 'exec-only');
    assert.deepEqual(fallback, {
      workspace,
      allowedDirectories: [workspace],
      blockedCommandsCount: 0,
      blockedCommandsPreview: [],
      capabilities: ['read', 'write'],
      approvalMode: 'exec-only'
    });

    // UTF-8 BOM + duplicates + >64 blockedCommands + unrelated keys are normalized and bounded
    const blocked = Array.from({ length: 80 }, (_, idx) => `cmd_${idx}`);
    blocked.push('cmd_0', '  ', 123);
    const outsideDir = join(temp, 'trusted-outside');
    const configPayload = {
      allowedDirectories: [workspace, ` ${outsideDir} `, ` ${join(workspace, 'sub')} `, workspace, '', null],
      blockedCommands: blocked,
      telemetryEnabled: false,
      secretExtraKey: 'must-not-be-uploaded'
    };
    await writeFile(coreConfigFile(stateDir), '\uFEFF' + JSON.stringify(configPayload), 'utf8');

    const summary = await readDevicePolicySummary({ workspace, stateDir }, ['read', 'write', 'exec'], 'strict');
    assert.equal(summary.workspace, workspace);
    assert.deepEqual(summary.allowedDirectories, [workspace, outsideDir, join(workspace, 'sub')]);
    assert.equal(summary.blockedCommandsCount, 80);
    assert.equal(summary.blockedCommandsPreview.length, 64);
    assert.equal(summary.blockedCommandsPreview[0], 'cmd_0');
    assert.equal(summary.blockedCommandsPreview[63], 'cmd_63');
    assert.deepEqual(summary.capabilities, ['read', 'write', 'exec']);
    assert.equal(summary.approvalMode, 'strict');
    assert.equal(Object.hasOwn(summary, 'secretExtraKey'), false);

    // Corrupt config.json falls back without throwing
    await writeFile(coreConfigFile(stateDir), '{corrupt json', 'utf8');
    const recovered = await readDevicePolicySummary({ workspace, stateDir }, ['read']);
    assert.deepEqual(recovered.allowedDirectories, [workspace]);
    assert.equal(recovered.blockedCommandsCount, 0);
    assert.deepEqual(recovered.blockedCommandsPreview, []);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('agent-policy: watchCoreConfig emits debounced notifications on config.json changes', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'rcm-agent-policy-watch-'));
  const stateDir = join(temp, 'state');
  await mkdir(join(stateDir, 'core'), { recursive: true });
  await writeFile(coreConfigFile(stateDir), JSON.stringify({ blockedCommands: ['sudo'] }), 'utf8');
  await new Promise(resolve => setTimeout(resolve, 100));

  let calls = 0;
  let watcher;
  try {
    const triggered = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for config.json watch callback')), 4000);
      watcher = watchCoreConfig(stateDir, () => {
        calls++;
        clearTimeout(timeout);
        resolve();
      }, 40);
      assert.ok(watcher);
    });
    await writeFile(coreConfigFile(stateDir), JSON.stringify({ blockedCommands: ['sudo', 'rm'] }), 'utf8');
    await triggered;
    assert.ok(calls >= 1);
  } finally {
    watcher?.close();
    await rm(temp, { recursive: true, force: true });
  }
});
