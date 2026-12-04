import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { Installer } from '../dist/installer.js';
import { projectVersion, secret } from '../dist/protocol.js';
import { runStatusCommand } from '../dist/remote-cli.js';

const execFileAsync = promisify(execFile);

function resolveTarBin() {
  if (process.platform === 'win32') {
    const sysTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(sysTar)) return sysTar;
    return 'tar.exe';
  }
  return 'tar';
}

function createAgentFixtureTgz(dir) {
  const pkgDir = join(dir, 'package');
  mkdirSync(join(pkgDir, 'dist'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: 'remote-command',
    version: projectVersion,
    type: 'module'
  }));
  writeFileSync(join(pkgDir, 'dist', 'remote-cli.js'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('${projectVersion}');
  process.exit(0);
}
if (args[0] === 'status') {
  console.log('STATUS_OK v${projectVersion}');
  process.exit(0);
}
if (args[0] === 'remote') {
  console.log('REMOTE_LAUNCHED ' + args.slice(1).join(' '));
  process.exit(0);
}
`, { mode: 0o755 });
  const tgzName = `remote-command-${projectVersion}.tgz`;
  const tgzPath = join(dir, tgzName);
  execFileSync(resolveTarBin(), ['-czf', tgzName, 'package'], { cwd: dir });
  return tgzPath;
}

test('installer retries safely after interrupted dependency install, preserves pairing/policy, and installs fixed launcher across POSIX and Windows', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'rcm-install-retry-'));
  const home = join(temp, 'home');
  const rcDir = join(home, '.remote-command');
  const interruptedDir = join(rcDir, `client-${projectVersion}`);
  const stateDir = join(rcDir, 'device');
  const coreDir = join(stateDir, 'core');
  const wsDir = join(home, 'ws');
  const fakeBin = join(temp, 'fake-bin');

  mkdirSync(join(interruptedDir, 'dist'), { recursive: true });
  mkdirSync(coreDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });

  // Simulate an interrupted install: dist/remote-cli.js exists but node_modules & .install-complete are missing
  writeFileSync(join(interruptedDir, 'dist', 'remote-cli.js'), 'BROKEN_INCOMPLETE_INSTALL', 'utf8');
  const cfgContent = JSON.stringify({ gateway: 'http://127.0.0.1:1', workspace: wsDir, stateDir, allowInsecureLoopback: true });
  const idContent = JSON.stringify({ id: 'dev-retry-1', origin: 'http://127.0.0.1:1', credential: 'keep-me-secret' });
  const coreContent = JSON.stringify({ allowedDirectories: [wsDir], blockedCommands: ['rm -rf'] });
  const wsContent = 'user workspace artifact';
  writeFileSync(join(rcDir, 'agent.json'), cfgContent);
  writeFileSync(join(stateDir, 'identity.json'), idContent);
  writeFileSync(join(coreDir, 'config.json'), coreContent);
  writeFileSync(join(wsDir, 'note.txt'), wsContent);

  const isWin = process.platform === 'win32';
  let env;
  if (isWin) {
    writeFileSync(join(fakeBin, 'npm.cmd'), [
      '@echo off',
      'if not exist node_modules mkdir node_modules',
      'echo installed>node_modules\\.installed',
      'exit /b 0',
      ''
    ].join('\r\n'));
    // install.ps1 prepends the directory of the resolved `node` to PATH, so the stub npm.cmd
    // must live next to the node.exe it finds first; otherwise the real npm would run `npm ci`.
    copyFileSync(process.execPath, join(fakeBin, 'node.exe'));
    const nodeDir = dirname(process.execPath).toLowerCase();
    const restPath = (process.env.PATH ?? '').split(';').filter(p => p && p.toLowerCase() !== nodeDir).join(';');
    env = {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      PATH: `${fakeBin};${restPath}`
    };
  } else {
    // Put symlink to real node + offline stub npm in fakeBin so PATH stays offline & hermetic
    symlinkSync(process.execPath, join(fakeBin, 'node'));
    writeFileSync(join(fakeBin, 'npm'), `#!/usr/bin/env sh
mkdir -p node_modules
touch node_modules/.installed
exit 0
`, { mode: 0o755 });
    env = {
      ...process.env,
      HOME: home,
      PATH: `${fakeBin}:/usr/bin:/bin`
    };
  }

  const tgzPath = createAgentFixtureTgz(temp);
  let origin = '';
  let installer;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    if (await installer.route(req, res, url)) return;
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  installer = new Installer(origin, { bundledPath: tgzPath });

  try {
    const psText = await (await fetch(`${origin}/install.ps1`)).text();
    assert.match(psText, /function Test-ClientReady/);
    assert.match(psText, /\.install-complete/);
    assert.match(psText, /Ensure-FixedLauncher/);
    assert.match(psText, /remote-command\.cmd/);

    if (isWin) {
      const psFile = join(temp, 'install.ps1');
      writeFileSync(psFile, psText, 'utf8');
      await execFileAsync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `$err = $null; [System.Management.Automation.Language.Parser]::ParseFile('${psFile.replace(/'/g, "''")}', [ref]$null, [ref]$err) | Out-Null; if ($err.Count -gt 0) { throw ($err | Out-String) }`
      ], { env, encoding: 'utf8', timeout: 15_000 });
      const { stdout: psOut } = await execFileAsync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile, '--help'
      ], { env, encoding: 'utf8', timeout: 30_000 });
      assert.match(psOut, /Fixed launcher ready:/);
      assert.match(psOut, /REMOTE_LAUNCHED --gateway http:\/\/127\.0\.0\.1:\d+ --yes --help/);

      assert.equal(existsSync(join(interruptedDir, '.install-complete')), true);
      assert.equal(existsSync(join(interruptedDir, 'node_modules', '.installed')), true);
      const fixedLauncherWin = join(rcDir, 'bin', 'remote-command.cmd');
      assert.equal(existsSync(fixedLauncherWin), true);
      assert.equal((await execFileAsync('cmd.exe', ['/c', fixedLauncherWin, '--version'], { env, encoding: 'utf8' })).stdout.trim(), projectVersion);
      assert.match((await execFileAsync('cmd.exe', ['/c', fixedLauncherWin, 'status'], { env, encoding: 'utf8' })).stdout, /STATUS_OK/);
    } else {
      const shText = await (await fetch(`${origin}/install.sh`)).text();
      const shFile = join(temp, 'install.sh');
      writeFileSync(shFile, shText, { mode: 0o755 });

      const { stdout: out } = await execFileAsync('bash', [shFile, '--help'], { env, encoding: 'utf8', timeout: 15_000 });
      assert.match(out, /Fixed launcher ready:/);
      assert.match(out, /REMOTE_LAUNCHED --gateway http:\/\/127\.0\.0\.1:\d+ --yes --help/);

      // Recovered install has marker, node_modules, current symlink, and functional fixed launcher
      assert.equal(existsSync(join(interruptedDir, '.install-complete')), true);
      assert.equal(existsSync(join(interruptedDir, 'node_modules', '.installed')), true);
      assert.equal(readlinkSync(join(rcDir, 'current')), interruptedDir);

      const fixedLauncher = join(rcDir, 'bin', 'remote-command');
      assert.equal(existsSync(fixedLauncher), true);
      assert.equal((await execFileAsync(fixedLauncher, ['--version'], { env, encoding: 'utf8' })).stdout.trim(), projectVersion);
      assert.match((await execFileAsync(fixedLauncher, ['status'], { env, encoding: 'utf8' })).stdout, /STATUS_OK/);
    }

    // Existing pairing, config, local security policy, and workspace files are preserved
    assert.equal(readFileSync(join(rcDir, 'agent.json'), 'utf8'), cfgContent);
    assert.equal(readFileSync(join(stateDir, 'identity.json'), 'utf8'), idContent);
    assert.equal(readFileSync(join(coreDir, 'config.json'), 'utf8'), coreContent);
    assert.equal(readFileSync(join(wsDir, 'note.txt'), 'utf8'), wsContent);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(temp, { recursive: true, force: true });
  }
});

test('remote-command status reports version, fixed launcher, paired device, workspace, and service state without exposing secrets', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'rcm-status-cmd-'));
  const home = join(temp, 'home');
  const rcDir = join(home, '.remote-command');
  const binDir = join(rcDir, 'bin');
  const stateDir = join(rcDir, 'device');
  const wsDir = join(home, 'ws');
  mkdirSync(rcDir, { recursive: true, mode: 0o700 });
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(binDir, 'remote-command'), '#!/usr/bin/env sh\n', { mode: 0o755 });
  const cfgPath = join(rcDir, 'agent.json');
  writeFileSync(cfgPath, JSON.stringify({ gateway: 'https://mcp.example.com', workspace: wsDir, stateDir }), { mode: 0o600 });
  const topSecret = secret();
  writeFileSync(join(stateDir, 'identity.json'), JSON.stringify({ id: '11111111-1111-4111-8111-111111111111', origin: 'https://mcp.example.com', credential: topSecret }), { mode: 0o600 });

  const lines = [];
  try {
    await runStatusCommand(['--config', cfgPath], {
      homeDir: home,
      platform: 'linux',
      cliPath: join(rcDir, `client-${projectVersion}`, 'dist', 'remote-cli.js'),
      readServiceStatus: async () => ({
        installed: true,
        running: true,
        backend: 'systemd --user',
        label: 'remote-command-agent-test',
        cliPath: join(rcDir, `client-${projectVersion}`, 'dist', 'remote-cli.js'),
        detail: 'active'
      }),
      log: line => lines.push(line)
    });
    const output = lines.join('\n');
    assert.match(output, new RegExp(`v${projectVersion.replaceAll('.', '\\.')}`));
    assert.match(output, /Launcher: .*bin[\\/]remote-command \(ready\)/);
    assert.match(output, /11111111-1111-4111-8111-111111111111/);
    assert.match(output, /running \(active\)/);
    assert.equal(output.includes(topSecret), false);

    // Check docs accurately match implemented CLI entrypoints and commands
    for (const docPath of ['README.md', 'README.en.md', 'docs/production.md', 'docs/production.en.md']) {
      const content = readFileSync(docPath, 'utf8');
      assert.match(content, /remote-command status/, `${docPath} missing remote-command status`);
      assert.match(content, /remote-command(?:\s+upgrade|\/bin\/remote-command|.*upgrade)/, `${docPath} missing upgrade reference`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
