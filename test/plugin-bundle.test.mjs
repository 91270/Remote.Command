import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { crc32 } from 'node:zlib';
import { buildStandalonePluginZip, buildZipArchive } from '../dist/plugin-bundle.js';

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

test('repository standalone ChatGPT plugin manifests follow Agent Plugins 1.0 specs without Codex marketplace files', async () => {
  assert.equal(existsSync(join(root, '.agents/plugins/marketplace.json')), false);

  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const pluginDir = join(root, 'plugins/remote-command');
  assert.equal(existsSync(join(pluginDir, '.codex-plugin')), false);
  assert.equal(existsSync(join(pluginDir, '.mcp.json')), false);

  const rootPluginJson = JSON.parse(await readFile(join(pluginDir, 'plugin.json'), 'utf8'));
  assert.equal(rootPluginJson.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(rootPluginJson.name, 'remote-command');
  assert.equal(rootPluginJson.version, pkg.version);
  assert.equal(rootPluginJson.author?.name, 'Remote.Command');
  assert.equal('skills' in rootPluginJson || 'mcpServers' in rootPluginJson || 'interface' in rootPluginJson, false);
  const rootInterface = rootPluginJson.extensions?.['com.openai']?.interface;
  assert.ok(rootInterface && rootInterface.shortDescription.length <= 30);

  for (const rel of [rootInterface.composerIcon, rootInterface.logo]) {
    assert.equal(typeof rel, 'string');
    assert.equal(rel.startsWith('./'), true, `Relative path must start with ./: ${rel}`);
    assert.equal(rel.includes('..'), false, `Relative path cannot traverse parents: ${rel}`);
    assert.equal(existsSync(join(pluginDir, rel.slice(2))), true, `Missing referenced path: ${rel}`);
  }

  const rootMcpJson = JSON.parse(await readFile(join(pluginDir, 'mcp.json'), 'utf8'));
  assert.equal(rootMcpJson.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
  assert.equal(rootMcpJson.mcpServers?.remote_command?.type, 'streamable-http');
  assert.equal(rootMcpJson.mcpServers?.remote_command?.url, 'https://YOUR-GATEWAY-DOMAIN/mcp');
  assert.equal(rootMcpJson.mcpServers?.remote_command?.extensions?.['com.openai']?.auth?.type, 'oauth');
  assert.equal(rootMcpJson.mcpServers?.remote_command?.extensions?.['com.openai']?.auth?.client?.mode, 'dcr');

  const skill = await readFile(join(pluginDir, 'skills/remote-command/SKILL.md'), 'utf8');
  assert.match(skill, /^---\r?\nname: remote-command\r?\n/);
  assert.match(skill, /show_approval_card/);
  assert.match(skill, /get_tool_result/);
});

test('buildStandalonePluginZip produces a valid zero-secret ChatGPT ZIP with injected origin and version and rejects unsafe origins', async () => {
  assert.throws(() => buildStandalonePluginZip('https://evil.example/?x=1'), /bare HTTP\(S\) origin/);
  assert.throws(() => buildStandalonePluginZip('https://user:pass@mcp.example.com'), /bare HTTP\(S\) origin/);
  assert.throws(() => buildZipArchive([{ name: '../escape.txt', data: Buffer.from('x') }]), /Unsafe ZIP entry path/);

  const archive = buildStandalonePluginZip('https://mcp.example.com', '0.9.0-beta.1');
  const entries = parseStoredZip(archive);
  assert.deepEqual([...entries.keys()].sort(), [
    'remote-command/assets/icon.png',
    'remote-command/assets/icon.svg',
    'remote-command/mcp.json',
    'remote-command/plugin.json',
    'remote-command/skills/remote-command/SKILL.md'
  ]);

  const rootManifest = JSON.parse(entries.get('remote-command/plugin.json').toString('utf8'));
  assert.equal(rootManifest.version, '0.9.0-beta.1');
  assert.equal(rootManifest.extensions['com.openai'].interface.websiteURL, 'https://mcp.example.com');

  const rootMcp = JSON.parse(entries.get('remote-command/mcp.json').toString('utf8'));
  assert.deepEqual(rootMcp, {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: {
      remote_command: {
        type: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        extensions: {
          'com.openai': {
            auth: {
              type: 'oauth',
              client: {
                mode: 'dcr'
              }
            }
          }
        }
      }
    }
  });

  const archiveText = archive.toString('utf8');
  assert.equal(/client_secret|authorization|bearer|token/i.test(archiveText), false);
});
