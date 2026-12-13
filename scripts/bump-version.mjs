import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const SEMVER_GLOBAL = '[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?';

export const VERSION_FILES = [
  'package.json',
  'package-lock.json',
  'deploy/gateway/package.json',
  'deploy/gateway/package-lock.json',
  'plugins/remote-command/plugin.json',
  'plugins/remote-command/.codex-plugin/plugin.json',
  'deploy/production.env.example',
  'README.md',
  'README.en.md',
  'docs/production.md',
  'docs/production.en.md',
  'docs/verification.md',
  'docs/verification.en.md'
];

function applyRule(content, regex, replacer, label) {
  let hits = 0;
  const updated = content.replace(regex, (...args) => {
    hits++;
    return typeof replacer === 'function' ? replacer(...args) : replacer;
  });
  if (hits === 0) throw new Error(`Missing expected version pattern (${label})`);
  return updated;
}

function collectMatches(content, regex, extract = m => m[1]) {
  const out = [];
  for (const match of content.matchAll(regex)) {
    out.push(extract(match));
  }
  return out;
}

export function updateVersionInContent(relPath, content, nextVersion) {
  if (!SEMVER_PATTERN.test(nextVersion)) {
    throw new Error(`Invalid semantic version: ${nextVersion}`);
  }
  if (
    relPath === 'package.json' ||
    relPath === 'deploy/gateway/package.json' ||
    relPath === 'plugins/remote-command/plugin.json' ||
    relPath === 'plugins/remote-command/.codex-plugin/plugin.json'
  ) {
    return applyRule(
      content,
      new RegExp(`("name":\\s*"remote-command",\\s*\\r?\\n\\s*"version":\\s*")(${SEMVER_GLOBAL})(")`),
      (_, p1, _v, p3) => `${p1}${nextVersion}${p3}`,
      relPath
    );
  }
  if (relPath === 'package-lock.json' || relPath === 'deploy/gateway/package-lock.json') {
    let hits = 0;
    const updated = content.replace(
      new RegExp(`("name":\\s*"remote-command",\\s*\\r?\\n\\s*"version":\\s*")(${SEMVER_GLOBAL})(")`, 'g'),
      (_, p1, _v, p3) => {
        hits++;
        return `${p1}${nextVersion}${p3}`;
      }
    );
    if (hits !== 2) throw new Error(`Expected 2 root package version entries in ${relPath}, found ${hits}`);
    return updated;
  }
  if (relPath === 'deploy/production.env.example') {
    return applyRule(
      content,
      new RegExp(`(remote-command-)(${SEMVER_GLOBAL})(\\.tgz)`, 'g'),
      (_, p1, _v, p3) => `${p1}${nextVersion}${p3}`,
      relPath
    );
  }
  if (relPath === 'README.md' || relPath === 'README.en.md') {
    let updated = applyRule(
      content,
      new RegExp(`(remote-command-)(${SEMVER_GLOBAL})(?=(?:\\.tgz|-compose\\.yaml|-deploy\\.tar\\.gz|-gateway-linux-amd64\\.tar\\.gz))`, 'g'),
      (_, p1) => `${p1}${nextVersion}`,
      `${relPath} artifacts`
    );
    updated = applyRule(
      updated,
      new RegExp(`((?:releases\\/(?:download|tag)|Remote\\.Command)\\/v)(${SEMVER_GLOBAL})`, 'g'),
      (_, p1) => `${p1}${nextVersion}`,
      `${relPath} release URLs`
    );
    return updated;
  }
  if (relPath === 'docs/production.md' || relPath === 'docs/production.en.md') {
    let updated = applyRule(
      content,
      new RegExp(`(remote-command-)(${SEMVER_GLOBAL})(?=(?:\\.tgz|-compose\\.yaml|-deploy\\.tar\\.gz|-gateway-linux-amd64\\.tar\\.gz))`, 'g'),
      (_, p1) => `${p1}${nextVersion}`,
      `${relPath} artifacts`
    );
    updated = applyRule(
      updated,
      new RegExp(`((?:releases\\/(?:download|tag)|Remote\\.Command)\\/v)(${SEMVER_GLOBAL})`, 'g'),
      (_, p1) => `${p1}${nextVersion}`,
      `${relPath} release URLs`
    );
    updated = applyRule(
      updated,
      new RegExp(`(\`:)(${SEMVER_GLOBAL})(\`)`, 'g'),
      (_, p1, _v, p3) => `${p1}${nextVersion}${p3}`,
      `${relPath} image tag example`
    );
    return updated;
  }
  if (relPath === 'docs/verification.md' || relPath === 'docs/verification.en.md') {
    const matches = [...content.matchAll(new RegExp(`^(## Remote\\.Command )(${SEMVER_GLOBAL})$`, 'gm'))];
    if (matches.length === 0) throw new Error(`Missing expected version pattern (${relPath})`);
    const last = matches.at(-1);
    const start = last.index + last[1].length;
    return content.slice(0, start) + nextVersion + content.slice(start + last[2].length);
  }
  throw new Error(`Unsupported version file: ${relPath}`);
}

export function checkVersionInContent(relPath, content, expectedVersion) {
  if (
    relPath === 'package.json' ||
    relPath === 'deploy/gateway/package.json' ||
    relPath === 'plugins/remote-command/plugin.json' ||
    relPath === 'plugins/remote-command/.codex-plugin/plugin.json'
  ) {
    const pkg = JSON.parse(content);
    return pkg.version === expectedVersion ? [] : [`${relPath}: expected ${expectedVersion}, got ${pkg.version}`];
  }
  if (relPath === 'package-lock.json' || relPath === 'deploy/gateway/package-lock.json') {
    const lock = JSON.parse(content);
    const mismatches = [];
    if (lock.version !== expectedVersion) mismatches.push(`${relPath}: top-level version ${lock.version} !== ${expectedVersion}`);
    if (lock.packages?.['']?.version !== expectedVersion) {
      mismatches.push(`${relPath}: packages[""].version ${lock.packages?.['']?.version} !== ${expectedVersion}`);
    }
    return mismatches;
  }
  const checks = [];
  if (relPath === 'deploy/production.env.example') {
    checks.push(collectMatches(content, new RegExp(`remote-command-(${SEMVER_GLOBAL})\\.tgz`, 'g')));
  } else if (relPath === 'README.md' || relPath === 'README.en.md') {
    checks.push(collectMatches(content, new RegExp(`remote-command-(${SEMVER_GLOBAL})(?=\\.tgz|-compose\\.yaml|-deploy\\.tar\\.gz|-gateway-linux-amd64\\.tar\\.gz)`, 'g')));
    checks.push(collectMatches(content, new RegExp(`(?:releases\\/(?:download|tag)|Remote\\.Command)\\/v(${SEMVER_GLOBAL})`, 'g')));
  } else if (relPath === 'docs/production.md' || relPath === 'docs/production.en.md') {
    checks.push(collectMatches(content, new RegExp(`remote-command-(${SEMVER_GLOBAL})(?=\\.tgz|-compose\\.yaml|-deploy\\.tar\\.gz|-gateway-linux-amd64\\.tar\\.gz)`, 'g')));
    checks.push(collectMatches(content, new RegExp(`(?:releases\\/(?:download|tag)|Remote\\.Command)\\/v(${SEMVER_GLOBAL})`, 'g')));
    checks.push(collectMatches(content, new RegExp(`\`:(${SEMVER_GLOBAL})\``, 'g')));
  } else if (relPath === 'docs/verification.md' || relPath === 'docs/verification.en.md') {
    const matches = collectMatches(content, new RegExp(`^## Remote\\.Command (${SEMVER_GLOBAL})$`, 'gm'));
    checks.push(matches.length ? [matches.at(-1)] : []);
  } else {
    throw new Error(`Unsupported version file: ${relPath}`);
  }
  const mismatches = [];
  for (const found of checks) {
    if (found.length === 0) {
      mismatches.push(`${relPath}: missing expected version reference`);
      continue;
    }
    for (const v of found) {
      if (v !== expectedVersion) mismatches.push(`${relPath}: found ${v}, expected ${expectedVersion}`);
    }
  }
  return mismatches;
}

export async function checkVersions(rootDir) {
  const pkg = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'));
  const expected = pkg.version;
  if (!SEMVER_PATTERN.test(expected)) {
    throw new Error(`Invalid package.json version: ${expected}`);
  }
  const mismatches = [];
  for (const relPath of VERSION_FILES) {
    const content = await readFile(join(rootDir, relPath), 'utf8');
    mismatches.push(...checkVersionInContent(relPath, content, expected));
  }
  return { version: expected, mismatches };
}

export async function bumpVersion(rootDir, nextVersion) {
  if (!SEMVER_PATTERN.test(nextVersion)) {
    throw new Error(`Invalid semantic version: ${nextVersion}`);
  }
  const updatedFiles = [];
  for (const relPath of VERSION_FILES) {
    const absPath = join(rootDir, relPath);
    const original = await readFile(absPath, 'utf8');
    const updated = updateVersionInContent(relPath, original, nextVersion);
    if (updated !== original) {
      await writeFile(absPath, updated, 'utf8');
      updatedFiles.push(relPath);
    }
  }
  return updatedFiles;
}

async function main() {
  const args = process.argv.slice(2);
  let checkOnly = false;
  let rootDir = process.cwd();
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--check') {
      checkOnly = true;
    } else if (arg === '--root') {
      const next = args[++i];
      if (!next) throw new Error('Missing value for --root');
      rootDir = resolve(next);
    } else if (arg.startsWith('--root=')) {
      rootDir = resolve(arg.slice('--root='.length));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (checkOnly) {
    if (positional.length > 0) throw new Error('Usage: node scripts/bump-version.mjs --check [--root <dir>]');
    const result = await checkVersions(rootDir);
    if (result.mismatches.length > 0) {
      throw new Error(`Version drift detected (expected ${result.version}):\n- ${result.mismatches.join('\n- ')}`);
    }
    console.log(`All ${VERSION_FILES.length} files match version ${result.version}.`);
    return;
  }

  if (positional.length !== 1) {
    throw new Error('Usage: node scripts/bump-version.mjs <version> [--root <dir>] | --check [--root <dir>]');
  }
  const nextVersion = positional[0];
  const changed = await bumpVersion(rootDir, nextVersion);
  const verified = await checkVersions(rootDir);
  if (verified.mismatches.length > 0) {
    throw new Error(`Post-bump verification failed:\n- ${verified.mismatches.join('\n- ')}`);
  }
  console.log(`Updated ${changed.length}/${VERSION_FILES.length} files to version ${nextVersion}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
