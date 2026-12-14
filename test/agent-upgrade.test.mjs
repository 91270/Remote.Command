import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveNpmInvocation,
  runUpgrade,
  syncFixedLaunchers,
  UPGRADE_EXIT_CODES,
  upgradeExitCode
} from '../dist/agent-upgrade.js';
import { runUpgradeCommand } from '../dist/remote-cli.js';

function isMockedNpmCall(file, args = []) {
  return file === 'npm' || file === 'npm.cmd' || (Array.isArray(args) && (String(args[0] ?? '').endsWith('npm-cli.js') || args.includes('npm.cmd')));
}

function resolveTarBin() {
  if (process.platform === 'win32') {
    const sysTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(sysTar)) return sysTar;
    return 'tar.exe';
  }
  return 'tar';
}

function buildFixtureTgz(dir, { name = 'remote-command', version = '0.7.0', includeCli = true, failStartup = false, includeLockfile = false } = {}) {
  const pkgDir = join(dir, 'pkg');
  mkdirSync(join(pkgDir, 'dist'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version, type: 'module' }));
  if (includeLockfile) {
    writeFileSync(join(pkgDir, 'package-lock.json'), JSON.stringify({
      name,
      version,
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name, version }
      }
    }));
  }
  if (includeCli) {
    const script = failStartup
      ? `#!/usr/bin/env node\nconsole.error('Simulated broken release'); process.exit(1);\n`
      : `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log('${version}'); process.exit(0); }\n`;
    writeFileSync(join(pkgDir, 'dist', 'remote-cli.js'), script, { mode: 0o755 });
  }
  const tgzName = `remote-command-${version}.tgz`;
  const tgzPath = join(dir, tgzName);
  execFileSync(resolveTarBin(), ['-czf', tgzName, 'pkg'], { cwd: dir });
  return readFileSync(tgzPath);
}

test('runUpgrade checks versions, performs atomic install preserving credentials/config, and migrates service', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'rcm-upgrade-'));
  const home = join(temp, 'home');
  const rcDir = join(home, '.remote-command');
  const stateDir = join(rcDir, 'device');
  const wsDir = join(home, 'RemoteCommand-Workspace');
  const cliBase = join(rcDir, 'client-0.5.3', 'dist');
  mkdirSync(rcDir, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(cliBase, { recursive: true });

  const tgzBytes = buildFixtureTgz(temp, { version: '0.7.0' });
  let origin = '';
  const server = createServer((req, res) => {
    if (req.url === '/install/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        version: '0.7.0',
        tgzUrl: `${origin}/install/agent.tgz`
      }));
      return;
    }
    if (req.url === '/install/agent.tgz') {
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Length': String(tgzBytes.length),
        'X-Remote-Command-Version': '0.7.0'
      }).end(tgzBytes);
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;

  const configFile = join(rcDir, 'agent.json');
  const identityFile = join(stateDir, 'identity.json');
  const configPayload = JSON.stringify({ gateway: origin, workspace: wsDir, stateDir, allowInsecureLoopback: true }, null, 2);
  const identityPayload = JSON.stringify({ id: 'dev-1', origin, credential: 'secret-token' });
  writeFileSync(configFile, configPayload, { mode: 0o600 });
  writeFileSync(identityFile, identityPayload, { mode: 0o600 });

  try {
    const env = { ...process.env, HOME: home, RCM_ALLOW_INSECURE_LOOPBACK: '1' };
    const logs = [];

    // 1. --check mode reports update without writing client-0.7.0
    const checked = await runUpgrade(['--check', '--config', configFile], {
      homeDir: home,
      cliPath: join(cliBase, 'remote-cli.js'),
      currentVersion: '0.5.3',
      env,
      log: msg => logs.push(msg)
    });
    assert.equal(checked.status, 'checked');
    assert.equal(checked.gatewayVersion, '0.7.0');
    assert.equal(existsSync(join(rcDir, 'client-0.7.0')), false);
    assert.match(logs.join('\n'), /Update available: Agent v0\.5\.3 -> Gateway v0\.7\.0/);

    // 2. Already up-to-date skips download unless --force
    const upToDate = await runUpgrade(['--config', configFile], {
      homeDir: home,
      cliPath: join(cliBase, 'remote-cli.js'),
      currentVersion: '0.7.0',
      env,
      log: () => {}
    });
    assert.equal(upToDate.status, 'up_to_date');

    // 3. Full upgrade extracts package, runs npm ci --ignore-scripts, preserves config/identity, and migrates service
    const npmCalls = [];
    const migratedServices = [];
    const upgraded = await runUpgrade(['--config', configFile], {
      homeDir: home,
      cliPath: join(cliBase, 'remote-cli.js'),
      currentVersion: '0.5.3',
      platform: process.platform,
      env,
      log: () => {},
      execFile: async (file, args, opts) => {
        if (isMockedNpmCall(file, args)) {
          npmCalls.push({ args: file === 'npm' || file === 'npm.cmd' ? args : args.slice(args.indexOf('ci')), cwd: opts.cwd });
          return { stdout: '', stderr: '' };
        }
        return await new Promise((resolve, reject) => {
          try {
            const out = execFileSync(file, args, { cwd: opts.cwd, encoding: 'utf8' });
            resolve({ stdout: out, stderr: '' });
          } catch (err) {
            reject(err);
          }
        });
      },
      isServiceInstalled: async () => true,
      readInstalledServiceCliPath: async () => join(cliBase, 'remote-cli.js'),
      verifyServiceHealth: async () => ({ healthy: true, detail: 'running' }),
      updateInstalledService: async (cfgPath, newCli) => {
        migratedServices.push({ cfgPath, newCli });
      }
    });

    assert.equal(upgraded.status, 'upgraded');
    assert.equal(upgraded.activeVersion, '0.7.0');
    assert.equal(upgraded.serviceUpdated, true);
    assert.equal(upgraded.installDir, join(rcDir, 'client-0.7.0'));
    assert.equal(existsSync(join(rcDir, 'client-0.7.0', 'dist', 'remote-cli.js')), true);
    assert.equal(existsSync(join(rcDir, 'client-0.7.0', '.install-complete')), true);
    if (process.platform === 'win32') {
      assert.equal(existsSync(join(rcDir, 'bin', 'remote-command.cmd')), true);
    } else {
      assert.equal(existsSync(join(rcDir, 'bin', 'remote-command')), true);
      assert.equal(lstatSync(join(rcDir, 'current')).isSymbolicLink(), true);
      assert.equal(readlinkSync(join(rcDir, 'current')), join(rcDir, 'client-0.7.0'));
    }
    assert.deepEqual(npmCalls.length, 1);
    assert.deepEqual(npmCalls[0].args, ['ci', '--omit=dev', '--ignore-scripts']);
    assert.equal(migratedServices.length, 1);
    assert.equal(migratedServices[0].cfgPath, configFile);
    assert.equal(migratedServices[0].newCli, join(rcDir, 'client-0.7.0', 'dist', 'remote-cli.js'));

    // User config and identity remain intact
    assert.equal(readFileSync(configFile, 'utf8'), configPayload);
    assert.equal(readFileSync(identityFile, 'utf8'), identityPayload);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(temp, { recursive: true, force: true });
  }
});

test('runUpgrade guards source git checkouts and cleans up staging on corrupt packages', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'rcm-upgrade-guard-'));
  const home = join(temp, 'home');
  const rcDir = join(home, '.remote-command');
  const repoDir = join(temp, 'repo');
  mkdirSync(join(repoDir, '.git'), { recursive: true });
  mkdirSync(join(repoDir, 'dist'), { recursive: true });
  mkdirSync(rcDir, { recursive: true });

  const badTgz = buildFixtureTgz(temp, { name: 'wrong-package', version: '0.7.0' });
  let origin = '';
  const server = createServer((req, res) => {
    if (req.url === '/install/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        version: '0.7.0',
        tgzUrl: `${origin}/install/agent.tgz`
      }));
      return;
    }
    if (req.url === '/install/agent.tgz') {
      res.writeHead(200, { 'Content-Type': 'application/gzip' }).end(badTgz);
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;

  try {
    const env = { ...process.env, HOME: home, RCM_ALLOW_INSECURE_LOOPBACK: '1' };
    const srcResult = await runUpgrade(['--gateway', origin], {
      homeDir: home,
      cliPath: join(repoDir, 'dist', 'remote-cli.js'),
      currentVersion: '0.5.3',
      env,
      log: () => {}
    });
    assert.equal(srcResult.status, 'source_checkout');

    await assert.rejects(
      () => runUpgrade(['--gateway', origin, '--force'], {
        homeDir: home,
        cliPath: join(repoDir, 'dist', 'remote-cli.js'),
        currentVersion: '0.5.3',
        platform: 'linux',
        env,
        log: () => {},
        execFile: async (file, args, opts) => {
          if (isMockedNpmCall(file, args)) return { stdout: '', stderr: '' };
          return { stdout: execFileSync(file, args, { cwd: opts.cwd, encoding: 'utf8' }), stderr: '' };
        }
      }),
      /verification failed/
    );
    assert.equal(existsSync(join(rcDir, 'client-0.7.0')), false);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(temp, { recursive: true, force: true });
  }
});

test('runUpgrade rejects pre-activation startup failures and automatically rolls back service health failures', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'rcm-upgrade-rollback-'));
  const home = join(temp, 'home');
  const rcDir = join(home, '.remote-command');
  const stateDir = join(rcDir, 'device');
  const coreCfgDir = join(stateDir, 'core');
  const wsDir = join(home, 'RemoteCommand-Workspace');
  const oldClientDir = join(rcDir, 'client-0.5.3');
  const oldCliPath = join(oldClientDir, 'dist', 'remote-cli.js');
  mkdirSync(join(oldClientDir, 'dist'), { recursive: true, mode: 0o755 });
  mkdirSync(coreCfgDir, { recursive: true, mode: 0o700 });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(oldCliPath, `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log('0.5.3'); process.exit(0); }\n`, { mode: 0o755 });

  let serveBrokenCli = true;
  const tgzBrokenStart = buildFixtureTgz(join(temp, 'broken'), { version: '0.7.0', failStartup: true });
  const tgzUnhealthyService = buildFixtureTgz(join(temp, 'unhealthy'), { version: '0.7.0', failStartup: false });
  let origin = '';
  const server = createServer((req, res) => {
    if (req.url === '/install/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        version: '0.7.0',
        tgzUrl: `${origin}/install/agent.tgz`
      }));
      return;
    }
    if (req.url === '/install/agent.tgz') {
      res.writeHead(200, { 'Content-Type': 'application/gzip' }).end(serveBrokenCli ? tgzBrokenStart : tgzUnhealthyService);
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;

  const configFile = join(rcDir, 'agent.json');
  const identityFile = join(stateDir, 'identity.json');
  const coreConfigFile = join(coreCfgDir, 'config.json');
  const configPayload = JSON.stringify({ gateway: origin, workspace: wsDir, stateDir, allowInsecureLoopback: true });
  const identityPayload = JSON.stringify({ id: 'dev-rb', origin, credential: 'secret-rb' });
  const policyPayload = JSON.stringify({ allowedDirectories: [wsDir], blockedCommands: ['sudo'] });
  writeFileSync(configFile, configPayload, { mode: 0o600 });
  writeFileSync(identityFile, identityPayload, { mode: 0o600 });
  writeFileSync(coreConfigFile, policyPayload, { mode: 0o600 });

  try {
    const env = { ...process.env, HOME: home, RCM_ALLOW_INSECURE_LOOPBACK: '1' };
    const runExec = async (file, args, opts) => {
      if (isMockedNpmCall(file, args)) return { stdout: '', stderr: '' };
      return await new Promise((resolve, reject) => {
        try {
          const out = execFileSync(file, args, { cwd: opts?.cwd, encoding: 'utf8' });
          resolve({ stdout: out, stderr: '' });
        } catch (err) {
          reject(err);
        }
      });
    };

    // 1. Pre-activation failure aborts before replacing client-0.7.0 or touching service
    await assert.rejects(
      () => runUpgrade(['--config', configFile], {
        homeDir: home,
        cliPath: oldCliPath,
        currentVersion: '0.5.3',
        platform: process.platform,
        env,
        log: () => {},
        execFile: runExec,
        isServiceInstalled: async () => true,
        readInstalledServiceCliPath: async () => oldCliPath
      }),
      /Command failed|startup|version/i
    );
    assert.equal(existsSync(join(rcDir, 'client-0.7.0')), false);

    // 2. Service health failure after activation rolls back service, launcher, and active version to 0.5.3 and verifies health
    serveBrokenCli = false;
    const serviceTransitions = [];
    const logs = [];
    let healthChecks = 0;
    const rolledBack = await runUpgrade(['--config', configFile], {
      homeDir: home,
      cliPath: oldCliPath,
      currentVersion: '0.5.3',
      platform: process.platform,
      env,
      log: msg => logs.push(msg),
      execFile: runExec,
      isServiceInstalled: async () => true,
      readInstalledServiceCliPath: async () => oldCliPath,
      updateInstalledService: async (_cfg, newCli) => {
        serviceTransitions.push(newCli);
      },
      verifyServiceHealth: async () => {
        healthChecks++;
        return healthChecks === 1
          ? { healthy: false, detail: 'systemd exited immediately' }
          : { healthy: true, detail: 'running' };
      }
    });

    assert.equal(rolledBack.status, 'rolled_back');
    assert.equal(rolledBack.rollbackVerified, true);
    assert.deepEqual(rolledBack.rollbackChecks, { directory: 'ok', launcher: 'ok', version: 'ok', service: 'ok' });
    assert.equal(upgradeExitCode(rolledBack), UPGRADE_EXIT_CODES.ROLLED_BACK);
    assert.equal(healthChecks, 2);
    assert.equal(rolledBack.activeVersion, '0.5.3');
    assert.equal(rolledBack.rolledBackFrom, '0.7.0');
    assert.equal(rolledBack.serviceUpdated, false);
    assert.equal(rolledBack.cliPath, oldCliPath);
    assert.equal(existsSync(join(rcDir, 'client-0.7.0')), false);
    assert.deepEqual(serviceTransitions, [join(rcDir, 'client-0.7.0', 'dist', 'remote-cli.js'), oldCliPath]);
    if (process.platform === 'win32') {
      assert.equal(
        execFileSync('cmd.exe', ['/c', join(rcDir, 'bin', 'remote-command.cmd'), '--version'], { env, encoding: 'utf8' }).trim(),
        '0.5.3'
      );
    } else {
      assert.equal(readlinkSync(join(rcDir, 'current')), oldClientDir);
      assert.equal(execFileSync(join(rcDir, 'bin', 'remote-command'), ['--version'], { env, encoding: 'utf8' }).trim(), '0.5.3');
    }
    assert.match(logs.join('\n'), /Rolled back background service to v0\.5\.3 and verified health/);

    // Pairing, workspace config, and local security policy remain untouched
    assert.equal(readFileSync(configFile, 'utf8'), configPayload);
    assert.equal(readFileSync(identityFile, 'utf8'), identityPayload);
    assert.equal(readFileSync(coreConfigFile, 'utf8'), policyPayload);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(temp, { recursive: true, force: true });
  }
});

test('resolveNpmInvocation safely launches npm across Unix and Windows layouts', () => {
  assert.deepEqual(resolveNpmInvocation(['ci', '--omit=dev'], { platform: 'linux' }), {
    file: 'npm',
    args: ['ci', '--omit=dev']
  });

  const winNode = 'C:\\Program Files\\nodejs\\node.exe';
  const expectedColocatedNpm = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
  assert.deepEqual(
    resolveNpmInvocation(['ci', '--omit=dev'], {
      platform: 'win32',
      nodePath: winNode,
      env: {},
      fileExistsSync: p => p === expectedColocatedNpm
    }),
    {
      file: winNode,
      args: [expectedColocatedNpm, 'ci', '--omit=dev'],
      windowsHide: true
    }
  );

  const customExecPath = 'D:\\自定义 工具\\npm-cli.js';
  assert.deepEqual(
    resolveNpmInvocation(['ci'], {
      platform: 'win32',
      nodePath: winNode,
      env: { npm_execpath: customExecPath },
      fileExistsSync: p => p === customExecPath
    }),
    {
      file: winNode,
      args: [customExecPath, 'ci'],
      windowsHide: true
    }
  );

  assert.deepEqual(
    resolveNpmInvocation(['ci', '--omit=dev'], {
      platform: 'win32',
      nodePath: winNode,
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      fileExistsSync: () => false
    }),
    {
      file: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', 'npm.cmd', 'ci', '--omit=dev'],
      windowsHide: true
    }
  );
});

test('runUpgrade runs real npm ci in paths with spaces and Chinese characters and aborts cleanly on dependency failure (#66)', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'rcm-real-npm-'));
  const home = join(temp, '测试 用户 路径');
  const rcDir = join(home, '.remote-command');
  const oldClientDir = join(rcDir, 'client-0.5.3');
  const oldCliPath = join(oldClientDir, 'dist', 'remote-cli.js');
  const wsDir = join(home, 'ws');
  mkdirSync(join(oldClientDir, 'dist'), { recursive: true, mode: 0o755 });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(oldCliPath, `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log('0.5.3'); process.exit(0); }\n`, { mode: 0o755 });

  let serveVersion = '0.7.0';
  const tgzGood = buildFixtureTgz(join(temp, 'good'), { version: '0.7.0', includeLockfile: true });
  const tgzMissingLock = buildFixtureTgz(join(temp, 'bad-deps'), { version: '0.8.0', includeLockfile: false });
  let origin = '';
  const server = createServer((req, res) => {
    if (req.url === '/install/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        version: serveVersion,
        tgzUrl: `${origin}/install/agent.tgz`
      }));
      return;
    }
    if (req.url === '/install/agent.tgz') {
      const payload = serveVersion === '0.7.0' ? tgzGood : tgzMissingLock;
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': String(payload.length) }).end(payload);
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;

  const configFile = join(rcDir, 'agent.json');
  writeFileSync(configFile, JSON.stringify({ gateway: origin, workspace: join(home, 'ws'), stateDir: join(rcDir, 'state'), allowInsecureLoopback: true }));

  try {
    const env = { ...process.env, HOME: home, USERPROFILE: home, RCM_ALLOW_INSECURE_LOOPBACK: '1' };
    const upgraded = await runUpgrade(['--config', configFile], {
      homeDir: home,
      cliPath: oldCliPath,
      currentVersion: '0.5.3',
      env,
      log: () => {}
    });

    assert.equal(upgraded.status, 'upgraded');
    assert.equal(upgraded.activeVersion, '0.7.0');
    assert.equal(upgradeExitCode(upgraded), UPGRADE_EXIT_CODES.OK);
    assert.equal(execFileSync(process.execPath, [upgraded.cliPath, '--version'], { encoding: 'utf8' }).trim(), '0.7.0');

    // Dependency installation failure stops before activation, leaves old version usable, and identifies failed step
    serveVersion = '0.8.0';
    await assert.rejects(
      () => runUpgrade(['--config', configFile], {
        homeDir: home,
        cliPath: upgraded.cliPath,
        currentVersion: '0.7.0',
        env,
        log: () => {}
      }),
      /Dependency installation failed.*npm ci/i
    );
    assert.equal(existsSync(join(rcDir, 'client-0.8.0')), false);
    assert.equal(execFileSync(process.execPath, [upgraded.cliPath, '--version'], { encoding: 'utf8' }).trim(), '0.7.0');
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(temp, { recursive: true, force: true });
  }
});

test('runUpgradeCommand verifies standalone client rollback without service checks and reports exit codes 0, 1, 2, 3 (#67)', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'rcm-upgrade-standalone-'));
  const home = join(temp, 'home');
  const rcDir = join(home, '.remote-command');
  const oldClientDir = join(rcDir, 'client-0.5.3');
  const oldCliPath = join(oldClientDir, 'dist', 'remote-cli.js');
  const wsDir = join(home, 'ws');
  mkdirSync(join(oldClientDir, 'dist'), { recursive: true, mode: 0o755 });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(oldCliPath, `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log('0.5.3'); process.exit(0); }\n`, { mode: 0o755 });

  let serveMissingLock = false;
  const tgzGood = buildFixtureTgz(join(temp, 'good'), { version: '0.7.0' });
  const tgzNoLock = buildFixtureTgz(join(temp, 'nolock'), { version: '0.8.0', includeLockfile: false });
  let origin = '';
  const server = createServer((req, res) => {
    if (req.url === '/install/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        version: serveMissingLock ? '0.8.0' : '0.7.0',
        tgzUrl: `${origin}/install/agent.tgz`
      }));
      return;
    }
    if (req.url === '/install/agent.tgz') {
      res.writeHead(200, { 'Content-Type': 'application/gzip' }).end(serveMissingLock ? tgzNoLock : tgzGood);
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;

  const configFile = join(rcDir, 'agent.json');
  writeFileSync(configFile, JSON.stringify({ gateway: origin, workspace: join(home, 'ws'), stateDir: join(rcDir, 'state'), allowInsecureLoopback: true }));

  const env = { ...process.env, HOME: home, RCM_ALLOW_INSECURE_LOOPBACK: '1' };
  const runExec = async (file, args, opts) => {
    if (isMockedNpmCall(file, args)) return { stdout: '', stderr: '' };
    return { stdout: execFileSync(file, args, { cwd: opts?.cwd, encoding: 'utf8' }), stderr: '' };
  };

  const prevExitCode = process.exitCode;
  try {
    let launcherCalls = 0;
    const cmdRes = await runUpgradeCommand(['--config', configFile], {
      homeDir: home,
      cliPath: oldCliPath,
      currentVersion: '0.5.3',
      platform: process.platform,
      env,
      log: () => {},
      execFile: runExec,
      isServiceInstalled: async () => false,
      updateInstalledService: async () => { throw new Error('Should not migrate service when not installed'); },
      verifyServiceHealth: async () => { throw new Error('Should not check service health when not installed'); },
      syncLaunchers: async (baseDir, cli, plat, node) => {
        launcherCalls++;
        if (launcherCalls === 1) throw new Error('Simulated activation launcher error');
        return syncFixedLaunchers(baseDir, cli, plat, node);
      }
    });

    assert.equal(cmdRes.result.status, 'rolled_back');
    assert.equal(cmdRes.result.rollbackVerified, true);
    assert.deepEqual(cmdRes.result.rollbackChecks, { directory: 'ok', launcher: 'ok', version: 'ok', service: 'skipped' });
    assert.equal(cmdRes.exitCode, UPGRADE_EXIT_CODES.ROLLED_BACK);
    assert.equal(process.exitCode, UPGRADE_EXIT_CODES.ROLLED_BACK);
    assert.equal(existsSync(join(rcDir, 'client-0.7.0')), false);

    // Real CLI invocation returns exit code 0 on --check and 1 on pre-activation dependency failure
    const execFileAsync = promisify(execFile);
    const builtCli = join(process.cwd(), 'dist', 'remote-cli.js');
    const { stdout: checkOut } = await execFileAsync(process.execPath, [builtCli, 'upgrade', '--check', '--config', configFile], { env, encoding: 'utf8' });
    assert.match(checkOut, /up to date|Update available/);

    serveMissingLock = true;
    let failedExit = 0;
    try {
      await execFileAsync(process.execPath, [builtCli, 'upgrade', '--config', configFile, '--force'], { env, encoding: 'utf8' });
    } catch (err) {
      failedExit = err.code;
    }
    assert.equal(failedExit, UPGRADE_EXIT_CODES.FAILED);
  } finally {
    process.exitCode = prevExitCode;
    await new Promise(resolve => server.close(resolve));
    rmSync(temp, { recursive: true, force: true });
  }
});

test('runUpgrade reports rollback_failed with exit code 3 and preserves recovery files across all 4 rollback failure modes (#67)', async () => {
  const scenarios = [
    {
      name: 'directory_restore_failure',
      forceSameVersion: true,
      expectedCheck: 'directory',
      expectedErrorPattern: /directory:/,
      buildHooks: ({ baseDir }) => ({
        fsOps: {
          rename: async (from, to) => {
            const { rename } = await import('node:fs/promises');
            if (String(from).includes('.backup-0.7.0-') && String(to) === join(baseDir, 'client-0.7.0')) {
              throw new Error('Simulated directory restore EPERM');
            }
            return rename(from, to);
          }
        }
      })
    },
    {
      name: 'launcher_restore_failure',
      forceSameVersion: false,
      expectedCheck: 'launcher',
      expectedErrorPattern: /launcher:/,
      buildHooks: () => {
        let calls = 0;
        return {
          syncLaunchers: async (baseDir, cli, plat, node) => {
            calls++;
            if (calls === 2) throw new Error('Simulated launcher restore EACCES');
            return syncFixedLaunchers(baseDir, cli, plat, node);
          }
        };
      }
    },
    {
      name: 'version_probe_failure',
      forceSameVersion: false,
      expectedCheck: 'version',
      expectedErrorPattern: /version:/,
      buildHooks: ({ oldCliPath }) => ({
        verifyCli: async (cliPath, expectedVersion) => {
          if (cliPath === oldCliPath) throw new Error('Simulated old CLI binary corrupted');
          return expectedVersion;
        }
      })
    },
    {
      name: 'service_health_recheck_failure',
      forceSameVersion: false,
      expectedCheck: 'service',
      expectedErrorPattern: /service:.*failed health check/i,
      buildHooks: () => ({
        verifyServiceHealth: async () => ({ healthy: false, detail: 'service remained stopped after rollback' })
      })
    }
  ];

  for (const sc of scenarios) {
    const temp = mkdtempSync(join(tmpdir(), `rcm-rb-fail-${sc.name}-`));
    const home = join(temp, 'home');
    const rcDir = join(home, '.remote-command');
    const initialVersion = sc.forceSameVersion ? '0.7.0' : '0.5.3';
    const oldClientDir = join(rcDir, `client-${initialVersion}`);
    const oldCliPath = join(oldClientDir, 'dist', 'remote-cli.js');
    mkdirSync(join(oldClientDir, 'dist'), { recursive: true, mode: 0o755 });
    mkdirSync(join(home, 'ws'), { recursive: true });
    writeFileSync(oldCliPath, `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log('${initialVersion}'); process.exit(0); }\n`, { mode: 0o755 });

    const tgz = buildFixtureTgz(join(temp, 'pkg'), { version: '0.7.0' });
    let origin = '';
    const server = createServer((req, res) => {
      if (req.url === '/install/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          version: '0.7.0',
          tgzUrl: `${origin}/install/agent.tgz`
        }));
        return;
      }
      if (req.url === '/install/agent.tgz') {
        res.writeHead(200, { 'Content-Type': 'application/gzip' }).end(tgz);
        return;
      }
      res.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${server.address().port}`;

    const configFile = join(rcDir, 'agent.json');
    writeFileSync(configFile, JSON.stringify({ gateway: origin, workspace: join(home, 'ws'), stateDir: join(rcDir, 'state'), allowInsecureLoopback: true }));

    const prevExit = process.exitCode;
    try {
      const env = { ...process.env, HOME: home, RCM_ALLOW_INSECURE_LOOPBACK: '1' };
      const logs = [];
      let firstHealthCheck = true;
      const customHooks = sc.buildHooks({ baseDir: rcDir, oldCliPath });
      const args = sc.forceSameVersion ? ['--force', '--config', configFile] : ['--config', configFile];

      const { result, exitCode } = await runUpgradeCommand(args, {
        homeDir: home,
        cliPath: oldCliPath,
        currentVersion: initialVersion,
        platform: process.platform,
        env,
        log: msg => logs.push(msg),
        execFile: async (file, cmdArgs, opts) => {
          if (isMockedNpmCall(file, cmdArgs)) return { stdout: '', stderr: '' };
          return { stdout: execFileSync(file, cmdArgs, { cwd: opts?.cwd, encoding: 'utf8' }), stderr: '' };
        },
        isServiceInstalled: async () => true,
        readInstalledServiceCliPath: async () => oldCliPath,
        updateInstalledService: async () => {},
        verifyServiceHealth: async () => {
          if (firstHealthCheck) {
            firstHealthCheck = false;
            return { healthy: false, detail: 'new release failed health check' };
          }
          return { healthy: true, detail: 'running' };
        },
        ...customHooks
      });

      assert.equal(result.status, 'rollback_failed', sc.name);
      assert.equal(result.rollbackVerified, false, sc.name);
      assert.equal(result.rollbackChecks?.[sc.expectedCheck], 'failed', sc.name);
      assert.equal(exitCode, UPGRADE_EXIT_CODES.ROLLBACK_FAILED, sc.name);
      assert.equal(process.exitCode, UPGRADE_EXIT_CODES.ROLLBACK_FAILED, sc.name);
      assert.ok(result.rollbackErrors?.some(msg => sc.expectedErrorPattern.test(msg)), `${sc.name}: ${JSON.stringify(result.rollbackErrors)}`);
      assert.match(logs.join('\n'), /Rollback to v.*failed verification/);

      // Recovery artifacts are preserved on disk for manual recovery
      assert.ok(result.recoveryPaths?.failedTargetDir && existsSync(result.recoveryPaths.failedTargetDir), sc.name);
      if (sc.forceSameVersion) {
        assert.ok(result.recoveryPaths?.backupDir && existsSync(result.recoveryPaths.backupDir), sc.name);
      }
    } finally {
      process.exitCode = prevExit;
      await new Promise(resolve => server.close(resolve));
      rmSync(temp, { recursive: true, force: true });
    }
  }
});
