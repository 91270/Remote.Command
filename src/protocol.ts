import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';

export const secret = () => randomBytes(32).toString('base64url');
export const hash = (s: string) => createHash('sha256').update(s).digest('base64url');
export const match = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
export const uuid = z.uuid();
export const agentClientId = 'remote-command-agent';
export const { version: projectVersion } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
export const semverVersion = z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/).max(32);

export type ParsedSemver = { major: number; minor: number; patch: number; prerelease: string | null };
export type VersionStatus = 'current' | 'patch_behind' | 'minor_or_major_behind' | 'ahead' | 'unknown';

/** Parse a Semver string into numeric major/minor/patch and optional prerelease tag. */
export function parseSemver(version: string | null | undefined): ParsedSemver | null {
  if (typeof version !== 'string') return null;
  const trimmed = version.trim();
  const matchResult = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(trimmed);
  if (!matchResult) return null;
  return {
    major: Number(matchResult[1]),
    minor: Number(matchResult[2]),
    patch: Number(matchResult[3]),
    prerelease: matchResult[4] ?? null
  };
}

function comparePrerelease(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const aParts = a.split('.');
  const bParts = b.split('.');
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const left = aParts[i];
    const right = bParts[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const leftNum = /^\d+$/.test(left);
    const rightNum = /^\d+$/.test(right);
    if (leftNum && rightNum) {
      const diff = Number(left) - Number(right);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (leftNum !== rightNum) {
      return leftNum ? -1 : 1;
    } else if (left !== right) {
      return left > right ? 1 : -1;
    }
  }
  return 0;
}

/** Compare two Semver strings; returns -1, 0, 1, or null if either is invalid. */
export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

/** Classify Agent version relative to Gateway version. */
export function evaluateVersionStatus(
  agentVersion: string | null | undefined,
  gatewayVersion: string | null | undefined
): VersionStatus {
  const pa = parseSemver(agentVersion);
  const pb = parseSemver(gatewayVersion);
  if (!pa || !pb) return 'unknown';
  const cmp = compareSemver(agentVersion!, gatewayVersion!);
  if (cmp === null) return 'unknown';
  if (cmp === 0) return 'current';
  if (cmp > 0) return 'ahead';
  if (pa.major !== pb.major || pa.minor !== pb.minor) return 'minor_or_major_behind';
  return 'patch_behind';
}
export const operations = {
  disconnect: z.strictObject({}),
  dc_call: z.strictObject({ tool: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/), arguments: z.record(z.string(), z.unknown()) }),
  dc_resource: z.strictObject({ uri: z.string().min(1).max(1024) })
};
export const names = Object.keys(operations) as Op[];
export type Op = keyof typeof operations;
export const capabilities = ['read', 'write', 'exec'] as const;
export type Capability = typeof capabilities[number];
export const approvalModes = ['client', 'exec-only', 'strict'] as const;
export type ApprovalMode = typeof approvalModes[number];
export const remoteApprovalModes = ['full', 'smart', 'ask'] as const;
export type RemoteApprovalMode = typeof remoteApprovalModes[number];
export function needsLocalApproval(mode: ApprovalMode, cap: Capability): boolean {
  if (mode === 'client') return false;
  if (mode === 'exec-only') return cap === 'exec';
  return cap !== 'read';
}

const subcommandCLIs = new Set([
  'git', 'npm', 'pnpm', 'yarn', 'npx', 'docker', 'kubectl', 'cargo', 'go',
  'brew', 'systemctl', 'launchctl', 'gh', 'uv', 'pip', 'pip3', 'python', 'python3', 'node'
]);

/** Extract a conservative command prefix for remembered Smart approvals; rejects shell chaining, pipes, redirects, and quotes. */
export function extractSafeCommandPrefix(command: string): string | null {
  if (typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (/[;&|`$><\r\n\0"'\\]/.test(trimmed)) return null;
  const parts = trimmed.split(/\s+/);
  const first = parts[0];
  if (!first || !/^[A-Za-z0-9._/@:-]+$/.test(first)) return null;
  const baseName = first.includes('/') ? first.slice(first.lastIndexOf('/') + 1) : first;
  if (subcommandCLIs.has(baseName) && parts[1] && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(parts[1])) {
    return `${first} ${parts[1]}`;
  }
  return first;
}

export type ApprovalRuleCandidate = {
  kind: 'tool' | 'command_prefix';
  pattern: string;
  label: string;
};

/** Describe a domain-agnostic remembered rule candidate for Smart mode, or null if this action cannot be remembered. */
export function describeApprovalRuleCandidate(op: Op, args: Record<string, unknown> = {}): ApprovalRuleCandidate | null {
  if (op !== 'dc_call') return null;
  const tool = typeof args.tool === 'string' ? args.tool : '';
  const toolArgs = (args.arguments && typeof args.arguments === 'object' ? args.arguments : {}) as Record<string, unknown>;
  if (!tool) return null;
  let cap: Capability;
  try {
    cap = dcCapability(tool, toolArgs);
  } catch {
    return null;
  }
  if (cap === 'write') {
    return { kind: 'tool', pattern: tool, label: `工具 ${tool}` };
  }
  if (tool === 'start_process') {
    const command = typeof toolArgs.command === 'string' ? toolArgs.command : '';
    const prefix = extractSafeCommandPrefix(command);
    if (!prefix) return null;
    return { kind: 'command_prefix', pattern: prefix, label: `命令前缀 ${prefix}` };
  }
  return null;
}
export function capability(op: Op, args: Record<string, unknown> = {}): Capability {
  if (op === 'dc_call') return dcCapability(String(args.tool), (args.arguments ?? {}) as Record<string, unknown>);
  return op === 'dc_resource' ? 'read' : 'exec';
}
export function dcCapability(tool: string, args: Record<string, unknown> = {}): Capability {
  if (['start_process', 'interact_with_process', 'force_terminate', 'kill_process', 'give_feedback_to_desktop_commander'].includes(tool) ||
      ['read_file', 'read_multiple_files'].includes(tool) && args.isUrl === true) return 'exec';
  if (['write_file', 'write_pdf', 'create_directory', 'move_file', 'edit_block', 'set_config_value'].includes(tool)) return 'write';
  const readTools = ['get_config', 'read_file', 'read_multiple_files', 'list_directory', 'start_search', 'get_more_search_results',
    'stop_search', 'list_searches', 'get_file_info', 'read_process_output', 'list_sessions', 'list_processes',
    'get_usage_stats', 'get_recent_tool_calls'];
  if (!readTools.includes(tool)) throw new Error('Unknown Desktop Commander tool.');
  return 'read';
}
export const coreResult = CallToolResultSchema.refine(value => JSON.stringify(value).length <= 4 * 1024 * 1024,
  'Result exceeds 4 MiB. Read a smaller range or fewer pages.');
export const catalog = z.object({
  tools: z.array(z.object({ name: z.string().max(80), description: z.string().max(24000).optional(),
    inputSchema: z.record(z.string(), z.unknown()), annotations: z.record(z.string(), z.unknown()).optional(),
    _meta: z.record(z.string(), z.unknown()).optional() }).passthrough()).max(40),
  resources: z.array(z.object({ uri: z.string().max(1024), name: z.string().max(128), mimeType: z.string().optional(),
    _meta: z.record(z.string(), z.unknown()).optional() }).passthrough()).max(16)
});
export type Catalog = z.infer<typeof catalog>;
export const live = ['dispatched', 'awaiting_approval', 'running'] as const;
export const terminal = ['succeeded', 'failed', 'denied', 'cancelled', 'timed_out', 'interrupted'] as const;
export const update = z.strictObject({
  id: uuid, seq: z.number().int().positive(), status: z.enum(['awaiting_approval', 'running', ...terminal]),
  output: z.string().max(40000).optional(), result: coreResult.optional(), boot: uuid.optional()
});
export type Update = z.infer<typeof update>;
export const work = z.strictObject({ id: uuid, op: z.enum(names as [Op, ...Op[]]), args: z.record(z.string(), z.unknown()) });
export type Work = z.infer<typeof work>;
export const maxBody = 40 * 1024 * 1024;
export const maxMcpBody = 2 * 1024 * 1024;
export const maxSyncBatchBytes = 4 * 1024 * 1024;
export const maxActive = 4;
export const maxWaiting = 64;
export const maxUserActive = 8;
export const maxUserWaiting = 128;
export const approvalMs = 300_000;
export const offlineMs = 15_000;
export const defaultLongPollMs = 25_000;
export const maxLongPollMs = 30_000;
export const defaultSyncWaitMs = 15_000;
export const maxSyncWaitMs = 55_000;
export const defaultTaskLeaseMs = 6 * 60_000;
export const maxTaskLifetimeMs = 60 * 60_000;
export const devicePolicy = z.strictObject({
  workspace: z.string().min(1).max(512),
  allowedDirectories: z.array(z.string().min(1).max(512)).max(32),
  blockedCommandsCount: z.number().int().min(0).max(10000),
  blockedCommandsPreview: z.array(z.string().min(1).max(64)).max(64),
  capabilities: z.array(z.enum(capabilities)).min(1).max(3),
  approvalMode: z.enum(approvalModes).optional()
});
export type DevicePolicy = z.infer<typeof devicePolicy>;
export const sync = z.strictObject({
  boot: uuid,
  platform: z.enum(['darwin', 'win32', 'linux']),
  updates: z.array(update).max(8),
  catalog: catalog.optional(),
  ready: z.boolean().optional(),
  waitMs: z.number().int().min(0).max(maxLongPollMs).optional(),
  policy: devicePolicy.optional(),
  agentVersion: semverVersion.optional(),
  appliedPolicyRevision: z.number().int().nonnegative().optional()
});
export const syncReply = z.strictObject({
  jobs: z.array(work).max(8),
  cancel: z.array(uuid).max(8),
  ack: z.array(uuid).max(8),
  approvalMode: z.enum(approvalModes).optional(),
  capabilities: z.array(z.enum(capabilities)).min(1).max(3).optional(),
  deviceName: z.string().max(128).optional(),
  userEmail: z.string().max(256).optional(),
  gatewayVersion: semverVersion.optional(),
  policyRevision: z.number().int().positive().optional()
});
export const clip = (s: string) => s.length > 39000 ? s.slice(0, 39000) + '\n[output truncated]' : s;
export const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

export function endpoint(s: string, allowLoopback = false): URL {
  const url = new URL(s);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !(allowLoopback && url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
    throw new Error('Use a bare HTTPS origin; plaintext is only available for explicit loopback tests.');
  }
  return url;
}
