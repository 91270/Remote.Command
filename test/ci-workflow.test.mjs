import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyChanges, planCi } from '../scripts/plan-ci.mjs';
import { applyBetaVersion, computeBetaVersion, MANIFEST_FILES } from '../scripts/set-beta-version.mjs';

const repository = 'owner/project';
const defaultBranch = 'main';
const prHead = 'a'.repeat(40);
const mergedCommit = 'b'.repeat(40);
const sourceTree = 'c'.repeat(40);
const devPush = { repository, defaultBranch, sourceTree, eventName: 'push', refName: 'dev', sha: prHead, version: '0.8.0' };
const mainPush = { ...devPush, refName: 'main', sha: mergedCommit, tagExists: false };
const openPull = {
  head: { sha: prHead, ref: 'dev', repo: { full_name: repository } },
  base: { ref: 'main' },
  created_at: '2026-12-06T23:00:00Z',
};
const mergedPull = { ...openPull, merged_at: '2026-12-07T00:00:00Z', merge_commit_sha: mergedCommit };
const prRun = {
  id: 42, run_attempt: 2, event: 'pull_request', status: 'completed', conclusion: 'success',
  head_sha: prHead, head_branch: 'dev', head_repository: { full_name: repository },
  created_at: '2026-12-06T23:01:00Z',
};
const checks = [
  'Linux 单元与集成测试',
  'Linux 端到端测试',
  '跨平台安装与核心兼容测试 (macos-latest)',
  '跨平台安装与核心兼容测试 (windows-latest)',
  'Docker Compose 发布包部署与全链路验证',
];
const passedJobs = (tree = sourceTree) => [
  { name: '识别变更影响范围', conclusion: 'success', steps: [{ name: `检出源码树 ${tree}`, conclusion: 'success' }] },
  ...checks.map(name => ({ name, conclusion: 'success' })),
];

test('deploy files and packaging inputs trigger Compose on a PR to dev', async () => {
  for (const file of ['deploy/nginx/remote-command.conf', 'deploy/agent/Dockerfile', 'deploy/gateway/package-lock.json', '.dockerignore', 'package-lock.json']) {
    const result = await planCi({ ...devPush, eventName: 'pull_request', baseRef: 'dev' }, {
      readChangedFiles: () => [file],
    });
    assert.equal(result.compose, true, file);
    assert.equal(result.full_checks, false, file);
  }
  assert.deepEqual(classifyChanges(['src/installer.ts']), { installer: true, approval: false, compose: false });
  assert.deepEqual(classifyChanges(['src/gateway.ts']), { installer: false, approval: true, compose: false });
  assert.deepEqual(classifyChanges([]), { installer: true, approval: true, compose: true });
});

test('dev push deduplicates only after the same commit has a release PR run', async () => {
  let queries = 0;
  const result = await planCi(devPush, {
    readApi(path) {
      if (path.startsWith('pulls?')) {
        const query = new URLSearchParams(path.split('?')[1]);
        assert.deepEqual(Object.fromEntries(query), { state: 'open', base: 'main', head: 'owner:dev' });
        return [openPull];
      }
      assert.equal(new URLSearchParams(path.split('?')[1]).get('head_sha'), prHead);
      return { workflow_runs: ++queries === 1 ? [] : [{ ...prRun, status: 'queued', conclusion: null }] };
    },
    wait: async () => {},
    readChangedFiles: () => assert.fail('A deduplicated push should not diff files'),
  });
  assert.equal(queries, 2);
  assert.equal(result.skip_dev_tests, true);
  assert.equal(result.auto_publish, false);
});

test('dev push falls back for missing, stale, or failed PR checks and API errors', async () => {
  const scenarios = [
    { pulls: [], runs: [] },
    { pulls: [{ ...openPull, head: { ...openPull.head, sha: mergedCommit } }], runs: [prRun] },
    { pulls: [openPull], runs: [] },
    { pulls: [openPull], runs: [{ ...prRun, conclusion: 'cancelled' }] },
    { pulls: [openPull], runs: [{ ...prRun, head_sha: mergedCommit }] },
    { pulls: [openPull], runs: [{ ...prRun, head_repository: { full_name: 'fork/project' } }] },
    { pulls: [openPull], runs: [{ ...prRun, created_at: '2026-12-06T22:59:00Z' }] },
    { pulls: [openPull], error: true },
  ];
  for (const { pulls, runs, error } of scenarios) {
    const result = await planCi(devPush, {
      readApi(path) {
        if (path.startsWith('pulls?')) return pulls;
        if (error) throw new Error('HTTP 503');
        return { workflow_runs: runs };
      },
      wait: async () => {},
      readChangedFiles: () => ['src/gateway.ts'],
    });
    assert.equal(result.skip_dev_tests, false);
    assert.equal(result.approval, true);
  }
});

test('main release reuses the exact checked-out tree only after all required jobs pass', async () => {
  const scenarios = [
    { jobs: passedJobs(), reuse: true },
    { jobs: passedJobs(prHead), reuse: false },
    { jobs: passedJobs().slice(0, -1), reuse: false },
    { jobs: passedJobs().map(job => job.name === checks[3] ? { ...job, conclusion: 'skipped' } : job), reuse: false },
    { pull: { ...mergedPull, merge_commit_sha: prHead }, reuse: false },
    { pull: { ...mergedPull, head: { ...mergedPull.head, repo: { full_name: 'fork/project' } } }, reuse: false },
  ];
  for (const { jobs, pull = mergedPull, reuse } of scenarios) {
    const result = await planCi(mainPush, {
      readApi(path) {
        if (path === `commits/${mergedCommit}/pulls`) return [pull];
        if (path.startsWith('actions/workflows/')) return { workflow_runs: [prRun] };
        assert.equal(path, 'actions/runs/42/attempts/2/jobs?per_page=100');
        return { jobs };
      },
      readChangedFiles: () => assert.fail('Release fallback should always use full checks'),
    });
    assert.equal(result.auto_publish, true);
    assert.equal(result.full_checks, true);
    assert.equal(result.skip_verified_tests, reuse);
  }
});

test('manual retry reuses successful checks even if publishing failed, and falls back when unverified', async () => {
  const dispatch = { ...mainPush, eventName: 'workflow_dispatch', skipTests: true };
  for (const [jobs, reuse] of [[passedJobs(), true], [[], false]]) {
    const result = await planCi(dispatch, {
      readApi(path) {
        if (path.startsWith('commits/')) return [];
        if (path.startsWith('actions/workflows/')) {
          return { workflow_runs: [{ ...prRun, event: 'push', conclusion: 'failure', head_sha: mergedCommit, head_branch: 'main' }] };
        }
        return { jobs };
      },
    });
    assert.equal(result.skip_verified_tests, reuse);
    assert.equal(result.full_checks, true);
    assert.equal(result.auto_publish, false);
  }
  const fullRun = await planCi({ ...dispatch, skipTests: false }, {});
  assert.equal(fullRun.skip_verified_tests, false);
  const alreadyReleased = await planCi({ ...mainPush, tagExists: true }, {});
  assert.equal(alreadyReleased.auto_publish, false);
  assert.equal(alreadyReleased.full_checks, true);
});

test('publish_beta dispatch on dev skips full cross-platform checks while main stays guarded', async () => {
  const devBeta = await planCi(
    { ...devPush, eventName: 'workflow_dispatch', publishBeta: true },
    { readChangedFiles: () => ['scripts/set-beta-version.mjs'] }
  );
  assert.equal(devBeta.full_checks, false);
  assert.equal(devBeta.auto_publish, false);
  assert.equal(devBeta.skip_dev_tests, false);
  assert.equal(devBeta.skip_verified_tests, false);
  assert.equal(devBeta.compose, true);

  const mainBeta = await planCi(
    { ...mainPush, eventName: 'workflow_dispatch', publishBeta: true },
    { readChangedFiles: () => assert.fail('main dispatch must run full checks without file diff') }
  );
  assert.equal(mainBeta.full_checks, true);
  assert.equal(mainBeta.auto_publish, false);
});

test('set-beta-version computes prerelease semver and updates manifests without touching dependencies', async () => {
  assert.equal(computeBetaVersion('0.8.1', { runNumber: 42 }), '0.8.2-beta.42');
  assert.equal(computeBetaVersion('0.8.2-rc.1', { runNumber: 7 }), '0.8.2-beta.7');
  assert.equal(computeBetaVersion('0.8.1', { runNumber: 42, explicitVersion: ' 0.9.0-beta.1 ' }), '0.9.0-beta.1');

  assert.throws(() => computeBetaVersion('0.8.1', { explicitVersion: '0.9.0' }), /Invalid beta prerelease version/);
  assert.throws(() => computeBetaVersion('0.8.1', { explicitVersion: 'not-semver-1' }), /Invalid beta prerelease version/);
  assert.throws(() => computeBetaVersion('0.8.1', { explicitVersion: '0.9.0-beta.' + '1'.repeat(30) }), /Invalid beta prerelease version/);
  assert.throws(() => computeBetaVersion('0.8.1', { runNumber: 0 }), /Invalid CI run number/);

  const root = fileURLToPath(new URL('..', import.meta.url));
  const temp = await mkdtemp(join(tmpdir(), 'rcm-set-beta-'));
  try {
    for (const relPath of MANIFEST_FILES) {
      await mkdir(join(temp, relPath, '..'), { recursive: true });
      await copyFile(join(root, relPath), join(temp, relPath));
    }
    const beforeRootLock = JSON.parse(await readFile(join(temp, 'package-lock.json'), 'utf8'));
    const beforeGatewayLock = JSON.parse(await readFile(join(temp, 'deploy/gateway/package-lock.json'), 'utf8'));
    const rootCookieVersion = beforeRootLock.packages['node_modules/cookie']?.version;
    const gatewayCookieVersion = beforeGatewayLock.packages['node_modules/cookie']?.version;
    assert.ok(rootCookieVersion && gatewayCookieVersion);

    const outcome = await applyBetaVersion(temp, '0.8.2-beta.99');
    assert.equal(outcome.betaVersion, '0.8.2-beta.99');
    assert.deepEqual(outcome.files, MANIFEST_FILES);

    for (const relPath of MANIFEST_FILES) {
      const parsed = JSON.parse(await readFile(join(temp, relPath), 'utf8'));
      assert.equal(parsed.version, '0.8.2-beta.99', relPath);
      if (relPath.endsWith('package-lock.json')) {
        assert.equal(parsed.packages[''].version, '0.8.2-beta.99', relPath);
      }
    }
    const afterRootLock = JSON.parse(await readFile(join(temp, 'package-lock.json'), 'utf8'));
    const afterGatewayLock = JSON.parse(await readFile(join(temp, 'deploy/gateway/package-lock.json'), 'utf8'));
    assert.equal(afterRootLock.packages['node_modules/cookie']?.version, rootCookieVersion);
    assert.equal(afterGatewayLock.packages['node_modules/cookie']?.version, gatewayCookieVersion);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
