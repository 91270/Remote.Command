import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve('.');

test('agent-docker: Dockerfile, entrypoint, compose template, env example, and .dockerignore enforce non-root isolation', async () => {
  const [dockerfile, entrypoint, compose, envExample, dockerignore] = await Promise.all([
    readFile(join(root, 'deploy/agent/Dockerfile'), 'utf8'),
    readFile(join(root, 'deploy/agent/entrypoint.sh'), 'utf8'),
    readFile(join(root, 'deploy/agent/compose.yaml'), 'utf8'),
    readFile(join(root, 'deploy/agent/agent.env.example'), 'utf8'),
    readFile(join(root, '.dockerignore'), 'utf8')
  ]);

  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /npm ci --include=dev --ignore-scripts/);
  assert.match(dockerfile, /procps/);
  assert.match(dockerfile, /ca-certificates/);
  assert.match(dockerfile, /0700 -o node -g node \/state/);
  assert.match(dockerfile, /ENTRYPOINT \["\/app\/entrypoint\.sh"\]/);

  assert.match(entrypoint, /umask 077/);
  assert.match(entrypoint, /--no-browser/);
  assert.match(entrypoint, /--disable-no-sleep/);
  assert.match(entrypoint, /--config "\$CONFIG_FILE"/);
  assert.match(entrypoint, /--workspace "\$WORKSPACE_DIR"/);

  assert.match(compose, /read_only:\s*true/);
  assert.match(compose, /init:\s*true/);
  assert.match(compose, /restart:\s*on-failure/);
  assert.doesNotMatch(compose, /restart:\s*unless-stopped/);
  assert.match(compose, /cap_drop:\s*\n\s*-\s*ALL/);
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /pids_limit:\s*256/);
  assert.match(compose, /:\s*\/workspace:/);
  assert.match(compose, /agent-state:\/state/);
  assert.doesNotMatch(compose, /privileged:\s*true/i);
  assert.doesNotMatch(compose, /docker\.sock/i);
  assert.doesNotMatch(compose, /network_mode:\s*host/i);

  assert.match(envExample, /RCM_GATEWAY=/);
  assert.match(envExample, /AGENT_WORKSPACE_DIR=/);
  assert.match(envExample, /AGENT_WORKSPACE_MODE=/);

  assert.equal(dockerignore.includes('!deploy/agent/'), true);
  assert.equal(dockerignore.includes('!deploy/agent/entrypoint.sh'), true);

  if (process.platform !== 'win32') {
    const mode = (await stat(join(root, 'deploy/agent/entrypoint.sh'))).mode & 0o777;
    assert.equal((mode & 0o111) !== 0, true, 'entrypoint.sh should be executable');
    execFileSync('sh', ['-n', join(root, 'deploy/agent/entrypoint.sh')]);

    const temp = await mkdtemp(join(tmpdir(), 'rcm-agent-entrypoint-'));
    try {
      const ws = join(temp, 'workspace');
      await mkdir(ws);
      const res = spawnSync('sh', [join(root, 'deploy/agent/entrypoint.sh')], {
        env: {
          PATH: process.env.PATH,
          RCM_AGENT_CONFIG: join(temp, 'agent.json'),
          RCM_WORKSPACE: ws
        },
        encoding: 'utf8'
      });
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /RCM_GATEWAY/);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  const hasDocker = spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' }).status === 0;
  if (hasDocker) {
    const rendered = execFileSync('docker', ['compose', '-f', join(root, 'deploy/agent/compose.yaml'), 'config'], {
      env: {
        ...process.env,
        RCM_GATEWAY: 'https://mcp.example.com',
        AGENT_WORKSPACE_DIR: '/tmp'
      },
      encoding: 'utf8'
    });
    assert.match(rendered, /\/workspace/);
    assert.match(rendered, /\/state/);
    assert.match(rendered, /read_only:\s*true/);
    assert.match(rendered, /no-new-privileges:true/);
    assert.match(rendered, /restart:\s*on-failure|condition:\s*on-failure/);
  }
});

test('agent-docker: bilingual isolation guides exist, cross-link at top, and are referenced in README.md', async () => {
  const [zh, en, readme] = await Promise.all([
    readFile(join(root, 'docs/agent-isolation.md'), 'utf8'),
    readFile(join(root, 'docs/agent-isolation.en.md'), 'utf8'),
    readFile(join(root, 'README.md'), 'utf8')
  ]);

  assert.equal(zh.startsWith('[中文](agent-isolation.md) · [English](agent-isolation.en.md)\n'), true);
  assert.equal(en.startsWith('[中文](agent-isolation.md) · [English](agent-isolation.en.md)\n'), true);
  assert.ok(zh.length > 1000);
  assert.ok(en.length > 1000);
  assert.match(zh, /deploy\/agent\/compose\.yaml/);
  assert.match(en, /deploy\/agent\/compose\.yaml/);
  assert.match(zh, /--no-browser/);
  assert.match(en, /--no-browser/);
  assert.match(zh, /on-failure/);
  assert.match(zh, /shutdown/);
  assert.match(en, /on-failure/);
  assert.match(en, /shutdown/);
  assert.equal(readme.includes('docs/agent-isolation.md'), true);
  assert.equal(readme.includes('docs/agent-isolation.en.md'), true);
});
