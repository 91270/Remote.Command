import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const fastOnly = process.argv.includes('--fast');
const allFiles = readdirSync('test')
  .filter(name => name.endsWith('.test.mjs') && !name.startsWith('._'))
  .sort();

const fastTests = allFiles
  .filter(name => name !== 'dc-core.test.mjs' && name !== 'e2e.test.mjs')
  .map(name => `test/${name}`);
const phaseOneTests = allFiles
  .filter(name => name !== 'e2e.test.mjs')
  .map(name => `test/${name}`);

function runNodeTests(files) {
  if (!files.length) return 0;
  const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.signal) return 1;
  return result.status ?? 1;
}

if (fastOnly) {
  process.exit(runNodeTests(fastTests));
}

const phaseOneStatus = runNodeTests(phaseOneTests);
if (phaseOneStatus !== 0) {
  process.exit(phaseOneStatus);
}

process.exit(runNodeTests(['test/e2e.test.mjs']));
