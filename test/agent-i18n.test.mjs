import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  agentCatalogs,
  createAgentTranslator,
  detectSystemLocale,
  extractCliLangFlag,
  normalizeAgentLocale,
  resolveAgentLocale
} from '../dist/agent-i18n.js';
import { resolveAgentConfig } from '../dist/agent-config.js';
import { createAgentUi, stripAnsi } from '../dist/agent-ui.js';
import { deviceReport } from '../dist/client-commands.js';
import { runStatusCommand } from '../dist/remote-cli.js';
import { secret } from '../dist/protocol.js';

function placeholders(template) {
  return [...template.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(m => m[1]).sort();
}

test('normalizeAgentLocale and detectSystemLocale handle OS locales and neutral POSIX fallbacks (#41)', () => {
  assert.equal(normalizeAgentLocale('zh'), 'zh-CN');
  assert.equal(normalizeAgentLocale('zh-CN'), 'zh-CN');
  assert.equal(normalizeAgentLocale('zh_CN.UTF-8'), 'zh-CN');
  assert.equal(normalizeAgentLocale('zh-Hans-CN'), 'zh-CN');
  assert.equal(normalizeAgentLocale('zh_SG@utf8'), 'zh-CN');
  assert.equal(normalizeAgentLocale('en'), 'en');
  assert.equal(normalizeAgentLocale('en-US'), 'en');
  assert.equal(normalizeAgentLocale('en_GB.UTF-8'), 'en');
  assert.equal(normalizeAgentLocale('C'), undefined);
  assert.equal(normalizeAgentLocale('C.UTF-8'), undefined);
  assert.equal(normalizeAgentLocale('POSIX'), undefined);
  assert.equal(normalizeAgentLocale('fr_FR.UTF-8'), undefined);
  assert.equal(normalizeAgentLocale(''), undefined);
  assert.equal(normalizeAgentLocale(undefined), undefined);

  assert.equal(detectSystemLocale({ LC_ALL: 'zh_CN.UTF-8', LANG: 'en_US.UTF-8' }, 'en-US'), 'zh-CN');
  assert.equal(detectSystemLocale({ LC_ALL: 'C', LC_MESSAGES: 'zh_CN.UTF-8', LANG: 'en_US.UTF-8' }, 'en-US'), 'zh-CN');
  assert.equal(detectSystemLocale({ LC_ALL: 'C.UTF-8', LANG: 'POSIX' }, 'zh-CN'), 'zh-CN');
  assert.equal(detectSystemLocale({ LC_ALL: 'fr_FR.UTF-8' }, 'zh-CN'), 'en');
  assert.equal(detectSystemLocale({}, 'fr-FR'), 'en');
});

test('resolveAgentLocale enforces precedence --lang > RCM_LANG > config.language > OS locale > en (#41)', () => {
  const fullEnv = {
    RCM_LANG: 'en',
    LC_ALL: 'en_US.UTF-8',
    LC_MESSAGES: 'en_US.UTF-8',
    LANG: 'en_US.UTF-8'
  };

  assert.equal(resolveAgentLocale({ cliLang: 'zh-CN', env: fullEnv, configLang: 'en', systemLocale: 'en-US' }), 'zh-CN');
  assert.equal(resolveAgentLocale({ cliLang: 'fr', env: { RCM_LANG: 'zh-CN' }, configLang: 'zh-CN', systemLocale: 'zh-CN' }), 'en');
  assert.equal(resolveAgentLocale({ env: { RCM_LANG: 'zh-CN', LANG: 'en_US.UTF-8' }, configLang: 'en', systemLocale: 'en-US' }), 'zh-CN');
  assert.equal(resolveAgentLocale({ env: { LANG: 'en_US.UTF-8' }, configLang: 'zh-CN', systemLocale: 'en-US' }), 'zh-CN');
  assert.equal(resolveAgentLocale({ env: { LANG: 'zh_CN.UTF-8' }, systemLocale: 'en-US' }), 'zh-CN');
  assert.equal(resolveAgentLocale({ env: {}, systemLocale: 'zh-Hans' }), 'zh-CN');
  assert.equal(resolveAgentLocale({ env: {}, systemLocale: 'ja-JP' }), 'en');

  assert.deepEqual(extractCliLangFlag(['remote', '--lang', 'zh-CN', '--help']), { cliLang: 'zh-CN', rest: ['remote', '--help'] });
  assert.deepEqual(extractCliLangFlag(['status', '--lang=zh_CN.UTF-8', '--config', 'a.json']), { cliLang: 'zh_CN.UTF-8', rest: ['status', '--config', 'a.json'] });
  assert.deepEqual(extractCliLangFlag(['--version']), { rest: ['--version'] });
});

test('en and zh-CN catalogs maintain 100% key and placeholder parity (#41)', () => {
  const enKeys = Object.keys(agentCatalogs.en).sort();
  const zhKeys = Object.keys(agentCatalogs['zh-CN']).sort();
  assert.deepEqual(zhKeys, enKeys);

  for (const key of enKeys) {
    const enText = agentCatalogs.en[key];
    const zhText = agentCatalogs['zh-CN'][key];
    assert.ok(typeof enText === 'string' && enText.trim().length > 0, `empty en entry: ${key}`);
    assert.ok(typeof zhText === 'string' && zhText.trim().length > 0, `empty zh-CN entry: ${key}`);
    assert.deepEqual(placeholders(zhText), placeholders(enText), `placeholder mismatch on ${key}`);
  }

  const tZh = createAgentTranslator('zh-CN');
  assert.match(tZh('agent.promptApproveOperation'), /\[y\/N\]/);
});

test('Agent UI renders Simplified Chinese console output while preserving stable English log metadata (#41)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rcm-i18n-ui-'));
  try {
    const out = [];
    const err = [];
    const logDir = join(dir, 'logs');
    const fixedNow = new Date(2026, 11, 15, 1, 2, 3);
    const ui = createAgentUi({
      locale: 'zh-CN',
      color: false,
      logDir,
      writeOut: line => out.push(line),
      writeErr: line => err.push(line),
      now: () => fixedNow
    });

    ui.banner();
    ui.ready({
      userEmail: 'owner@example.com',
      deviceId: '11111111-1111-4111-8111-111111111111',
      deviceName: 'TestBox',
      gateway: 'https://mcp.example.com',
      workspace: '/tmp/ws',
      capabilities: ['read', 'write'],
      approvalMode: 'smart',
      version: '0.8.2',
      logDir
    });
    ui.toolReceived('job-1', 'read_file', { path: 'a.txt' });
    ui.toolFinished('job-1', 'read_file', 'succeeded', 120, 'ok');
    ui.approvalPromptHeader('write_file {"path":"b.txt"}', 'job-2', 'write_file');
    ui.approvalDecision(true);
    ui.gatewayUnreachable('timeout', 1500, 1);
    ui.gatewayReconnected(4200);
    ui.versionOutdated('0.8.1', '0.9.0', true);
    ui.pendingResultDiscarded('task-9', 'expired', 'retention_expired');

    const consoleText = out.map(stripAnsi).join('\n');
    assert.match(consoleText, /远程连接/);
    assert.match(consoleText, /设备已就绪/);
    assert.match(consoleText, /Remote\.Command Agent 已连接/);
    assert.match(consoleText, /收到工具调用 job-1: read_file/);
    assert.match(consoleText, /工具调用 read_file 已完成/);
    assert.match(consoleText, /\[本机审批\] 请求操作/);
    assert.match(consoleText, /\[本机审批\] 已同意/);
    assert.match(consoleText, /暂无法连接网关/);
    assert.match(consoleText, /已重新连接网关/);
    assert.match(consoleText, /网关当前版本为 v0\.9\.0/);
    assert.match(consoleText, /已丢弃任务 task-9 的缓存结果/);
    assert.equal(err.length, 0);

    const logFiles = readdirSync(logDir).filter(f => f.endsWith('.log'));
    assert.equal(logFiles.length, 1);
    const logContent = readFileSync(join(logDir, logFiles[0]), 'utf8');
    assert.match(logContent, /Tool call received taskId=job-1 tool=read_file/);
    assert.match(logContent, /Tool call finished taskId=job-1 tool=read_file status=succeeded/);
    assert.match(logContent, /Local approval prompt shown taskId=job-2 tool=write_file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config.language is accepted by resolveAgentConfig and localized across status, report, and CLI help (#41)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rcm-i18n-cli-'));
  try {
    const ws = join(dir, 'ws');
    const stateDir = join(dir, 'state');
    const cfgFile = join(dir, 'agent.json');
    mkdirSync(ws, { recursive: true });
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });

    const cfg = await resolveAgentConfig({
      gateway: 'https://mcp.example.com',
      workspace: ws,
      stateDir,
      language: 'zh-CN'
    }, cfgFile);
    assert.equal(cfg.language, 'zh-CN');

    writeFileSync(cfgFile, JSON.stringify({
      gateway: 'https://mcp.example.com',
      workspace: ws,
      stateDir,
      language: 'zh-CN'
    }), { mode: 0o600 });
    writeFileSync(join(stateDir, 'identity.json'), JSON.stringify({
      id: '11111111-1111-4111-8111-111111111111',
      origin: 'https://mcp.example.com',
      credential: secret()
    }), { mode: 0o600 });

    const statusLines = [];
    await runStatusCommand(['--config', cfgFile], {
      homeDir: dir,
      platform: 'linux',
      env: { LANG: 'en_US.UTF-8' },
      readServiceStatus: async () => ({ installed: false, backend: 'systemd --user', label: 'test', running: false }),
      log: line => statusLines.push(line)
    });
    const statusText = statusLines.join('\n');
    assert.match(statusText, /配置文件:/);
    assert.match(statusText, /网关地址:/);
    assert.match(statusText, /后台服务:/);
    assert.match(statusText, /未安装/);

    const reportLines = [];
    const prevRcmLang = process.env.RCM_LANG;
    delete process.env.RCM_LANG;
    let reportRes;
    try {
      reportRes = await deviceReport(cfg, {
        log: line => reportLines.push(line),
        dnsLookup: async () => ({ address: '203.0.113.10', family: 4 }),
        fetchFn: async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
      });
    } finally {
      if (prevRcmLang !== undefined) process.env.RCM_LANG = prevRcmLang;
    }
    const reportText = reportLines.join('\n');
    assert.match(reportText, /Remote\.Command 本机自检摘要/);
    assert.match(reportText, /\[PASS\] Node\.js 运行环境/);
    assert.match(reportText, /检查汇总：/);
    assert.match(reportText, /诊断包已保存：/);
    assert.equal(typeof reportRes.report.generatedAt, 'string');
    assert.equal(reportRes.report.deviceId, '11111111-1111-4111-8111-111111111111');
    assert.equal(reportRes.report.gatewayOrigin, 'https://mcp.example.com');
    assert.equal(typeof reportRes.report.checks, 'object');

    const cliHelpZh = execFileSync(process.execPath, [resolve('dist/remote-cli.js'), '--help', '--lang', 'zh-CN'], {
      env: { ...process.env, RCM_LANG: 'en' },
      encoding: 'utf8'
    });
    assert.match(cliHelpZh, /用法：remote-command remote/);
    assert.match(cliHelpZh, /--lang LOCALE/);
    assert.match(cliHelpZh, /RCM_LANG/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
