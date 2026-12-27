/**
 * Stores holding user-scoped data register a reset here when their module
 * loads. Signing in or out resets only what was ever loaded, synchronously:
 * auth must not import (or wait to download) every such store just to clear
 * it.
 */
const resets = new Set<() => void>();
let generation = 0;

/** Call before an async read and check again before publishing its result.
 * Even signing back into the same account starts a fresh scope. */
export function captureUserScope(): () => boolean {
  const started = generation;
  return () => started === generation;
}

export function registerUserScopedReset(reset: () => void): void {
  resets.add(reset);
}

export function resetUserScopedStores(): void {
  generation++;
  for (const reset of resets) reset();
}
