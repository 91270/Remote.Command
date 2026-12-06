import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createAgentUi,
  formatDuration,
  formatTime,
  formatToolOutputPreview,
  redactAndFormatArgs,
  redactSensitive,
  stripAnsi
} from '../dist/agent-ui.js';

test('formatTime, stripAnsi, and formatDuration format values cleanly', () => {
  const date = new Date(2026, 10, 27, 9, 5, 3);
  assert.equal(formatTime(date), '09:05:03');
  assert.equal(stripAnsi('\x1b[32mhello\x1b[0m \x1b[90mworld\x1b[0m'), 'hello world');
  assert.equal(formatDuration(42), '42ms');
  assert.equal(formatDuration(1500), '1.5s');
  assert.equal(formatDuration(125_000), '2m 5s');
});

test('redactSensitive and redactAndFormatArgs mask credentials and bound argument length', () => {
  const redacted = redactSensitive({
    path: '/tmp/a.txt',
    token: 'secret-token',
    nested: { apiKey: 'k-123', Authorization: 'Bearer abc', safe: 'ok' }
  });
  assert.equal(redacted.token, '[REDACTED]');
  assert.equal(redacted.nested.apiKey, '[REDACTED]');
  assert.equal(redacted.nested.Authorization, '[REDACTED]');
  assert.equal(redacted.nested.safe, 'ok');

  const large = { credential: 'hidden', command: 'x'.repeat(500) };
  const concise = redactAndFormatArgs(large, false);
  assert.ok(concise.includes('[REDACTED]'));
  assert.ok(concise.endsWith('…'));
  assert.ok(concise.length <= 301);

  const verbose = redactAndFormatArgs(large, true);
  assert.ok(verbose.includes('[REDACTED]'));
  assert.ok(!verbose.endsWith('…'));
});

test('formatToolOutputPreview respects concise and verbose limits', () => {
  assert.equal(formatToolOutputPreview('   ', false), '(empty output)');
  const tenLines = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join('\n');
  const conciseLines = formatToolOutputPreview(tenLines, false);
  assert.match(conciseLines, /line-1/);
  assert.match(conciseLines, /line-6/);
  assert.ok(!conciseLines.includes('line-7'));
  assert.match(conciseLines, /10 lines/);

  const longOutput = 'a'.repeat(8500);
  const verboseOutput = formatToolOutputPreview(longOutput, true);
  assert.ok(verboseOutput.length > 8000);
  assert.match(verboseOutput, /\+500 chars/);
});

test('createAgentUi renders interactive banner, ready summary, and suppresses colors in serviceMode', () => {
  const out = [];
  const err = [];
  const fixedNow = new Date(2026, 10, 27, 14, 15, 16);
  const ui = createAgentUi({
    color: true,
    serviceMode: false,
    writeOut: line => out.push(line),
    writeErr: line => err.push(line),
    now: () => fixedNow
  });
  ui.banner();
  ui.ready({
    userEmail: 'owner@example.com',
    deviceId: '11111111-1111-4111-8111-111111111111',
    deviceName: 'TestMac',
    gateway: 'https://mcp.example.com',
    workspace: '/srv/work',
    capabilities: ['read', 'exec'],
    approvalMode: 'exec-only',
    version: '0.5.3',
    logDir: '/tmp/logs'
  });
  const plain = out.map(stripAnsi).join('\n');
  assert.match(plain, /\[14:15:16\]/);
  assert.match(plain, /Remote Connection/);
  assert.match(plain, /Device ready:/);
  assert.match(plain, /owner@example\.com/);
  assert.match(plain, /TestMac/);
  assert.match(plain, /read, exec/);
  assert.match(plain, /exec-only/);
  assert.match(plain, /Next/);
  assert.match(plain, /Commands/);
  assert.equal(err.length, 0);

  const svcOut = [];
  const svcUi = createAgentUi({
    color: true,
    serviceMode: true,
    writeOut: line => svcOut.push(line),
    writeErr: line => err.push(line),
    now: () => fixedNow
  });
  svcUi.banner();
  svcUi.ready({
    deviceId: '11111111-1111-4111-8111-111111111111',
    deviceName: 'ServerNode',
    gateway: 'https://mcp.example.com',
    workspace: '/srv/work',
    capabilities: ['read'],
    approvalMode: 'client',
    version: '0.5.3'
  });
  const svcJoined = svcOut.join('\n');
  assert.ok(!/\x1b\[/.test(svcJoined), 'serviceMode must not emit ANSI escapes');
  assert.ok(!svcJoined.includes('┌─ Next'), 'serviceMode must omit interactive boxes');
  assert.ok(!svcJoined.includes('User:'), 'User row should be omitted when userEmail is absent');
});

test('gatewayUnreachable throttles repeated retry notices and resets on reconnect', () => {
  let clock = 1_000_000;
  const out = [];
  const ui = createAgentUi({
    color: false,
    writeOut: line => out.push(line),
    now: () => new Date(clock)
  });

  ui.gatewayUnreachable('fetch failed', 700, 1);
  clock += 2000;
  ui.gatewayUnreachable('fetch failed', 1400, 2);
  clock += 5000;
  ui.gatewayUnreachable('fetch failed', 2800, 3);
  assert.equal(out.length, 1);

  clock += 30_000;
  ui.gatewayUnreachable('fetch failed', 5600, 4);
  assert.equal(out.length, 2);
  assert.match(out[1], /attempt #4/);

  ui.gatewayReconnected(37_000);
  assert.equal(out.length, 3);
  assert.match(out[2], /Reconnected to Gateway \(offline for 37\.0s\)/);
});

test('optional rotating file logging writes plain text without ANSI and leaves disk untouched when disabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rcm-agent-ui-log-'));
  try {
    const offOut = [];
    const uiOff = createAgentUi({ color: false, writeOut: line => offOut.push(line) });
    uiOff.info('console only');
    assert.equal(readdirSync(dir).length, 0);

    // 1. Default file logging (logTaskPreviews=false): console shows previews, disk log omits payloads
    const logDir = join(dir, 'logs-default');
    const consoleOut = [];
    const consoleErr = [];
    const uiDefault = createAgentUi({
      color: true,
      logDir,
      writeOut: line => consoleOut.push(line),
      writeErr: line => consoleErr.push(line)
    });
    uiDefault.info('hello file logger');
    uiDefault.toolReceived('job-1', 'start_process', { command: 'CMD_MARKER_39', arg: 'ARG_MARKER_39', secret: 'xyz' });
    uiDefault.approvalPromptHeader('APPROVAL_MARKER_39', 'job-1', 'start_process');
    uiDefault.toolFinished('job-1', 'start_process', 'succeeded', 15, 'OUT_MARKER_39');
    uiDefault.toolReceived('job-2', 'read_file', { path: 'ARG_FAIL_39' });
    uiDefault.toolFinished('job-2', 'read_file', 'failed', 8, 'ERR_MARKER_39');
    uiDefault.gatewayUnreachable('ECONNRESET', 700, 1);
    uiDefault.gatewayReconnected(1500);

    const visibleConsole = [...consoleOut, ...consoleErr].map(stripAnsi).join('\n');
    assert.match(visibleConsole, /CMD_MARKER_39/);
    assert.match(visibleConsole, /OUT_MARKER_39/);
    assert.match(visibleConsole, /ERR_MARKER_39/);
    assert.match(visibleConsole, /APPROVAL_MARKER_39/);

    const files = readdirSync(logDir);
    assert.equal(files.length, 1);
    const logPath = join(logDir, files[0]);
    const content = readFileSync(logPath, 'utf8');
    assert.ok(!/\x1b\[/.test(content), 'log file must strip ANSI codes');
    assert.match(content, /hello file logger/);
    assert.match(content, /taskId=job-1 tool=start_process/);
    assert.match(content, /taskId=job-1 tool=start_process status=succeeded/);
    assert.match(content, /taskId=job-2 tool=read_file status=failed/);
    assert.match(content, /Reconnected to Gateway/);
    for (const marker of ['CMD_MARKER_39', 'ARG_MARKER_39', 'OUT_MARKER_39', 'ARG_FAIL_39', 'ERR_MARKER_39', 'APPROVAL_MARKER_39', 'xyz']) {
      assert.equal(content.includes(marker), false, `Default persistent log must not contain ${marker}`);
    }
    if (process.platform !== 'win32') {
      assert.equal(statSync(logPath).mode & 0o077, 0);
    }

    // 2. serviceMode defaults to metadata-only on stdout/stderr too
    const svcOut = [];
    const svcErr = [];
    const uiSvc = createAgentUi({
      serviceMode: true,
      writeOut: line => svcOut.push(line),
      writeErr: line => svcErr.push(line)
    });
    uiSvc.toolReceived('job-svc', 'write_file', { content: 'SVC_SECRET_39' });
    uiSvc.toolFinished('job-svc', 'write_file', 'succeeded', 12, 'SVC_OUT_39');
    const svcJoined = [...svcOut, ...svcErr].join('\n');
    assert.match(svcJoined, /taskId=job-svc tool=write_file status=succeeded/);
    assert.equal(svcJoined.includes('SVC_SECRET_39'), false);
    assert.equal(svcJoined.includes('SVC_OUT_39'), false);

    // 3. Explicit opt-in (logTaskPreviews=true) saves redacted previews, and disabling restores metadata-only
    const optInDir = join(dir, 'logs-optin');
    const uiOptIn = createAgentUi({
      color: true,
      logDir: optInDir,
      logTaskPreviews: true,
      writeOut: () => {},
      writeErr: () => {}
    });
    uiOptIn.toolReceived('job-3', 'read_file', { path: 'ARG_OPTIN_39', secret: 'xyz' });
    uiOptIn.toolFinished('job-3', 'read_file', 'succeeded', 11, 'OUT_OPTIN_39');
    const optInLog = readFileSync(join(optInDir, readdirSync(optInDir)[0]), 'utf8');
    assert.match(optInLog, /\[REDACTED\]/);
    assert.match(optInLog, /ARG_OPTIN_39/);
    assert.match(optInLog, /OUT_OPTIN_39/);
    assert.match(optInLog, /taskId=job-3/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
