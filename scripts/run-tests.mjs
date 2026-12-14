import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const modeFlags = new Set(['--fast', '--unit', '--e2e', '--e2e-platform']);
if (args.length > 1 || (args.length === 1 && !modeFlags.has(args[0]))) {
  throw new Error('Usage: node scripts/run-tests.mjs [--fast|--unit|--e2e|--e2e-platform]');
}
const mode = args[0] ?? 'all';
const allFiles = readdirSync('test')
  .filter(name => name.endsWith('.test.mjs') && !name.startsWith('._'))
  .sort();

const fastTests = allFiles
  .filter(name => name !== 'dc-core.test.mjs' && name !== 'e2e.test.mjs')
  .map(name => `test/${name}`);
const phaseOneTests = allFiles
  .filter(name => name !== 'e2e.test.mjs')
  .map(name => `test/${name}`);

function runNodeTests(files, timeoutMs, flags = []) {
  if (!files.length) return 0;
  const result = spawnSync(
    process.execPath,
    ['--test', `--test-timeout=${timeoutMs}`, ...flags, ...files],
    {
      stdio: 'inherit',
      env: { ...process.env, RCM_LANG: process.env.RCM_LANG ?? 'en' }
    }
  );
  if (result.error) throw result.error;
  if (result.signal) return 1;
  return result.status ?? 1;
}

if (mode === '--fast') {
  process.exit(runNodeTests(fastTests, 180000));
}
if (mode === '--unit') {
  process.exit(runNodeTests(phaseOneTests, 180000));
}
if (mode === '--e2e') {
  process.exit(runNodeTests(['test/e2e.test.mjs'], 300000));
}
if (mode === '--e2e-platform') {
  // Keep native tools, TLS/TTY, live approvals, and workspace realpaths on each supported OS.
  const names = ['^OAuth \\+ Streamable HTTP', '^Remote approval modes', '^Unified workspace'];
  const filters = names.map(name => `--test-name-pattern=${name}`);
  process.exit(runNodeTests(['test/e2e.test.mjs'], 300000, filters));
}

const phaseOneStatus = runNodeTests(phaseOneTests, 180000);
if (phaseOneStatus !== 0) {
  process.exit(phaseOneStatus);
}

process.exit(runNodeTests(['test/e2e.test.mjs'], 300000));
