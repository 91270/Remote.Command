import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runUpgrade } from '../dist/agent-upgrade.js';

function buildFixtureTgz(dir, { name = 'remote-command', version = '0.7.0', includeCli = true } = {}) {
  const pkgDir = join(dir, 'pkg');
  mkdirSync(join(pkgDir, 'dist'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version, type: 'module' }));
  if (includeCli) {
    writeFileSync(join(pkgDir, 'dist', 'remote-cli.js'), `#!/usr/bin/env node\n// fixture ${version}\n`);
  }
  const tgzPath = join(dir, `remote-command-${version}.tgz`);
  execFileSync('tar', ['-czf', tgzPath, '-C', dir, 'pkg']);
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
      platform: 'linux',
      env,
      log: () => {},
      execFile: async (file, args, opts) => {
        if (file === 'npm') {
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
      updateInstalledService: async (cfgPath, newCli) => {
        migratedServices.push({ cfgPath, newCli });
      }
    });

    assert.equal(upgraded.status, 'upgraded');
    assert.equal(upgraded.serviceUpdated, true);
    assert.equal(upgraded.installDir, join(rcDir, 'client-0.7.0'));
    assert.equal(existsSync(join(rcDir, 'client-0.7.0', 'dist', 'remote-cli.js')), true);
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
