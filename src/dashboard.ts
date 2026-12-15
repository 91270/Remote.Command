import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { z } from 'zod';
import { handleAdminApi } from './admin-api.js';
import { HttpError, json, readJson } from './http.js';
import { approvalModes, remoteApprovalModes, capabilities, hash, match, projectVersion, secret, terminal, uuid, type ApprovalMode, type RemoteApprovalMode, type Capability } from './protocol.js';
import { ipDigest, type RateLimiter } from './rate-limit.js';
import { evaluateMonthlySoftQuota, type Store, type UserRecord } from './store.js';
import { createWebTranslator, resolveRequestLocale } from './web-i18n.js';

const sessionLifetime = 8 * 60 * 60 * 1000;
const key = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const deviceName = z.string().trim().min(1).max(80).refine(value => !/[\u0000-\u001f\u007f]/.test(value));
const pairingCode = z.string().trim().regex(/^[A-Za-z0-9-]{4,32}$/);
const oauthClientId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const redeemCodeInput = z.string().trim().min(4).max(64).regex(/^[A-Za-z0-9-]+$/);
const validTaskStatusFilters = new Set([
  'active', 'queued', 'dispatched', 'awaiting_approval', 'running',
  'succeeded', 'failed', 'denied', 'cancelled', 'timed_out', 'interrupted'
]);
const assets = new Map([
  ['/manage/assets/tokens.css', ['tokens.css', 'text/css; charset=utf-8']],
  ['/manage/assets/components.css', ['components.css', 'text/css; charset=utf-8']],
  ['/manage/assets/chevron-down.svg', ['chevron-down.svg', 'image/svg+xml']],
  ['/manage/assets/theme-init.js', ['theme-init.js', 'text/javascript; charset=utf-8']],
  ['/manage/assets/i18n.js', ['i18n.js', 'text/javascript; charset=utf-8']],
  ['/manage/assets/locales/zh-CN.js', ['locales/zh-CN.js', 'text/javascript; charset=utf-8']],
  ['/manage/assets/locales/en.js', ['locales/en.js', 'text/javascript; charset=utf-8']],
  ['/manage/assets/dashboard.css', ['dashboard.css', 'text/css; charset=utf-8']],
  ['/manage/assets/approve.css', ['approve.css', 'text/css; charset=utf-8']],
  ['/manage/assets/approve.js', ['approve.js', 'text/javascript; charset=utf-8']],
  ['/manage/assets/dashboard.js', ['dashboard.js', 'text/javascript; charset=utf-8']],
  ['/manage/assets/dashboard/state.js', ['dashboard/state.js', 'text/javascript; charset=utf-8']],
  ['/manage/assets/dashboard/core.js', ['dashboard/core.js', 'text/javascript; charset=utf-8']],
  ['/manage/assets/dashboard/devices.js', ['dashboard/devices.js', 'text/javascript; charset=utf-8']],
  ['/manage/assets/dashboard/usage.js', ['dashboard/usage.js', 'text/javascript; charset=utf-8']],
  ['/manage/assets/dashboard/tasks.js', ['dashboard/tasks.js', 'text/javascript; charset=utf-8']],
  ['/manage/assets/dashboard/admin.js', ['dashboard/admin.js', 'text/javascript; charset=utf-8']],
  ['/assets/landing.css', ['landing.css', 'text/css; charset=utf-8']],
  ['/assets/landing.js', ['landing.js', 'text/javascript; charset=utf-8']],
  ['/favicon.ico', ['favicon.ico', 'image/x-icon']],
  ['/favicon.svg', ['icon.svg', 'image/svg+xml']],
  ['/icon.png', ['icon.png', 'image/png']],
  ['/apple-touch-icon.png', ['icon.png', 'image/png']]
]);

export type PublicGatewayHealth = {
  status: 'ok' | 'degraded';
  version: string;
  uptimeSec: number;
  dbOk: boolean;
};

export type SystemHealthSnapshot = {
  status: 'ok' | 'degraded';
  gatewayVersion: string;
  nodeVersion: string;
  startedAt: string;
  uptimeSec: number;
  memory: { rssBytes: number; heapUsedBytes: number; heapTotalBytes: number };
  eventLoop: { p50Ms: number; p99Ms: number; maxMs: number };
  syncHub: { activeLongPolls: number; activeTaskWaiters: number };
  sqlite: { ok: boolean; dbBytes: number; walBytes: number; shmBytes: number; totalBytes: number; journalMode: string };
  rateLimiter: { totalHits: number; activeKeys: number; maxKeys: number; buckets: Record<string, number> };
};

type DashboardConfig = {
  origin: string;
  googleEnabled?: boolean;
  rateLimiter?: RateLimiter;
  monthlySoftQuota?: number | null;
  defaultResultTtlMinutes?: number;
  getSystemHealth?: () => SystemHealthSnapshot;
};
type Session = { digest: string; csrf: string; user: UserRecord };
type DeviceVerification = {
  preview(code: string): { deviceName: string; expiresAt: string; workspace?: string } | undefined;
  verify(code: string, name: string | undefined, caps: Capability[], approve: boolean, userId?: string, approvalMode?: ApprovalMode, remoteApprovalMode?: RemoteApprovalMode): { status: string; deviceName: string; deviceId?: string };
};

export class Dashboard {
  private readonly cookieName: string;
  private readonly startedAt = Date.now();
  private readonly assetCache = new Map<string, { raw: Buffer; gzip: Buffer; etag: string }>();
  constructor(private readonly store: Store, private readonly config: DashboardConfig, private readonly deviceFlow?: DeviceVerification) {
    this.cookieName = config.origin.startsWith('https:') ? '__Host-rcm_dashboard' : 'rcm_dashboard';
  }

  private systemHealth(): SystemHealthSnapshot {
    if (this.config.getSystemHealth) return this.config.getSystemHealth();
    const sqlite = this.store.storageStats();
    const mem = process.memoryUsage();
    const rl = this.config.rateLimiter?.stats() ?? { totalHits: 0, activeKeys: 0, maxKeys: 0, buckets: {} };
    return {
      status: sqlite.ok ? 'ok' : 'degraded',
      gatewayVersion: projectVersion,
      nodeVersion: process.version,
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeSec: Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000)),
      memory: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal
      },
      eventLoop: { p50Ms: 0, p99Ms: 0, maxMs: 0 },
      syncHub: { activeLongPolls: 0, activeTaskWaiters: 0 },
      sqlite,
      rateLimiter: rl
    };
  }

  private cookie(token: string, seconds: number) {
    return `${this.cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${this.config.origin.startsWith('https:') ? '; Secure' : ''}`;
  }

  private session(req: IncomingMessage): Session | undefined {
    const entries = (req.headers.cookie ?? '').split(';').map(value => value.trim().split('='));
    const matching = entries.filter(([name]) => name === this.cookieName);
    if (matching.length !== 1) return;
    const token = matching[0]?.[1];
    if (!token || !key.safeParse(token).success) return;
    const record = this.store.getAuth(token, 'dashboard');
    if (!record) return;
    const stored = z.object({ csrf: key, userId: z.string().min(1) }).safeParse(record.data);
    if (!stored.success) return;
    const user = this.store.findUserById(stored.data.userId);
    if (!user || user.status !== 'active') return;
    return { digest: record.digest, csrf: stored.data.csrf, user };
  }

  private async page(res: ServerResponse, filename: string, contentType: string) {
    const content = await readFile(new URL('../web/' + filename, import.meta.url));
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' https:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    }).end(content);
  }

  private async serveAsset(req: IncomingMessage, res: ServerResponse, filename: string, contentType: string) {
    let cached = this.assetCache.get(filename);
    if (!cached) {
      const raw = await readFile(new URL('../web/' + filename, import.meta.url));
      const gzip = gzipSync(raw);
      const etag = `"${hash(raw.toString('base64url')).slice(0, 22)}"`;
      cached = { raw, gzip, etag };
      this.assetCache.set(filename, cached);
    }
    const csp = contentType === 'image/svg+xml'
      ? "default-src 'none'; sandbox"
      : "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' https:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
    const baseHeaders: Record<string, string> = {
      'Content-Type': contentType,
      'Cache-Control': 'public, no-cache',
      ETag: cached.etag,
      Vary: 'Accept-Encoding',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': csp
    };
    if (req.headers['if-none-match'] === cached.etag) {
      res.writeHead(304, baseHeaders).end();
      return;
    }
    const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''));
    if (acceptsGzip && cached.gzip.length < cached.raw.length) {
      res.writeHead(200, { ...baseHeaders, 'Content-Encoding': 'gzip' }).end(cached.gzip);
      return;
    }
    res.writeHead(200, baseHeaders).end(cached.raw);
  }

  async route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (req.method === 'GET' && url.pathname === '/') {
      await this.page(res, 'landing.html', 'text/html; charset=utf-8');
      return true;
    }
    if (req.method === 'GET' && (url.pathname === '/assets/landing.css' || url.pathname === '/assets/landing.js' || url.pathname === '/favicon.ico' || url.pathname === '/favicon.svg' || url.pathname === '/icon.png' || url.pathname === '/apple-touch-icon.png')) {
      const asset = assets.get(url.pathname)!;
      await this.serveAsset(req, res, asset[0]!, asset[1]!);
      return true;
    }
    const approvePage = /^\/approve\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && approvePage) {
      if (url.origin !== this.config.origin || req.headers.origin && req.headers.origin !== this.config.origin) {
        json(res, 403, { error: 'Origin not allowed.' });
        return true;
      }
      if (!uuid.safeParse(approvePage[1]).success) {
        json(res, 404, { error: 'Not found.' });
        return true;
      }
      await this.page(res, 'approve.html', 'text/html; charset=utf-8');
      return true;
    }
    if (url.pathname !== '/manage' && !url.pathname.startsWith('/manage/')) return false;
    try {
      if (url.origin !== this.config.origin || req.headers.origin && req.headers.origin !== this.config.origin) throw new HttpError(403, 'Origin not allowed.');
      if (req.method === 'GET' && (url.pathname === '/manage' || url.pathname === '/manage/')) {
        await this.page(res, 'index.html', 'text/html; charset=utf-8');
        return true;
      }
      const asset = assets.get(url.pathname);
      if (req.method === 'GET' && asset) {
        await this.serveAsset(req, res, asset[0]!, asset[1]!);
        return true;
      }
      if (!url.pathname.startsWith('/manage/api/')) throw new HttpError(404, 'Not found.');
      if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      if (req.method === 'POST' && req.headers.origin !== this.config.origin) throw new HttpError(403, 'Origin required.');

      if (req.method === 'GET' && url.pathname === '/manage/api/auth-config') {
        json(res, 200, {
          googleEnabled: true,
          registrationMode: this.store.getRegistrationMode(),
          initialized: this.store.userCount() > 0
        });
        return true;
      }

      const session = this.session(req);
      if (!session) throw new HttpError(401, 'Sign in to manage this Gateway.');
      if (this.config.rateLimiter) {
        const rl = this.config.rateLimiter.consume('dashboard_user', session.user.id);
        if (!rl.allowed) {
          if (this.config.rateLimiter.shouldAudit('dashboard_user', session.user.id)) {
            this.store.audit('rate_limited', { bucket: 'dashboard_user', route: url.pathname }, session.user.id);
          }
          json(res, 429, { error: `Too many dashboard requests. Try again in ${rl.retryAfterSec} seconds.` }, { 'Retry-After': String(rl.retryAfterSec) });
          return true;
        }
      }
      if (req.method === 'POST' && (!key.safeParse(req.headers['x-csrf-token']).success || !match(String(req.headers['x-csrf-token']), session.csrf)))
        throw new HttpError(403, 'CSRF token is missing or invalid.');

      const userId = session.user.id;

      if (url.pathname.startsWith('/manage/api/admin/')) {
        if (session.user.role !== 'admin') throw new HttpError(403, 'Administrator access required.');
        return await handleAdminApi(req, res, url, {
          store: this.store,
          actor: session.user,
          defaultResultTtlMinutes: this.config.defaultResultTtlMinutes ?? 30,
          getSystemHealth: () => this.systemHealth()
        });
      }

      if (req.method === 'GET' && url.pathname === '/manage/api/session') {
        const planQuota = this.store.getUserPlanStatus(userId);
        json(res, 200, {
          csrf: session.csrf,
          userId,
          username: session.user.username ?? session.user.email ?? 'user',
          email: session.user.email,
          displayName: session.user.displayName,
          role: session.user.role,
          plan: planQuota?.plan ?? session.user.plan,
          planExpiresAt: planQuota?.planExpiresAt ?? null,
          googleEnabled: !!this.config.googleEnabled,
          origin: this.config.origin,
          mcpUrl: this.config.origin + '/mcp'
        });
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/manage/api/overview') {
        const devices = this.store.devices(userId);
        const taskCounts = this.store.taskStatusCounts(userId);
        const monthlyCalls = this.store.monthlyCalls(userId);
        const softQuota = evaluateMonthlySoftQuota(monthlyCalls, this.config.monthlySoftQuota);
        const planQuota = this.store.getUserPlanStatus(userId);
        const health = this.systemHealth();
        const gatewayHealth: PublicGatewayHealth = {
          status: health.status,
          version: projectVersion,
          uptimeSec: health.uptimeSec,
          dbOk: health.sqlite.ok
        };
        json(res, 200, {
          devices,
          taskCounts,
          totalCalls: this.store.totalCalls(userId),
          monthlyCalls,
          softQuota,
          planQuota,
          activeTasks: Object.entries(taskCounts).filter(([status]) => !terminal.some(value => value === status)).reduce((sum, [, count]) => sum + count, 0),
          oauthClientCount: this.store.countAuthorizedOAuthClients(userId),
          pendingEnrollments: this.store.listPendingDeviceEnrollments(userId),
          deviceOnboarding: this.store.deviceCallSummaries(userId),
          gatewayHealth,
          mcpUrl: this.config.origin + '/mcp',
          gatewayVersion: projectVersion,
          serverTime: new Date().toISOString()
        });
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/manage/api/plan') {
        json(res, 200, {
          planQuota: this.store.getUserPlanStatus(userId),
          redemptions: this.store.userRedemptions(userId, 20)
        });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/manage/api/plan/redeem') {
        const tr = createWebTranslator(resolveRequestLocale(req, url));
        if (this.config.rateLimiter) {
          const ip = this.config.rateLimiter.clientIp(req);
          const rlKey = `${userId}:${ip}`;
          const st = this.config.rateLimiter.consume('redeem_code', rlKey);
          if (!st.allowed) {
            if (this.config.rateLimiter.shouldAudit('redeem_code', rlKey)) {
              this.store.audit('rate_limited', { bucket: 'redeem_code', route: '/manage/api/plan/redeem', ip: ipDigest(ip) }, userId);
            }
            json(
              res,
              429,
              {
                error: tr('redeem.err.rateLimited', { seconds: st.retryAfterSec }),
                code: 'redeem_rate_limited',
                retryAfterSec: st.retryAfterSec
              },
              { 'Retry-After': String(st.retryAfterSec) }
            );
            return true;
          }
        }
        const input = z.strictObject({ code: redeemCodeInput }).parse(await readJson(req, 4096));
        const outcome = this.store.redeemProCode(userId, input.code);
        if (outcome.status === 'ok') {
          json(res, 200, {
            ok: true,
            tier: outcome.tier,
            durationDays: outcome.durationDays,
            planQuota: outcome.planQuota,
            redemptions: this.store.userRedemptions(userId, 20)
          });
          return true;
        }
        if (outcome.status === 'already_redeemed') {
          json(res, 409, { error: tr('redeem.err.already_redeemed'), code: 'already_redeemed' });
          return true;
        }
        if (outcome.status === 'already_lifetime') {
          json(res, 409, { error: tr('redeem.err.already_lifetime'), code: 'already_lifetime' });
          return true;
        }
        if (outcome.status === 'exhausted') {
          json(res, 409, { error: tr('redeem.err.exhausted'), code: 'exhausted' });
          return true;
        }
        if (outcome.status === 'expired') {
          json(res, 400, { error: tr('redeem.err.expired'), code: 'expired' });
          return true;
        }
        if (outcome.status === 'revoked') {
          json(res, 400, { error: tr('redeem.err.revoked'), code: 'revoked' });
          return true;
        }
        json(res, 400, { error: tr('redeem.err.invalid'), code: 'invalid' });
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/manage/api/usage') {
        const analytics = this.store.usageAnalytics(userId);
        const softQuota = evaluateMonthlySoftQuota(analytics.summary.monthCalls, this.config.monthlySoftQuota);
        json(res, 200, { ...analytics, softQuota });
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/manage/api/tasks') {
        const selected = url.searchParams.get('device');
        if (selected) uuid.parse(selected);
        const statusParam = url.searchParams.get('status')?.trim() || undefined;
        if (statusParam && !validTaskStatusFilters.has(statusParam)) {
          throw new HttpError(400, 'Invalid task status filter.');
        }
        const tasks = this.store.recentTaskSummaries(60, selected ?? undefined, userId, statusParam);
        json(res, 200, { tasks });
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/manage/api/audit') {
        const records = this.store.recentAudit(80, userId);
        json(res, 200, { records });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/manage/api/invites') {
        const input = z.strictObject({
          name: deviceName,
          capabilities: z.array(z.enum(capabilities)).min(1).max(3).optional(),
          approvalMode: z.enum(approvalModes).optional(),
          remoteApprovalMode: z.enum(remoteApprovalModes).optional()
        }).parse(await readJson(req, 4096));
        const caps: Capability[] = input.capabilities ?? ['read', 'write', 'exec'];
        if (new Set(caps).size !== caps.length) throw new HttpError(400, 'Duplicate capability.');
        const approvalMode = input.approvalMode ?? 'client';
        const remoteApprovalMode = input.remoteApprovalMode ?? 'full';
        const token = this.store.invite(input.name, caps, userId, approvalMode, remoteApprovalMode);
        json(res, 201, { token, expiresAt: new Date(Date.now() + 600000).toISOString(), capabilities: caps, approvalMode, remoteApprovalMode });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/manage/api/device-preview') {
        if (!this.deviceFlow) throw new HttpError(404, 'Device pairing is unavailable.');
        const { user_code } = z.strictObject({ user_code: pairingCode }).parse(await readJson(req, 4096));
        const pairing = this.deviceFlow.preview(user_code);
        if (!pairing) throw new HttpError(404, 'This pairing code has expired, was already used, or could not be found.');
        json(res, 200, pairing);
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/manage/api/device-verify') {
        if (!this.deviceFlow) throw new HttpError(404, 'Device pairing is unavailable.');
        const input = z.strictObject({
          user_code: pairingCode,
          name: deviceName.optional(),
          capabilities: z.array(z.enum(capabilities)).min(1).max(3).optional(),
          approve: z.boolean(),
          approvalMode: z.enum(approvalModes).optional(),
          remoteApprovalMode: z.enum(remoteApprovalModes).optional()
        }).parse(await readJson(req, 4096));
        const caps: Capability[] = input.capabilities ?? ['read', 'write', 'exec'];
        if (new Set(caps).size !== caps.length) throw new HttpError(400, 'Duplicate capability.');
        let result;
        try { result = this.deviceFlow.verify(input.user_code, input.name, caps, input.approve, userId, input.approvalMode ?? 'client', input.remoteApprovalMode ?? 'full'); }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'Device pairing failed.'); }
        json(res, 200, result);
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/manage/api/devices/revoke-all') {
        z.strictObject({}).parse(await readJson(req, 4096));
        json(res, 200, this.store.revokeAllDevices(userId));
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/manage/api/devices/clear-revoked') {
        z.strictObject({}).parse(await readJson(req, 4096));
        json(res, 200, { ok: true, ...this.store.clearRevokedDevices(userId) });
        return true;
      }
      const deleteRuleAction = /^\/manage\/api\/devices\/([^/]+)\/approval-rules\/([^/]+)\/delete$/.exec(url.pathname);
      if (req.method === 'POST' && deleteRuleAction) {
        const deviceId = uuid.parse(deleteRuleAction[1]);
        const ruleId = uuid.parse(deleteRuleAction[2]);
        z.strictObject({}).parse(await readJson(req, 4096));
        if (!this.store.deleteDeviceApprovalRule(deviceId, ruleId, userId)) {
          throw new HttpError(404, 'Approval rule not found.');
        }
        json(res, 200, { ok: true });
        return true;
      }
      const deviceAction = /^\/manage\/api\/devices\/([^/]+)\/(rename|revoke|delete|approval-mode|remote-approval-mode|policy)$/.exec(url.pathname);
      if (req.method === 'POST' && deviceAction) {
        const id = uuid.parse(deviceAction[1]);
        if (deviceAction[2] === 'revoke') {
          z.strictObject({}).parse(await readJson(req, 4096));
          if (!this.store.revoke(id, userId)) throw new HttpError(404, 'Device is unknown or already revoked.');
        } else if (deviceAction[2] === 'delete') {
          z.strictObject({}).parse(await readJson(req, 4096));
          if (!this.store.deleteRevokedDevice(id, userId)) throw new HttpError(404, 'Device is unknown or not revoked.');
        } else if (deviceAction[2] === 'policy') {
          const input = z.strictObject({
            capabilities: z.array(z.enum(capabilities)).min(1).max(3),
            approvalMode: z.enum(approvalModes),
            remoteApprovalMode: z.enum(remoteApprovalModes).optional()
          }).parse(await readJson(req, 4096));
          if (new Set(input.capabilities).size !== input.capabilities.length) throw new HttpError(400, 'Duplicate capability.');
          if (!this.store.setDevicePolicy(id, input.capabilities, input.approvalMode, userId, input.remoteApprovalMode)) {
            throw new HttpError(404, 'Device is unknown or revoked.');
          }
          json(res, 200, { ok: true, capabilities: input.capabilities, approvalMode: input.approvalMode, ...(input.remoteApprovalMode ? { remoteApprovalMode: input.remoteApprovalMode } : {}) });
          return true;
        } else if (deviceAction[2] === 'remote-approval-mode') {
          const input = z.strictObject({ remoteApprovalMode: z.enum(remoteApprovalModes) }).parse(await readJson(req, 4096));
          if (!this.store.setDeviceRemoteApprovalMode(id, input.remoteApprovalMode, userId)) {
            throw new HttpError(404, 'Device is unknown or revoked.');
          }
          json(res, 200, { ok: true, remoteApprovalMode: input.remoteApprovalMode });
          return true;
        } else if (deviceAction[2] === 'approval-mode') {
          const input = z.strictObject({ approvalMode: z.enum(approvalModes) }).parse(await readJson(req, 4096));
          if (!this.store.setDeviceApprovalMode(id, input.approvalMode, userId)) throw new HttpError(404, 'Device is unknown or revoked.');
          json(res, 200, { ok: true, approvalMode: input.approvalMode });
          return true;
        } else {
          const input = z.strictObject({ name: deviceName }).parse(await readJson(req, 4096));
          if (!this.store.renameDevice(id, input.name, userId)) throw new HttpError(404, 'Device is unknown or revoked.');
        }
        json(res, 200, { ok: true });
        return true;
      }
      const taskAction = /^\/manage\/api\/tasks\/([^/]+)(?:\/(cancel|approve|deny))?$/.exec(url.pathname);
      if (taskAction && (req.method === 'GET' && !taskAction[2] || req.method === 'POST' && taskAction[2])) {
        const id = uuid.parse(taskAction[1]);
        const task = this.store.task(id, userId);
        if (!task) throw new HttpError(404, 'Task is unknown or expired.');
        if (req.method === 'POST') {
          if (taskAction[2] === 'approve' || taskAction[2] === 'deny') {
            const input = z.strictObject({
              digest: z.string().min(1).max(128).optional(),
              remember: z.boolean().optional()
            }).parse(await readJson(req, 4096));
            try {
              const updated = this.store.decideRemoteApproval(id, taskAction[2], userId, input);
              json(res, 200, updated);
            } catch (error) {
              const status = typeof (error as { statusCode?: unknown }).statusCode === 'number'
                ? (error as { statusCode: number }).statusCode
                : 400;
              throw new HttpError(status, error instanceof Error ? error.message : 'Approval request failed.');
            }
          } else {
            z.strictObject({}).parse(await readJson(req, 4096));
            json(res, 200, this.store.cancel(id, userId));
          }
        } else {
          json(res, 200, this.store.view(task));
        }
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/manage/api/oauth/clients') {
        json(res, 200, { clients: this.store.listAuthorizedOAuthClients(userId) });
        return true;
      }
      const oauthClientRevoke = /^\/manage\/api\/oauth\/clients\/([^/]+)\/revoke$/.exec(url.pathname);
      if (req.method === 'POST' && oauthClientRevoke) {
        let rawClientId: string;
        try {
          rawClientId = decodeURIComponent(oauthClientRevoke[1]!);
        } catch {
          throw new HttpError(400, 'Invalid request.');
        }
        const clientId = oauthClientId.parse(rawClientId);
        z.strictObject({}).parse(await readJson(req, 4096));
        const revokedTokens = this.store.revokeOAuthClient(clientId, userId);
        if (!revokedTokens) throw new HttpError(404, 'OAuth client authorization not found or already revoked.');
        json(res, 200, { ok: true, revokedTokens });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/manage/api/oauth/revoke') {
        z.strictObject({}).parse(await readJson(req, 4096));
        this.store.revokeOAuthTokens(userId);
        json(res, 200, { ok: true });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/manage/api/logout') {
        z.strictObject({}).parse(await readJson(req, 4096));
        this.store.tx(() => {
          this.store.deleteAuthByDigest(session.digest, 'dashboard');
          this.store.audit('dashboard_logout', {}, userId);
        });
        json(res, 200, { ok: true }, { 'Set-Cookie': this.cookie('', 0) });
        return true;
      }
      throw new HttpError(404, 'Not found.');
    } catch (error) {
      if (error instanceof HttpError) json(res, error.status, error.code ? { error: error.message, code: error.code } : { error: error.message });
      else if (error instanceof z.ZodError) json(res, 400, { error: 'Invalid request.' });
      else throw error;
      return true;
    }
  }
}
