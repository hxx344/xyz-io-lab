// Isolated temporary-directory helpers for tests (never shared across cases).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const;

/** Create a fresh isolated temp directory; pass `t` to register cleanup via `t.after()`. */
export function makeTempDir(prefix = 'tp-test-', t?: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (t) t.after(() => { rmSync(dir, RM_OPTIONS); });
  return dir;
}

/** Run sync or async work inside an isolated temp directory and remove it when settled. */
export function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  let asyncResult = false;
  try {
    const result = fn(dir);
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      asyncResult = true;
      return Promise.resolve(result).finally(() => rmSync(dir, RM_OPTIONS)) as T;
    }
    return result;
  } finally {
    if (!asyncResult) rmSync(dir, RM_OPTIONS);
  }
}

export function removeTempDir(dir: string): void {
  rmSync(dir, RM_OPTIONS);
}
