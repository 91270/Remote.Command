import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runUpgrade } from '../dist/agent-upgrade.js';

function resolveTarBin() {
  if (process.platform === 'win32') {
    const sysTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(sysTar)) return sysTar;
    return 'tar.exe';
  }
  return 'tar';
}

function buildFixtureTgz(dir, { name = 'remote-command', version = '0.7.0', includeCli = true, failStartup = false } = {}) {
  const pkgDir = join(dir, 'pkg');
  mkdirSync(join(pkgDir, 'dist'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version, type: 'module' }));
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
        if (file === 'npm' || file === 'npm.cmd') {
          npmCalls.push({ args, cwd: opts.cwd });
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
          if (file === 'npm') return { stdout: '', stderr: '' };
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
      if (file === 'npm' || file === 'npm.cmd') return { stdout: '', stderr: '' };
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

    // 2. Service health failure after activation rolls back service, launcher, and active version to 0.5.3
    serveBrokenCli = false;
    const serviceTransitions = [];
    const logs = [];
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
      verifyServiceHealth: async () => ({ healthy: false, detail: 'systemd exited immediately' })
    });

    assert.equal(rolledBack.status, 'rolled_back');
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
    assert.match(logs.join('\n'), /Rolled back background service to v0\.5\.3/);

    // Pairing, workspace config, and local security policy remain untouched
    assert.equal(readFileSync(configFile, 'utf8'), configPayload);
    assert.equal(readFileSync(identityFile, 'utf8'), identityPayload);
    assert.equal(readFileSync(coreConfigFile, 'utf8'), policyPayload);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(temp, { recursive: true, force: true });
  }
});
