/**
 * Executes a fire-and-forget async task with guaranteed rejection logging
 * so unhandled promise rejections never crash or silently vanish.
 */
export function runDetached(
  label: string,
  fn: () => Promise<unknown>,
): void {
  Promise.resolve()
    .then(fn)
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.stack || err.message : String(err);
      console.error(`[SuperAgent][detached:${label}] Unhandled error: ${msg}`);
    });
}
