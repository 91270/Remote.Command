import test from 'node:test';
import assert from 'node:assert/strict';
import { PendingResourceReadTracker } from '../dist/resource-reads.js';

test('PendingResourceReadTracker isolates scopes across principal, session, device, and uri', () => {
  let now = 1_000;
  const tracker = new PendingResourceReadTracker({ ttlMs: 10_000, now: () => now });

  const scopeA = { principalScope: 'u:1:os:o1', mcpSessionId: 'sess-a', deviceId: 'dev-1', uri: 'ui://remote-command/file-preview' };
  const scopeB = { principalScope: 'u:1:os:o1', mcpSessionId: 'sess-b', deviceId: 'dev-1', uri: 'ui://remote-command/file-preview' };
  const scopeOtherDev = { principalScope: 'u:1:os:o1', mcpSessionId: 'sess-a', deviceId: 'dev-2', uri: 'ui://remote-command/file-preview' };
  const scopeOtherUri = { principalScope: 'u:1:os:o1', mcpSessionId: 'sess-a', deviceId: 'dev-1', uri: 'ui://remote-command/config-editor' };
  const scopeOtherUser = { principalScope: 'u:2:os:o2', mcpSessionId: 'sess-a', deviceId: 'dev-1', uri: 'ui://remote-command/file-preview' };

  tracker.register(scopeA, 'task-a', false);
  assert.equal(tracker.claimUnwatched(scopeB), undefined);
  assert.equal(tracker.claimUnwatched(scopeOtherDev), undefined);
  assert.equal(tracker.claimUnwatched(scopeOtherUri), undefined);
  assert.equal(tracker.claimUnwatched(scopeOtherUser), undefined);

  assert.equal(tracker.claimUnwatched(scopeA), 'task-a');
  // Second concurrent claim does not hijack the active waiter
  assert.equal(tracker.claimUnwatched(scopeA), undefined);
  // Releasing waiter allows a subsequent retry to claim again
  assert.equal(tracker.releaseWaiter(scopeA, 'task-a'), true);
  assert.equal(tracker.claimUnwatched(scopeA), 'task-a');
  // Consuming removes the entry so it can never be reused
  assert.equal(tracker.consume(scopeA, 'task-a'), true);
  assert.equal(tracker.consume(scopeA, 'task-a'), false);
  assert.equal(tracker.claimUnwatched(scopeA), undefined);
  assert.equal(tracker.size(), 0);
});

test('PendingResourceReadTracker handles FIFO unwatched claims, session cleanup, TTL pruning, and capacity bounds', () => {
  let now = 1_000;
  const tracker = new PendingResourceReadTracker({ ttlMs: 500, maxEntries: 3, maxPerKey: 3, now: () => now });

  const scope = { principalScope: 'u:1:os:o1', mcpSessionId: 'sess-1', deviceId: 'dev-1', uri: 'ui://remote-command/file-preview' };
  tracker.register(scope, 't1', true);
  tracker.register(scope, 't2', false);
  tracker.register(scope, 't3', false);

  // Skips active t1, claims FIFO unwatched t2, then t3
  assert.equal(tracker.claimUnwatched(scope), 't2');
  assert.equal(tracker.claimUnwatched(scope), 't3');
  assert.equal(tracker.claimUnwatched(scope), undefined);

  // Adding a 4th entry when maxEntries=3 evicts oldest (t1)
  const otherScope = { principalScope: 'u:1:os:o1', mcpSessionId: 'sess-2', deviceId: 'dev-1', uri: 'ui://remote-command/config-editor' };
  tracker.register(otherScope, 't4', false);
  assert.equal(tracker.size(), 3);

  // Session deletion drops only sess-1 entries
  assert.equal(tracker.deleteSession('u:1:os:o1', 'sess-1'), 2);
  assert.equal(tracker.size(), 1);
  assert.equal(tracker.claimUnwatched(otherScope), 't4');

  // TTL pruning cleans expired entries
  now = 1_600;
  assert.equal(tracker.prune(), 1);
  assert.equal(tracker.size(), 0);
});
