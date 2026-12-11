/**
 * Bounded request-body reader: enforces the size cap per chunk, before the
 * chunk is buffered, and bounds how many bodies are being buffered at once.
 */
import type { IncomingMessage } from 'node:http';

export class BodyTooLargeError extends Error {
  constructor() { super('request body too large'); }
}
export class TooManyBodiesError extends Error {
  constructor() { super('too many concurrent request bodies'); }
}

export function createBodyReader(maxBytes: number, maxConcurrent: number) {
  let inFlight = 0;
  return function readJsonBody(req: IncomingMessage): Promise<unknown> {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) return Promise.reject(new BodyTooLargeError());
    if (inFlight >= maxConcurrent) return Promise.reject(new TooManyBodiesError());
    inFlight++;
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        inFlight--;
        chunks.length = 0;
        fn();
      };
      req.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        if (size + buf.length > maxBytes) {
          done(() => reject(new BodyTooLargeError()));
          return;
        }
        size += buf.length;
        chunks.push(buf);
      });
      req.on('end', () => {
        if (settled) return;
        const text = Buffer.concat(chunks).toString('utf8');
        done(() => {
          if (!text) return resolve(undefined);
          try { resolve(JSON.parse(text)); } catch (e) { reject(e); }
        });
      });
      req.on('error', (e) => done(() => reject(e)));
      req.on('close', () => done(() => reject(new Error('request closed'))));
    });
  };
}
