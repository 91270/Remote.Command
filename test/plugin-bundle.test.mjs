import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { Installer } from '../dist/installer.js';
import { buildPluginBundleZip, buildPluginGitRepo, buildStandalonePluginZip, buildZipArchive } from '../dist/plugin-bundle.js';

const execFileAsync = promisify(execFile);

const root = resolve('.');

function parseStoredZip(buffer) {
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65_557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'Missing End of Central Directory record');
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  assert.equal(centralOffset + centralSize, eocdOffset);

  const entries = new Map();
  let ptr = centralOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    assert.equal(buffer.readUInt32LE(ptr), 0x02014b50);
    const flags = buffer.readUInt16LE(ptr + 8);
    const method = buffer.readUInt16LE(ptr + 10);
    const expectedCrc = buffer.readUInt32LE(ptr + 16);
    const compSize = buffer.readUInt32LE(ptr + 20);
    const uncompSize = buffer.readUInt32LE(ptr + 24);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localOffset = buffer.readUInt32LE(ptr + 42);
    const name = buffer.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');

    assert.equal(method, 0);
    assert.equal(flags & 0x0800, 0x0800);
    assert.equal(compSize, uncompSize);
    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50);
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = buffer.subarray(dataStart, dataStart + uncompSize);
    assert.equal(crc32(data) >>> 0, expectedCrc, `CRC32 mismatch for ${name}`);

    entries.set(name, data);
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(ptr, centralOffset + centralSize);
  return entries;
}

test('repository marketplace and plugin manifests follow OpenAI/Codex specs with matching version and bilingual docs', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const marketplace = JSON.parse(await readFile(join(root, '.agents/plugins/marketplace.json'), 'utf8'));
  assert.equal(marketplace.name, 'remote-command');
  assert.ok(Array.isArray(marketplace.plugins) && marketplace.plugins.length === 1);
  const entry = marketplace.plugins[0];
  assert.equal(entry.name, 'remote-command');
  assert.equal(entry.source?.source, 'local');
  assert.equal(entry.source?.path, './plugins/remote-command');
  assert.equal(entry.policy?.installation, 'AVAILABLE');
  assert.equal(entry.policy?.authentication, 'ON_INSTALL');

  const pluginDir = join(root, entry.source.path.slice(2));
  const rootPluginJson = JSON.parse(await readFile(join(pluginDir, 'plugin.json'), 'utf8'));
  assert.equal(rootPluginJson.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(rootPluginJson.name, 'remote-command');
  assert.equal(rootPluginJson.version, pkg.version);
  assert.equal(rootPluginJson.author?.name, 'Remote.Command');
  assert.equal('skills' in rootPluginJson || 'mcpServers' in rootPluginJson || 'interface' in rootPluginJson, false);
  const rootInterface = rootPluginJson.extensions?.['com.openai']?.interface;
  assert.ok(rootInterface && rootInterface.shortDescription.length <= 30);

  const rootMcpJson = JSON.parse(await readFile(join(pluginDir, 'mcp.json'), 'utf8'));
  assert.equal(rootMcpJson.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
  assert.equal(rootMcpJson.mcpServers?.remote_command?.type, 'streamable-http');
  assert.equal(rootMcpJson.mcpServers?.remote_command?.url, 'https://YOUR-GATEWAY-DOMAIN/mcp');
  assert.equal(rootMcpJson.mcpServers?.remote_command?.extensions?.['com.openai']?.auth?.type, 'oauth');
  assert.equal(rootMcpJson.mcpServers?.remote_command?.extensions?.['com.openai']?.auth?.client?.mode, 'dcr');

  const pluginJson = JSON.parse(await readFile(join(pluginDir, '.codex-plugin/plugin.json'), 'utf8'));
  assert.equal(pluginJson.name, 'remote-command');
  assert.equal(pluginJson.version, pkg.version);
  for (const rel of [pluginJson.skills, pluginJson.mcpServers, pluginJson.interface?.composerIcon, pluginJson.interface?.logo, rootInterface.composerIcon, rootInterface.logo]) {
    assert.equal(typeof rel, 'string');
    assert.equal(rel.startsWith('./'), true, `Relative path must start with ./: ${rel}`);
    assert.equal(rel.includes('..'), false, `Relative path cannot traverse parents: ${rel}`);
    assert.equal(existsSync(join(pluginDir, rel.slice(2))), true, `Missing referenced path: ${rel}`);
  }

  const mcpJson = JSON.parse(await readFile(join(pluginDir, '.mcp.json'), 'utf8'));
  assert.deepEqual(mcpJson, { mcpServers: { remote_command: { url: 'https://YOUR-GATEWAY-DOMAIN/mcp' } } });

  const skill = await readFile(join(pluginDir, 'skills/remote-command/SKILL.md'), 'utf8');
  assert.match(skill, /^---\r?\nname: remote-command\r?\n/);
  assert.match(skill, /plugin-management/);
  assert.match(skill, /show_approval_card/);
  assert.match(skill, /get_tool_result/);

  const zhDoc = await readFile(join(root, 'docs/plugin-marketplace.md'), 'utf8');
  const enDoc = await readFile(join(root, 'docs/plugin-marketplace.en.md'), 'utf8');
  assert.match(zhDoc, /^\[中文\]\(plugin-marketplace\.md\) · \[English\]\(plugin-marketplace\.en\.md\)/);
  assert.match(enDoc, /^\[中文\]\(plugin-marketplace\.md\) · \[English\]\(plugin-marketplace\.en\.md\)/);
});

test('buildPluginBundleZip produces a valid zero-secret ZIP with injected origin and version and rejects unsafe origins', async () => {
  assert.throws(() => buildPluginBundleZip('https://evil.example/?x=1'), /bare HTTP\(S\) origin/);
  assert.throws(() => buildPluginBundleZip('https://user:pass@mcp.example.com'), /bare HTTP\(S\) origin/);
  assert.throws(() => buildZipArchive([{ name: '../escape.txt', data: Buffer.from('x') }]), /Unsafe ZIP entry path/);

  const archive = buildPluginBundleZip('https://mcp.example.com', '0.9.0-beta.1');
  const entries = parseStoredZip(archive);
  assert.deepEqual([...entries.keys()].sort(), [
    'remote-command-plugin/.agents/plugins/marketplace.json',
    'remote-command-plugin/plugins/remote-command/.codex-plugin/plugin.json',
    'remote-command-plugin/plugins/remote-command/.mcp.json',
    'remote-command-plugin/plugins/remote-command/assets/icon.png',
    'remote-command-plugin/plugins/remote-command/assets/icon.svg',
    'remote-command-plugin/plugins/remote-command/mcp.json',
    'remote-command-plugin/plugins/remote-command/plugin.json',
    'remote-command-plugin/plugins/remote-command/skills/remote-command/SKILL.md'
  ]);

  const rootManifest = JSON.parse(entries.get('remote-command-plugin/plugins/remote-command/plugin.json').toString('utf8'));
  assert.equal(rootManifest.version, '0.9.0-beta.1');
  assert.equal(rootManifest.extensions['com.openai'].interface.websiteURL, 'https://mcp.example.com');

  const rootMcp = JSON.parse(entries.get('remote-command-plugin/plugins/remote-command/mcp.json').toString('utf8'));
  assert.equal(rootMcp.mcpServers.remote_command.type, 'streamable-http');
  assert.equal(rootMcp.mcpServers.remote_command.url, 'https://mcp.example.com/mcp');

  const plugin = JSON.parse(entries.get('remote-command-plugin/plugins/remote-command/.codex-plugin/plugin.json').toString('utf8'));
  assert.equal(plugin.version, '0.9.0-beta.1');
  assert.equal(plugin.interface.websiteURL, 'https://mcp.example.com');

  const mcp = JSON.parse(entries.get('remote-command-plugin/plugins/remote-command/.mcp.json').toString('utf8'));
  assert.deepEqual(mcp, {
    mcpServers: {
      remote_command: {
        url: 'https://mcp.example.com/mcp'
      }
    }
  });

  const standaloneEntries = parseStoredZip(buildStandalonePluginZip('https://mcp.example.com', '0.9.0-beta.1'));
  assert.deepEqual([...standaloneEntries.keys()].sort(), [
    'remote-command/.codex-plugin/plugin.json',
    'remote-command/.mcp.json',
    'remote-command/assets/icon.png',
    'remote-command/assets/icon.svg',
    'remote-command/mcp.json',
    'remote-command/plugin.json',
    'remote-command/skills/remote-command/SKILL.md'
  ]);

  const archiveText = archive.toString('utf8');
  assert.equal(/client_secret|authorization|bearer|token/i.test(archiveText), false);
});

test('Installer serves read-only /plugin.git Smart HTTP repository compatible with git ls-remote and git clone', async () => {
  const origin = 'https://mcp.example.com';
  const repoA = buildPluginGitRepo(origin, '0.9.0-beta.1');
  const repoB = buildPluginGitRepo(origin, '0.9.0-beta.2');
  assert.notEqual(repoA.commitSha, repoB.commitSha);

  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const installer = new Installer(origin);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    if (await installer.route(req, res, url)) return;
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const gitUrl = `http://127.0.0.1:${server.address().port}/plugin.git`;
  const temp = await mkdtemp(join(tmpdir(), 'rcm-plugin-git-'));

  try {
    const { stdout: lsRemote } = await execFileAsync('git', ['ls-remote', gitUrl], { encoding: 'utf8', timeout: 15000 });
    assert.match(lsRemote, /^[0-9a-f]{40}\s+HEAD/m);
    assert.match(lsRemote, /^[0-9a-f]{40}\s+refs\/heads\/main/m);

    const fullDir = join(temp, 'full');
    await execFileAsync('git', ['clone', '--quiet', gitUrl, fullDir], { timeout: 15000 });
    await execFileAsync('git', ['-C', fullDir, 'fsck', '--full', '--strict'], { timeout: 15000 });

    const shallowDir = join(temp, 'shallow');
    await execFileAsync('git', ['clone', '--quiet', '--depth', '1', gitUrl, shallowDir], { timeout: 15000 });
    await execFileAsync('git', ['-C', shallowDir, 'fsck', '--full', '--strict'], { timeout: 15000 });

    for (const dir of [fullDir, shallowDir]) {
      const clonedRootManifest = JSON.parse(await readFile(join(dir, 'plugins/remote-command/plugin.json'), 'utf8'));
      assert.equal(clonedRootManifest.version, pkg.version);
      assert.equal(clonedRootManifest.extensions['com.openai'].interface.websiteURL, origin);
      const clonedRootMcp = JSON.parse(await readFile(join(dir, 'plugins/remote-command/mcp.json'), 'utf8'));
      assert.equal(clonedRootMcp.mcpServers.remote_command.type, 'streamable-http');
      assert.equal(clonedRootMcp.mcpServers.remote_command.url, 'https://mcp.example.com/mcp');
      const clonedMcp = JSON.parse(await readFile(join(dir, 'plugins/remote-command/.mcp.json'), 'utf8'));
      assert.deepEqual(clonedMcp, {
        mcpServers: {
          remote_command: {
            url: 'https://mcp.example.com/mcp'
          }
        }
      });
      const clonedPlugin = JSON.parse(await readFile(join(dir, 'plugins/remote-command/.codex-plugin/plugin.json'), 'utf8'));
      assert.equal(clonedPlugin.version, pkg.version);
      assert.equal(clonedPlugin.interface.websiteURL, origin);
      assert.equal(existsSync(join(dir, '.agents/plugins/marketplace.json')), true);
      assert.equal(existsSync(join(dir, 'plugins/remote-command/skills/remote-command/SKILL.md')), true);
      assert.equal(existsSync(join(dir, 'plugins/remote-command/assets/icon.png')), true);
      assert.equal(existsSync(join(dir, 'plugins/remote-command/assets/icon.svg')), true);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(temp, { recursive: true, force: true });
  }
});
