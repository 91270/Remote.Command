import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const workflowRuns = 'actions/workflows/ci.yml/runs';
const activeRunStatuses = new Set(['queued', 'in_progress', 'pending', 'requested', 'waiting']);
const releaseChecks = [
  'Linux 单元与集成测试',
  'Linux 端到端测试',
  '跨平台安装与核心兼容测试 (macos-latest)',
  '跨平台安装与核心兼容测试 (windows-latest)',
  'Docker Compose 发布包部署与全链路验证',
];

export function classifyChanges(files) {
  const shared = /^(package(?:-lock)?\.json|\.npmrc|\.github\/workflows\/ci\.yml|scripts\/plan-ci\.mjs)$/;
  if (!files.length || files.some(file => shared.test(file))) {
    return { installer: true, approval: true, compose: true };
  }
  return {
    installer: files.some(file => file.startsWith('core/') || /^(src\/(installer|agent-service|agent-upgrade|remote-cli)\.ts|scripts\/(package-client|package-release|run-tests)\.mjs|test\/(install-recovery|agent-upgrade|service)\.test\.mjs|launch\.(sh|ps1))$/.test(file)),
    approval: files.some(file => file.startsWith('core/') || /^(src\/(agent|store|protocol|dashboard|gateway|remote-cli)\.ts|scripts\/run-tests\.mjs|test\/(e2e|store|dashboard|dashboard-browser)\.test\.mjs)$/.test(file)),
    compose: files.some(file => file.startsWith('deploy/') || file.startsWith('core/') || /^(Dockerfile|\.dockerignore|compose\.yaml|scripts\/(package-release|bump-version|set-beta-version|verify-deploy|verify-release-bundle|backup)\.mjs|test\/release-deploy\.test\.mjs)$/.test(file)),
  };
}

async function hasDevPullRequestRun({ repository, defaultBranch, sha }, readApi, wait) {
  const query = new URLSearchParams({
    state: 'open',
    base: defaultBranch,
    head: `${repository.split('/')[0]}:dev`,
  });
  const pulls = await readApi(`pulls?${query}`);
  const pull = pulls.find(candidate => candidate.head.repo?.full_name === repository && candidate.head.sha === sha);
  if (!pull) return false;

  const runsQuery = new URLSearchParams({ event: 'pull_request', head_sha: sha });
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await wait(2000);
    const { workflow_runs: runs } = await readApi(`${workflowRuns}?${runsQuery}`);
    const matchingRun = runs.find(run => run.event === 'pull_request' && run.head_sha === sha
      && run.head_branch === 'dev' && run.head_repository?.full_name === repository
      && run.created_at >= pull.created_at
      && (activeRunStatuses.has(run.status) || run.conclusion === 'success'));
    if (matchingRun) {
      console.log(`提交 ${sha} 已有 PR 检查 ${matchingRun.id}，跳过推送的快速回归`);
      return true;
    }
  }
  return false;
}

async function hasReleaseVerification(context, readApi, retry) {
  const { repository, defaultBranch, sha, refName, sourceTree } = context;
  const heads = new Map();
  if (refName === defaultBranch) {
    const pulls = await readApi(`commits/${sha}/pulls`);
    for (const pull of pulls) {
      if (pull.merged_at && pull.merge_commit_sha === sha && pull.base.ref === defaultBranch
        && pull.head.repo?.full_name === repository) {
        heads.set(pull.head.sha, pull.head.ref);
      }
    }
  }
  const candidates = new Set(heads.keys());
  if (retry) candidates.add(sha);

  for (const head of candidates) {
    const query = new URLSearchParams({ head_sha: head, status: 'completed' });
    const { workflow_runs: runs } = await readApi(`${workflowRuns}?${query}`);
    for (const run of runs) {
      if (run.status !== 'completed' || run.head_sha !== head || run.head_repository?.full_name !== repository) continue;
      const mergedPr = run.event === 'pull_request' && run.conclusion === 'success' && heads.get(head) === run.head_branch;
      const previousRun = retry && head === sha && run.head_branch === refName
        && (run.event === 'push' || run.event === 'workflow_dispatch');
      if (!mergedPr && !previousRun) continue;

      const { jobs } = await readApi(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
      const passed = jobs.filter(job => job.conclusion === 'success');
      const sameTree = passed.find(job => job.name === '识别变更影响范围')?.steps.some(step =>
        step.name === `检出源码树 ${sourceTree}` && step.conclusion === 'success');
      if (sameTree && releaseChecks.every(name => passed.some(job => job.name === name))) {
        console.log(`复用运行 ${run.id} 对源码树 ${sourceTree} 的验证结果`);
        return true;
      }
    }
  }
  return false;
}

export async function planCi(context, { readApi, readChangedFiles, wait = delay }) {
  const { defaultBranch, refName, eventName, baseRef, tagExists, skipTests, publishBeta, version, sourceTree } = context;
  const manual = eventName === 'workflow_dispatch';
  const mainPush = eventName === 'push' && refName === defaultBranch;
  const betaDispatch = manual && Boolean(publishBeta) && refName === 'dev';
  const autoPublish = mainPush && !tagExists;
  const fullChecks = (manual && !betaDispatch) || mainPush || (eventName === 'pull_request' && baseRef === defaultBranch);
  let skipDevTests = false;
  let skipVerifiedTests = false;
  try {
    if (eventName === 'push' && refName === 'dev' && !mainPush) {
      skipDevTests = await hasDevPullRequestRun(context, readApi, wait);
    } else if (autoPublish || (manual && skipTests)) {
      skipVerifiedTests = await hasReleaseVerification(context, readApi, manual);
    }
  } catch (error) {
    console.warn(`无法确认已有验证，将运行测试。 ${error.message}`);
  }

  const files = fullChecks || skipDevTests ? [] : readChangedFiles();
  return {
    ...classifyChanges(files),
    version,
    auto_publish: autoPublish,
    full_checks: fullChecks,
    skip_dev_tests: skipDevTests,
    skip_verified_tests: skipVerifiedTests,
    source_tree: sourceTree,
  };
}

async function main(env) {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  if (typeof version !== 'string' || !/^[0-9A-Za-z._-]+$/.test(version)) throw new Error('Invalid package version');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const context = {
    eventName: env.GITHUB_EVENT_NAME,
    repository: env.GITHUB_REPOSITORY,
    refName: env.GITHUB_REF_NAME,
    sha: env.GITHUB_SHA,
    defaultBranch: event.repository.default_branch,
    baseRef: event.pull_request?.base.ref,
    skipTests: String(event.inputs?.skip_tests) === 'true',
    publishBeta: String(event.inputs?.publish_beta) === 'true',
    tagExists: Boolean(git('tag', '--list', `v${version}`).trim()),
    sourceTree: git('rev-parse', 'HEAD^{tree}').trim(),
    version,
  };
  const readChangedFiles = () => {
    const base = event.pull_request?.base.sha ?? event.before;
    if (!base || /^0+$/.test(base)) return [];
    try {
      return git('diff', '--name-only', '--no-renames', '-z', base, 'HEAD', '--').split('\0').filter(Boolean);
    } catch {
      return [];
    }
  };
  const readApi = async path => {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${context.repository}/${path}`, {
      headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`GitHub API HTTP ${response.status}`);
    return response.json();
  };
  const plan = await planCi(context, { readApi, readChangedFiles });
  appendFileSync(env.GITHUB_OUTPUT, Object.entries(plan).map(([key, value]) => `${key}=${value}\n`).join(''));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.env);
}
