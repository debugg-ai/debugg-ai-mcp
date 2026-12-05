// Concurrency control — max 2 simultaneous browser checks.
// Additional requests queue and run when a slot opens.
const MAX_CONCURRENT = 2;
let running = 0;
const queue: Array<{ resolve: () => void }> = [];

export async function acquireSlot(): Promise<void> {
  if (running < MAX_CONCURRENT) { running++; return; }
  await new Promise<void>((resolve) => queue.push({ resolve }));
}

export function releaseSlot(): void {
  running--;
  const next = queue.shift();
  if (next) { running++; next.resolve(); }
}
