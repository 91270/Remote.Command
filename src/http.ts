import type { IncomingMessage, ServerResponse } from 'node:http';
import { createGunzip } from 'node:zlib';
import { maxBody } from './protocol.js';

export class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

export class ClientAbortedError extends Error {
  constructor(message = 'Client aborted request.') { super(message); }
}

function isClientAbort(req: IncomingMessage, error: unknown): boolean {
  if (req.aborted || (req.destroyed && !req.complete)) return true;
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'EPIPE' || error.message === 'aborted';
}

export function json(res: ServerResponse, status: number, result: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }).end(JSON.stringify(result));
}

async function readGzipBody(req: IncomingMessage, limit: number): Promise<string> {
  const gunzip = createGunzip();
  const chunks: Buffer[] = [];
  let compressedBytes = 0;
  let decompressedBytes = 0;

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAbort);
      req.off('close', onClose);
      req.off('error', onReqError);
      gunzip.off('data', onGunzipData);
      gunzip.off('end', onGunzipEnd);
      gunzip.off('drain', onDrain);
      gunzip.off('error', onGunzipError);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      gunzip.destroy();
      reject(err);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onDrain = () => { req.resume(); };
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      compressedBytes += buf.length;
      if (compressedBytes > limit) {
        req.resume();
        fail(new HttpError(413, 'Request too large.'));
        return;
      }
      if (!gunzip.write(buf)) req.pause();
    };
    const onEnd = () => { gunzip.end(); };
    const onAbort = () => { fail(new ClientAbortedError()); };
    const onClose = () => {
      if (!req.complete) fail(new ClientAbortedError());
    };
    const onReqError = (err: Error) => {
      fail(isClientAbort(req, err) ? new ClientAbortedError() : err);
    };
    const onGunzipData = (chunk: Buffer) => {
      decompressedBytes += chunk.length;
      if (decompressedBytes > limit) {
        req.resume();
        fail(new HttpError(413, 'Request too large.'));
        return;
      }
      chunks.push(chunk);
    };
    const onGunzipEnd = () => { succeed(); };
    const onGunzipError = () => {
      fail(req.aborted || (req.destroyed && !req.complete) ? new ClientAbortedError() : new HttpError(400, 'Invalid gzip body.'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAbort);
    req.on('close', onClose);
    req.on('error', onReqError);
    gunzip.on('data', onGunzipData);
    gunzip.on('end', onGunzipEnd);
    gunzip.on('drain', onDrain);
    gunzip.on('error', onGunzipError);
  });
}

export async function body(req: IncomingMessage, type: string, limit = maxBody) {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== type) throw new HttpError(415, 'Unsupported content type.');
  const rawEncoding = req.headers['content-encoding'];
  const encoding = (Array.isArray(rawEncoding) ? rawEncoding.join(',') : (rawEncoding ?? '')).trim().toLowerCase();
  if (encoding && encoding !== 'identity' && encoding !== 'gzip') {
    throw new HttpError(415, 'Unsupported content encoding.');
  }
  if (Number(req.headers['content-length'] ?? 0) > limit) throw new HttpError(413, 'Request too large.');
  if (encoding === 'gzip') return await readGzipBody(req, limit);

  const chunks: Buffer[] = [];
  let bytes = 0;
  // Avoid an async iterator destroying the socket on its early return.
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > limit) { req.resume(); throw new HttpError(413, 'Request too large.'); }
      chunks.push(chunk);
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (isClientAbort(req, err)) throw new ClientAbortedError();
    throw err;
  }
  if (!req.complete && (req.aborted || req.destroyed)) throw new ClientAbortedError();
  return Buffer.concat(chunks).toString('utf8');
}

export async function readJson(req: IncomingMessage, limit = maxBody): Promise<unknown> {
  const data = await body(req, 'application/json', limit);
  try { return JSON.parse(data); } catch { throw new HttpError(400, 'Invalid JSON.'); }
}
export const bearer = (req: IncomingMessage) => /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '')?.[1];
