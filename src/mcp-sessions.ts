const mcpSessionIdPattern = /^[A-Za-z0-9._-]{1,128}$/;

export function parseMcpSessionId(raw: string | string[] | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return mcpSessionIdPattern.test(trimmed) ? trimmed : undefined;
}

function isInitializeObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (value as { method?: unknown }).method === 'initialize';
}

export function isInitializeMessage(message: unknown): boolean {
  if (Array.isArray(message)) {
    return message.length === 1 && isInitializeObject(message[0]);
  }
  return isInitializeObject(message);
}

export type McpSessionDeviceStoreOptions = {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
};

type SessionEntry = {
  deviceId: string;
  expiresAt: number;
};

/**
 * Bounded in-memory store mapping (principalScope, Mcp-Session-Id) to a selected device ID
 * with sliding TTL expiration and LRU capacity eviction.
 */
export class McpSessionDeviceStore {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, SessionEntry>();

  constructor(options: McpSessionDeviceStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.now = options.now ?? (() => Date.now());
  }

  private key(principalScope: string, sessionId: string): string {
    return `${principalScope}\0${sessionId}`;
  }

  get(principalScope: string, sessionId: string): string | undefined {
    const k = this.key(principalScope, sessionId);
    const entry = this.entries.get(k);
    if (!entry) return undefined;
    const current = this.now();
    if (entry.expiresAt <= current) {
      this.entries.delete(k);
      return undefined;
    }
    this.entries.delete(k);
    this.entries.set(k, { deviceId: entry.deviceId, expiresAt: current + this.ttlMs });
    return entry.deviceId;
  }

  set(principalScope: string, sessionId: string, deviceId: string): void {
    const k = this.key(principalScope, sessionId);
    const current = this.now();
    this.entries.delete(k);
    if (this.entries.size >= this.maxEntries) {
      this.prune(current);
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(k, { deviceId, expiresAt: current + this.ttlMs });
  }

  delete(principalScope: string, sessionId: string): boolean {
    return this.entries.delete(this.key(principalScope, sessionId));
  }

  prune(now = this.now()): number {
    let removed = 0;
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(k);
        removed++;
      }
    }
    return removed;
  }

  size(): number {
    return this.entries.size;
  }
}
