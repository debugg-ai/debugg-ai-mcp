// Concurrency control — max 2 simultaneous browser checks PER CALLER.
// Additional requests from the same caller queue and run when a slot opens;
// other callers are unaffected (one account cannot starve the rest).
import { KeyedLimiter } from './keyedLimiter.js';
import { currentCallerKey } from './requestContext.js';

const MAX_CONCURRENT = 2;
const limiter = new KeyedLimiter(MAX_CONCURRENT);

/** Acquire a slot for the current caller; returns the key to pass to releaseSlot. */
export async function acquireSlot(): Promise<string> {
  const key = currentCallerKey();
  await limiter.acquire(key);
  return key;
}

export function releaseSlot(key: string): void {
  limiter.release(key);
}
