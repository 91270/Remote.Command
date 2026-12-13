import { appendFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const PARSE_SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const MAX_VERSION_LEN = 32;

export const MANIFEST_FILES = [
  'package.json',
  'package-lock.json',
  'deploy/gateway/package.json',
  'deploy/gateway/package-lock.json',
  'plugins/remote-command/plugin.json',
  'plugins/remote-command/.codex-plugin/plugin.json'
];

export function computeBetaVersion(baseVersion, { runNumber, explicitVersion } = {}) {
  const explicit = typeof explicitVersion === 'string' ? explicitVersion.trim() : '';
  if (explicit) {
    if (explicit.length > MAX_VERSION_LEN || !SEMVER_PATTERN.test(explicit) || !explicit.includes('-')) {
      throw new Error(`Invalid beta prerelease version: ${explicit}`);
    }
    return explicit;
  }

  const parsed = typeof baseVersion === 'string' ? PARSE_SEMVER.exec(baseVersion.trim()) : null;
  if (!parsed) {
    throw new Error(`Invalid base semantic version: ${String(baseVersion)}`);
  }

  const normalizedRun = String(runNumber ?? '').trim();
  if (!/^[1-9]\d*$/.test(normalizedRun)) {
    throw new Error(`Invalid CI run number for beta version: ${String(runNumber)}`);
  }

  const [, major, minor, patch, prerelease] = parsed;
  const nextPatch = prerelease ? Number(patch) : Number(patch) + 1;
  const betaVersion = `${major}.${minor}.${nextPatch}-beta.${normalizedRun}`;
  if (betaVersion.length > MAX_VERSION_LEN || !SEMVER_PATTERN.test(betaVersion)) {
    throw new Error(`Generated beta version exceeds protocol bounds: ${betaVersion}`);
  }
  return betaVersion;
}

export async function applyBetaVersion(rootDir, nextVersion) {
  if (
    typeof nextVersion !== 'string' ||
    nextVersion.length > MAX_VERSION_LEN ||
    !SEMVER_PATTERN.test(nextVersion) ||
    !nextVersion.includes('-')
  ) {
    throw new Error(`Invalid beta prerelease version: ${String(nextVersion)}`);
  }

  const rootPkg = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'));
  const previousVersion = rootPkg.version;

  for (const relPath of MANIFEST_FILES) {
    const absPath = join(rootDir, relPath);
    const parsed = JSON.parse(await readFile(absPath, 'utf8'));
    parsed.version = nextVersion;
    if (relPath.endsWith('package-lock.json') && parsed.packages && parsed.packages['']) {
      parsed.packages[''].version = nextVersion;
    }
    await writeFile(absPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  }

  return { previousVersion, betaVersion: nextVersion, files: [...MANIFEST_FILES] };
}

async function main() {
  const rootDir = process.cwd();
  const rootPkg = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'));
  const betaVersion = computeBetaVersion(rootPkg.version, {
    runNumber: process.env.GITHUB_RUN_NUMBER,
    explicitVersion: process.env.BETA_VERSION
  });
  await applyBetaVersion(rootDir, betaVersion);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `beta_version=${betaVersion}\n`, 'utf8');
  }
  console.log(betaVersion);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
