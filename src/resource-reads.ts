export type ResourceReadScope = {
  principalScope: string;
  mcpSessionId?: string;
  deviceId: string;
  uri: string;
};

export type PendingResourceReadEntry = {
  taskId: string;
  createdAt: number;
  expiresAt: number;
  activeWaiter: boolean;
};

export type PendingResourceReadTrackerOptions = {
  ttlMs?: number;
  maxEntries?: number;
  maxPerKey?: number;
  now?: () => number;
};

type ScopeBucket = {
  principalScope: string;
  sessionKey: string;
  entries: PendingResourceReadEntry[];
};

/**
 * Bounded in-memory tracker matching retried MCP `resources/read` requests to previously
 * submitted `dc_resource` tasks within the exact `(principal, session, device, uri)` scope.
 */
export class PendingResourceReadTracker {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxPerKey: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, ScopeBucket>();
  private totalEntries = 0;

  constructor(options: PendingResourceReadTrackerOptions = {}) {
    this.ttlMs = options.ttlMs ?? 35 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.maxPerKey = options.maxPerKey ?? 16;
    this.now = options.now ?? (() => Date.now());
  }

  private key(scope: ResourceReadScope): string {
    return JSON.stringify([scope.principalScope, scope.mcpSessionId ?? '', scope.deviceId, scope.uri]);
  }

  private pruneBucket(k: string, bucket: ScopeBucket, current: number): number {
    let removed = 0;
    for (let i = bucket.entries.length - 1; i >= 0; i--) {
      if (bucket.entries[i]!.expiresAt <= current) {
        bucket.entries.splice(i, 1);
        this.totalEntries--;
        removed++;
      }
    }
    if (bucket.entries.length === 0) {
      this.buckets.delete(k);
    }
    return removed;
  }

  private evictOldestOne(): boolean {
    let oldestKey: string | undefined;
    let oldestBucket: ScopeBucket | undefined;
    let oldestCreatedAt = Infinity;
    for (const [k, bucket] of this.buckets) {
      const head = bucket.entries[0];
      if (!head) continue;
      if (head.createdAt < oldestCreatedAt) {
        oldestCreatedAt = head.createdAt;
        oldestKey = k;
        oldestBucket = bucket;
      }
    }
    if (!oldestKey || !oldestBucket || oldestBucket.entries.length === 0) return false;
    oldestBucket.entries.shift();
    this.totalEntries--;
    if (oldestBucket.entries.length === 0) {
      this.buckets.delete(oldestKey);
    }
    return true;
  }

  /** Atomically claim the oldest unwatched entry for this exact scope so concurrent retries do not collide. */
  claimUnwatched(scope: ResourceReadScope): string | undefined {
    const k = this.key(scope);
    const bucket = this.buckets.get(k);
    if (!bucket) return undefined;
    const current = this.now();
    this.pruneBucket(k, bucket, current);
    if (!this.buckets.has(k)) return undefined;
    const candidate = bucket.entries.find(entry => !entry.activeWaiter);
    if (!candidate) return undefined;
    candidate.activeWaiter = true;
    return candidate.taskId;
  }

  /** Register a newly submitted resource task for future retry resumption. */
  register(scope: ResourceReadScope, taskId: string, activeWaiter: boolean, ttlOverrideMs?: number): void {
    const current = this.now();
    const k = this.key(scope);
    let bucket = this.buckets.get(k);
    if (bucket) {
      this.pruneBucket(k, bucket, current);
      bucket = this.buckets.get(k);
    }
    if (!bucket) {
      bucket = {
        principalScope: scope.principalScope,
        sessionKey: scope.mcpSessionId ?? '',
        entries: []
      };
      this.buckets.set(k, bucket);
    }
    const existing = bucket.entries.find(entry => entry.taskId === taskId);
    if (existing) {
      existing.activeWaiter = activeWaiter;
      existing.expiresAt = current + (ttlOverrideMs ?? this.ttlMs);
      return;
    }
    while (bucket.entries.length >= this.maxPerKey) {
      bucket.entries.shift();
      this.totalEntries--;
    }
    if (this.totalEntries >= this.maxEntries) {
      this.prune(current);
      while (this.totalEntries >= this.maxEntries && this.evictOldestOne()) {
        // evict until capacity is available
      }
      if (!this.buckets.has(k)) {
        this.buckets.set(k, bucket);
      }
    }
    bucket.entries.push({
      taskId,
      createdAt: current,
      expiresAt: current + (ttlOverrideMs ?? this.ttlMs),
      activeWaiter
    });
    this.totalEntries++;
  }

  /** Mark a task as no longer actively waited on so a subsequent retry can claim it. */
  releaseWaiter(scope: ResourceReadScope, taskId: string): boolean {
    const k = this.key(scope);
    const bucket = this.buckets.get(k);
    if (!bucket) return false;
    const current = this.now();
    this.pruneBucket(k, bucket, current);
    const entry = bucket.entries.find(item => item.taskId === taskId);
    if (!entry) return false;
    entry.activeWaiter = false;
    return true;
  }

  /** Remove a task once its terminal outcome or result has been delivered once. */
  consume(scope: ResourceReadScope, taskId: string): boolean {
    const k = this.key(scope);
    const bucket = this.buckets.get(k);
    if (!bucket) return false;
    const idx = bucket.entries.findIndex(item => item.taskId === taskId);
    if (idx < 0) return false;
    bucket.entries.splice(idx, 1);
    this.totalEntries--;
    if (bucket.entries.length === 0) {
      this.buckets.delete(k);
    }
    return true;
  }

  /** Drop entries belonging to a closed MCP session without touching other sessions. */
  deleteSession(principalScope: string, mcpSessionId: string): number {
    let removed = 0;
    for (const [k, bucket] of this.buckets) {
      if (bucket.principalScope === principalScope && bucket.sessionKey === mcpSessionId) {
        removed += bucket.entries.length;
        this.totalEntries -= bucket.entries.length;
        this.buckets.delete(k);
      }
    }
    return removed;
  }

  prune(now = this.now()): number {
    let removed = 0;
    for (const [k, bucket] of this.buckets) {
      removed += this.pruneBucket(k, bucket, now);
    }
    return removed;
  }

  size(): number {
    return this.totalEntries;
  }
}
