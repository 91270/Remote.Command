import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { ClientAbortedError, HttpError, json, readJson } from '../dist/http.js';

test('http: readJson supports gzip bodies, rejects zip bombs/corrupt/unsupported encodings, and flags client aborts', async () => {
  let abortedCaught = 0;
  let unexpectedErrors = 0;
  const server = createServer(async (req, res) => {
    try {
      const payload = await readJson(req, 8192);
      json(res, 200, { ok: true, payload });
    } catch (e) {
      if (e instanceof ClientAbortedError) {
        abortedCaught++;
        if (!res.writableEnded && !res.destroyed) res.end();
        return;
      }
      if (e instanceof HttpError) {
        json(res, e.status, { error: e.message });
        return;
      }
      unexpectedErrors++;
      json(res, 500, { error: 'Internal error' });
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  try {
    // Plain JSON
    const plainRes = await fetch(origin, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: 'world' })
    });
    assert.equal(plainRes.status, 200);
    assert.deepEqual(await plainRes.json(), { ok: true, payload: { hello: 'world' } });

    // Valid gzip JSON
    const largeObj = { items: Array.from({ length: 120 }, (_, i) => `item-${i}`) };
    const compressed = gzipSync(Buffer.from(JSON.stringify(largeObj), 'utf8'));
    const gzipRes = await fetch(origin, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      body: compressed
    });
    assert.equal(gzipRes.status, 200);
    assert.deepEqual(await gzipRes.json(), { ok: true, payload: largeObj });

    // Zip bomb: compressed payload is small (< 1 KiB), decompressed exceeds 8192 limit -> 413
    const bomb = gzipSync(Buffer.from(JSON.stringify({ pad: 'a'.repeat(200_000) }), 'utf8'));
    assert.ok(bomb.length < 4096);
    const bombRes = await fetch(origin, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      body: bomb
    });
    assert.equal(bombRes.status, 413);

    // Corrupt gzip body -> 400
    const badGzipRes = await fetch(origin, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      body: Buffer.from('not-a-valid-gzip-stream', 'utf8')
    });
    assert.equal(badGzipRes.status, 400);

    // Unsupported encoding -> 415
    const brRes = await fetch(origin, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'br' },
      body: JSON.stringify({ ok: true })
    });
    assert.equal(brRes.status, 415);

    // Client abort mid-body -> ClientAbortedError (no 500)
    await new Promise((resolve, reject) => {
      const sock = createConnection(port, '127.0.0.1', () => {
        sock.write(
          'POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 4096\r\n\r\n{"partial":"abc'
        );
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 40);
      });
      sock.on('error', reject);
    });
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(abortedCaught, 1);
    assert.equal(unexpectedErrors, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
