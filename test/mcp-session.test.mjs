import test from 'node:test';
import assert from 'node:assert/strict';
import { McpSessionDeviceStore, isInitializeMessage, parseMcpSessionId } from '../dist/mcp-sessions.js';

test('parseMcpSessionId validates header values safely', () => {
  assert.equal(parseMcpSessionId('sess-123_abc.def'), 'sess-123_abc.def');
  assert.equal(parseMcpSessionId('  trimmed-id  '), 'trimmed-id');
  assert.equal(parseMcpSessionId('a'.repeat(128)), 'a'.repeat(128));
  assert.equal(parseMcpSessionId(undefined), undefined);
  assert.equal(parseMcpSessionId(''), undefined);
  assert.equal(parseMcpSessionId('   '), undefined);
  assert.equal(parseMcpSessionId(['s1', 's2']), undefined);
  assert.equal(parseMcpSessionId('a'.repeat(129)), undefined);
  assert.equal(parseMcpSessionId('bad session id'), undefined);
  assert.equal(parseMcpSessionId('bad\nsession'), undefined);
  assert.equal(parseMcpSessionId('bad/session'), undefined);
});

test('isInitializeMessage detects single and 1-item batch initialize payloads', () => {
  assert.equal(isInitializeMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }), true);
  assert.equal(isInitializeMessage([{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }]), true);
  assert.equal(isInitializeMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {} }), false);
  assert.equal(isInitializeMessage([{ jsonrpc: '2.0', id: 1, method: 'initialize' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]), false);
  assert.equal(isInitializeMessage([]), false);
  assert.equal(isInitializeMessage(null), false);
  assert.equal(isInitializeMessage('initialize'), false);
});

test('McpSessionDeviceStore isolates sessions per principal, refreshes sliding TTL, prunes expired entries, and evicts LRU', () => {
  let now = 1_000;
  const store = new McpSessionDeviceStore({ ttlMs: 1_000, maxEntries: 2, now: () => now });

  // Same principal, different MCP sessions
  store.set('u:1:os:s1', 'chat-a', 'dev-a');
  store.set('u:1:os:s1', 'chat-b', 'dev-b');
  assert.equal(store.get('u:1:os:s1', 'chat-a'), 'dev-a');
  assert.equal(store.get('u:1:os:s1', 'chat-b'), 'dev-b');

  // Different principal with same session ID cannot read or overwrite
  store.set('u:2:os:s2', 'chat-a', 'dev-c');
  // Because maxEntries is 2 and 'chat-b' was accessed last, inserting a 3rd entry evicted 'chat-a' under u:1:os:s1
  assert.equal(store.size(), 2);
  assert.equal(store.get('u:1:os:s1', 'chat-a'), undefined);
  assert.equal(store.get('u:1:os:s1', 'chat-b'), 'dev-b');
  assert.equal(store.get('u:2:os:s2', 'chat-a'), 'dev-c');

  // Sliding TTL extends on get
  now = 1_600;
  assert.equal(store.get('u:1:os:s1', 'chat-b'), 'dev-b'); // expiresAt refreshed to 2_600
  now = 2_100;
  // u:2:os:s2 chat-a was last touched at 1_000 (expiresAt 2_000), so it expired; u:1:os:s1 chat-b stays alive
  assert.equal(store.get('u:2:os:s2', 'chat-a'), undefined);
  assert.equal(store.get('u:1:os:s1', 'chat-b'), 'dev-b'); // refreshed to 3_100

  // prune cleans expired entries without disturbing live ones
  store.set('u:3:os:s3', 'chat-x', 'dev-x'); // expiresAt = 3_100
  now = 3_099;
  assert.equal(store.prune(), 0);
  assert.equal(store.size(), 2);
  now = 3_100;
  assert.equal(store.prune(), 2);
  assert.equal(store.size(), 0);

  // delete removes an entry explicitly
  store.set('u:1:os:s1', 'chat-del', 'dev-del');
  assert.equal(store.delete('u:1:os:s1', 'chat-del'), true);
  assert.equal(store.delete('u:1:os:s1', 'chat-del'), false);
  assert.equal(store.get('u:1:os:s1', 'chat-del'), undefined);
});
