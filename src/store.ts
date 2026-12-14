import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { hash, secret, uuid, offlineMs, approvalMs, maxActive, maxWaiting, maxUserActive, maxUserWaiting, defaultTaskLeaseMs, maxTaskLifetimeMs, terminal, capability, capabilities, names, approvalModes, remoteApprovalModes, describeApprovalRuleCandidate, evaluateVersionStatus, extractToolPaths, isPathLexicallyOutside, devicePolicy, projectVersion, type ApprovalMode, type RemoteApprovalMode, type Op, type Update, type Capability, type Catalog, type DevicePolicy, type SyncAckOutcome } from './protocol.js';

const day = 86400000;
const SCHEMA_VERSION = 5;
export const DEFAULT_FREE_MONTHLY_QUOTA = 10000;
export const redeemTiers = ['monthly', 'quarterly', 'yearly', 'lifetime'] as const;
export type RedeemTier = (typeof redeemTiers)[number];
const tierDurationDays: Record<RedeemTier, number | null> = {
  monthly: 30,
  quarterly: 90,
  yearly: 365,
  lifetime: null
};
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function utcMonthKey(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function generateProCode(): string {
  const bytes = randomBytes(15);
  let chars = '';
  for (let i = 0; i < 15; i++) chars += CODE_ALPHABET[bytes[i]! & 31]!;
  return `PRO-${chars.slice(0, 5)}-${chars.slice(5, 10)}-${chars.slice(10, 15)}`;
}
const liveSql = "('dispatched','awaiting_approval','running')";
const outstandingSql = "('queued','dispatched','awaiting_approval','running')";
const doneSql = "('succeeded','failed','denied','cancelled','timed_out','interrupted')";
const failedSql = "('failed','timed_out','interrupted')";
const deniedOrCancelledSql = "('denied','cancelled')";
const operationPlaceholders = names.map(() => '?').join(',');
const normalizeApprovalMode = (raw: unknown): ApprovalMode =>
  typeof raw === 'string' && approvalModes.some(m => m === raw) ? (raw as ApprovalMode) : 'client';
const normalizeRemoteApprovalMode = (raw: unknown): RemoteApprovalMode =>
  typeof raw === 'string' && remoteApprovalModes.some(m => m === raw) ? (raw as RemoteApprovalMode) : 'full';
function parseDeviceCaps(raw: unknown): Capability[] | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 3) return undefined;
    return parsed.every(item => typeof item === 'string' && capabilities.some(c => c === item))
      ? (parsed as Capability[])
      : undefined;
  } catch {
    return undefined;
  }
}
export type DevicePolicySummary = DevicePolicy & { updatedAt: string | null };
function parseDevicePolicy(raw: unknown): DevicePolicy | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = devicePolicy.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function inspectTaskWorkspaceAccess(
  devPolicyJson: unknown,
  platform: unknown,
  op: Op,
  args: Record<string, unknown>
): { paths: string[]; outsideWorkspace: boolean } {
  const paths = extractToolPaths(op, args);
  if (paths.length === 0) return { paths, outsideWorkspace: false };
  const policy = parseDevicePolicy(devPolicyJson);
  const trustedDirs = policy ? [policy.workspace, ...policy.allowedDirectories] : [];
  const plat = typeof platform === 'string' ? platform : 'linux';
  const outsideWorkspace = paths.some(p => isPathLexicallyOutside(p, trustedDirs, plat));
  return { paths, outsideWorkspace };
}

type DeviceRow = {
  id: string; user_id: string | null; name: string; credential: string; caps: string;
  approval_mode?: string | null;
  remote_approval_mode?: string | null;
  policy_revision?: number | null;
  synced_policy_revision?: number | null;
  policy?: string | null;
  policy_updated_at?: number | null;
  agent_version?: string | null;
  boot: string | null; seen: number | null; last_seen: number | null; platform: string | null; revoked: number;
};
export type DeviceApprovalRule = {
  id: string;
  kind: 'tool' | 'command_prefix';
  pattern: string;
  createdAt: string;
};
type TaskRow = {
  id: string; user_id: string | null; device: string; op: Op; args: string; status: string; boot: string | null;
  created: number; changed: number; deadline: number; cancel: number; output: string | null; seq: number;
  mcp_result: string | null; tool_name: string | null; duration_ms?: number | null;
  payload_purged?: number | null; payload_purged_at?: number | null;
  outcome_reason?: string | null; result_recovered?: number | null;
  approval_source?: string | null; approval_digest?: string | null; approval_expires_at?: number | null;
};
export type TaskOutcome = {
  certainty: 'pending' | 'known' | 'uncertain';
  execution: 'not_started' | 'in_progress' | 'executed' | 'not_executed' | 'unknown';
  recoverable: boolean;
  recovered: boolean;
  reason?: string;
  advisory?: string;
};
const provisionalInterruptReasons = new Set(['disconnected', 'lease_expired', 'agent_restarted']);
function inferInterruptReason(t: Pick<TaskRow, 'outcome_reason' | 'output'>): string {
  if (t.outcome_reason) return String(t.outcome_reason);
  const out = t.output ?? '';
  if (out.includes('unavailable on the current Agent')) return 'unsupported_operation';
  if (out.includes('restarted')) return 'agent_restarted';
  if (out.includes('not received')) return 'lease_expired';
  if (out.includes('disconnected')) return 'disconnected';
  if (out.includes('Cancellation')) return 'cancelled_mid_flight';
  if (out.includes('revoked')) return 'device_revoked';
  if (out.includes('restored')) return 'database_restored';
  return 'interrupted';
}
export function describeTaskOutcome(
  t: Pick<TaskRow, 'status' | 'output' | 'outcome_reason' | 'result_recovered'>
): TaskOutcome {
  const recovered = Boolean(t.result_recovered);
  if (t.status === 'queued') {
    return { certainty: 'pending', execution: 'not_started', recoverable: false, recovered: false };
  }
  if (t.status === 'dispatched' || t.status === 'awaiting_approval' || t.status === 'running') {
    return { certainty: 'pending', execution: 'in_progress', recoverable: false, recovered: false };
  }
  if (t.status === 'succeeded' || t.status === 'failed') {
    return { certainty: 'known', execution: 'executed', recoverable: false, recovered };
  }
  if (t.status === 'denied' || t.status === 'cancelled') {
    return {
      certainty: 'known',
      execution: 'not_executed',
      recoverable: false,
      recovered,
      ...(t.outcome_reason ? { reason: String(t.outcome_reason) } : {})
    };
  }
  if (t.status === 'timed_out') {
    return {
      certainty: 'known',
      execution: 'not_executed',
      recoverable: false,
      recovered: false,
      reason: t.outcome_reason ? String(t.outcome_reason) : 'queued_expired'
    };
  }
  const reason = inferInterruptReason(t);
  if (reason === 'unsupported_operation') {
    return { certainty: 'known', execution: 'not_executed', recoverable: false, recovered: false, reason };
  }
  const recoverable = reason === 'disconnected' || reason === 'lease_expired';
  const advisory = recoverable
    ? 'Device disconnected before reporting the result. The operation may have already run and will NOT be replayed automatically. If the Agent buffered the result locally, it will recover automatically upon reconnection; otherwise check the target file or task state on the device before retrying.'
    : reason === 'agent_restarted'
      ? 'Agent restarted before reporting the result. The operation may have already run and is NOT replayed automatically. Check the target file, directory, or task state on the device before retrying.'
      : 'The operation was interrupted mid-flight and its outcome is uncertain. It will NOT be replayed automatically. Check the target file, directory, or task state on the device before retrying.';
  return { certainty: 'uncertain', execution: 'unknown', recoverable, recovered: false, reason, advisory };
}
export type MonthlySoftQuotaStatus = {
  limit: number;
  used: number;
  percent: number;
  warningThresholdPercent: 80;
  status: 'ok' | 'warning' | 'exceeded';
  warning: boolean;
  blocking: false;
  resetAt: string;
  message?: string;
};
export type UsageAnalytics = {
  summary: {
    monthCalls: number;
    last30dCalls: number;
    dailyAverageMonth: number;
    terminalCalls30d: number;
    succeededCalls30d: number;
    failedCalls30d: number;
    deniedOrCancelledCalls30d: number;
    successRate30d: number | null;
    avgDurationMs30d: number | null;
    activeTasks: number;
    resetAt: string;
  };
  monthlyTrend: { month: string; label: string; calls: number; succeeded: number; failed: number }[];
  dailyTrend: { date: string; label: string; calls: number; succeeded: number; failed: number }[];
  topTools: { toolName: string; calls: number; succeeded: number; failed: number; successRate: number | null; avgDurationMs: number | null }[];
  deviceDistribution: {
    deviceId: string;
    deviceName: string | null;
    revoked: boolean;
    deleted: boolean;
    calls: number;
    succeeded: number;
    failed: number;
    successRate: number | null;
    avgDurationMs: number | null;
    sharePercent: number;
  }[];
  statusBreakdown30d: Record<string, number>;
  generatedAt: string;
};
export type PlanQuotaStatus = {
  plan: 'free' | 'pro';
  planExpiresAt: string | null;
  month: string;
  used: number;
  limit: number | null;
  remaining: number | null;
  percent: number;
  status: 'unlimited' | 'ok' | 'warning' | 'exceeded';
  warning: boolean;
  exceeded: boolean;
  resetAt: string;
};
export type RedeemHistoryRecord = {
  id: number;
  codePrefix: string;
  tier: RedeemTier;
  durationDays: number | null;
  previousPlan: 'free' | 'pro';
  newPlan: 'free' | 'pro';
  newExpiresAt: string | null;
  redeemedAt: string;
};
export type RedeemResult =
  | { status: 'ok'; tier: RedeemTier; durationDays: number | null; planQuota: PlanQuotaStatus }
  | { status: 'invalid' | 'revoked' | 'expired' | 'exhausted' | 'already_redeemed' | 'already_lifetime' | 'user_not_found' };

export function evaluateMonthlySoftQuota(
  monthlyCalls: number,
  limit: number | null | undefined,
  now = Date.now()
): MonthlySoftQuotaStatus | null {
  if (limit === null || limit === undefined || !Number.isSafeInteger(limit) || limit <= 0) return null;
  const d = new Date(now);
  const resetAt = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
  const used = Math.max(0, Math.floor(monthlyCalls));
  const exceeded = used >= limit;
  const percent = exceeded ? Math.round((used / limit) * 100) : Math.min(99, Math.round((used / limit) * 100));
  const warning = used / limit >= 0.8;
  const status: MonthlySoftQuotaStatus['status'] = exceeded ? 'exceeded' : warning ? 'warning' : 'ok';
  const message = status === 'exceeded'
    ? `Monthly call usage (${used}/${limit}, ${percent}%) reached the configured soft quota. Self-hosted calls are not blocked; resets at ${resetAt}.`
    : status === 'warning'
      ? `Monthly call usage (${used}/${limit}, ${percent}%) reached the 80% soft quota warning threshold. Self-hosted calls are not blocked; resets at ${resetAt}.`
      : undefined;
  return {
    limit,
    used,
    percent,
    warningThresholdPercent: 80,
    status,
    warning,
    blocking: false,
    resetAt,
    ...(message ? { message } : {})
  };
}
export type RegistrationMode = 'invite_only' | 'open' | 'closed';
export type StoreHooks = {
  isDeviceConnected?: (deviceId: string, boot?: string | null) => boolean;
  onDeviceWake?: (deviceId: string) => void;
  onDeviceOffline?: (deviceId: string) => void;
  onTaskEvent?: (taskId: string) => void;
};
export type StoreLimits = {
  maxUserActive?: number;
  maxUserWaiting?: number;
  taskLeaseMs?: number;
  maxTaskLifetimeMs?: number;
  defaultResultTtlMinutes?: number;
};
export type StoreOptions = {
  hooks?: StoreHooks;
  limits?: StoreLimits;
  now?: () => number;
};
export type UserRecord = {
  id: string;
  username: string | null;
  email: string | null;
  role: 'admin' | 'user';
  status: 'active' | 'disabled';
  displayName: string | null;
  avatarUrl: string | null;
  plan: 'free' | 'pro';
  planExpiresAt: number | null;
  customMonthlyQuota: number | null;
};
export type RegisteredOAuthClient = {
  clientId: string;
  clientSecretHash: string;
  clientName: string | null;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: string;
  scope: string | null;
  createdAt: number;
  lastUsedAt: number | null;
};
export type AuthorizedOAuthClient = {
  clientId: string;
  clientName: string;
  redirectOrigins: string[];
  authorizedAt: string | null;
  lastActiveAt: string | null;
  expiresAt: string;
  activeSessions: number;
};
export type PendingDeviceEnrollment = {
  deviceId: string;
  deviceName: string;
  status: 'approved';
  expiresAt: string;
};
export type StoreStorageStats = {
  ok: boolean;
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
  totalBytes: number;
  journalMode: string;
};
export type DeviceOnboardingSummary = {
  firstSucceededAt: string | null;
  firstSucceededTool: string | null;
  lastCall: {
    taskId: string;
    tool: string;
    op: string;
    status: string;
    at: string;
    errorSummary: string | null;
  } | null;
};
export type AuthRecord = { digest: string; kind: string; expires: number; data: Record<string, unknown> };

function sanitizeOnboardingErrorSummary(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const firstLine = raw
    .split(/\r?\n/)
    .map(line => line.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim())
    .find(Boolean);
  if (!firstLine) return null;
  return firstLine.length > 200 ? firstLine.slice(0, 197) + '...' : firstLine;
}

function mapUser(row: Record<string, unknown>): UserRecord {
  return {
    id: String(row.id),
    username: row.username ? String(row.username) : null,
    email: row.email ? String(row.email) : null,
    role: row.role === 'admin' ? 'admin' : 'user',
    status: row.status === 'disabled' ? 'disabled' : 'active',
    displayName: row.display_name ? String(row.display_name) : null,
    avatarUrl: row.avatar_url ? String(row.avatar_url) : null,
    plan: row.plan === 'pro' ? 'pro' : 'free',
    planExpiresAt: row.plan_expires_at ? Number(row.plan_expires_at) : null,
    customMonthlyQuota: row.custom_monthly_quota !== null && row.custom_monthly_quota !== undefined ? Number(row.custom_monthly_quota) : null
  };
}

export class Store {
  readonly db: DatabaseSync;
  private readonly dbPath: string;
  private readonly liveSeen = new Map<string, { seen: number; boot: string; platform: string; agentVersion: string | null; dirty: boolean }>();
  private readonly liveOAuthActivity = new Map<string, { at: number; flushedAt: number; digest?: string }>();
  private readonly hooks: StoreHooks;
  private readonly maxUserActive: number;
  private readonly maxUserWaiting: number;
  private readonly taskLeaseMs: number;
  private readonly maxTaskLifetimeMs: number;
  private readonly defaultResultTtlMinutes: number;
  private readonly nowFn: () => number;
  private readonly stmtDeviceByToken: ReturnType<DatabaseSync['prepare']>;
  private readonly stmtAuthByDigestKind: ReturnType<DatabaseSync['prepare']>;
  private readonly stmtAuthByDigestAny: ReturnType<DatabaseSync['prepare']>;
  private readonly stmtSyncFastDev: ReturnType<DatabaseSync['prepare']>;
  private readonly stmtSyncFastWork: ReturnType<DatabaseSync['prepare']>;

  private oauthActivityKey(userId: string, clientId: string): string {
    return `${userId}\0${clientId}`;
  }

  constructor(file: string, options?: StoreOptions) {
    this.hooks = options?.hooks ?? {};
    this.maxUserActive = Math.max(1, options?.limits?.maxUserActive ?? maxUserActive);
    this.maxUserWaiting = Math.max(1, options?.limits?.maxUserWaiting ?? maxUserWaiting);
    this.taskLeaseMs = Math.max(1000, options?.limits?.taskLeaseMs ?? defaultTaskLeaseMs);
    this.maxTaskLifetimeMs = Math.max(this.taskLeaseMs, options?.limits?.maxTaskLifetimeMs ?? maxTaskLifetimeMs);
    this.defaultResultTtlMinutes = options?.limits?.defaultResultTtlMinutes ?? 30;
    this.nowFn = options?.now ?? (() => Date.now());
    this.dbPath = file;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000; PRAGMA journal_size_limit = 67108864;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, user_id TEXT, name TEXT NOT NULL, credential TEXT UNIQUE NOT NULL,
        caps TEXT NOT NULL, approval_mode TEXT NOT NULL DEFAULT 'client', remote_approval_mode TEXT NOT NULL DEFAULT 'full',
        policy_revision INTEGER NOT NULL DEFAULT 1, synced_policy_revision INTEGER NOT NULL DEFAULT 0,
        policy TEXT, policy_updated_at INTEGER, agent_version TEXT, boot TEXT, seen INTEGER, last_seen INTEGER, platform TEXT, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS retired_boots (device TEXT NOT NULL, boot TEXT NOT NULL, PRIMARY KEY(device, boot));
      CREATE TABLE IF NOT EXISTS invites (digest TEXT PRIMARY KEY, user_id TEXT, name TEXT NOT NULL, caps TEXT NOT NULL,
        approval_mode TEXT NOT NULL DEFAULT 'client', remote_approval_mode TEXT NOT NULL DEFAULT 'full', expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS device_approval_rules (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        pattern TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(device_id, kind, pattern)
      );
      CREATE INDEX IF NOT EXISTS device_approval_rules_device ON device_approval_rules(device_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, user_id TEXT, device TEXT NOT NULL, op TEXT NOT NULL, args TEXT NOT NULL,
        status TEXT NOT NULL, boot TEXT, created INTEGER NOT NULL, changed INTEGER NOT NULL, deadline INTEGER NOT NULL,
        cancel INTEGER NOT NULL DEFAULT 0, output TEXT, seq INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS task_dispatch ON tasks(device, status, created);
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, user_id TEXT, at INTEGER NOT NULL, event TEXT NOT NULL, details TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS audit_retention ON audit(at);
      CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auth (digest TEXT PRIMARY KEY, kind TEXT NOT NULL, expires INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS auth_expiry ON auth(expires);
      CREATE TABLE IF NOT EXISTS device_catalog (device TEXT PRIMARY KEY, catalog TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE, email TEXT UNIQUE,
        role TEXT NOT NULL DEFAULT 'user', status TEXT NOT NULL DEFAULT 'active', display_name TEXT, avatar_url TEXT,
        plan TEXT NOT NULL DEFAULT 'free', plan_expires_at INTEGER, custom_monthly_quota INTEGER,
        created_at INTEGER NOT NULL, last_login_at INTEGER);
      CREATE TABLE IF NOT EXISTS user_identities (provider TEXT NOT NULL, provider_sub TEXT NOT NULL,
        user_id TEXT NOT NULL, email TEXT, created_at INTEGER NOT NULL,
        PRIMARY KEY(provider, provider_sub), FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS oauth_clients (client_id TEXT PRIMARY KEY, client_secret_hash TEXT NOT NULL,
        client_name TEXT, redirect_uris TEXT NOT NULL, grant_types TEXT NOT NULL, response_types TEXT NOT NULL,
        token_endpoint_auth_method TEXT NOT NULL, scope TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS registration_invites (code_hash TEXT PRIMARY KEY, code_prefix TEXT NOT NULL, note TEXT,
        max_uses INTEGER NOT NULL DEFAULT 1, used_count INTEGER NOT NULL DEFAULT 0, expires_at INTEGER,
        created_by TEXT NOT NULL, created_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS usage_events (task_id TEXT PRIMARY KEY, user_id TEXT, device_id TEXT NOT NULL,
        tool_name TEXT NOT NULL, op TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
        finished_at INTEGER, duration_ms INTEGER);
      CREATE TABLE IF NOT EXISTS usage_monthly (user_id TEXT NOT NULL, month TEXT NOT NULL,
        billable_calls INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
        PRIMARY KEY(user_id, month));
      CREATE TABLE IF NOT EXISTS redeem_codes (code_hash TEXT PRIMARY KEY, code_prefix TEXT NOT NULL,
        plan TEXT NOT NULL DEFAULT 'pro', tier TEXT NOT NULL, duration_days INTEGER, note TEXT,
        max_uses INTEGER NOT NULL DEFAULT 1, used_count INTEGER NOT NULL DEFAULT 0, expires_at INTEGER,
        revoked INTEGER NOT NULL DEFAULT 0, created_by TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS redeem_redemptions (id INTEGER PRIMARY KEY, code_hash TEXT NOT NULL,
        code_prefix TEXT NOT NULL, user_id TEXT NOT NULL, tier TEXT NOT NULL, duration_days INTEGER,
        previous_plan TEXT NOT NULL, new_plan TEXT NOT NULL, new_expires_at INTEGER, redeemed_at INTEGER NOT NULL,
        UNIQUE(code_hash, user_id));`);
    this.migrate();
    this.stmtDeviceByToken = this.db.prepare('SELECT * FROM devices WHERE credential=? AND revoked=0');
    this.stmtAuthByDigestKind = this.db.prepare('SELECT digest,kind,expires,data FROM auth WHERE digest=? AND kind=? AND expires>?');
    this.stmtAuthByDigestAny = this.db.prepare('SELECT digest,kind,expires,data FROM auth WHERE digest=? AND expires>?');
    this.stmtSyncFastDev = this.db.prepare('SELECT boot,revoked,caps,approval_mode,policy_revision,synced_policy_revision FROM devices WHERE id=?');
    this.stmtSyncFastWork = this.db.prepare(`SELECT 1 FROM tasks WHERE device=? AND status IN ${outstandingSql} LIMIT 1`);
  }

  private ensureColumn(table: string, name: string, definition: string) {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some(column => column.name === name)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
      return true;
    }
    return false;
  }

  private migrate() {
    this.tx(() => {
      const currentVersion = Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version ?? 0);

      // Idempotent column checks (also supports upgrade tests that drop columns)
      this.ensureColumn('tasks', 'mcp_result', 'TEXT');
      this.ensureColumn('tasks', 'tool_name', 'TEXT');
      this.ensureColumn('tasks', 'background', 'INTEGER NOT NULL DEFAULT 0');
      this.ensureColumn('tasks', 'user_id', 'TEXT');
      this.ensureColumn('tasks', 'duration_ms', 'INTEGER');
      this.ensureColumn('tasks', 'payload_purged', 'INTEGER NOT NULL DEFAULT 0');
      this.ensureColumn('tasks', 'payload_purged_at', 'INTEGER');
      this.ensureColumn('tasks', 'outcome_reason', 'TEXT');
      this.ensureColumn('tasks', 'result_recovered', 'INTEGER NOT NULL DEFAULT 0');
      this.ensureColumn('tasks', 'approval_source', 'TEXT');
      this.ensureColumn('tasks', 'approval_digest', 'TEXT');
      this.ensureColumn('tasks', 'approval_expires_at', 'INTEGER');

      if (this.ensureColumn('devices', 'last_seen', 'INTEGER')) {
        this.db.exec('UPDATE devices SET last_seen=seen WHERE seen>0');
      }
      this.ensureColumn('devices', 'user_id', 'TEXT');
      this.ensureColumn('devices', 'approval_mode', "TEXT NOT NULL DEFAULT 'client'");
      this.ensureColumn('devices', 'remote_approval_mode', "TEXT NOT NULL DEFAULT 'full'");
      this.ensureColumn('devices', 'policy_revision', 'INTEGER NOT NULL DEFAULT 1');
      this.ensureColumn('devices', 'synced_policy_revision', 'INTEGER NOT NULL DEFAULT 0');
      this.ensureColumn('devices', 'policy', 'TEXT');
      this.ensureColumn('devices', 'policy_updated_at', 'INTEGER');
      this.ensureColumn('devices', 'agent_version', 'TEXT');
      this.ensureColumn('invites', 'user_id', 'TEXT');
      this.ensureColumn('invites', 'approval_mode', "TEXT NOT NULL DEFAULT 'client'");
      this.ensureColumn('invites', 'remote_approval_mode', "TEXT NOT NULL DEFAULT 'full'");
      this.ensureColumn('audit', 'user_id', 'TEXT');

      this.ensureColumn('users', 'status', "TEXT NOT NULL DEFAULT 'active'");
      this.ensureColumn('users', 'display_name', 'TEXT');
      this.ensureColumn('users', 'avatar_url', 'TEXT');
      this.ensureColumn('users', 'plan', "TEXT NOT NULL DEFAULT 'free'");
      this.ensureColumn('users', 'plan_expires_at', 'INTEGER');
      this.ensureColumn('users', 'custom_monthly_quota', 'INTEGER');
      this.ensureColumn('users', 'last_login_at', 'INTEGER');
      this.ensureColumn('oauth_clients', 'last_used_at', 'INTEGER');

      this.db.exec(`
        CREATE INDEX IF NOT EXISTS devices_user ON devices(user_id, revoked);
        CREATE INDEX IF NOT EXISTS tasks_user ON tasks(user_id, created DESC);
        CREATE INDEX IF NOT EXISTS tasks_user_status ON tasks(user_id, status);
        CREATE INDEX IF NOT EXISTS tasks_user_status_created ON tasks(user_id, status, created DESC);
        CREATE INDEX IF NOT EXISTS tasks_payload_purge ON tasks(payload_purged, status, changed);
        CREATE INDEX IF NOT EXISTS audit_user ON audit(user_id, id DESC);
        CREATE INDEX IF NOT EXISTS usage_events_user_created ON usage_events(user_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS usage_events_device_first_ok ON usage_events(user_id, device_id, status, COALESCE(finished_at, created_at) ASC, created_at ASC);
        CREATE INDEX IF NOT EXISTS usage_events_device_latest ON usage_events(user_id, device_id, created_at DESC, COALESCE(finished_at, created_at) DESC);
        CREATE INDEX IF NOT EXISTS usage_events_created ON usage_events(created_at);
        CREATE INDEX IF NOT EXISTS redeem_redemptions_user ON redeem_redemptions(user_id, redeemed_at DESC);
        CREATE INDEX IF NOT EXISTS auth_kind_user ON auth(kind, json_extract(data, '$.userId'), expires);
        CREATE INDEX IF NOT EXISTS auth_kind_user_client ON auth(kind, json_extract(data, '$.userId'), json_extract(data, '$.clientId'));
        CREATE INDEX IF NOT EXISTS auth_kind_session ON auth(kind, json_extract(data, '$.sessionId'), expires);
        CREATE INDEX IF NOT EXISTS tasks_active_deadline ON tasks(deadline) WHERE status NOT IN ('succeeded','failed','denied','cancelled','timed_out','interrupted');
        CREATE INDEX IF NOT EXISTS tasks_done_changed ON tasks(changed) WHERE status IN ('succeeded','failed','denied','cancelled','timed_out','interrupted');
      `);

      if (!this.db.prepare("SELECT 1 FROM counters WHERE name='calls'").get()) {
        this.db.exec("INSERT INTO counters SELECT 'calls', count(*) FROM audit WHERE event='task_submitted'");
      }
      if (!this.db.prepare("SELECT 1 FROM system_settings WHERE key='registration_mode'").get()) {
        this.db.prepare("INSERT INTO system_settings(key,value,updated_at) VALUES('registration_mode','invite_only',?)").run(Date.now());
      }

      if (currentVersion < 1) {
        const existingAdmin = this.db.prepare("SELECT id FROM users WHERE role='admin' ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined;
        if (existingAdmin?.id) {
          this.db.prepare('UPDATE devices SET user_id=? WHERE user_id IS NULL').run(existingAdmin.id);
          this.db.prepare('UPDATE tasks SET user_id=? WHERE user_id IS NULL').run(existingAdmin.id);
          this.db.prepare('UPDATE invites SET user_id=? WHERE user_id IS NULL').run(existingAdmin.id);
          this.db.prepare('UPDATE audit SET user_id=? WHERE user_id IS NULL').run(existingAdmin.id);
        }
        // Clear legacy auth sessions/tokens that have no userId bound
        this.db.exec("DELETE FROM auth WHERE kind IN ('dashboard','code','access','refresh') AND json_extract(data,'$.userId') IS NULL");
      }

      if (currentVersion < 2) {
        this.db.exec(`
          UPDATE tasks SET duration_ms = MAX(0, changed - created)
          WHERE status IN ${doneSql} AND duration_ms IS NULL;
          INSERT OR IGNORE INTO usage_events(task_id, user_id, device_id, tool_name, op, status, created_at, finished_at, duration_ms)
          SELECT id, user_id, device, COALESCE(tool_name, op), op, status, created,
            CASE WHEN status IN ${doneSql} THEN changed ELSE NULL END,
            CASE WHEN status IN ${doneSql} THEN COALESCE(duration_ms, MAX(0, changed - created)) ELSE NULL END
          FROM tasks;
        `);
      }

      if (currentVersion < 4) {
        this.db.exec(`
          INSERT OR IGNORE INTO usage_monthly(user_id, month, billable_calls, updated_at)
          SELECT user_id, strftime('%Y-%m', COALESCE(finished_at, created_at) / 1000.0, 'unixepoch') AS month,
            COUNT(*) AS billable_calls, MAX(COALESCE(finished_at, created_at)) AS updated_at
          FROM usage_events
          WHERE user_id IS NOT NULL AND op IN ('dc_call','dc_resource') AND status IN ('succeeded','failed')
          GROUP BY user_id, month;
        `);
      }

      if (currentVersion < 5) {
        this.db.exec(`
          UPDATE devices
          SET synced_policy_revision = policy_revision
          WHERE (COALESCE(last_seen, 0) > 0 OR seen > 0 OR policy IS NOT NULL)
            AND synced_policy_revision < policy_revision;
        `);
      }

      if (currentVersion < SCHEMA_VERSION) {
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
    });
  }

  private resolveOwner(userId?: string): string | null {
    if (userId) return userId;
    const admin = this.db.prepare("SELECT id FROM users WHERE role='admin' ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined;
    return admin?.id ?? null;
  }

  private deviceSeen(id: string, dbSeen: number | null): number {
    const mem = this.liveSeen.get(id);
    if (mem) return mem.seen;
    return Number(dbSeen ?? 0);
  }

  private deviceLastSeen(id: string, dbLastSeen: number | null): number {
    const mem = this.liveSeen.get(id);
    return Math.max(Number(dbLastSeen ?? 0), mem?.seen ?? 0);
  }

  private isDeviceOnline(id: string, revoked: number, seen: number, boot: string | null, now = Date.now()): boolean {
    if (revoked) return false;
    if (seen > 0 && now - seen < offlineMs) return true;
    return Boolean(this.hooks.isDeviceConnected?.(id, boot));
  }

  private emitTaskEvents(taskIds: Iterable<string>) {
    for (const id of taskIds) this.hooks.onTaskEvent?.(id);
  }

  private wakeQueuedDevicesForUsers(userIds: Iterable<string>, excludeDevice?: string, now = Date.now()) {
    if (!this.hooks.onDeviceWake) return;
    const seenUsers = new Set<string>();
    for (const userId of userIds) {
      if (!userId || seenUsers.has(userId)) continue;
      seenUsers.add(userId);
      const rows = this.db.prepare("SELECT DISTINCT device FROM tasks WHERE user_id=? AND status='queued' AND deadline>?").all(userId, now) as { device: string }[];
      for (const row of rows) {
        const deviceId = String(row.device);
        if (deviceId !== excludeDevice) this.hooks.onDeviceWake(deviceId);
      }
    }
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  // --- System Settings ---

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM system_settings WHERE key=?').get(key) as { value: string } | undefined;
    return row ? String(row.value) : null;
  }

  setSetting(key: string, value: string, actorUserId?: string): void {
    this.tx(() => {
      this.db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
        .run(key, value, Date.now());
      this.audit('system_setting_updated', { key, value }, actorUserId);
    });
  }

  getRegistrationMode(): RegistrationMode {
    const value = this.getSetting('registration_mode');
    if (value === 'open' || value === 'closed' || value === 'invite_only') return value;
    return 'invite_only';
  }

  setRegistrationMode(mode: RegistrationMode, actorUserId?: string): void {
    this.setSetting('registration_mode', mode, actorUserId);
  }

  getDefaultFreeMonthlyQuota(): number {
    const raw = this.getSetting('free_monthly_quota');
    const n = raw ? Number(raw) : NaN;
    return Number.isSafeInteger(n) && n >= 1 ? n : DEFAULT_FREE_MONTHLY_QUOTA;
  }

  getResultTtlMinutes(fallback = 30): number {
    const raw = this.getSetting('result_ttl_minutes');
    if (raw === null || raw.trim() === '') return fallback;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0 && n <= 525600 ? n : fallback;
  }

  getSystemPolicies(fallbackResultTtl = 30): {
    registrationMode: RegistrationMode;
    freeMonthlyQuota: number;
    resultTtlMinutes: number;
  } {
    return {
      registrationMode: this.getRegistrationMode(),
      freeMonthlyQuota: this.getDefaultFreeMonthlyQuota(),
      resultTtlMinutes: this.getResultTtlMinutes(fallbackResultTtl)
    };
  }

  updateSystemPolicies(
    input: { registrationMode?: RegistrationMode; freeMonthlyQuota?: number; resultTtlMinutes?: number },
    actorUserId: string,
    fallbackResultTtl = 30
  ) {
    return this.tx(() => {
      const now = Date.now();
      const upsert = this.db.prepare(
        'INSERT INTO system_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at'
      );
      if (input.registrationMode !== undefined) upsert.run('registration_mode', input.registrationMode, now);
      if (input.freeMonthlyQuota !== undefined) upsert.run('free_monthly_quota', String(input.freeMonthlyQuota), now);
      if (input.resultTtlMinutes !== undefined) upsert.run('result_ttl_minutes', String(input.resultTtlMinutes), now);
      this.audit('admin_system_policies_updated', input, actorUserId);
      return this.getSystemPolicies(fallbackResultTtl);
    });
  }

  billableMonthlyCalls(userId: string, now = Date.now()): number {
    const row = this.db.prepare('SELECT billable_calls FROM usage_monthly WHERE user_id=? AND month=?')
      .get(userId, utcMonthKey(now)) as { billable_calls: number } | undefined;
    return row ? Number(row.billable_calls) : 0;
  }

  private _downgradeExpiredProUsers(now = Date.now(), userId?: string): number {
    const rows = userId
      ? this.db.prepare("SELECT id, plan_expires_at FROM users WHERE id=? AND plan='pro' AND plan_expires_at IS NOT NULL AND plan_expires_at<=?")
          .all(userId, now) as { id: string; plan_expires_at: number }[]
      : this.db.prepare("SELECT id, plan_expires_at FROM users WHERE plan='pro' AND plan_expires_at IS NOT NULL AND plan_expires_at<=?")
          .all(now) as { id: string; plan_expires_at: number }[];
    let downgraded = 0;
    for (const row of rows) {
      const res = this.db.prepare(
        "UPDATE users SET plan='free', plan_expires_at=NULL WHERE id=? AND plan='pro' AND plan_expires_at IS NOT NULL AND plan_expires_at<=?"
      ).run(row.id, now);
      if (res.changes) {
        downgraded++;
        this.audit('plan_expired_downgraded', {
          previousPlan: 'pro',
          expiredAt: new Date(Number(row.plan_expires_at)).toISOString()
        }, row.id);
      }
    }
    return downgraded;
  }

  downgradeExpiredProUsers(now = Date.now(), userId?: string): number {
    return this.tx(() => this._downgradeExpiredProUsers(now, userId));
  }

  private _buildUserPlanStatus(userId: string, now = Date.now()): PlanQuotaStatus | null {
    const user = this.findUserById(userId);
    if (!user) return null;
    const d = new Date(now);
    const month = utcMonthKey(now);
    const resetAt = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
    const used = this.billableMonthlyCalls(userId, now);
    if (user.plan === 'pro') {
      return {
        plan: 'pro',
        planExpiresAt: user.planExpiresAt ? new Date(user.planExpiresAt).toISOString() : null,
        month,
        used,
        limit: null,
        remaining: null,
        percent: 0,
        status: 'unlimited',
        warning: false,
        exceeded: false,
        resetAt
      };
    }
    const limit = user.customMonthlyQuota ?? this.getDefaultFreeMonthlyQuota();
    const remaining = Math.max(0, limit - used);
    const exceeded = limit > 0 ? used >= limit : true;
    const percent = limit <= 0 ? 100 : exceeded ? Math.round((used / limit) * 100) : Math.min(99, Math.round((used / limit) * 100));
    const warning = !exceeded && limit > 0 && used / limit >= 0.8;
    const status: PlanQuotaStatus['status'] = exceeded ? 'exceeded' : warning ? 'warning' : 'ok';
    return {
      plan: 'free',
      planExpiresAt: null,
      month,
      used,
      limit,
      remaining,
      percent,
      status,
      warning,
      exceeded,
      resetAt
    };
  }

  getUserPlanStatus(userId: string, now = Date.now()): PlanQuotaStatus | null {
    const expired = this.db.prepare(
      "SELECT 1 FROM users WHERE id=? AND plan='pro' AND plan_expires_at IS NOT NULL AND plan_expires_at<=?"
    ).get(userId, now);
    if (expired) {
      this.tx(() => this._downgradeExpiredProUsers(now, userId));
    }
    return this._buildUserPlanStatus(userId, now);
  }

  grantUserPlan(userId: string, input: {
    plan: 'free' | 'pro';
    durationDays?: number | null;
    source: string;
    externalRef?: string | null;
    actorUserId?: string;
    now?: number;
  }): PlanQuotaStatus | null {
    return this.tx(() => {
      const now = input.now ?? Date.now();
      this._downgradeExpiredProUsers(now, userId);
      const user = this.findUserById(userId);
      if (!user) return null;
      let newExpiresAt: number | null = null;
      if (input.plan === 'pro' && input.durationDays !== null && input.durationDays !== undefined) {
        const base = user.plan === 'pro' && user.planExpiresAt ? Math.max(now, user.planExpiresAt) : now;
        newExpiresAt = base + input.durationDays * day;
      }
      this.db.prepare('UPDATE users SET plan=?, plan_expires_at=? WHERE id=?').run(input.plan, newExpiresAt, userId);
      this.audit('plan_updated', {
        source: input.source,
        previousPlan: user.plan,
        newPlan: input.plan,
        durationDays: input.durationDays ?? null,
        newExpiresAt: newExpiresAt ? new Date(newExpiresAt).toISOString() : null,
        ...(input.externalRef ? { externalRef: input.externalRef } : {}),
        ...(input.actorUserId ? { actorUserId: input.actorUserId } : {})
      }, userId);
      return this._buildUserPlanStatus(userId, now);
    });
  }

  createRedeemCode(createdBy: string, options: {
    tier: RedeemTier;
    maxUses?: number;
    expiresInDays?: number;
    note?: string;
    now?: number;
  }): { code: string; prefix: string; tier: RedeemTier; durationDays: number | null; maxUses: number; expiresAt: string | null } {
    return this.tx(() => {
      const now = options.now ?? Date.now();
      const code = generateProCode();
      const prefix = code.slice(0, 9);
      const durationDays = tierDurationDays[options.tier];
      const maxUses = Math.max(1, Math.min(10000, options.maxUses ?? 1));
      const expiresAt = options.expiresInDays ? now + options.expiresInDays * day : null;
      this.db.prepare(
        'INSERT INTO redeem_codes(code_hash,code_prefix,plan,tier,duration_days,note,max_uses,used_count,expires_at,revoked,created_by,created_at) VALUES(?,?,?,?,?,?,?,0,?,0,?,?)'
      ).run(hash(code), prefix, 'pro', options.tier, durationDays, options.note ?? null, maxUses, expiresAt, createdBy, now);
      this.audit('redeem_code_created', { prefix, tier: options.tier, durationDays, maxUses }, createdBy);
      return {
        code,
        prefix,
        tier: options.tier,
        durationDays,
        maxUses,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null
      };
    });
  }

  revokeRedeemCode(codeHash: string, actorUserId?: string): boolean {
    return this.tx(() => {
      const row = this.db.prepare('SELECT code_prefix FROM redeem_codes WHERE code_hash=? AND revoked=0')
        .get(codeHash) as { code_prefix: string } | undefined;
      if (!row) return false;
      this.db.prepare('UPDATE redeem_codes SET revoked=1 WHERE code_hash=?').run(codeHash);
      this.audit('redeem_code_revoked', { prefix: row.code_prefix }, actorUserId);
      return true;
    });
  }

  redeemProCode(userId: string, rawCode: string, now = Date.now()): RedeemResult {
    return this.tx(() => {
      this._downgradeExpiredProUsers(now, userId);
      const user = this.findUserById(userId);
      if (!user) return { status: 'user_not_found' };

      const normalized = rawCode.trim().toUpperCase();
      if (!normalized) return { status: 'invalid' };
      const codeHash = hash(normalized);

      const codeRow = this.db.prepare('SELECT * FROM redeem_codes WHERE code_hash=?')
        .get(codeHash) as {
          code_hash: string; code_prefix: string; tier: string; duration_days: number | null;
          max_uses: number; used_count: number; expires_at: number | null; revoked: number;
        } | undefined;
      if (!codeRow) return { status: 'invalid' };

      const already = this.db.prepare('SELECT 1 FROM redeem_redemptions WHERE code_hash=? AND user_id=?')
        .get(codeHash, userId);
      if (already) return { status: 'already_redeemed' };

      if (codeRow.revoked) return { status: 'revoked' };
      if (codeRow.expires_at !== null && Number(codeRow.expires_at) <= now) return { status: 'expired' };
      if (Number(codeRow.used_count) >= Number(codeRow.max_uses)) return { status: 'exhausted' };

      const tier = redeemTiers.some(t => t === codeRow.tier) ? (codeRow.tier as RedeemTier) : 'monthly';
      const durationDays = codeRow.duration_days !== null && codeRow.duration_days !== undefined
        ? Number(codeRow.duration_days)
        : null;

      if (user.plan === 'pro' && user.planExpiresAt === null && durationDays !== null) {
        return { status: 'already_lifetime' };
      }

      const claimed = this.db.prepare(
        'UPDATE redeem_codes SET used_count=used_count+1 WHERE code_hash=? AND revoked=0 AND used_count<max_uses AND (expires_at IS NULL OR expires_at>?)'
      ).run(codeHash, now);
      if (!claimed.changes) return { status: 'exhausted' };

      const newExpiresAt = durationDays === null
        ? null
        : Math.max(now, user.plan === 'pro' && user.planExpiresAt ? user.planExpiresAt : now) + durationDays * day;

      this.db.prepare("UPDATE users SET plan='pro', plan_expires_at=? WHERE id=?").run(newExpiresAt, userId);
      this.db.prepare(
        'INSERT INTO redeem_redemptions(code_hash,code_prefix,user_id,tier,duration_days,previous_plan,new_plan,new_expires_at,redeemed_at) VALUES(?,?,?,?,?,?,?,?,?)'
      ).run(codeHash, codeRow.code_prefix, userId, tier, durationDays, user.plan, 'pro', newExpiresAt, now);

      this.audit('redeem_code_redeemed', {
        prefix: codeRow.code_prefix,
        tier,
        durationDays,
        previousPlan: user.plan,
        newExpiresAt: newExpiresAt ? new Date(newExpiresAt).toISOString() : null
      }, userId);

      return {
        status: 'ok',
        tier,
        durationDays,
        planQuota: this._buildUserPlanStatus(userId, now)!
      };
    });
  }

  userRedemptions(userId: string, limit = 20): RedeemHistoryRecord[] {
    const rows = this.db.prepare(
      'SELECT id,code_prefix,tier,duration_days,previous_plan,new_plan,new_expires_at,redeemed_at FROM redeem_redemptions WHERE user_id=? ORDER BY redeemed_at DESC, id DESC LIMIT ?'
    ).all(userId, limit) as Record<string, unknown>[];
    return rows.map(r => ({
      id: Number(r.id),
      codePrefix: String(r.code_prefix),
      tier: (redeemTiers.some(t => t === r.tier) ? r.tier : 'monthly') as RedeemTier,
      durationDays: r.duration_days !== null && r.duration_days !== undefined ? Number(r.duration_days) : null,
      previousPlan: r.previous_plan === 'pro' ? 'pro' : 'free',
      newPlan: r.new_plan === 'pro' ? 'pro' : 'free',
      newExpiresAt: r.new_expires_at !== null && r.new_expires_at !== undefined ? new Date(Number(r.new_expires_at)).toISOString() : null,
      redeemedAt: new Date(Number(r.redeemed_at)).toISOString()
    }));
  }

  // --- Users & Identities ---

  userCount(): number {
    return Number((this.db.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n);
  }

  findUserById(id: string): UserRecord | null {
    const row = this.db.prepare('SELECT * FROM users WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? mapUser(row) : null;
  }

  findUserByIdentity(provider: string, providerSub: string): UserRecord | null {
    const row = this.db.prepare(
      'SELECT u.* FROM users u JOIN user_identities i ON i.user_id=u.id WHERE i.provider=? AND i.provider_sub=?'
    ).get(provider, providerSub) as Record<string, unknown> | undefined;
    return row ? mapUser(row) : null;
  }

  userAuthMethods(userId: string): 'google'[] {
    const identities = this.db.prepare('SELECT DISTINCT provider FROM user_identities WHERE user_id=?')
      .all(userId) as { provider: string }[];
    return identities.some(row => row.provider === 'google') ? ['google'] : [];
  }

  touchUserLogin(userId: string, profile?: { email?: string | null; displayName?: string | null; avatarUrl?: string | null }) {
    this.tx(() => {
      const now = Date.now();
      this.db.prepare('UPDATE users SET last_login_at=?, display_name=COALESCE(?,display_name), avatar_url=COALESCE(?,avatar_url) WHERE id=?')
        .run(now, profile?.displayName ?? null, profile?.avatarUrl ?? null, userId);
    });
  }

  createGoogleUser(input: {
    sub: string;
    email: string;
    displayName: string | null;
    avatarUrl: string | null;
    adminEmails: Set<string>;
    inviteCode?: string;
  }): { status: 'ok'; user: UserRecord; isFirstAdmin: boolean } | { status: 'invite_required' } | { status: 'closed' } | { status: 'invalid_invite' } | { status: 'admin_email_required' } | { status: 'disabled' } {
    return this.tx(() => {
      const existing = this.findUserByIdentity('google', input.sub);
      if (existing) {
        if (existing.status === 'disabled') return { status: 'disabled' };
        this.db.prepare('UPDATE users SET last_login_at=?, email=?, display_name=COALESCE(?,display_name), avatar_url=COALESCE(?,avatar_url) WHERE id=?')
          .run(Date.now(), input.email, input.displayName, input.avatarUrl, existing.id);
        this.db.prepare('UPDATE user_identities SET email=? WHERE provider=? AND provider_sub=?')
          .run(input.email, 'google', input.sub);
        return { status: 'ok', user: this.findUserById(existing.id)!, isFirstAdmin: false };
      }

      const normalizedEmail = input.email.trim().toLowerCase();
      const totalUsers = this.userCount();
      const isConfiguredAdmin = input.adminEmails.has(normalizedEmail);
      let role: 'admin' | 'user' = 'user';
      let plan: 'free' | 'pro' = 'free';
      let isFirstAdmin = false;

      if (totalUsers === 0) {
        if (input.adminEmails.size > 0 && !isConfiguredAdmin) {
          return { status: 'admin_email_required' };
        }
        role = 'admin';
        plan = 'pro';
        isFirstAdmin = true;
      } else if (isConfiguredAdmin) {
        role = 'admin';
        plan = 'pro';
      } else {
        const mode = this.getRegistrationMode();
        if (mode === 'closed') return { status: 'closed' };
        if (mode === 'invite_only') {
          if (!input.inviteCode) return { status: 'invite_required' };
          const codeHash = hash(input.inviteCode.trim());
          const now = Date.now();
          const consumed = this.db.prepare(
            'UPDATE registration_invites SET used_count=used_count+1 WHERE code_hash=? AND revoked=0 AND used_count<max_uses AND (expires_at IS NULL OR expires_at>?)'
          ).run(codeHash, now);
          if (!consumed.changes) return { status: 'invalid_invite' };
        }
      }

      const userId = randomUUID();
      const now = Date.now();
      this.db.prepare(
        'INSERT INTO users(id,username,email,role,status,display_name,avatar_url,plan,created_at,last_login_at) VALUES(?,NULL,?,?,?,?,?,?,?,?)'
      ).run(userId, normalizedEmail, role, 'active', input.displayName, input.avatarUrl, plan, now, now);
      this.db.prepare(
        'INSERT INTO user_identities(provider,provider_sub,user_id,email,created_at) VALUES(?,?,?,?,?)'
      ).run('google', input.sub, userId, normalizedEmail, now);

      this.audit(isFirstAdmin ? 'first_admin_claimed' : 'user_registered_google', {
        email: normalizedEmail,
        role,
        plan
      }, userId);

      return { status: 'ok', user: this.findUserById(userId)!, isFirstAdmin };
    });
  }

  createRegistrationInvite(createdBy: string, options?: { note?: string; maxUses?: number; expiresInDays?: number }): { code: string; prefix: string; maxUses: number; expiresAt: string | null } {
    return this.tx(() => {
      const code = secret().slice(0, 20);
      const prefix = code.slice(0, 6);
      const maxUses = Math.max(1, Math.min(1000, options?.maxUses ?? 1));
      const now = Date.now();
      const expiresAt = options?.expiresInDays ? now + options.expiresInDays * day : null;
      this.db.prepare(
        'INSERT INTO registration_invites(code_hash,code_prefix,note,max_uses,used_count,expires_at,created_by,created_at,revoked) VALUES(?,?,?,?,0,?,?,?,0)'
      ).run(hash(code), prefix, options?.note ?? null, maxUses, expiresAt, createdBy, now);
      this.audit('registration_invite_created', { prefix, maxUses }, createdBy);
      return { code, prefix, maxUses, expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null };
    });
  }

  // --- Auth Table Encapsulation ---

  putAuth(token: string, kind: string, ttlMs: number, data: Record<string, unknown>) {
    this.db.prepare('INSERT INTO auth VALUES(?,?,?,?)').run(hash(token), kind, Date.now() + ttlMs, JSON.stringify(data));
  }

  putAuthByDigest(digest: string, kind: string, ttlMs: number, data: Record<string, unknown>) {
    this.db.prepare('INSERT INTO auth VALUES(?,?,?,?)').run(digest, kind, Date.now() + ttlMs, JSON.stringify(data));
  }

  getAuth(token: string, kind?: string): AuthRecord | undefined {
    const digest = hash(token);
    const now = Date.now();
    const row = kind
      ? this.stmtAuthByDigestKind.get(digest, kind, now)
      : this.stmtAuthByDigestAny.get(digest, now);
    if (!row) return undefined;
    return { digest: String(row.digest), kind: String(row.kind), expires: Number(row.expires), data: JSON.parse(String(row.data)) as Record<string, unknown> };
  }

  getAuthByDigest(digest: string, kind?: string): AuthRecord | undefined {
    const now = Date.now();
    const row = kind
      ? this.stmtAuthByDigestKind.get(digest, kind, now)
      : this.stmtAuthByDigestAny.get(digest, now);
    if (!row) return undefined;
    return { digest: String(row.digest), kind: String(row.kind), expires: Number(row.expires), data: JSON.parse(String(row.data)) as Record<string, unknown> };
  }

  findAuthByJsonField(kind: string, jsonPath: string, value: string): AuthRecord | undefined {
    const row = this.db.prepare(`SELECT digest,kind,expires,data FROM auth WHERE kind=? AND expires>? AND json_extract(data,?)=?`)
      .get(kind, Date.now(), jsonPath, value);
    if (!row) return undefined;
    return { digest: String(row.digest), kind: String(row.kind), expires: Number(row.expires), data: JSON.parse(String(row.data)) as Record<string, unknown> };
  }

  updateAuthDataByDigest(digest: string, data: Record<string, unknown>) {
    this.db.prepare('UPDATE auth SET data=? WHERE digest=?').run(JSON.stringify(data), digest);
  }

  updateAuthData(token: string, data: Record<string, unknown>) {
    this.updateAuthDataByDigest(hash(token), data);
  }

  setOAuthSelectedDevice(accessToken: string, deviceId: string): boolean {
    return this.tx(() => {
      const record = this.getAuth(accessToken, 'access');
      if (!record) return false;
      const sessionId = typeof record.data.sessionId === 'string' && record.data.sessionId ? record.data.sessionId : null;
      if (sessionId) {
        const rows = this.db.prepare(
          "SELECT digest,data FROM auth WHERE kind IN ('access','refresh') AND expires>? AND json_extract(data,'$.sessionId')=?"
        ).all(Date.now(), sessionId) as { digest: string; data: string }[];
        for (const row of rows) {
          const parsed = JSON.parse(String(row.data)) as Record<string, unknown>;
          this.updateAuthDataByDigest(String(row.digest), { ...parsed, selectedDevice: deviceId });
        }
      } else {
        this.updateAuthDataByDigest(record.digest, { ...record.data, selectedDevice: deviceId });
      }
      return true;
    });
  }

  deleteAuthByDigest(digest: string, kind?: string) {
    if (kind) this.db.prepare('DELETE FROM auth WHERE digest=? AND kind=?').run(digest, kind);
    else this.db.prepare('DELETE FROM auth WHERE digest=?').run(digest);
  }

  deleteAuth(token: string, kind?: string) {
    this.deleteAuthByDigest(hash(token), kind);
  }

  revokeOAuthTokens(userId?: string) {
    this.tx(() => {
      if (userId) {
        this.db.prepare("DELETE FROM auth WHERE kind IN ('access','code','refresh') AND (json_extract(data,'$.userId')=? OR json_extract(data,'$.userId') IS NULL)").run(userId);
        const prefix = `${userId}\0`;
        for (const key of this.liveOAuthActivity.keys()) {
          if (key.startsWith(prefix)) this.liveOAuthActivity.delete(key);
        }
        this.audit('oauth_revoked_all', { scope: 'user' }, userId);
      } else {
        this.db.exec("DELETE FROM auth WHERE kind IN ('access','code','refresh')");
        this.liveOAuthActivity.clear();
        this.audit('oauth_revoked_all', { scope: 'global' });
      }
    });
  }

  revokeAllAuth() {
    this.tx(() => {
      this.db.exec('DELETE FROM auth');
      this.liveOAuthActivity.clear();
      this.audit('oauth_revoked_all', { scope: 'global' });
    });
  }

  // --- Catalog & Audit ---

  catalog(device?: string, userId?: string): Catalog {
    let row: Record<string, unknown> | undefined;
    if (device) {
      row = userId
        ? this.db.prepare('SELECT dc.catalog FROM device_catalog dc JOIN devices d ON d.id=dc.device WHERE dc.device=? AND d.user_id=?').get(device, userId) as Record<string, unknown> | undefined
        : this.db.prepare('SELECT catalog FROM device_catalog WHERE device=?').get(device) as Record<string, unknown> | undefined;
    } else if (userId) {
      row = this.db.prepare('SELECT dc.catalog FROM device_catalog dc JOIN devices d ON d.id=dc.device WHERE d.revoked=0 AND d.user_id=? ORDER BY COALESCE(d.last_seen,d.seen,0) DESC LIMIT 1').get(userId) as Record<string, unknown> | undefined;
    } else {
      row = this.db.prepare('SELECT dc.catalog FROM device_catalog dc JOIN devices d ON d.id=dc.device WHERE d.revoked=0 ORDER BY COALESCE(d.last_seen,d.seen,0) DESC LIMIT 1').get() as Record<string, unknown> | undefined;
    }
    return row ? JSON.parse(String(row.catalog)) as Catalog : { tools: [], resources: [] };
  }

  audit(event: string, fields: object = {}, userId?: string | null): void {
    this.db.prepare('INSERT INTO audit(user_id,at,event,details) VALUES(?,?,?,?)').run(userId ?? null, Date.now(), event, JSON.stringify(fields));
    if (event === 'task_submitted') this.db.exec("UPDATE counters SET value=value+1 WHERE name='calls'");
  }

  recentAudit(limit = 80, userId?: string) {
    const rows = userId
      ? this.db.prepare('SELECT id,user_id,at,event,details FROM audit WHERE user_id=? ORDER BY id DESC LIMIT ?').all(userId, limit)
      : this.db.prepare('SELECT id,user_id,at,event,details FROM audit ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map(row => ({
      id: row.id,
      userId: row.user_id ? String(row.user_id) : null,
      at: new Date(Number(row.at)).toISOString(),
      event: row.event,
      details: JSON.parse(String(row.details))
    }));
  }

  totalCalls(userId?: string): number {
    if (userId) {
      const row = this.db.prepare('SELECT count(*) AS n FROM tasks WHERE user_id=?').get(userId) as { n: number };
      return Number(row.n);
    }
    return Number((this.db.prepare("SELECT value FROM counters WHERE name='calls'").get() as { value: number }).value);
  }

  monthlyCalls(userId?: string, now = Date.now()): number {
    const d = new Date(now);
    const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    const row = userId
      ? this.db.prepare('SELECT count(*) AS n FROM usage_events WHERE user_id=? AND created_at>=?').get(userId, monthStart) as { n: number }
      : this.db.prepare('SELECT count(*) AS n FROM usage_events WHERE created_at>=?').get(monthStart) as { n: number };
    return Number(row.n);
  }

  usageAnalytics(userId?: string, options?: { now?: number; windowDays?: number; topLimit?: number }): UsageAnalytics {
    const now = options?.now ?? Date.now();
    const windowDays = Math.max(1, Math.min(90, options?.windowDays ?? 30));
    const topLimit = Math.max(1, Math.min(30, options?.topLimit ?? 10));
    const d = new Date(now);
    const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    const nextMonthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    const sinceWindow = now - windowDays * day;
    const sixMonthsStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 5, 1);
    const dailyStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - (windowDays - 1));

    const userFilter = userId ? 'user_id=? AND ' : '';
    const userArgs = userId ? [userId] : [];
    const monthCalls = this.monthlyCalls(userId, now);

    const agg = this.db.prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status IN ${doneSql} THEN 1 ELSE 0 END) AS terminal_count,
        SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END) AS succeeded_count,
        SUM(CASE WHEN status IN ${failedSql} THEN 1 ELSE 0 END) AS failed_count,
        SUM(CASE WHEN status IN ${deniedOrCancelledSql} THEN 1 ELSE 0 END) AS denied_cancelled_count,
        AVG(CASE WHEN status IN ${doneSql} AND duration_ms IS NOT NULL THEN duration_ms ELSE NULL END) AS avg_duration
      FROM usage_events
      WHERE ${userFilter}created_at>=?`
    ).get(...userArgs, sinceWindow) as {
      total: number;
      terminal_count: number | null;
      succeeded_count: number | null;
      failed_count: number | null;
      denied_cancelled_count: number | null;
      avg_duration: number | null;
    };

    const last30dCalls = Number(agg.total ?? 0);
    const terminalCalls30d = Number(agg.terminal_count ?? 0);
    const succeededCalls30d = Number(agg.succeeded_count ?? 0);
    const failedCalls30d = Number(agg.failed_count ?? 0);
    const deniedOrCancelledCalls30d = Number(agg.denied_cancelled_count ?? 0);
    const successRate30d = terminalCalls30d > 0
      ? Number(((succeededCalls30d / terminalCalls30d) * 100).toFixed(1))
      : null;
    const avgDurationMs30d = agg.avg_duration !== null && agg.avg_duration !== undefined
      ? Math.round(Number(agg.avg_duration))
      : null;

    const taskCounts = this.taskStatusCounts(userId);
    const activeTasks = Object.entries(taskCounts)
      .filter(([status]) => !terminal.some(value => value === status))
      .reduce((sum, [, count]) => sum + count, 0);

    const monthlyRows = this.db.prepare(
      `SELECT
        strftime('%Y-%m', created_at / 1000.0, 'unixepoch') AS bucket,
        COUNT(*) AS calls,
        SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END) AS succeeded,
        SUM(CASE WHEN status IN ${failedSql} THEN 1 ELSE 0 END) AS failed
      FROM usage_events
      WHERE ${userFilter}created_at>=?
      GROUP BY bucket`
    ).all(...userArgs, sixMonthsStart) as { bucket: string; calls: number; succeeded: number | null; failed: number | null }[];
    const monthlyMap = new Map(monthlyRows.map(r => [String(r.bucket), r]));
    const monthlyTrend: UsageAnalytics['monthlyTrend'] = [];
    for (let i = 5; i >= 0; i--) {
      const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1));
      const key = `${m.getUTCFullYear()}-${String(m.getUTCMonth() + 1).padStart(2, '0')}`;
      const hit = monthlyMap.get(key);
      monthlyTrend.push({
        month: key,
        label: `${m.getUTCMonth() + 1}月`,
        calls: hit ? Number(hit.calls) : 0,
        succeeded: hit ? Number(hit.succeeded ?? 0) : 0,
        failed: hit ? Number(hit.failed ?? 0) : 0
      });
    }

    const dailyRows = this.db.prepare(
      `SELECT
        strftime('%Y-%m-%d', created_at / 1000.0, 'unixepoch') AS bucket,
        COUNT(*) AS calls,
        SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END) AS succeeded,
        SUM(CASE WHEN status IN ${failedSql} THEN 1 ELSE 0 END) AS failed
      FROM usage_events
      WHERE ${userFilter}created_at>=?
      GROUP BY bucket`
    ).all(...userArgs, dailyStart) as { bucket: string; calls: number; succeeded: number | null; failed: number | null }[];
    const dailyMap = new Map(dailyRows.map(r => [String(r.bucket), r]));
    const dailyTrend: UsageAnalytics['dailyTrend'] = [];
    for (let i = windowDays - 1; i >= 0; i--) {
      const dayDate = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - i));
      const key = `${dayDate.getUTCFullYear()}-${String(dayDate.getUTCMonth() + 1).padStart(2, '0')}-${String(dayDate.getUTCDate()).padStart(2, '0')}`;
      const hit = dailyMap.get(key);
      dailyTrend.push({
        date: key,
        label: `${dayDate.getUTCMonth() + 1}/${dayDate.getUTCDate()}`,
        calls: hit ? Number(hit.calls) : 0,
        succeeded: hit ? Number(hit.succeeded ?? 0) : 0,
        failed: hit ? Number(hit.failed ?? 0) : 0
      });
    }

    const toolRows = this.db.prepare(
      `SELECT
        tool_name,
        COUNT(*) AS calls,
        SUM(CASE WHEN status IN ${doneSql} THEN 1 ELSE 0 END) AS terminal_count,
        SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END) AS succeeded,
        SUM(CASE WHEN status IN ${failedSql} THEN 1 ELSE 0 END) AS failed,
        AVG(CASE WHEN status IN ${doneSql} AND duration_ms IS NOT NULL THEN duration_ms ELSE NULL END) AS avg_duration
      FROM usage_events
      WHERE ${userFilter}created_at>=?
      GROUP BY tool_name
      ORDER BY calls DESC, tool_name ASC
      LIMIT ?`
    ).all(...userArgs, sinceWindow, topLimit) as {
      tool_name: string; calls: number; terminal_count: number | null; succeeded: number | null; failed: number | null; avg_duration: number | null;
    }[];
    const topTools: UsageAnalytics['topTools'] = toolRows.map(r => {
      const term = Number(r.terminal_count ?? 0);
      const succ = Number(r.succeeded ?? 0);
      return {
        toolName: String(r.tool_name),
        calls: Number(r.calls),
        succeeded: succ,
        failed: Number(r.failed ?? 0),
        successRate: term > 0 ? Number(((succ / term) * 100).toFixed(1)) : null,
        avgDurationMs: r.avg_duration !== null && r.avg_duration !== undefined ? Math.round(Number(r.avg_duration)) : null
      };
    });

    const eUserFilter = userId ? 'e.user_id=? AND ' : '';
    const deviceRows = this.db.prepare(
      `SELECT
        e.device_id AS device_id,
        d.name AS device_name,
        COALESCE(d.revoked, 0) AS revoked,
        (d.id IS NULL) AS deleted,
        COUNT(*) AS calls,
        SUM(CASE WHEN e.status IN ${doneSql} THEN 1 ELSE 0 END) AS terminal_count,
        SUM(CASE WHEN e.status='succeeded' THEN 1 ELSE 0 END) AS succeeded,
        SUM(CASE WHEN e.status IN ${failedSql} THEN 1 ELSE 0 END) AS failed,
        AVG(CASE WHEN e.status IN ${doneSql} AND e.duration_ms IS NOT NULL THEN e.duration_ms ELSE NULL END) AS avg_duration
      FROM usage_events e
      LEFT JOIN devices d ON d.id = e.device_id
      WHERE ${eUserFilter}e.created_at>=?
      GROUP BY e.device_id
      ORDER BY calls DESC, e.device_id ASC`
    ).all(...userArgs, sinceWindow) as {
      device_id: string; device_name: string | null; revoked: number; deleted: number;
      calls: number; terminal_count: number | null; succeeded: number | null; failed: number | null; avg_duration: number | null;
    }[];
    const deviceDistribution: UsageAnalytics['deviceDistribution'] = deviceRows.map(r => {
      const calls = Number(r.calls);
      const term = Number(r.terminal_count ?? 0);
      const succ = Number(r.succeeded ?? 0);
      return {
        deviceId: String(r.device_id),
        deviceName: r.device_name ? String(r.device_name) : null,
        revoked: Boolean(r.revoked),
        deleted: Boolean(r.deleted),
        calls,
        succeeded: succ,
        failed: Number(r.failed ?? 0),
        successRate: term > 0 ? Number(((succ / term) * 100).toFixed(1)) : null,
        avgDurationMs: r.avg_duration !== null && r.avg_duration !== undefined ? Math.round(Number(r.avg_duration)) : null,
        sharePercent: last30dCalls > 0 ? Number(((calls / last30dCalls) * 100).toFixed(1)) : 0
      };
    });

    const statusRows = this.db.prepare(
      `SELECT status, COUNT(*) AS count FROM usage_events WHERE ${userFilter}created_at>=? GROUP BY status`
    ).all(...userArgs, sinceWindow) as { status: string; count: number }[];
    const statusBreakdown30d = Object.fromEntries(statusRows.map(r => [String(r.status), Number(r.count)]));

    return {
      summary: {
        monthCalls,
        last30dCalls,
        dailyAverageMonth: Number((monthCalls / Math.max(1, d.getUTCDate())).toFixed(1)),
        terminalCalls30d,
        succeededCalls30d,
        failedCalls30d,
        deniedOrCancelledCalls30d,
        successRate30d,
        avgDurationMs30d,
        activeTasks,
        resetAt: new Date(nextMonthStart).toISOString()
      },
      monthlyTrend,
      dailyTrend,
      topTools,
      deviceDistribution,
      statusBreakdown30d,
      generatedAt: new Date(now).toISOString()
    };
  }

  // --- Devices & Pairing ---

  invite(
    name: string,
    caps: Capability[],
    userId?: string,
    approvalMode: ApprovalMode = 'client',
    remoteApprovalMode: RemoteApprovalMode = 'full'
  ): string {
    return this.tx(() => {
      const owner = this.resolveOwner(userId);
      const token = secret();
      this.db.prepare('INSERT INTO invites(digest,user_id,name,caps,approval_mode,remote_approval_mode,expires) VALUES(?,?,?,?,?,?,?)')
        .run(hash(token), owner, name, JSON.stringify(caps), approvalMode, remoteApprovalMode, Date.now() + 600000);
      this.audit('invite_created', { name, caps, approvalMode, remoteApprovalMode }, owner);
      return token;
    });
  }

  pair(token: string, credential: string) {
    return this.tx(() => {
      const invite = this.db.prepare('DELETE FROM invites WHERE digest=? AND expires>? RETURNING user_id,name,caps,approval_mode,remote_approval_mode')
        .get(hash(token), Date.now()) as { user_id: string | null; name: string; caps: string; approval_mode?: string | null; remote_approval_mode?: string | null } | undefined;
      if (!invite) return;
      const id = randomUUID();
      const owner = invite.user_id ?? this.resolveOwner();
      const approvalMode = normalizeApprovalMode(invite.approval_mode);
      const remoteApprovalMode = normalizeRemoteApprovalMode(invite.remote_approval_mode);
      this.db.prepare('INSERT INTO devices(id,user_id,name,credential,caps,approval_mode,remote_approval_mode) VALUES(?,?,?,?,?,?,?)')
        .run(id, owner, invite.name, hash(credential), invite.caps, approvalMode, remoteApprovalMode);
      this.audit('device_paired', { device: id, approvalMode, remoteApprovalMode }, owner);
      return { id, name: invite.name, userId: owner, approvalMode, remoteApprovalMode };
    });
  }

  createPairedDevice(
    name: string,
    credential: string,
    caps: Capability[],
    userId?: string,
    approvalMode: ApprovalMode = 'client',
    remoteApprovalMode: RemoteApprovalMode = 'full',
    fixedId?: string
  ) {
    const id = fixedId ? uuid.parse(fixedId) : randomUUID();
    const owner = this.resolveOwner(userId);
    this.db.prepare('INSERT INTO devices(id,user_id,name,credential,caps,approval_mode,remote_approval_mode) VALUES(?,?,?,?,?,?,?)')
      .run(id, owner, name, hash(credential), JSON.stringify(caps), approvalMode, remoteApprovalMode);
    this.audit('device_paired', { device: id, approvalMode, remoteApprovalMode }, owner);
    return { id, name, userId: owner, approvalMode, remoteApprovalMode };
  }

  countAuthorizedOAuthClients(userId: string): number {
    const rows = this.db.prepare(
      "SELECT DISTINCT json_extract(data,'$.clientId') AS client_id FROM auth WHERE kind IN ('access','refresh') AND expires>? AND json_extract(data,'$.userId')=?"
    ).all(Date.now(), userId) as { client_id: unknown }[];
    return rows.filter(row => typeof row.client_id === 'string' && row.client_id.length > 0).length;
  }

  listPendingDeviceEnrollments(userId: string): PendingDeviceEnrollment[] {
    const rows = this.db.prepare(
      "SELECT expires, data FROM auth WHERE kind='device-enrollment' AND expires>? AND json_extract(data,'$.status')='approved' AND json_extract(data,'$.userId')=? ORDER BY expires DESC"
    ).all(Date.now(), userId) as { expires: number; data: string }[];
    const pending: PendingDeviceEnrollment[] = [];
    for (const row of rows) {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(String(row.data)) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof data.deviceId !== 'string' || !uuid.safeParse(data.deviceId).success) continue;
      if (typeof data.name !== 'string' || !data.name) continue;
      pending.push({
        deviceId: data.deviceId,
        deviceName: data.name,
        status: 'approved',
        expiresAt: new Date(Number(row.expires)).toISOString()
      });
    }
    return pending;
  }

  deviceCallSummaries(userId: string): Record<string, DeviceOnboardingSummary> {
    const summaries: Record<string, DeviceOnboardingSummary> = {};
    const deviceRows = this.db.prepare('SELECT id FROM devices WHERE user_id=?').all(userId) as { id: string }[];
    const stmtFirstSucceeded = this.db.prepare(
      "SELECT tool_name, op, COALESCE(finished_at, created_at) AS completed_at FROM usage_events WHERE user_id=? AND device_id=? AND status='succeeded' AND op IN ('dc_call','dc_resource') ORDER BY COALESCE(finished_at, created_at) ASC, created_at ASC LIMIT 1"
    );
    const stmtLatestCall = this.db.prepare(
      "SELECT u.task_id, u.tool_name, u.op, u.status, COALESCE(u.finished_at, u.created_at) AS event_at, CASE WHEN u.status IN ('failed','denied','timed_out','interrupted','awaiting_approval','cancelled') THEN t.output ELSE NULL END AS output FROM usage_events u LEFT JOIN tasks t ON t.id=u.task_id WHERE u.user_id=? AND u.device_id=? AND u.op IN ('dc_call','dc_resource') ORDER BY u.created_at DESC, COALESCE(u.finished_at, u.created_at) DESC LIMIT 1"
    );
    for (const devRow of deviceRows) {
      const deviceId = String(devRow.id);
      const firstOk = stmtFirstSucceeded.get(userId, deviceId) as { tool_name: string; op: string; completed_at: number } | undefined;
      const latest = stmtLatestCall.get(userId, deviceId) as { task_id: string; tool_name: string; op: string; status: string; event_at: number; output: string | null } | undefined;
      if (!firstOk && !latest) continue;
      summaries[deviceId] = {
        firstSucceededAt: firstOk ? new Date(Number(firstOk.completed_at)).toISOString() : null,
        firstSucceededTool: firstOk ? String(firstOk.tool_name || firstOk.op) : null,
        lastCall: latest
          ? {
              taskId: String(latest.task_id),
              tool: String(latest.tool_name || latest.op),
              op: String(latest.op),
              status: String(latest.status),
              at: new Date(Number(latest.event_at)).toISOString(),
              errorSummary: latest.output !== null && latest.output !== undefined ? sanitizeOnboardingErrorSummary(latest.output) : null
            }
          : null
      };
    }
    return summaries;
  }

  private deviceApprovalRules(deviceId: string): DeviceApprovalRule[] {
    const rows = this.db.prepare(
      'SELECT id,kind,pattern,created_at FROM device_approval_rules WHERE device_id=? ORDER BY created_at DESC, id DESC'
    ).all(deviceId) as { id: string; kind: string; pattern: string; created_at: number }[];
    return rows.map(r => ({
      id: String(r.id),
      kind: r.kind === 'command_prefix' ? 'command_prefix' : 'tool',
      pattern: String(r.pattern),
      createdAt: new Date(Number(r.created_at)).toISOString()
    }));
  }

  devices(userId?: string) {
    const rows = userId
      ? this.db.prepare('SELECT id,user_id,name,caps,approval_mode,remote_approval_mode,policy_revision,synced_policy_revision,policy,policy_updated_at,agent_version,boot,seen,last_seen,platform,revoked FROM devices WHERE user_id=? ORDER BY name,id').all(userId)
      : this.db.prepare('SELECT id,user_id,name,caps,approval_mode,remote_approval_mode,policy_revision,synced_policy_revision,policy,policy_updated_at,agent_version,boot,seen,last_seen,platform,revoked FROM devices ORDER BY name,id').all();
    const now = Date.now();
    return rows.map(row => {
      const id = String(row.id);
      const seen = this.deviceSeen(id, row.seen ? Number(row.seen) : null);
      const lastSeen = this.deviceLastSeen(id, row.last_seen ? Number(row.last_seen) : null);
      const boot = row.boot ? String(row.boot) : null;
      const parsedPolicy = parseDevicePolicy(row.policy);
      const policyUpdatedAt = row.policy_updated_at !== null && row.policy_updated_at !== undefined
        ? new Date(Number(row.policy_updated_at)).toISOString()
        : null;
      const policyRevision = Number(row.policy_revision ?? 1);
      const syncedPolicyRevision = Number(row.synced_policy_revision ?? 0);
      return {
        id,
        userId: row.user_id ? String(row.user_id) : null,
        name: String(row.name),
        capabilities: JSON.parse(String(row.caps)) as Capability[],
        approvalMode: normalizeApprovalMode(row.approval_mode),
        remoteApprovalMode: normalizeRemoteApprovalMode(row.remote_approval_mode),
        policyRevision,
        syncedPolicyRevision,
        policySyncStatus: (!row.revoked && syncedPolicyRevision >= policyRevision) ? 'synced' as const : 'pending' as const,
        approvalRules: this.deviceApprovalRules(id),
        policy: parsedPolicy ? { ...parsedPolicy, updatedAt: policyUpdatedAt } as DevicePolicySummary : null,
        agentVersion: row.agent_version ? String(row.agent_version) : null,
        platform: row.platform ? String(row.platform) : null,
        online: this.isDeviceOnline(id, Number(row.revoked), seen, boot, now),
        lastSeen: lastSeen > 0 ? new Date(lastSeen).toISOString() : null,
        revoked: !!row.revoked
      };
    });
  }

  renameDevice(id: string, name: string, userId?: string): boolean {
    const updated = this.tx(() => {
      const res = userId
        ? this.db.prepare('UPDATE devices SET name=? WHERE id=? AND user_id=? AND revoked=0').run(name, id, userId)
        : this.db.prepare('UPDATE devices SET name=? WHERE id=? AND revoked=0').run(name, id);
      if (!res.changes) return false;
      this.liveSeen.delete(id);
      this.audit('device_renamed', { device: id, name }, userId);
      return true;
    });
    if (updated) this.hooks.onDeviceWake?.(id);
    return updated;
  }

  setDeviceApprovalMode(id: string, approvalMode: ApprovalMode, userId?: string): boolean {
    const updated = this.tx(() => {
      const res = userId
        ? this.db.prepare('UPDATE devices SET approval_mode=?, policy_revision=policy_revision+1 WHERE id=? AND user_id=? AND revoked=0').run(approvalMode, id, userId)
        : this.db.prepare('UPDATE devices SET approval_mode=?, policy_revision=policy_revision+1 WHERE id=? AND revoked=0').run(approvalMode, id);
      if (!res.changes) return false;
      this.audit('device_approval_mode_updated', { device: id, approvalMode }, userId);
      return true;
    });
    if (updated) this.hooks.onDeviceWake?.(id);
    return updated;
  }

  setDeviceRemoteApprovalMode(id: string, remoteApprovalMode: RemoteApprovalMode, userId?: string): boolean {
    return this.tx(() => {
      const res = userId
        ? this.db.prepare('UPDATE devices SET remote_approval_mode=? WHERE id=? AND user_id=? AND revoked=0').run(remoteApprovalMode, id, userId)
        : this.db.prepare('UPDATE devices SET remote_approval_mode=? WHERE id=? AND revoked=0').run(remoteApprovalMode, id);
      if (!res.changes) return false;
      this.audit('device_remote_approval_mode_updated', { device: id, remoteApprovalMode }, userId);
      return true;
    });
  }

  setDevicePolicy(
    id: string,
    caps: Capability[],
    approvalMode: ApprovalMode,
    userId?: string,
    remoteApprovalMode?: RemoteApprovalMode
  ): boolean {
    const taskEvents: string[] = [];
    const freedUsers = new Set<string>();
    const updated = this.tx(() => {
      const current = userId
        ? this.db.prepare('SELECT user_id,caps,approval_mode,remote_approval_mode FROM devices WHERE id=? AND user_id=? AND revoked=0').get(id, userId) as { user_id: string | null; caps: string; approval_mode: string; remote_approval_mode?: string } | undefined
        : this.db.prepare('SELECT user_id,caps,approval_mode,remote_approval_mode FROM devices WHERE id=? AND revoked=0').get(id) as { user_id: string | null; caps: string; approval_mode: string; remote_approval_mode?: string } | undefined;
      if (!current) return false;

      const encodedCaps = JSON.stringify(caps);
      const nextRemote = remoteApprovalMode ?? normalizeRemoteApprovalMode(current.remote_approval_mode);
      const agentPolicyChanged = encodedCaps !== String(current.caps) || approvalMode !== normalizeApprovalMode(current.approval_mode);
      const res = this.db.prepare(
        `UPDATE devices SET caps=?, approval_mode=?, remote_approval_mode=?, policy_revision=policy_revision+? WHERE id=? AND revoked=0`
      ).run(encodedCaps, approvalMode, nextRemote, agentPolicyChanged ? 1 : 0, id);
      if (!res.changes) return false;

      const owner = userId ?? current.user_id ?? undefined;
      this.audit('device_policy_updated', { device: id, capabilities: caps, approvalMode, remoteApprovalMode: nextRemote }, owner);

      // Immediately deny queued or remote awaiting_approval tasks that exceed the newly tightened capabilities
      const pendingTasks = this.db.prepare(
        "SELECT id,user_id,op,args FROM tasks WHERE device=? AND (status='queued' OR (status='awaiting_approval' AND approval_source='remote'))"
      ).all(id) as { id: string; user_id: string | null; op: Op; args: string }[];
      for (const task of pendingTasks) {
        let parsedArgs: Record<string, unknown> = {};
        try { parsedArgs = JSON.parse(String(task.args)) as Record<string, unknown>; } catch { parsedArgs = {}; }
        let allowed = false;
        try {
          allowed = caps.includes(capability(task.op, parsedArgs));
        } catch {
          allowed = false;
        }
        if (!allowed) {
          this.finish(task.id, 'denied', 'Permission restricted before execution.', undefined, 'permission_restricted');
          taskEvents.push(task.id);
          if (task.user_id) freedUsers.add(String(task.user_id));
        }
      }
      return true;
    });
    if (updated) {
      this.hooks.onDeviceWake?.(id);
      this.emitTaskEvents(taskEvents);
      this.wakeQueuedDevicesForUsers(freedUsers, id);
    }
    return updated;
  }

  deleteDeviceApprovalRule(deviceId: string, ruleId: string, userId?: string): boolean {
    return this.tx(() => {
      const res = userId
        ? this.db.prepare('DELETE FROM device_approval_rules WHERE id=? AND device_id=? AND user_id=?').run(ruleId, deviceId, userId)
        : this.db.prepare('DELETE FROM device_approval_rules WHERE id=? AND device_id=?').run(ruleId, deviceId);
      if (!res.changes) return false;
      this.audit('device_approval_rule_deleted', { device: deviceId, ruleId }, userId);
      return true;
    });
  }

  revoke(id: string, userId?: string) {
    const taskEvents: string[] = [];
    const freedUsers = new Set<string>();
    const revoked = this.tx(() => {
      const row = userId
        ? this.db.prepare('SELECT user_id FROM devices WHERE id=? AND user_id=? AND revoked=0').get(id, userId) as { user_id: string | null } | undefined
        : this.db.prepare('SELECT user_id FROM devices WHERE id=? AND revoked=0').get(id) as { user_id: string | null } | undefined;
      if (!row) return false;
      this.db.prepare('UPDATE devices SET revoked=1, seen=0 WHERE id=?').run(id);
      this.db.prepare('DELETE FROM device_approval_rules WHERE device_id=?').run(id);
      this.liveSeen.delete(id);
      this.interruptRevokedDeviceTasks(id, taskEvents, freedUsers);
      this.audit('device_revoked', { device: id }, row.user_id ?? userId);
      return true;
    });
    if (revoked) {
      this.hooks.onDeviceWake?.(id);
      this.emitTaskEvents(taskEvents);
      this.wakeQueuedDevicesForUsers(freedUsers, id);
    }
    return revoked;
  }

  private interruptRevokedDeviceTasks(device: string, taskEvents?: string[], freedUsers?: Set<string>) {
    for (const t of this.db.prepare(`SELECT id,user_id FROM tasks WHERE device=? AND status IN ${outstandingSql}`).all(device) as { id: string; user_id: string | null }[]) {
      const taskId = String(t.id);
      this.finish(taskId, 'interrupted', 'Device revoked. Work already started on the device may require local cleanup.', undefined, 'device_revoked');
      taskEvents?.push(taskId);
      if (t.user_id) freedUsers?.add(String(t.user_id));
    }
  }

  revokeAllDevices(userId?: string) {
    const revokedDeviceIds: string[] = [];
    const taskEvents: string[] = [];
    const freedUsers = new Set<string>();
    const result = this.tx(() => {
      const revoked = userId
        ? this.db.prepare('UPDATE devices SET revoked=1, seen=0 WHERE revoked=0 AND user_id=? RETURNING id').all(userId)
        : this.db.prepare('UPDATE devices SET revoked=1, seen=0 WHERE revoked=0 RETURNING id').all();
      for (const row of revoked) {
        const id = String(row.id);
        revokedDeviceIds.push(id);
        this.db.prepare('DELETE FROM device_approval_rules WHERE device_id=?').run(id);
        this.liveSeen.delete(id);
        this.interruptRevokedDeviceTasks(id, taskEvents, freedUsers);
      }
      const invites = userId
        ? this.db.prepare('DELETE FROM invites WHERE user_id=?').run(userId).changes
        : this.db.prepare('DELETE FROM invites').run().changes;
      const pairings = userId
        ? this.db.prepare("DELETE FROM auth WHERE kind='device-enrollment' AND (json_extract(data,'$.userId')=? OR json_extract(data,'$.userId') IS NULL)").run(userId).changes
        : this.db.prepare("DELETE FROM auth WHERE kind='device-enrollment'").run().changes;
      const summary = { revokedDevices: revoked.length, invalidatedPairings: Number(invites) + Number(pairings) };
      if (summary.revokedDevices || summary.invalidatedPairings) this.audit('devices_revoked_all', summary, userId);
      return summary;
    });
    for (const id of revokedDeviceIds) this.hooks.onDeviceWake?.(id);
    this.emitTaskEvents(taskEvents);
    this.wakeQueuedDevicesForUsers(freedUsers);
    return result;
  }

  private purgeDeviceRecord(id: string) {
    this.db.prepare('DELETE FROM retired_boots WHERE device=?').run(id);
    this.db.prepare('DELETE FROM device_catalog WHERE device=?').run(id);
    this.db.prepare('DELETE FROM device_approval_rules WHERE device_id=?').run(id);
    this.db.prepare('DELETE FROM devices WHERE id=? AND revoked=1').run(id);
    this.liveSeen.delete(id);
  }

  deleteRevokedDevice(id: string, userId?: string): boolean {
    return this.tx(() => {
      const row = userId
        ? this.db.prepare('SELECT user_id, name FROM devices WHERE id=? AND user_id=? AND revoked=1').get(id, userId) as { user_id: string | null; name: string } | undefined
        : this.db.prepare('SELECT user_id, name FROM devices WHERE id=? AND revoked=1').get(id) as { user_id: string | null; name: string } | undefined;
      if (!row) return false;
      this.purgeDeviceRecord(id);
      this.audit('device_deleted', { device: id, name: row.name }, row.user_id ?? userId);
      return true;
    });
  }

  clearRevokedDevices(userId?: string): { deletedDevices: number } {
    return this.tx(() => {
      const rows = userId
        ? this.db.prepare('SELECT id FROM devices WHERE revoked=1 AND user_id=?').all(userId)
        : this.db.prepare('SELECT id FROM devices WHERE revoked=1').all();
      for (const row of rows) {
        this.purgeDeviceRecord(String(row.id));
      }
      const deletedDevices = rows.length;
      if (deletedDevices) this.audit('devices_revoked_cleared', { deletedDevices }, userId);
      return { deletedDevices };
    });
  }

  markOffline(id: string, boot: string | null) {
    if (!boot) return;
    const taskEvents: string[] = [];
    const freedUsers = new Set<string>();
    const didMarkOffline = this.tx(() => {
      const dev = this.db.prepare('SELECT user_id, boot FROM devices WHERE id=? AND boot=? AND revoked=0').get(id, boot) as { user_id: string | null; boot: string } | undefined;
      if (!dev) return false;
      const now = this.nowFn();
      const mem = this.liveSeen.get(id);
      const flushedLastSeen = mem?.seen ?? 0;
      this.db.prepare('UPDATE devices SET seen=0, last_seen=MAX(COALESCE(last_seen,0),?) WHERE id=? AND boot=? AND revoked=0')
        .run(flushedLastSeen, id, boot);
      this.liveSeen.delete(id);
      const outstanding = this.db.prepare(`SELECT id,user_id FROM tasks WHERE device=? AND boot=? AND status IN ${liveSql}`).all(id, boot) as { id: string; user_id: string | null }[];
      for (const task of outstanding) {
        const taskId = String(task.id);
        this.finish(taskId, 'interrupted', 'Agent disconnected before reporting the result.', undefined, 'disconnected', now);
        taskEvents.push(taskId);
        if (task.user_id) freedUsers.add(String(task.user_id));
      }
      this.audit('device_offline', { device: id }, dev.user_id);
      return true;
    });
    if (didMarkOffline) {
      (this.hooks.onDeviceOffline ?? this.hooks.onDeviceWake)?.(id);
      this.emitTaskEvents(taskEvents);
      this.wakeQueuedDevicesForUsers(freedUsers, id);
    }
  }

  deviceByToken(token: string): DeviceRow | undefined {
    return this.stmtDeviceByToken.get(hash(token)) as DeviceRow | undefined;
  }

  // --- Tasks ---

  task(id: string, userId?: string): TaskRow | undefined {
    if (userId) {
      return this.db.prepare('SELECT * FROM tasks WHERE id=? AND user_id=?').get(id, userId) as TaskRow | undefined;
    }
    return this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as TaskRow | undefined;
  }

  taskStatusCounts(userId?: string): Record<string, number> {
    const rows = userId
      ? this.db.prepare('SELECT status,count(*) AS count FROM tasks WHERE user_id=? GROUP BY status').all(userId)
      : this.db.prepare('SELECT status,count(*) AS count FROM tasks GROUP BY status').all();
    return Object.fromEntries(rows.map(row => [String(row.status), Number(row.count)]));
  }

  recentTasks(limit = 60, device?: string, userId?: string) {
    let rows: Record<string, unknown>[];
    if (userId && device) {
      rows = this.db.prepare('SELECT * FROM tasks WHERE user_id=? AND device=? ORDER BY created DESC LIMIT ?').all(userId, device, limit) as Record<string, unknown>[];
    } else if (userId) {
      rows = this.db.prepare('SELECT * FROM tasks WHERE user_id=? ORDER BY created DESC LIMIT ?').all(userId, limit) as Record<string, unknown>[];
    } else if (device) {
      rows = this.db.prepare('SELECT * FROM tasks WHERE device=? ORDER BY created DESC LIMIT ?').all(device, limit) as Record<string, unknown>[];
    } else {
      rows = this.db.prepare('SELECT * FROM tasks ORDER BY created DESC LIMIT ?').all(limit) as Record<string, unknown>[];
    }
    return rows.map(row => this.view(row as unknown as TaskRow));
  }

  recentTaskSummaries(limit = 60, device?: string, userId?: string, statusFilter?: string) {
    const columns = `id, device, op, status, tool_name, cancel, created, changed, duration_ms,
      payload_purged, payload_purged_at, outcome_reason, result_recovered,
      approval_source, approval_expires_at,
      CASE WHEN outcome_reason IS NULL AND status='interrupted' THEN substr(output, 1, 256) ELSE NULL END AS output`;
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (userId) {
      clauses.push('user_id=?');
      params.push(userId);
    }
    if (device) {
      clauses.push('device=?');
      params.push(device);
    }
    if (statusFilter === 'active') {
      clauses.push(`status IN ${outstandingSql}`);
    } else if (statusFilter) {
      clauses.push('status=?');
      params.push(statusFilter);
    }
    const whereClause = clauses.length ? `WHERE ${clauses.join(' AND ')} ` : '';
    const rows = this.db.prepare(
      `SELECT ${columns} FROM tasks ${whereClause}ORDER BY created DESC LIMIT ?`
    ).all(...params, limit) as Record<string, unknown>[];
    return rows.map(row => {
      const t = row as unknown as TaskRow;
      const payloadPurged = !!t.payload_purged;
      return {
        id: t.id, device: t.device, operation: t.op, status: t.status,
        toolName: t.tool_name ?? undefined, cancelRequested: !!t.cancel,
        createdAt: new Date(t.created).toISOString(), updatedAt: new Date(t.changed).toISOString(),
        durationMs: t.duration_ms !== undefined && t.duration_ms !== null ? Number(t.duration_ms) : null,
        payloadPurged,
        ...(t.payload_purged_at ? { payloadPurgedAt: new Date(Number(t.payload_purged_at)).toISOString() } : {}),
        approvalSource: t.approval_source ?? null,
        ...(t.approval_expires_at ? { approvalExpiresAt: new Date(Number(t.approval_expires_at)).toISOString() } : {}),
        outcome: describeTaskOutcome(t),
        output: undefined,
        result: undefined
      };
    });
  }

  view(t: TaskRow) {
    const payloadPurged = !!t.payload_purged;
    const isRemoteAwaiting = t.status === 'awaiting_approval' && t.approval_source === 'remote' && !payloadPurged;
    let approvalContext: Record<string, unknown> = {};
    if (isRemoteAwaiting) {
      let parsedArgs: Record<string, unknown> = {};
      try { parsedArgs = JSON.parse(String(t.args)) as Record<string, unknown>; } catch { parsedArgs = {}; }
      const dev = this.db.prepare('SELECT name, policy, platform, remote_approval_mode FROM devices WHERE id=?')
        .get(t.device) as { name: string; policy: string | null; platform?: string | null; remote_approval_mode?: string | null } | undefined;
      const parsedPolicy = parseDevicePolicy(dev?.policy);
      let reqCap: Capability | null = null;
      try { reqCap = capability(t.op, parsedArgs); } catch { reqCap = null; }
      const remoteMode = normalizeRemoteApprovalMode(dev?.remote_approval_mode);
      const workspaceAccess = inspectTaskWorkspaceAccess(dev?.policy, dev?.platform, t.op, parsedArgs);
      const outsideWorkspace = workspaceAccess.outsideWorkspace || String(t.output ?? '').includes('outside the workspace');
      const rememberCandidate = remoteMode === 'smart' && !outsideWorkspace ? describeApprovalRuleCandidate(t.op, parsedArgs) : null;
      approvalContext = {
        approvalDigest: t.approval_digest ?? null,
        approvalArgs: parsedArgs,
        approvalCapability: reqCap,
        approvalRememberCandidate: rememberCandidate,
        approvalOutsideWorkspace: outsideWorkspace,
        approvalPaths: workspaceAccess.paths,
        deviceName: dev?.name ?? null,
        deviceWorkspace: parsedPolicy?.workspace ?? null
      };
    }
    return {
      id: t.id, device: t.device, operation: t.op, status: t.status,
      toolName: t.tool_name ?? undefined, cancelRequested: !!t.cancel,
      createdAt: new Date(t.created).toISOString(), updatedAt: new Date(t.changed).toISOString(),
      durationMs: t.duration_ms !== undefined && t.duration_ms !== null ? Number(t.duration_ms) : null,
      payloadPurged,
      ...(t.payload_purged_at ? { payloadPurgedAt: new Date(Number(t.payload_purged_at)).toISOString() } : {}),
      approvalSource: t.approval_source ?? null,
      ...(t.approval_expires_at ? { approvalExpiresAt: new Date(Number(t.approval_expires_at)).toISOString() } : {}),
      ...approvalContext,
      outcome: describeTaskOutcome(t),
      output: payloadPurged ? null : t.output,
      ...(!payloadPurged && t.mcp_result ? { result: JSON.parse(t.mcp_result) } : {})
    };
  }

  private matchesRememberedRule(deviceId: string, op: Op, args: Record<string, unknown>): boolean {
    const candidate = describeApprovalRuleCandidate(op, args);
    if (!candidate) return false;
    const row = this.db.prepare(
      'SELECT 1 FROM device_approval_rules WHERE device_id=? AND kind=? AND pattern=?'
    ).get(deviceId, candidate.kind, candidate.pattern);
    return Boolean(row);
  }

  submit(device: string, op: Op, args: object, userId?: string) {
    let shouldWake = false;
    const view = this.tx(() => {
      const dev = userId
        ? this.db.prepare('SELECT * FROM devices WHERE id=? AND user_id=? AND revoked=0').get(device, userId) as DeviceRow | undefined
        : this.db.prepare('SELECT * FROM devices WHERE id=? AND revoked=0').get(device) as DeviceRow | undefined;
      if (!dev) throw new Error('Unknown or revoked device.');
      const reqCap = capability(op, args as Record<string, unknown>);
      if (!JSON.parse(dev.caps).includes(reqCap)) throw new Error('Device is not paired for this operation.');
      const now = this.nowFn();
      const seen = this.deviceSeen(device, dev.seen);
      if (!this.isDeviceOnline(device, dev.revoked, seen, dev.boot, now)) throw new Error('Device is offline.');
      if (Number((this.db.prepare("SELECT count(*) AS n FROM tasks WHERE device=? AND (status='queued' OR (status='awaiting_approval' AND approval_source='remote'))").get(device) as { n: number }).n) >= maxWaiting)
        throw new Error('The device queue is full; wait for outstanding jobs.');
      const owner = dev.user_id ?? userId ?? this.resolveOwner();
      if (owner && Number((this.db.prepare("SELECT count(*) AS n FROM tasks WHERE user_id=? AND (status='queued' OR (status='awaiting_approval' AND approval_source='remote'))").get(owner) as { n: number }).n) >= this.maxUserWaiting)
        throw new Error('Your account task queue is full; wait for outstanding jobs across your devices.');
      const id = randomUUID(), body = JSON.stringify(args);
      const tool = (args as { tool?: unknown }).tool;
      const nativeName = op === 'dc_call' && typeof tool === 'string' ? tool : op === 'disconnect' ? 'shutdown' : null;
      const remoteMode = normalizeRemoteApprovalMode(dev.remote_approval_mode);
      const { outsideWorkspace } = inspectTaskWorkspaceAccess(dev.policy, dev.platform, op, args as Record<string, unknown>);
      let needsRemote = false;
      if (remoteMode === 'ask') {
        needsRemote = true;
      } else if (remoteMode === 'smart') {
        if (outsideWorkspace) {
          needsRemote = true;
        } else if (reqCap !== 'read') {
          needsRemote = !this.matchesRememberedRule(device, op, args as Record<string, unknown>);
        }
      }

      if (needsRemote) {
        const approvalDigest = hash(JSON.stringify({ device, op, args }));
        const approvalExpiresAt = now + approvalMs;
        const promptOutput = outsideWorkspace
          ? 'Target path is outside the workspace. Waiting for approval in the Remote.Command dashboard (/manage). Approval expires after five minutes.'
          : 'Waiting for approval in the Remote.Command dashboard (/manage). Approval expires after five minutes.';
        this.db.prepare(
          "INSERT INTO tasks(id,user_id,device,op,args,status,created,changed,deadline,tool_name,output,approval_source,approval_digest,approval_expires_at) VALUES(?,?,?,?,?,'awaiting_approval',?,?,?,?,?,?,?,?)"
        ).run(id, owner, device, op, body, now, now, approvalExpiresAt, nativeName, promptOutput, 'remote', approvalDigest, approvalExpiresAt);
        this.db.prepare("INSERT INTO usage_events(task_id,user_id,device_id,tool_name,op,status,created_at) VALUES(?,?,?,?,?,'awaiting_approval',?)")
          .run(id, owner, device, nativeName ?? op, op, now);
        this.audit('task_awaiting_remote_approval', { id, device, op, argsDigest: approvalDigest, remoteMode }, owner);
        shouldWake = false;
      } else {
        this.db.prepare("INSERT INTO tasks(id,user_id,device,op,args,status,created,changed,deadline,tool_name) VALUES(?,?,?,?,?,'queued',?,?,?,?)")
          .run(id, owner, device, op, body, now, now, now + 900000, nativeName);
        this.db.prepare("INSERT INTO usage_events(task_id,user_id,device_id,tool_name,op,status,created_at) VALUES(?,?,?,?,?,'queued',?)")
          .run(id, owner, device, nativeName ?? op, op, now);
        this.audit('task_submitted', { id, device, op, argsDigest: hash(body) }, owner);
        shouldWake = true;
      }
      return this.view(this.task(id)!);
    });
    if (shouldWake) this.hooks.onDeviceWake?.(device);
    return view;
  }

  decideRemoteApproval(
    taskId: string,
    decision: 'approve' | 'deny',
    userId?: string,
    opts?: { digest?: string; remember?: boolean }
  ) {
    let wakeDevice: string | undefined;
    let taskEventId: string | undefined;
    let errorMessage: string | undefined;
    let errorStatus = 400;
    const outcome = this.tx(() => {
      const task = this.task(taskId, userId);
      if (!task) {
        errorStatus = 404;
        errorMessage = 'Unknown or expired call.';
        return undefined;
      }
      if (task.status !== 'awaiting_approval' || task.approval_source !== 'remote') {
        errorStatus = 409;
        errorMessage = 'This approval request has already been resolved or is no longer awaiting remote approval.';
        return undefined;
      }
      if (task.cancel) {
        errorStatus = 409;
        errorMessage = 'This task was already cancelled.';
        return undefined;
      }
      if (opts?.digest !== undefined && opts.digest !== task.approval_digest) {
        errorStatus = 409;
        errorMessage = 'Approval parameters do not match the original operation.';
        return undefined;
      }
      const now = Date.now();
      if (task.approval_expires_at && now >= Number(task.approval_expires_at)) {
        this.finish(taskId, 'denied', 'Remote approval expired.', undefined, 'approval_expired');
        taskEventId = taskId;
        errorStatus = 409;
        errorMessage = 'Remote approval request expired.';
        return undefined;
      }

      if (decision === 'deny') {
        this.finish(taskId, 'denied', 'Denied in dashboard.', undefined, 'remote_denied');
        this.audit('task_remote_denied', { id: taskId, device: task.device }, task.user_id ?? userId);
        taskEventId = taskId;
        return this.view(this.task(taskId)!);
      }

      const dev = this.db.prepare('SELECT * FROM devices WHERE id=? AND revoked=0').get(task.device) as DeviceRow | undefined;
      if (!dev) {
        this.finish(taskId, 'interrupted', 'Device is unavailable or revoked.', undefined, 'device_revoked');
        taskEventId = taskId;
        errorStatus = 409;
        errorMessage = 'Device is unavailable or revoked.';
        return undefined;
      }

      let parsedArgs: Record<string, unknown> = {};
      try { parsedArgs = JSON.parse(String(task.args)) as Record<string, unknown>; } catch { parsedArgs = {}; }
      const caps = JSON.parse(dev.caps) as Capability[];
      let reqCap: Capability;
      try {
        reqCap = capability(task.op, parsedArgs);
      } catch {
        this.finish(taskId, 'denied', 'Invalid operation.', undefined, 'invalid_operation');
        taskEventId = taskId;
        errorStatus = 400;
        errorMessage = 'Invalid operation.';
        return undefined;
      }
      if (!caps.includes(reqCap)) {
        this.finish(taskId, 'denied', 'Permission restricted before execution.', undefined, 'permission_restricted');
        taskEventId = taskId;
        errorStatus = 409;
        errorMessage = 'Device permissions were restricted; this operation is no longer permitted.';
        return undefined;
      }

      const res = this.db.prepare(
        "UPDATE tasks SET status='queued', approval_source='remote_approved', approval_expires_at=NULL, seq=0, changed=?, deadline=?, output=NULL WHERE id=? AND status='awaiting_approval' AND approval_source='remote'"
      ).run(now, now + 900000, taskId);
      if (!res.changes) {
        errorStatus = 409;
        errorMessage = 'This approval request has already been resolved.';
        return undefined;
      }
      this.db.prepare("UPDATE usage_events SET status='queued' WHERE task_id=?").run(taskId);

      const { outsideWorkspace } = inspectTaskWorkspaceAccess(dev.policy, dev.platform, task.op, parsedArgs);
      const isOutside = outsideWorkspace || String(task.output ?? '').includes('outside the workspace');
      let savedRule: { id: string; kind: 'tool' | 'command_prefix'; pattern: string } | null = null;
      if (opts?.remember && !isOutside && normalizeRemoteApprovalMode(dev.remote_approval_mode) === 'smart') {
        const candidate = describeApprovalRuleCandidate(task.op, parsedArgs);
        const owner = task.user_id ?? dev.user_id ?? userId;
        if (candidate && owner) {
          const ruleId = randomUUID();
          this.db.prepare(
            'INSERT OR IGNORE INTO device_approval_rules(id,device_id,user_id,kind,pattern,created_at) VALUES(?,?,?,?,?,?)'
          ).run(ruleId, dev.id, owner, candidate.kind, candidate.pattern, now);
          savedRule = { id: ruleId, kind: candidate.kind, pattern: candidate.pattern };
        }
      }
      this.audit('task_remote_approved', { id: taskId, device: dev.id, rememberedRule: savedRule?.pattern ?? null }, task.user_id ?? userId);
      wakeDevice = dev.id;
      taskEventId = taskId;
      return this.view(this.task(taskId)!);
    });

    if (wakeDevice) this.hooks.onDeviceWake?.(wakeDevice);
    if (taskEventId) this.hooks.onTaskEvent?.(taskEventId);
    if (errorMessage) {
      const err = new Error(errorMessage) as Error & { statusCode?: number };
      err.statusCode = errorStatus;
      throw err;
    }
    return outcome!;
  }

  markBackground(id: string) {
    this.db.prepare('UPDATE tasks SET background=1 WHERE id=?').run(id);
  }

  backgroundCalls(limit: number, device?: string, userId?: string) {
    const rows = userId
      ? this.db.prepare(`SELECT id,device,tool_name,status,created,changed,output,outcome_reason,result_recovered FROM tasks
          WHERE background=1 AND user_id=? AND (? IS NULL OR device=?) ORDER BY created DESC, id DESC LIMIT ?`)
          .all(userId, device ?? null, device ?? null, limit)
      : this.db.prepare(`SELECT id,device,tool_name,status,created,changed,output,outcome_reason,result_recovered FROM tasks
          WHERE background=1 AND (? IS NULL OR device=?) ORDER BY created DESC, id DESC LIMIT ?`)
          .all(device ?? null, device ?? null, limit);
    return rows.map(row => ({
      call_id: row.id, device_id: row.device, tool_name: row.tool_name, status: row.status,
      outcome: describeTaskOutcome({
        status: String(row.status),
        output: row.output === null || row.output === undefined ? null : String(row.output),
        outcome_reason: row.outcome_reason === null || row.outcome_reason === undefined ? null : String(row.outcome_reason),
        result_recovered: row.result_recovered === null || row.result_recovered === undefined ? 0 : Number(row.result_recovered)
      }),
      created_at: new Date(Number(row.created)).toISOString(), updated_at: new Date(Number(row.changed)).toISOString()
    }));
  }

  finish(id: string, status: string, output: string, result?: Update['result'], outcomeReason?: string | null, nowOverride?: number) {
    const row = this.db.prepare('SELECT user_id, op, status, created FROM tasks WHERE id=?')
      .get(id) as { user_id: string | null; op: Op; status: string; created: number } | undefined;
    const now = nowOverride ?? this.nowFn();
    const durationMs = row ? Math.max(0, now - Number(row.created)) : null;
    this.db.prepare("UPDATE tasks SET status=?,changed=?,duration_ms=?,output=?,mcp_result=?,args='{}',outcome_reason=?,result_recovered=0 WHERE id=?")
      .run(status, now, durationMs, output, result ? JSON.stringify(result) : null, outcomeReason ?? null, id);
    this.db.prepare('UPDATE usage_events SET status=?,finished_at=?,duration_ms=? WHERE task_id=?')
      .run(status, now, durationMs, id);
    if (
      row?.user_id &&
      !terminal.some(s => s === row.status) &&
      (row.op === 'dc_call' || row.op === 'dc_resource') &&
      (status === 'succeeded' || status === 'failed')
    ) {
      this.db.prepare(
        'INSERT INTO usage_monthly(user_id,month,billable_calls,updated_at) VALUES(?,?,1,?) ON CONFLICT(user_id,month) DO UPDATE SET billable_calls=billable_calls+1, updated_at=excluded.updated_at'
      ).run(row.user_id, utcMonthKey(now), now);
    }
    this.audit('task_' + status, { id }, row?.user_id);
  }

  cancel(id: string, userId?: string) {
    const outcome = this.tx(() => {
      const task = this.task(id, userId);
      if (!task) throw new Error('Unknown task.');
      let becameTerminal = false;
      let wakeDevice = false;
      if (task.status === 'queued' || (task.status === 'awaiting_approval' && task.approval_source === 'remote')) {
        this.finish(id, 'cancelled', 'Cancelled before dispatch.');
        becameTerminal = true;
      } else if (!task.cancel && !terminal.some(s => s === task.status)) {
        this.db.prepare('UPDATE tasks SET cancel=1,changed=? WHERE id=?').run(Date.now(), id);
        this.audit('task_cancel_requested', { id }, task.user_id);
        wakeDevice = true;
      }
      return { view: this.view(this.task(id)!), device: task.device, userId: task.user_id, becameTerminal, wakeDevice };
    });
    if (outcome.wakeDevice) this.hooks.onDeviceWake?.(outcome.device);
    if (outcome.becameTerminal) {
      this.hooks.onTaskEvent?.(id);
      if (outcome.userId) this.wakeQueuedDevicesForUsers([outcome.userId]);
    }
    return outcome.view;
  }

  flushLiveSeen() {
    const dirty: [string, number][] = [];
    for (const [id, entry] of this.liveSeen) {
      if (entry.dirty) {
        dirty.push([id, entry.seen]);
        entry.dirty = false;
      }
    }
    if (!dirty.length) return;
    const stmt = this.db.prepare('UPDATE devices SET seen=?, last_seen=MAX(COALESCE(last_seen,0),?) WHERE id=? AND revoked=0');
    for (const [id, seen] of dirty) stmt.run(seen, seen, id);
  }

  private flushLiveOAuthActivity(now = Date.now()) {
    for (const [key, entry] of this.liveOAuthActivity) {
      if (entry.at > entry.flushedAt) {
        const clientId = key.slice(key.indexOf('\0') + 1);
        this.touchOAuthClient(clientId, entry.at);
        if (entry.digest) {
          const row = this.db.prepare("SELECT data FROM auth WHERE digest=? AND kind='access' AND expires>?").get(entry.digest, now) as { data: string } | undefined;
          if (row) {
            const parsed = JSON.parse(String(row.data)) as Record<string, unknown>;
            if ((Number(parsed.lastActiveAt) || 0) < entry.at) {
              this.updateAuthDataByDigest(entry.digest, { ...parsed, lastActiveAt: entry.at });
            }
          }
        }
        entry.flushedAt = entry.at;
      }
      if (now - entry.at > day) this.liveOAuthActivity.delete(key);
    }
  }

  purgeExpiredPayloads(resultTtlMinutes = this.defaultResultTtlMinutes, now = this.nowFn()): number {
    if (!Number.isFinite(resultTtlMinutes) || resultTtlMinutes <= 0) return 0;
    const cutoff = now - resultTtlMinutes * 60_000;
    const res = this.db.prepare(
      `UPDATE tasks SET args='{}', output=NULL, mcp_result=NULL, payload_purged=1, payload_purged_at=?
       WHERE rowid IN (SELECT rowid FROM tasks WHERE status IN ${doneSql} AND payload_purged=0 AND changed<? LIMIT 500)`
    ).run(now, cutoff);
    return Number(res.changes);
  }

  maintain(taskDays = 7, auditDays = 90, dcrClientDays = 30, usageDays = 210, resultTtlMinutes = this.defaultResultTtlMinutes) {
    const taskEvents: string[] = [];
    const freedUsers = new Set<string>();
    this.tx(() => {
      this.flushLiveSeen();
      const now = this.nowFn();
      this.flushLiveOAuthActivity(now);
      this._downgradeExpiredProUsers(now);
      for (const t of this.db.prepare("SELECT id,user_id FROM tasks WHERE status='awaiting_approval' AND approval_source='remote' AND approval_expires_at IS NOT NULL AND approval_expires_at<? LIMIT 500").all(now) as { id: string; user_id: string | null }[]) {
        const taskId = String(t.id);
        this.finish(taskId, 'denied', 'Remote approval expired.', undefined, 'approval_expired');
        taskEvents.push(taskId);
        if (t.user_id) freedUsers.add(String(t.user_id));
      }
      for (const t of this.db.prepare(`SELECT id,user_id,status,approval_source FROM tasks WHERE status NOT IN ${doneSql} AND deadline<? LIMIT 500`).all(now) as { id: string; user_id: string | null; status: string; approval_source?: string | null }[]) {
        const taskId = String(t.id);
        if (t.status === 'awaiting_approval' && t.approval_source === 'remote') {
          this.finish(taskId, 'denied', 'Remote approval expired.', undefined, 'approval_expired');
        } else {
          this.finish(taskId, t.status === 'queued' ? 'timed_out' : 'interrupted',
            t.status === 'queued' ? 'Expired before dispatch.' : 'Agent result was not received. Check the device before retrying.',
            undefined,
            t.status === 'queued' ? 'queued_expired' : 'lease_expired');
        }
        taskEvents.push(taskId);
        if (t.user_id) freedUsers.add(String(t.user_id));
      }
      this.purgeExpiredPayloads(resultTtlMinutes, now);
      this.db.prepare(`DELETE FROM tasks WHERE rowid IN (SELECT rowid FROM tasks WHERE status IN ${doneSql} AND changed<? LIMIT 500)`).run(now - taskDays * day);
      this.db.prepare('DELETE FROM usage_events WHERE rowid IN (SELECT rowid FROM usage_events WHERE created_at<? LIMIT 500)').run(now - Math.max(usageDays, 210) * day);
      this.db.prepare('DELETE FROM audit WHERE rowid IN (SELECT rowid FROM audit WHERE at<? LIMIT 500)').run(now - auditDays * day);
      this.db.prepare('DELETE FROM invites WHERE rowid IN (SELECT rowid FROM invites WHERE expires<? LIMIT 500)').run(now);
      this.db.prepare('DELETE FROM auth WHERE rowid IN (SELECT rowid FROM auth WHERE expires<? LIMIT 500)').run(now);
      this.db.prepare('DELETE FROM oauth_clients WHERE rowid IN (SELECT rowid FROM oauth_clients WHERE COALESCE(last_used_at, created_at)<? LIMIT 500)').run(now - dcrClientDays * day);
    });
    this.emitTaskEvents(taskEvents);
    this.wakeQueuedDevicesForUsers(freedUsers);
  }

  private applyTaskUpdate(
    u: Update,
    expectedDevice: string,
    expectedBoot: string,
    now: number,
    ack: string[],
    ackResults: SyncAckOutcome[],
    taskEvents: string[],
    freedUsers: Set<string>,
    options?: { fromPreviousBoot?: boolean; allowOnlyRecovery?: boolean }
  ) {
    const recordAck = (status: SyncAckOutcome['status'], reason?: string) => {
      ack.push(u.id);
      ackResults.push({ id: u.id, status, ...(reason ? { reason } : {}) });
    };
    const t = this.task(u.id);
    if (!t) {
      recordAck('expired', 'task_not_found');
      return;
    }
    if (t.device !== expectedDevice) {
      recordAck('unrecoverable', 'device_mismatch');
      return;
    }
    if (t.boot !== expectedBoot) {
      recordAck(t.payload_purged ? 'expired' : 'unrecoverable', t.payload_purged ? 'payload_purged' : 'boot_mismatch');
      return;
    }

    let canReconcile = false;
    if (t.status === 'interrupted' && terminal.some(s => s === u.status) && u.status !== 'interrupted') {
      if (!provisionalInterruptReasons.has(String(t.outcome_reason ?? ''))) {
        recordAck('unrecoverable', String(t.outcome_reason || 'non_recoverable_interrupt'));
        return;
      }
      if (t.payload_purged) {
        this.audit('task_result_recovery_expired', { id: u.id, reason: 'payload_purged' }, t.user_id);
        recordAck('expired', 'payload_purged');
        return;
      }
      const ttlMinutes = this.getResultTtlMinutes(this.defaultResultTtlMinutes);
      if (ttlMinutes > 0 && now - Number(t.changed) >= ttlMinutes * 60_000) {
        this.db.prepare(
          "UPDATE tasks SET args='{}', output=NULL, mcp_result=NULL, payload_purged=1, payload_purged_at=? WHERE id=? AND payload_purged=0"
        ).run(now, u.id);
        this.audit('task_result_recovery_expired', { id: u.id, reason: 'retention_expired' }, t.user_id);
        recordAck('expired', 'retention_expired');
        return;
      }
      canReconcile = true;
    }

    if (terminal.some(s => s === t.status) && !canReconcile) {
      if (t.status === u.status) {
        recordAck('duplicate', 'already_terminal');
      } else if (t.payload_purged) {
        recordAck('expired', 'payload_purged');
      } else {
        recordAck('unrecoverable', 'already_terminal_different_status');
      }
      return;
    }
    if (options?.allowOnlyRecovery && !canReconcile) {
      recordAck('unrecoverable', 'not_recoverable');
      return;
    }
    if (u.seq <= t.seq || (!canReconcile && t.status === 'running' && u.status === 'awaiting_approval')) return;

    if (terminal.some(s => s === u.status)) {
      const durationMs = Math.max(0, now - Number(t.created));
      const recovered = canReconcile || Boolean(options?.fromPreviousBoot);
      const nextReason = u.status === 'interrupted' ? 'cancelled_mid_flight' : null;
      const whereClause = canReconcile
        ? `WHERE id=? AND device=? AND boot=? AND seq<? AND status='interrupted' AND payload_purged=0 AND outcome_reason IN ('disconnected','lease_expired','agent_restarted')`
        : `WHERE id=? AND device=? AND boot=? AND seq<? AND status NOT IN ${doneSql}`;
      const res = this.db.prepare(
        `UPDATE tasks SET status=?,seq=?,changed=?,duration_ms=?,output=?,mcp_result=?,args='{}',outcome_reason=?,result_recovered=? ${whereClause}`
      ).run(u.status, u.seq, now, durationMs, u.output ?? '', u.result ? JSON.stringify(u.result) : null, nextReason, recovered ? 1 : 0, u.id, expectedDevice, expectedBoot, u.seq);
      if (res.changes) {
        this.db.prepare('UPDATE usage_events SET status=?,finished_at=?,duration_ms=? WHERE task_id=?').run(u.status, now, durationMs, u.id);
        if (
          t.user_id &&
          (t.op === 'dc_call' || t.op === 'dc_resource') &&
          (u.status === 'succeeded' || u.status === 'failed')
        ) {
          this.db.prepare(
            'INSERT INTO usage_monthly(user_id,month,billable_calls,updated_at) VALUES(?,?,1,?) ON CONFLICT(user_id,month) DO UPDATE SET billable_calls=billable_calls+1, updated_at=excluded.updated_at'
          ).run(t.user_id, utcMonthKey(now), now);
        }
        if (recovered) {
          this.audit('task_result_recovered', { id: u.id, status: u.status }, t.user_id);
        }
        this.audit('task_' + u.status, { id: u.id }, t.user_id);
        taskEvents.push(u.id);
        if (t.user_id) freedUsers.add(String(t.user_id));
        recordAck('accepted');
      } else {
        recordAck('unrecoverable', 'conflict');
      }
      return;
    }

    if (u.status === 'awaiting_approval' && u.escalateRemoteApproval) {
      let parsedArgs: Record<string, unknown> = {};
      try { parsedArgs = JSON.parse(String(t.args)) as Record<string, unknown>; } catch { parsedArgs = {}; }
      const approvalDigest = hash(JSON.stringify({ device: expectedDevice, op: t.op, args: parsedArgs }));
      const approvalExpiresAt = now + approvalMs;
      const promptOutput = u.output || 'Target path is outside the workspace. Waiting for approval in the Remote.Command dashboard (/manage). Approval expires after five minutes.';
      const res = this.db.prepare(
        "UPDATE tasks SET status='awaiting_approval', boot=NULL, seq=?, changed=?, deadline=?, output=?, approval_source='remote', approval_digest=?, approval_expires_at=? WHERE id=? AND device=? AND boot=? AND seq<? AND status IN ('dispatched','awaiting_approval','running')"
      ).run(u.seq, now, approvalExpiresAt, promptOutput, approvalDigest, approvalExpiresAt, u.id, expectedDevice, expectedBoot, u.seq);
      if (res.changes) {
        this.audit('task_awaiting_remote_approval', { id: u.id, device: expectedDevice, op: t.op, argsDigest: approvalDigest, escalated: true }, t.user_id);
        this.db.prepare("UPDATE usage_events SET status='awaiting_approval' WHERE task_id=?").run(u.id);
        taskEvents.push(u.id);
        if (t.user_id) freedUsers.add(String(t.user_id));
        recordAck('accepted');
      } else {
        recordAck('duplicate', 'already_escalated');
      }
      return;
    }

    const allowedCurrent = u.status === 'awaiting_approval'
      ? "('dispatched','awaiting_approval')"
      : "('dispatched','awaiting_approval','running')";
    const newDeadline = Math.min(Number(t.created) + this.maxTaskLifetimeMs, Math.max(Number(t.deadline), now + this.taskLeaseMs));
    const nextOutput = u.status === t.status && u.output === undefined ? t.output : (u.output ?? null);
    const res = this.db.prepare(
      `UPDATE tasks SET status=?,seq=?,changed=?,deadline=?,output=?
       WHERE id=? AND device=? AND boot=? AND seq<? AND status IN ${allowedCurrent}`
    ).run(u.status, u.seq, now, newDeadline, nextOutput, u.id, expectedDevice, expectedBoot, u.seq);
    if (res.changes && t.status !== u.status) {
      this.audit('task_' + u.status, { id: u.id }, t.user_id);
      this.db.prepare('UPDATE usage_events SET status=? WHERE task_id=?').run(u.status, u.id);
      if (u.status === 'awaiting_approval') taskEvents.push(u.id);
    }
  }

  sync(
    device: string,
    boot: string,
    platform: string,
    updates: Update[],
    catalog?: Catalog,
    ready = true,
    policy?: DevicePolicy,
    agentVersion?: string,
    appliedPolicyRevision?: number
  ) {
    const now = this.nowFn();
    // Fast read-only path: steady heartbeat with no updates, no catalog change, no policy/version update, and no pending/active work
    if (ready && updates.length === 0 && !catalog && !policy) {
      const mem = this.liveSeen.get(device);
      if (mem && mem.boot === boot && mem.platform === platform && (!agentVersion || mem.agentVersion === agentVersion)) {
        const devCheck = this.stmtSyncFastDev.get(device) as {
          boot: string | null; revoked: number; caps?: string; approval_mode?: string | null;
          policy_revision?: number | null; synced_policy_revision?: number | null;
        } | undefined;
        const policyRevision = Number(devCheck?.policy_revision ?? 1);
        const syncedRevision = Number(devCheck?.synced_policy_revision ?? 0);
        const policySynced = syncedRevision >= policyRevision
          && (appliedPolicyRevision === undefined || appliedPolicyRevision === syncedRevision);
        if (devCheck && !devCheck.revoked && devCheck.boot === boot && policySynced) {
          const hasWork = this.stmtSyncFastWork.get(device);
          if (!hasWork) {
            mem.seen = now;
            mem.dirty = true;
            const fastCaps = parseDeviceCaps(devCheck.caps);
            return {
              jobs: [],
              cancel: [],
              ack: [],
              approvalMode: normalizeApprovalMode(devCheck.approval_mode),
              gatewayVersion: projectVersion,
              ...(fastCaps ? { capabilities: fastCaps } : {})
            };
          }
        }
      }
    }

    const taskEvents: string[] = [];
    const freedUsers = new Set<string>();
    const reply = this.tx(() => {
      const dev = this.db.prepare('SELECT * FROM devices WHERE id=? AND revoked=0').get(device) as DeviceRow | undefined;
      if (!dev || this.db.prepare('SELECT 1 FROM retired_boots WHERE device=? AND boot=?').get(device, boot)) return;
      for (const t of this.db.prepare(`SELECT id,user_id FROM tasks WHERE device=? AND status IN ${outstandingSql} AND op NOT IN (${operationPlaceholders})`).all(device, ...names) as { id: string; user_id: string | null }[]) {
        const taskId = String(t.id);
        this.finish(taskId, 'interrupted', 'This operation is unavailable on the current Agent.', undefined, 'unsupported_operation');
        taskEvents.push(taskId);
        if (t.user_id) freedUsers.add(String(t.user_id));
      }

      const ack: string[] = [];
      const ackResults: SyncAckOutcome[] = [];
      if (dev.boot && dev.boot !== boot) {
        // Flush buffered terminal results from the immediately preceding boot before retiring it.
        if (!this.db.prepare('SELECT 1 FROM retired_boots WHERE device=? AND boot=?').get(device, dev.boot)) {
          for (const u of updates) {
            if (u.boot === dev.boot && terminal.some(s => s === u.status)) {
              this.applyTaskUpdate(u, device, u.boot, now, ack, ackResults, taskEvents, freedUsers, { fromPreviousBoot: true });
            }
          }
        }
        this.db.prepare('INSERT OR IGNORE INTO retired_boots VALUES(?,?)').run(device, dev.boot);
        for (const t of this.db.prepare(`SELECT id,user_id FROM tasks WHERE device=? AND boot IS NOT NULL AND status IN ${liveSql}`).all(device) as { id: string; user_id: string | null }[]) {
          const taskId = String(t.id);
          this.finish(
            taskId,
            'interrupted',
            'Agent restarted before reporting the result. Work may have already run and is not replayed. Check the target file or task state before retrying.',
            undefined,
            'agent_restarted'
          );
          taskEvents.push(taskId);
          if (t.user_id) freedUsers.add(String(t.user_id));
        }
      }
      if (catalog) this.db.prepare('INSERT INTO device_catalog VALUES(?,?) ON CONFLICT(device) DO UPDATE SET catalog=excluded.catalog').run(device, JSON.stringify(catalog));
      const parsedCaps = parseDeviceCaps(dev.caps) ?? ['read'];
      const approvalMode = normalizeApprovalMode(dev.approval_mode);
      const curPolicyRev = Number(dev.policy_revision ?? 1);
      const curSyncedRev = Number(dev.synced_policy_revision ?? 0);
      let nextSyncedRev = curSyncedRev;
      if (appliedPolicyRevision !== undefined && Number.isFinite(appliedPolicyRevision)) {
        nextSyncedRev = Math.max(curSyncedRev, Math.min(curPolicyRev, Math.floor(appliedPolicyRevision)));
      } else if (curSyncedRev === 0 && curPolicyRev === 1 && ready) {
        nextSyncedRev = 1;
      } else if (policy) {
        const uploadedCaps = [...policy.capabilities].sort().join(',');
        const currentCapsKey = parsedCaps.slice().sort().join(',');
        const uploadedMode = policy.approvalMode ?? 'client';
        if (uploadedCaps === currentCapsKey && uploadedMode === approvalMode) {
          nextSyncedRev = curPolicyRev;
        }
      }

      this.db.prepare('UPDATE devices SET boot=?,seen=?,last_seen=MAX(COALESCE(last_seen,0),?),platform=?,agent_version=COALESCE(?,agent_version),synced_policy_revision=? WHERE id=?')
        .run(boot, ready ? now : 0, now, platform, agentVersion ?? null, nextSyncedRev, device);
      if (policy) {
        this.db.prepare('UPDATE devices SET policy=?, policy_updated_at=? WHERE id=?')
          .run(JSON.stringify(policy), now, device);
      }
      const nextAgentVersion = agentVersion ?? (dev.agent_version ? String(dev.agent_version) : null);
      if (ready) this.liveSeen.set(device, { seen: now, boot, platform, agentVersion: nextAgentVersion, dirty: false });
      else this.liveSeen.delete(device);

      for (const u of updates) {
        if (u.boot && u.boot !== boot) {
          if (!ack.includes(u.id)) {
            if (terminal.some(s => s === u.status)) {
              this.applyTaskUpdate(u, device, u.boot, now, ack, ackResults, taskEvents, freedUsers, { fromPreviousBoot: true, allowOnlyRecovery: true });
            } else {
              ack.push(u.id);
              ackResults.push({ id: u.id, status: 'unrecoverable', reason: 'stale_boot_non_terminal' });
            }
          }
          continue;
        }
        this.applyTaskUpdate(u, device, boot, now, ack, ackResults, taskEvents, freedUsers);
      }
      const ownerRow = dev.user_id
        ? (this.db.prepare('SELECT email FROM users WHERE id=?').get(dev.user_id) as { email?: string | null } | undefined)
        : undefined;
      const deviceMeta = {
        ...(dev.name ? { deviceName: String(dev.name).slice(0, 128) } : {}),
        ...(ownerRow?.email ? { userEmail: String(ownerRow.email).slice(0, 256) } : {}),
        capabilities: parsedCaps,
        policyRevision: curPolicyRev
      };
      const active = this.db.prepare(`SELECT * FROM tasks WHERE device=? AND boot IS NOT NULL AND status IN ${liveSql} ORDER BY created`).all(device) as TaskRow[];
      if (!ready) {
        return {
          jobs: [],
          cancel: active.filter(task => task.cancel).map(task => task.id),
          ack,
          ...(ackResults.length ? { ackResults } : {}),
          approvalMode,
          gatewayVersion: projectVersion,
          ...deviceMeta
        };
      }
      const deviceSlots = Math.max(0, maxActive - active.length);
      let dispatchLimit = deviceSlots;
      if (dev.user_id && dispatchLimit > 0) {
        const userLiveRow = this.db.prepare(`SELECT count(*) AS n FROM tasks WHERE user_id=? AND boot IS NOT NULL AND status IN ${liveSql}`).get(dev.user_id) as { n: number };
        dispatchLimit = Math.min(deviceSlots, Math.max(0, this.maxUserActive - Number(userLiveRow.n)));
      }
      const pending = dispatchLimit > 0
        ? (this.db.prepare("SELECT * FROM tasks WHERE device=? AND status='queued' AND deadline>? ORDER BY created").all(device, now) as TaskRow[])
        : [];
      const dispatchedPending: TaskRow[] = [];
      for (const t of pending) {
        if (dispatchedPending.length >= dispatchLimit) break;
        let parsedArgs: Record<string, unknown> = {};
        try { parsedArgs = JSON.parse(String(t.args)) as Record<string, unknown>; } catch { parsedArgs = {}; }
        let allowed = false;
        try { allowed = parsedCaps.includes(capability(t.op, parsedArgs)); } catch { allowed = false; }
        if (!allowed) {
          this.finish(t.id, 'denied', 'Permission restricted before execution.', undefined, 'permission_restricted');
          taskEvents.push(t.id);
          if (t.user_id) freedUsers.add(String(t.user_id));
          continue;
        }
        const leaseDeadline = Math.min(Number(t.created) + this.maxTaskLifetimeMs, now + this.taskLeaseMs);
        this.db.prepare("UPDATE tasks SET status='dispatched',boot=?,changed=?,deadline=? WHERE id=?").run(boot, now, leaseDeadline, t.id);
        this.db.prepare("UPDATE usage_events SET status='dispatched' WHERE task_id=?").run(t.id);
        this.audit('task_dispatched', { id: t.id, device }, t.user_id);
        dispatchedPending.push(t);
      }
      const remoteMode = normalizeRemoteApprovalMode(dev.remote_approval_mode);
      const jobs = [...active.filter(t => t.status === 'dispatched'), ...dispatchedPending].map(t => ({
        id: t.id,
        op: t.op,
        args: JSON.parse(t.args),
        ...(remoteMode === 'full' || t.approval_source === 'remote_approved' ? { allowOutsideWorkspace: true } : {})
      }));
      return {
        jobs,
        cancel: active.filter(t => t.cancel).map(t => t.id),
        ack,
        ...(ackResults.length ? { ackResults } : {}),
        approvalMode,
        gatewayVersion: projectVersion,
        ...deviceMeta
      };
    });
    if (reply) {
      this.emitTaskEvents(taskEvents);
      this.wakeQueuedDevicesForUsers(freedUsers, device, now);
    }
    return reply;
  }

  // --- OAuth Clients ---

  registerOAuthClient(input: {
    clientName: string | null;
    redirectUris: string[];
    grantTypes: string[];
    responseTypes: string[];
    tokenEndpointAuthMethod: string;
    scope: string | null;
  }): { clientId: string; clientSecret: string; createdAt: number } {
    return this.tx(() => {
      const clientId = 'rcm_' + secret().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
      const clientSecret = secret();
      const createdAt = Date.now();
      this.db.prepare(
        'INSERT INTO oauth_clients(client_id,client_secret_hash,client_name,redirect_uris,grant_types,response_types,token_endpoint_auth_method,scope,created_at) VALUES(?,?,?,?,?,?,?,?,?)'
      ).run(
        clientId,
        hash(clientSecret),
        input.clientName,
        JSON.stringify(input.redirectUris),
        JSON.stringify(input.grantTypes),
        JSON.stringify(input.responseTypes),
        input.tokenEndpointAuthMethod,
        input.scope,
        createdAt
      );
      this.audit('oauth_client_registered', { clientId, clientName: input.clientName, redirectUris: input.redirectUris });
      return { clientId, clientSecret, createdAt };
    });
  }

  touchOAuthClient(clientId: string, at = Date.now()): void {
    this.db.prepare('UPDATE oauth_clients SET last_used_at=MAX(COALESCE(last_used_at,0),?) WHERE client_id=?').run(at, clientId);
  }

  recordOAuthActivity(userId: string | undefined, clientId: string | undefined, accessDigest?: string, now = Date.now()): void {
    if (!clientId) return;
    if (userId) {
      const key = this.oauthActivityKey(userId, clientId);
      const prev = this.liveOAuthActivity.get(key);
      const shouldFlush = !prev || now - prev.flushedAt >= 60_000;
      const at = Math.max(prev?.at ?? 0, now);
      this.liveOAuthActivity.set(key, {
        at,
        flushedAt: shouldFlush ? at : (prev?.flushedAt ?? 0),
        digest: accessDigest ?? prev?.digest
      });
      if (shouldFlush) {
        this.touchOAuthClient(clientId, at);
        if (accessDigest) {
          const row = this.db.prepare("SELECT data FROM auth WHERE digest=? AND kind='access' AND expires>?").get(accessDigest, now) as { data: string } | undefined;
          if (row) {
            const parsed = JSON.parse(String(row.data)) as Record<string, unknown>;
            if ((Number(parsed.lastActiveAt) || 0) < at) {
              this.updateAuthDataByDigest(accessDigest, { ...parsed, lastActiveAt: at });
            }
          }
        }
      }
      return;
    }
    this.touchOAuthClient(clientId, now);
  }

  listAuthorizedOAuthClients(userId: string): AuthorizedOAuthClient[] {
    const rows = this.db.prepare(
      "SELECT digest, kind, expires, data FROM auth WHERE kind IN ('access','refresh') AND expires>? AND json_extract(data,'$.userId')=?"
    ).all(Date.now(), userId) as { digest: string; kind: string; expires: number; data: string }[];

    type Group = {
      sessions: Set<string>;
      minAuthorizedAt: number | null;
      maxLastActiveAt: number | null;
      maxExpires: number;
      tokenClientName: string | null;
      tokenOrigins: Set<string>;
    };
    const grouped = new Map<string, Group>();

    for (const row of rows) {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(String(row.data)) as Record<string, unknown>;
      } catch {
        continue;
      }
      const clientId = typeof data.clientId === 'string' && data.clientId ? data.clientId : null;
      if (!clientId) continue;

      let group = grouped.get(clientId);
      if (!group) {
        group = {
          sessions: new Set<string>(),
          minAuthorizedAt: null,
          maxLastActiveAt: null,
          maxExpires: 0,
          tokenClientName: null,
          tokenOrigins: new Set<string>()
        };
        grouped.set(clientId, group);
      }

      const sessionKey = typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : String(row.digest);
      group.sessions.add(sessionKey);

      const authAt = typeof data.authorizedAt === 'number' && Number.isFinite(data.authorizedAt) ? data.authorizedAt : null;
      if (authAt !== null && (group.minAuthorizedAt === null || authAt < group.minAuthorizedAt)) {
        group.minAuthorizedAt = authAt;
      }

      const activeCandidate = typeof data.lastActiveAt === 'number' && Number.isFinite(data.lastActiveAt)
        ? data.lastActiveAt
        : authAt;
      if (activeCandidate !== null && (group.maxLastActiveAt === null || activeCandidate > group.maxLastActiveAt)) {
        group.maxLastActiveAt = activeCandidate;
      }

      const expires = Number(row.expires);
      if (expires > group.maxExpires) group.maxExpires = expires;

      if (!group.tokenClientName && typeof data.clientName === 'string' && data.clientName.trim()) {
        group.tokenClientName = data.clientName.trim();
      }
      if (typeof data.redirectOrigin === 'string' && data.redirectOrigin) {
        group.tokenOrigins.add(data.redirectOrigin);
      }
    }

    const results: (AuthorizedOAuthClient & { _sortActive: number })[] = [];
    for (const [clientId, group] of grouped) {
      const registered = this.findOAuthClient(clientId);
      const originSet = new Set<string>();
      for (const uri of registered?.redirectUris ?? []) {
        try {
          originSet.add(new URL(uri).origin);
        } catch {
          // Ignore malformed URI in historical client records
        }
      }
      for (const origin of group.tokenOrigins) originSet.add(origin);

      const liveAt = this.liveOAuthActivity.get(this.oauthActivityKey(userId, clientId))?.at ?? 0;
      const lastActiveMs = Math.max(group.maxLastActiveAt ?? 0, group.minAuthorizedAt ?? 0, liveAt);
      const clientName = registered?.clientName || group.tokenClientName || clientId;

      results.push({
        clientId,
        clientName,
        redirectOrigins: [...originSet],
        authorizedAt: group.minAuthorizedAt ? new Date(group.minAuthorizedAt).toISOString() : null,
        lastActiveAt: lastActiveMs > 0 ? new Date(lastActiveMs).toISOString() : null,
        expiresAt: new Date(group.maxExpires).toISOString(),
        activeSessions: group.sessions.size,
        _sortActive: lastActiveMs
      });
    }

    results.sort((a, b) =>
      (b._sortActive - a._sortActive) ||
      a.clientName.localeCompare(b.clientName) ||
      a.clientId.localeCompare(b.clientId)
    );
    return results.map(({ _sortActive: _, ...client }) => client);
  }

  revokeOAuthClient(clientId: string, userId: string): number {
    return this.tx(() => {
      let clientName = this.findOAuthClient(clientId)?.clientName ?? null;
      if (!clientName) {
        const meta = this.db.prepare(
          "SELECT json_extract(data,'$.clientName') AS name FROM auth WHERE kind IN ('access','code','refresh') AND json_extract(data,'$.userId')=? AND json_extract(data,'$.clientId')=? AND json_extract(data,'$.clientName') IS NOT NULL LIMIT 1"
        ).get(userId, clientId) as { name: string | null } | undefined;
        if (meta?.name) clientName = String(meta.name);
      }

      const res = this.db.prepare(
        "DELETE FROM auth WHERE kind IN ('access','code','refresh') AND json_extract(data,'$.userId')=? AND json_extract(data,'$.clientId')=?"
      ).run(userId, clientId);
      const revokedTokens = Number(res.changes);
      this.liveOAuthActivity.delete(this.oauthActivityKey(userId, clientId));

      if (revokedTokens > 0) {
        this.audit('oauth_client_revoked', {
          clientId,
          ...(clientName ? { clientName } : {}),
          revokedTokens
        }, userId);
      }
      return revokedTokens;
    });
  }

  findOAuthClient(clientId: string): RegisteredOAuthClient | null {
    const row = this.db.prepare('SELECT * FROM oauth_clients WHERE client_id=?').get(clientId);
    if (!row) return null;
    return {
      clientId: String(row.client_id),
      clientSecretHash: String(row.client_secret_hash),
      clientName: row.client_name ? String(row.client_name) : null,
      redirectUris: JSON.parse(String(row.redirect_uris)) as string[],
      grantTypes: JSON.parse(String(row.grant_types)) as string[],
      responseTypes: JSON.parse(String(row.response_types)) as string[],
      tokenEndpointAuthMethod: String(row.token_endpoint_auth_method),
      scope: row.scope ? String(row.scope) : null,
      createdAt: Number(row.created_at),
      lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null
    };
  }

  // --- Admin Governance ---

  private _revokeUserSessions(userId: string): number {
    const res = this.db.prepare(
      "DELETE FROM auth WHERE kind IN ('dashboard','access','code','refresh') AND json_extract(data,'$.userId')=?"
    ).run(userId);
    const prefix = `${userId}\0`;
    for (const key of this.liveOAuthActivity.keys()) {
      if (key.startsWith(prefix)) this.liveOAuthActivity.delete(key);
    }
    return Number(res.changes);
  }

  storageStats(): StoreStorageStats {
    const safeSize = (filePath: string): number => {
      if (!filePath || filePath === ':memory:') return 0;
      try {
        return Number(statSync(filePath).size) || 0;
      } catch {
        return 0;
      }
    };
    let ok = false;
    let journalMode = 'unknown';
    try {
      this.db.prepare('SELECT 1').get();
      const row = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode?: unknown } | undefined;
      if (row && typeof row.journal_mode === 'string') journalMode = row.journal_mode;
      ok = true;
    } catch {
      ok = false;
    }
    const dbBytes = safeSize(this.dbPath);
    const walBytes = safeSize(`${this.dbPath}-wal`);
    const shmBytes = safeSize(`${this.dbPath}-shm`);
    return {
      ok,
      dbBytes,
      walBytes,
      shmBytes,
      totalBytes: dbBytes + walBytes + shmBytes,
      journalMode
    };
  }

  adminOverview(now = Date.now()) {
    this.downgradeExpiredProUsers(now);
    const d = new Date(now);
    const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    const since30d = now - 30 * day;
    const month = utcMonthKey(now);

    const userStats = this.db.prepare(
      `SELECT
        COUNT(*) AS total_users,
        SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active_users,
        SUM(CASE WHEN status='disabled' THEN 1 ELSE 0 END) AS disabled_users,
        SUM(CASE WHEN plan='pro' THEN 1 ELSE 0 END) AS pro_users,
        SUM(CASE WHEN plan='free' THEN 1 ELSE 0 END) AS free_users,
        SUM(CASE WHEN role='admin' THEN 1 ELSE 0 END) AS admin_users
      FROM users`
    ).get() as Record<string, number | null>;

    const allDevices = this.devices();
    const activeDevices = allDevices.filter(dev => !dev.revoked);
    const onlineDevices = activeDevices.filter(dev => dev.online).length;
    let currentVersionDevices = 0;
    let outdatedDevices = 0;
    let unknownVersionDevices = 0;
    for (const dev of activeDevices) {
      const vs = evaluateVersionStatus(dev.agentVersion, projectVersion);
      if (vs === 'current' || vs === 'ahead') currentVersionDevices++;
      else if (vs === 'unknown') unknownVersionDevices++;
      else outdatedDevices++;
    }

    const monthCalls = this.monthlyCalls(undefined, now);
    const monthBillableRow = this.db.prepare('SELECT COALESCE(SUM(billable_calls),0) AS n FROM usage_monthly WHERE month=?')
      .get(month) as { n: number };
    const last30dRow = this.db.prepare('SELECT COUNT(*) AS n FROM usage_events WHERE created_at>=?')
      .get(since30d) as { n: number };
    const activeTasksRow = this.db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE status NOT IN ${doneSql}`)
      .get() as { n: number };
    const activeInvitesRow = this.db.prepare(
      'SELECT COUNT(*) AS n FROM registration_invites WHERE revoked=0 AND used_count<max_uses AND (expires_at IS NULL OR expires_at>?)'
    ).get(now) as { n: number };
    const activeCodesRow = this.db.prepare(
      'SELECT COUNT(*) AS n FROM redeem_codes WHERE revoked=0 AND used_count<max_uses AND (expires_at IS NULL OR expires_at>?)'
    ).get(now) as { n: number };
    const totalRedemptionsRow = this.db.prepare('SELECT COUNT(*) AS n FROM redeem_redemptions')
      .get() as { n: number };

    return {
      users: {
        total: Number(userStats.total_users ?? 0),
        active: Number(userStats.active_users ?? 0),
        disabled: Number(userStats.disabled_users ?? 0),
        pro: Number(userStats.pro_users ?? 0),
        free: Number(userStats.free_users ?? 0),
        admin: Number(userStats.admin_users ?? 0)
      },
      devices: {
        total: activeDevices.length,
        online: onlineDevices,
        offline: activeDevices.length - onlineDevices,
        revoked: allDevices.length - activeDevices.length,
        currentVersion: currentVersionDevices,
        outdated: outdatedDevices,
        unknownVersion: unknownVersionDevices
      },
      usage: {
        month,
        monthStart: new Date(monthStart).toISOString(),
        monthCalls,
        monthBillableCalls: Number(monthBillableRow.n ?? 0),
        last30dCalls: Number(last30dRow.n ?? 0),
        activeTasks: Number(activeTasksRow.n ?? 0)
      },
      codes: {
        activeInvites: Number(activeInvitesRow.n ?? 0),
        activeRedeemCodes: Number(activeCodesRow.n ?? 0),
        totalRedemptions: Number(totalRedemptionsRow.n ?? 0)
      },
      generatedAt: new Date(now).toISOString()
    };
  }

  adminListUsers(options?: { search?: string; role?: string; status?: string; plan?: string; limit?: number; now?: number }) {
    const now = options?.now ?? Date.now();
    this.downgradeExpiredProUsers(now);
    const month = utcMonthKey(now);
    const defaultQuota = this.getDefaultFreeMonthlyQuota();

    const rows = this.db.prepare('SELECT * FROM users ORDER BY created_at ASC').all() as Record<string, unknown>[];
    const billableRows = this.db.prepare('SELECT user_id, billable_calls FROM usage_monthly WHERE month=?')
      .all(month) as { user_id: string; billable_calls: number }[];
    const billableMap = new Map(billableRows.map(r => [String(r.user_id), Number(r.billable_calls)]));

    const deviceCounts = new Map<string, { total: number; online: number }>();
    for (const dev of this.devices()) {
      if (dev.revoked || !dev.userId) continue;
      const cur = deviceCounts.get(dev.userId) ?? { total: 0, online: 0 };
      cur.total++;
      if (dev.online) cur.online++;
      deviceCounts.set(dev.userId, cur);
    }

    const search = (options?.search ?? '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(200, options?.limit ?? 100));

    const items = rows.map(row => {
      const user = mapUser(row);
      const devStat = deviceCounts.get(user.id) ?? { total: 0, online: 0 };
      const billableCalls = billableMap.get(user.id) ?? 0;
      return {
        ...user,
        planExpiresAt: user.planExpiresAt ? new Date(user.planExpiresAt).toISOString() : null,
        effectiveQuota: user.plan === 'pro' ? null : (user.customMonthlyQuota ?? defaultQuota),
        billableMonthlyCalls: billableCalls,
        deviceCount: devStat.total,
        onlineDeviceCount: devStat.online,
        createdAt: new Date(Number(row.created_at)).toISOString(),
        lastLoginAt: row.last_login_at ? new Date(Number(row.last_login_at)).toISOString() : null
      };
    }).filter(u => {
      if (options?.role && u.role !== options.role) return false;
      if (options?.status && u.status !== options.status) return false;
      if (options?.plan && u.plan !== options.plan) return false;
      if (search) {
        const hay = `${u.email ?? ''} ${u.displayName ?? ''} ${u.id}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    return items.slice(0, limit);
  }

  adminSetUserStatus(targetUserId: string, status: 'active' | 'disabled', actorUserId: string) {
    return this.tx(() => {
      if (targetUserId === actorUserId && status === 'disabled') {
        throw new Error('Cannot disable your own admin account.');
      }
      const target = this.findUserById(targetUserId);
      if (!target) return null;
      this.db.prepare('UPDATE users SET status=? WHERE id=?').run(status, targetUserId);
      const revokedSessions = status === 'disabled' ? this._revokeUserSessions(targetUserId) : 0;
      this.audit('admin_user_status_updated', {
        targetUserId,
        email: target.email,
        status,
        revokedSessions
      }, actorUserId);
      return {
        user: this.findUserById(targetUserId)!,
        revokedSessions
      };
    });
  }

  adminForceLogoutUser(targetUserId: string, actorUserId: string): { revokedSessions: number } | null {
    return this.tx(() => {
      const target = this.findUserById(targetUserId);
      if (!target) return null;
      const revokedSessions = this._revokeUserSessions(targetUserId);
      this.audit('admin_user_force_logout', {
        targetUserId,
        email: target.email,
        revokedSessions
      }, actorUserId);
      return { revokedSessions };
    });
  }

  adminUpdateUserPlan(
    targetUserId: string,
    input: { plan: 'free' | 'pro'; durationDays?: number | null; customMonthlyQuota?: number | null; now?: number },
    actorUserId: string
  ): PlanQuotaStatus | null {
    return this.tx(() => {
      const now = input.now ?? Date.now();
      this._downgradeExpiredProUsers(now, targetUserId);
      const target = this.findUserById(targetUserId);
      if (!target) return null;

      let newExpiresAt: number | null = null;
      if (input.plan === 'pro' && input.durationDays !== null && input.durationDays !== undefined) {
        const base = target.plan === 'pro' && target.planExpiresAt ? Math.max(now, target.planExpiresAt) : now;
        newExpiresAt = base + input.durationDays * day;
      }

      this.db.prepare('UPDATE users SET plan=?, plan_expires_at=? WHERE id=?').run(input.plan, newExpiresAt, targetUserId);
      if (input.customMonthlyQuota !== undefined) {
        this.db.prepare('UPDATE users SET custom_monthly_quota=? WHERE id=?').run(input.customMonthlyQuota, targetUserId);
      }

      this.audit('admin_user_plan_updated', {
        targetUserId,
        email: target.email,
        previousPlan: target.plan,
        newPlan: input.plan,
        durationDays: input.durationDays ?? null,
        newExpiresAt: newExpiresAt ? new Date(newExpiresAt).toISOString() : null,
        ...(input.customMonthlyQuota !== undefined ? { customMonthlyQuota: input.customMonthlyQuota } : {})
      }, actorUserId);

      return this._buildUserPlanStatus(targetUserId, now)!;
    });
  }

  adminListRegistrationInvites(limit = 100, now = Date.now()) {
    const rows = this.db.prepare(
      `SELECT r.*, u.email AS created_by_email
       FROM registration_invites r
       LEFT JOIN users u ON u.id = r.created_by
       ORDER BY r.created_at DESC
       LIMIT ?`
    ).all(limit) as Record<string, unknown>[];
    return rows.map(r => {
      const expiresAt = r.expires_at !== null && r.expires_at !== undefined ? Number(r.expires_at) : null;
      const revoked = Boolean(r.revoked);
      const usedCount = Number(r.used_count ?? 0);
      const maxUses = Number(r.max_uses ?? 1);
      const active = !revoked && usedCount < maxUses && (expiresAt === null || expiresAt > now);
      return {
        codeHash: String(r.code_hash),
        prefix: String(r.code_prefix),
        note: r.note ? String(r.note) : null,
        maxUses,
        usedCount,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
        revoked,
        active,
        createdByEmail: r.created_by_email ? String(r.created_by_email) : null,
        createdAt: new Date(Number(r.created_at)).toISOString()
      };
    });
  }

  revokeRegistrationInvite(codeHash: string, actorUserId?: string): boolean {
    return this.tx(() => {
      const row = this.db.prepare('SELECT code_prefix FROM registration_invites WHERE code_hash=? AND revoked=0')
        .get(codeHash) as { code_prefix: string } | undefined;
      if (!row) return false;
      this.db.prepare('UPDATE registration_invites SET revoked=1 WHERE code_hash=?').run(codeHash);
      this.audit('registration_invite_revoked', { prefix: row.code_prefix }, actorUserId);
      return true;
    });
  }

  adminListRedeemCodes(limit = 100, now = Date.now()) {
    const rows = this.db.prepare(
      `SELECT c.*, u.email AS created_by_email
       FROM redeem_codes c
       LEFT JOIN users u ON u.id = c.created_by
       ORDER BY c.created_at DESC
       LIMIT ?`
    ).all(limit) as Record<string, unknown>[];
    return rows.map(r => {
      const expiresAt = r.expires_at !== null && r.expires_at !== undefined ? Number(r.expires_at) : null;
      const revoked = Boolean(r.revoked);
      const usedCount = Number(r.used_count ?? 0);
      const maxUses = Number(r.max_uses ?? 1);
      const active = !revoked && usedCount < maxUses && (expiresAt === null || expiresAt > now);
      return {
        codeHash: String(r.code_hash),
        prefix: String(r.code_prefix),
        tier: (redeemTiers.some(t => t === r.tier) ? r.tier : 'monthly') as RedeemTier,
        durationDays: r.duration_days !== null && r.duration_days !== undefined ? Number(r.duration_days) : null,
        note: r.note ? String(r.note) : null,
        maxUses,
        usedCount,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
        revoked,
        active,
        createdByEmail: r.created_by_email ? String(r.created_by_email) : null,
        createdAt: new Date(Number(r.created_at)).toISOString()
      };
    });
  }

  adminListRedemptions(limit = 50) {
    const rows = this.db.prepare(
      `SELECT r.*, u.email AS user_email
       FROM redeem_redemptions r
       LEFT JOIN users u ON u.id = r.user_id
       ORDER BY r.redeemed_at DESC, r.id DESC
       LIMIT ?`
    ).all(limit) as Record<string, unknown>[];
    return rows.map(r => ({
      id: Number(r.id),
      codePrefix: String(r.code_prefix),
      userId: String(r.user_id),
      userEmail: r.user_email ? String(r.user_email) : null,
      tier: (redeemTiers.some(t => t === r.tier) ? r.tier : 'monthly') as RedeemTier,
      durationDays: r.duration_days !== null && r.duration_days !== undefined ? Number(r.duration_days) : null,
      previousPlan: r.previous_plan === 'pro' ? 'pro' : 'free',
      newPlan: r.new_plan === 'pro' ? 'pro' : 'free',
      newExpiresAt: r.new_expires_at !== null && r.new_expires_at !== undefined ? new Date(Number(r.new_expires_at)).toISOString() : null,
      redeemedAt: new Date(Number(r.redeemed_at)).toISOString()
    }));
  }

  adminListDevices(options?: { search?: string; status?: string; limit?: number }) {
    const userRows = this.db.prepare('SELECT id, email, display_name FROM users').all() as {
      id: string; email: string | null; display_name: string | null;
    }[];
    const userMap = new Map(userRows.map(u => [String(u.id), u]));
    const search = (options?.search ?? '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(500, options?.limit ?? 200));

    return this.devices()
      .map(dev => {
        const { policy: _policy, ...rest } = dev;
        const owner = dev.userId ? userMap.get(dev.userId) : undefined;
        return {
          ...rest,
          ownerEmail: owner?.email ? String(owner.email) : null,
          ownerDisplayName: owner?.display_name ? String(owner.display_name) : null
        };
      })
      .filter(dev => {
        if (options?.status === 'online' && !dev.online) return false;
        if (options?.status === 'offline' && (dev.online || dev.revoked)) return false;
        if (options?.status === 'revoked' && !dev.revoked) return false;
        if (search) {
          const hay = `${dev.name} ${dev.id} ${dev.ownerEmail ?? ''} ${dev.ownerDisplayName ?? ''}`.toLowerCase();
          if (!hay.includes(search)) return false;
        }
        return true;
      })
      .slice(0, limit);
  }

  adminRevokeDevice(deviceId: string, actorUserId: string): boolean {
    const taskEvents: string[] = [];
    const freedUsers = new Set<string>();
    const revoked = this.tx(() => {
      const row = this.db.prepare('SELECT id, user_id, name FROM devices WHERE id=? AND revoked=0')
        .get(deviceId) as { id: string; user_id: string | null; name: string } | undefined;
      if (!row) return false;
      this.db.prepare('UPDATE devices SET revoked=1, seen=0 WHERE id=?').run(deviceId);
      this.liveSeen.delete(deviceId);
      this.interruptRevokedDeviceTasks(deviceId, taskEvents, freedUsers);
      this.audit('admin_device_revoked', {
        device: deviceId,
        name: row.name,
        ownerUserId: row.user_id
      }, actorUserId);
      return true;
    });
    if (revoked) {
      this.hooks.onDeviceWake?.(deviceId);
      this.emitTaskEvents(taskEvents);
      this.wakeQueuedDevicesForUsers(freedUsers, deviceId);
    }
    return revoked;
  }

  adminRecentAudit(options?: { limit?: number; event?: string; search?: string }) {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 100));
    const eventFilter = (options?.event ?? '').trim();
    const search = (options?.search ?? '').trim().toLowerCase();
    const scanLimit = eventFilter || search ? 500 : limit;
    const rows = this.db.prepare(
      `SELECT a.id, a.user_id, a.at, a.event, a.details, u.email AS user_email
       FROM audit a
       LEFT JOIN users u ON u.id = a.user_id
       ORDER BY a.id DESC
       LIMIT ?`
    ).all(scanLimit) as Record<string, unknown>[];

    return rows
      .map(row => ({
        id: Number(row.id),
        userId: row.user_id ? String(row.user_id) : null,
        userEmail: row.user_email ? String(row.user_email) : null,
        at: new Date(Number(row.at)).toISOString(),
        event: String(row.event),
        details: JSON.parse(String(row.details))
      }))
      .filter(row => {
        if (eventFilter && row.event !== eventFilter) return false;
        if (search) {
          const hay = `${row.event} ${row.userEmail ?? ''} ${row.userId ?? ''} ${JSON.stringify(row.details)}`.toLowerCase();
          if (!hay.includes(search)) return false;
        }
        return true;
      })
      .slice(0, limit);
  }
}
