import { existsSync, watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capabilities, devicePolicy, type ApprovalMode, type Capability, type DevicePolicy } from './protocol.js';

export const coreConfigFile = (stateDir: string) => join(stateDir, 'core', 'config.json');

function normalizeStringList(raw: unknown, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const bounded = trimmed.slice(0, maxLen);
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    out.push(bounded);
  }
  return out;
}

/**
 * Reads a read-only security policy summary from the local Agent config and
 * `<stateDir>/core/config.json`. Only allowlisted fields are extracted so no
 * arbitrary config keys or file contents are uploaded to the Gateway.
 */
export async function readDevicePolicySummary(
  cfg: { workspace: string; stateDir: string },
  effectiveCapabilities: readonly Capability[],
  approvalMode?: ApprovalMode
): Promise<DevicePolicy> {
  let parsed: Record<string, unknown> = {};
  try {
    const raw = await readFile(coreConfigFile(cfg.stateDir), 'utf8');
    const candidate: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    // Missing or transiently partial core config falls back safely to workspace defaults.
  }

  const workspace = cfg.workspace.slice(0, 512);
  const dirs = normalizeStringList(parsed.allowedDirectories, 512).slice(0, 32);
  const allowedDirectories = dirs.length > 0 ? dirs : [workspace];
  const blocked = normalizeStringList(parsed.blockedCommands, 64);
  const blockedCommandsCount = Math.min(10000, blocked.length);
  const blockedCommandsPreview = blocked.slice(0, 64);

  const validCaps = new Set<Capability>(capabilities);
  const normalizedCaps: Capability[] = [];
  for (const cap of effectiveCapabilities) {
    if (validCaps.has(cap) && !normalizedCaps.includes(cap)) normalizedCaps.push(cap);
  }
  const caps: Capability[] = normalizedCaps.length > 0 ? normalizedCaps : ['read'];

  return devicePolicy.parse({
    workspace,
    allowedDirectories,
    blockedCommandsCount,
    blockedCommandsPreview,
    capabilities: caps,
    ...(approvalMode ? { approvalMode } : {})
  });
}

/**
 * Watches `<stateDir>/core/config.json` with debouncing so local edits trigger
 * a prompt policy sync without polling.
 */
export function watchCoreConfig(
  stateDir: string,
  onChange: () => void,
  debounceMs = 150
): { close(): void } | undefined {
  const dir = join(stateDir, 'core');
  if (!existsSync(dir)) return undefined;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let watcher;
  try {
    watcher = watch(dir, { persistent: false }, (_event, changed) => {
      if (closed) return;
      if (changed && changed.toString() !== 'config.json') return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        if (!closed) onChange();
      }, debounceMs);
      timer.unref?.();
    });
    watcher.on('error', () => {});
  } catch {
    return undefined;
  }

  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      try { watcher.close(); } catch { /* ignore watcher close errors */ }
    }
  };
}
