/**
 * Cloud browser size (platform-w06t). "large" = 2 vCPU / 4 GB.
 *
 * Nothing is sent unless the caller passed a size: the backend resolves run
 * request > saved test > project > small, so a "small" we invented would
 * override a saved "large".
 */
export const RUN_BROWSER_SIZES = ['small', 'large'] as const;
export type BrowserSize = (typeof RUN_BROWSER_SIZES)[number];

/** Saved on a project or saved test, where "" means not set (inherit). */
export const SAVED_BROWSER_SIZES = ['', ...RUN_BROWSER_SIZES] as const;
export type SavedBrowserSize = (typeof SAVED_BROWSER_SIZES)[number];

const RESULT_NOTE = 'When large was asked for, the result has browserSize {requested, ran}: ran is the size that ran, null = not reported.';

export const RUN_BROWSER_SIZE_PROPERTY = {
  type: 'string',
  enum: [...RUN_BROWSER_SIZES],
  description: `Cloud browser size for this run: "small" or "large" (2 vCPU / 4 GB). Omit to use the saved setting of the test or project, else small. ${RESULT_NOTE}`,
};

// Plain string: the zod schemas enforce SAVED_BROWSER_SIZES.
export const SAVED_BROWSER_SIZE_PROPERTY = {
  type: 'string',
  description: '[create/update] Saved cloud browser size: "small", "large" (2 vCPU / 4 GB), or "" for not set (a test then uses the project\'s, a project uses small).',
};

/** contextData fragment for a cloud run. */
export function browserSizeContext(size: BrowserSize | undefined): { browserSize?: BrowserSize } {
  return size ? { browserSize: size } : {};
}

/** `{browserSize}` when the backend sent a value, else {}. Relayed as sent. */
export function pickBrowserSize<T = string>(source: unknown): { browserSize?: T } {
  const value = (source as { browserSize?: T | null } | null | undefined)?.browserSize;
  return value === undefined || value === null ? {} : { browserSize: value };
}
