import { readFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';
import { projectVersion } from './protocol.js';

export type ZipEntry = {
  name: string;
  data: Buffer;
};

export type PluginFile = {
  path: string;
  data: Buffer;
};

const DOS_TIME_DEFAULT = 0;
const DOS_DATE_DEFAULT = ((2026 - 1980) << 9) | (1 << 5) | 1;

function assertSafeOrigin(origin: string): string {
  const url = new URL(origin);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    !/^[A-Za-z0-9:./_-]+$/.test(url.origin)
  ) {
    throw new Error('Plugin bundle origin must be a bare HTTP(S) origin without unsafe characters.');
  }
  return url.origin;
}

function validateZipEntryName(name: string): Buffer {
  if (!name || name.startsWith('/') || name.includes('\\') || name.includes('\0')) {
    throw new Error(`Invalid ZIP entry name: ${name}`);
  }
  const segments = name.split('/');
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`Unsafe ZIP entry path segment: ${name}`);
  }
  return Buffer.from(name, 'utf8');
}

/** Build an uncompressed UTF-8 ZIP archive from in-memory entries. */
export function buildZipArchive(entries: ZipEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const nameBytes = validateZipEntryName(entry.name);
    const data = entry.data;
    const checksum = crc32(data) >>> 0;

    const localHeader = Buffer.allocUnsafe(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(DOS_TIME_DEFAULT, 10);
    localHeader.writeUInt16LE(DOS_DATE_DEFAULT, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBytes, data);

    const centralHeader = Buffer.allocUnsafe(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(DOS_TIME_DEFAULT, 12);
    centralHeader.writeUInt16LE(DOS_DATE_DEFAULT, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);

    centralChunks.push(centralHeader, nameBytes);
    localOffset += localHeader.length + nameBytes.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralChunks);
  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDirectory, eocd]);
}

function readBundledAsset(relPath: string): Buffer {
  return readFileSync(new URL(`../${relPath}`, import.meta.url));
}

/** Collect ChatGPT Agent Plugins 1.0 standalone files configured with the target Gateway origin and version. */
export function collectStandalonePluginFiles(origin: string, version = projectVersion): PluginFile[] {
  const safeOrigin = assertSafeOrigin(origin);
  const websiteUrl = safeOrigin.startsWith('https://') ? safeOrigin : 'https://github.com/91270/Remote.Command';

  const rootManifest = JSON.parse(readBundledAsset('plugins/remote-command/plugin.json').toString('utf8')) as {
    version?: string;
    extensions?: Record<string, unknown>;
    [key: string]: unknown;
  };
  rootManifest.version = version;
  const openAiExt = (rootManifest.extensions?.['com.openai'] ?? {}) as Record<string, unknown>;
  const rootInterface = (openAiExt.interface ?? {}) as Record<string, unknown>;
  rootManifest.extensions = {
    ...(rootManifest.extensions ?? {}),
    'com.openai': {
      ...openAiExt,
      interface: {
        ...rootInterface,
        websiteURL: websiteUrl
      }
    }
  };

  const rootMcpConfig = {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: {
      remote_command: {
        type: 'streamable-http',
        url: `${safeOrigin}/mcp`,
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
  };

  return [
    { path: 'plugin.json', data: Buffer.from(JSON.stringify(rootManifest, null, 2) + '\n', 'utf8') },
    { path: 'mcp.json', data: Buffer.from(JSON.stringify(rootMcpConfig, null, 2) + '\n', 'utf8') },
    { path: 'skills/remote-command/SKILL.md', data: readBundledAsset('plugins/remote-command/skills/remote-command/SKILL.md') },
    { path: 'assets/icon.png', data: readBundledAsset('plugins/remote-command/assets/icon.png') },
    { path: 'assets/icon.svg', data: readBundledAsset('plugins/remote-command/assets/icon.svg') }
  ];
}

/** Generate a standalone ChatGPT Agent Plugins 1.0 ZIP archive for direct upload. */
export function buildStandalonePluginZip(origin: string, version = projectVersion): Buffer {
  return buildZipArchive(
    collectStandalonePluginFiles(origin, version).map(file => ({
      name: `remote-command/${file.path}`,
      data: file.data
    }))
  );
}
