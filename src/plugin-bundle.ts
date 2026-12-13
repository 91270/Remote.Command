import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import { projectVersion } from './protocol.js';

export type ZipEntry = {
  name: string;
  data: Buffer;
};

export type PluginFile = {
  path: string;
  data: Buffer;
};

export type PluginGitRepo = {
  commitSha: string;
  packfile: Buffer;
  looseObjects: Map<string, Buffer>;
};

const BUNDLE_ROOT = 'remote-command-plugin';
const DOS_TIME_DEFAULT = 0;
const DOS_DATE_DEFAULT = ((2026 - 1980) << 9) | (1 << 5) | 1;
const GIT_COMMIT_TIMESTAMP = '1767225600 +0000';
const GIT_AUTHOR = `Remote.Command <noreply@remote.command> ${GIT_COMMIT_TIMESTAMP}`;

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

/** Collect canonical plugin marketplace files configured with the target Gateway origin and version. */
export function collectPluginFiles(origin: string, version = projectVersion): PluginFile[] {
  const safeOrigin = assertSafeOrigin(origin);
  const websiteUrl = safeOrigin.startsWith('https://') ? safeOrigin : 'https://github.com/91270/Remote.Command';
  const marketplaceRaw = readBundledAsset('.agents/plugins/marketplace.json');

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

  const compatManifest = JSON.parse(readBundledAsset('plugins/remote-command/.codex-plugin/plugin.json').toString('utf8')) as {
    version?: string;
    interface?: Record<string, unknown>;
    [key: string]: unknown;
  };
  compatManifest.version = version;
  compatManifest.interface = {
    ...(compatManifest.interface ?? {}),
    websiteURL: websiteUrl
  };
  const compatMcpConfig = {
    mcpServers: {
      remote_command: {
        url: `${safeOrigin}/mcp`
      }
    }
  };

  return [
    { path: '.agents/plugins/marketplace.json', data: marketplaceRaw },
    { path: 'plugins/remote-command/plugin.json', data: Buffer.from(JSON.stringify(rootManifest, null, 2) + '\n', 'utf8') },
    { path: 'plugins/remote-command/mcp.json', data: Buffer.from(JSON.stringify(rootMcpConfig, null, 2) + '\n', 'utf8') },
    { path: 'plugins/remote-command/.codex-plugin/plugin.json', data: Buffer.from(JSON.stringify(compatManifest, null, 2) + '\n', 'utf8') },
    { path: 'plugins/remote-command/.mcp.json', data: Buffer.from(JSON.stringify(compatMcpConfig, null, 2) + '\n', 'utf8') },
    { path: 'plugins/remote-command/skills/remote-command/SKILL.md', data: readBundledAsset('plugins/remote-command/skills/remote-command/SKILL.md') },
    { path: 'plugins/remote-command/assets/icon.png', data: readBundledAsset('plugins/remote-command/assets/icon.png') },
    { path: 'plugins/remote-command/assets/icon.svg', data: readBundledAsset('plugins/remote-command/assets/icon.svg') }
  ];
}

/** Generate a self-hosted local plugin marketplace ZIP archive configured for the given Gateway origin. */
export function buildPluginBundleZip(origin: string, version = projectVersion): Buffer {
  return buildZipArchive(
    collectPluginFiles(origin, version).map(file => ({
      name: `${BUNDLE_ROOT}/${file.path}`,
      data: file.data
    }))
  );
}

/** Generate a standalone single-plugin ZIP archive (without marketplace wrapper) for direct account upload. */
export function buildStandalonePluginZip(origin: string, version = projectVersion): Buffer {
  const pluginPrefix = 'plugins/remote-command/';
  return buildZipArchive(
    collectPluginFiles(origin, version)
      .filter(file => file.path.startsWith(pluginPrefix))
      .map(file => ({
        name: `remote-command/${file.path.slice(pluginPrefix.length)}`,
        data: file.data
      }))
  );
}

type GitObject = {
  sha: string;
  shaBytes: Buffer;
  typeCode: 1 | 2 | 3;
  typeName: 'commit' | 'tree' | 'blob';
  body: Buffer;
  loose: Buffer;
};

type TreeDir = {
  files: Map<string, GitObject>;
  dirs: Map<string, TreeDir>;
};

function createGitObject(typeName: 'commit' | 'tree' | 'blob', typeCode: 1 | 2 | 3, body: Buffer, objects: Map<string, GitObject>): GitObject {
  const store = Buffer.concat([Buffer.from(`${typeName} ${body.length}\0`, 'utf8'), body]);
  const shaBytes = createHash('sha1').update(store).digest();
  const sha = shaBytes.toString('hex');
  const existing = objects.get(sha);
  if (existing) return existing;
  const created: GitObject = { sha, shaBytes, typeCode, typeName, body, loose: deflateSync(store) };
  objects.set(sha, created);
  return created;
}

function buildTreeObject(dir: TreeDir, objects: Map<string, GitObject>): GitObject {
  const entries: Array<{ sortKey: Buffer; mode: string; name: string; shaBytes: Buffer }> = [];
  for (const [name, blob] of dir.files) {
    entries.push({ sortKey: Buffer.from(name, 'utf8'), mode: '100644', name, shaBytes: blob.shaBytes });
  }
  for (const [name, subDir] of dir.dirs) {
    const tree = buildTreeObject(subDir, objects);
    entries.push({ sortKey: Buffer.from(`${name}/`, 'utf8'), mode: '40000', name, shaBytes: tree.shaBytes });
  }
  entries.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey));

  const chunks: Buffer[] = [];
  for (const entry of entries) {
    chunks.push(Buffer.from(`${entry.mode} ${entry.name}\0`, 'utf8'), entry.shaBytes);
  }
  return createGitObject('tree', 2, Buffer.concat(chunks), objects);
}

function encodePackObjectHeader(typeCode: number, size: number): Buffer {
  const bytes: number[] = [];
  let remaining = size;
  let first = ((remaining & 0x0f) | ((typeCode & 0x07) << 4));
  remaining >>>= 4;
  if (remaining > 0) first |= 0x80;
  bytes.push(first);
  while (remaining > 0) {
    let next = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining > 0) next |= 0x80;
    bytes.push(next);
  }
  return Buffer.from(bytes);
}

/** Build a deterministic, single-commit read-only Git repository in memory for `/plugin.git`. */
export function buildPluginGitRepo(origin: string, version = projectVersion): PluginGitRepo {
  const files = collectPluginFiles(origin, version);
  const objects = new Map<string, GitObject>();
  const rootDir: TreeDir = { files: new Map(), dirs: new Map() };

  for (const file of files) {
    const segments = file.path.split('/');
    let current = rootDir;
    for (let i = 0; i < segments.length - 1; i++) {
      const part = segments[i]!;
      let child = current.dirs.get(part);
      if (!child) {
        child = { files: new Map(), dirs: new Map() };
        current.dirs.set(part, child);
      }
      current = child;
    }
    const blob = createGitObject('blob', 3, file.data, objects);
    current.files.set(segments.at(-1)!, blob);
  }

  const rootTree = buildTreeObject(rootDir, objects);
  const commitBody = Buffer.from(
    `tree ${rootTree.sha}\n` +
    `author ${GIT_AUTHOR}\n` +
    `committer ${GIT_AUTHOR}\n\n` +
    `Remote.Command plugin v${version}\n`,
    'utf8'
  );
  const commit = createGitObject('commit', 1, commitBody, objects);

  const objectList = [...objects.values()];
  const packHeader = Buffer.allocUnsafe(12);
  packHeader.write('PACK', 0, 'ascii');
  packHeader.writeUInt32BE(2, 4);
  packHeader.writeUInt32BE(objectList.length, 8);

  const packChunks: Buffer[] = [packHeader];
  for (const obj of objectList) {
    packChunks.push(encodePackObjectHeader(obj.typeCode, obj.body.length), deflateSync(obj.body));
  }
  const packPayload = Buffer.concat(packChunks);
  const packTrailer = createHash('sha1').update(packPayload).digest();

  const looseObjects = new Map<string, Buffer>();
  for (const [sha, obj] of objects) {
    looseObjects.set(sha, obj.loose);
  }

  return {
    commitSha: commit.sha,
    packfile: Buffer.concat([packPayload, packTrailer]),
    looseObjects
  };
}

/** Encode a single Git pkt-line record. */
export function encodePktLine(payload: string | Buffer): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const len = (body.length + 4).toString(16).padStart(4, '0');
  return Buffer.concat([Buffer.from(len, 'ascii'), body]);
}

/** Build the Git Smart HTTP ref advertisement response for `GET /plugin.git/info/refs?service=git-upload-pack`. */
export function buildInfoRefsSmartResponse(repo: PluginGitRepo, version = projectVersion): Buffer {
  const caps = `multi_ack_detailed side-band-64k side-band ofs-delta shallow no-progress include-tag symref=HEAD:refs/heads/main agent=remote-command/${version}`;
  return Buffer.concat([
    encodePktLine('# service=git-upload-pack\n'),
    Buffer.from('0000', 'ascii'),
    encodePktLine(`${repo.commitSha} HEAD\0${caps}\n`),
    encodePktLine(`${repo.commitSha} refs/heads/main\n`),
    Buffer.from('0000', 'ascii')
  ]);
}

/** Parse a `git-upload-pack` request body and return the NAK + packfile response (with optional shallow/sideband). */
export function buildUploadPackResponse(repo: PluginGitRepo, requestBody: Buffer): Buffer {
  let sideband64k = false;
  let sideband = false;
  let hasDeepen = false;
  let hasDone = false;
  let offset = 0;

  while (offset + 4 <= requestBody.length) {
    const header = requestBody.subarray(offset, offset + 4).toString('ascii');
    if (header === '0000' || header === '0001' || header === '0002') {
      offset += 4;
      continue;
    }
    const len = Number.parseInt(header, 16);
    if (!Number.isFinite(len) || len < 4 || offset + len > requestBody.length) {
      break;
    }
    const line = requestBody.subarray(offset + 4, offset + len).toString('utf8').replace(/\r?\n$/, '');
    offset += len;

    if (line.startsWith('want ')) {
      const tokens = line.split(/\s+/);
      if (tokens.includes('side-band-64k')) sideband64k = true;
      if (tokens.includes('side-band')) sideband = true;
    } else if (line.startsWith('deepen ')) {
      hasDeepen = true;
    } else if (line === 'done') {
      hasDone = true;
    }
  }

  const responseChunks: Buffer[] = [];
  if (hasDeepen) {
    responseChunks.push(encodePktLine(`shallow ${repo.commitSha}\n`), Buffer.from('0000', 'ascii'));
  }
  if (!hasDone) {
    if (!hasDeepen) responseChunks.push(encodePktLine('NAK\n'));
    return Buffer.concat(responseChunks);
  }
  responseChunks.push(encodePktLine('NAK\n'));

  if (sideband64k || sideband) {
    const chunkSize = sideband64k ? 65500 : 995;
    for (let pos = 0; pos < repo.packfile.length; pos += chunkSize) {
      const slice = repo.packfile.subarray(pos, pos + chunkSize);
      responseChunks.push(encodePktLine(Buffer.concat([Buffer.from([0x01]), slice])));
    }
    responseChunks.push(Buffer.from('0000', 'ascii'));
  } else {
    responseChunks.push(repo.packfile);
  }

  return Buffer.concat(responseChunks);
}
