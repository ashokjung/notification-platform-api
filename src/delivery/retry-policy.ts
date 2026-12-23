/**
 * Picks one of the configured retry delays: later attempts wait longer, and a
 * provider's Retry-After is honoured by moving up to the first delay that covers it.
 */
export function retryDelay(attempt: number, delays: readonly number[], retryAfterMs = 0): number {
  const sorted = [...delays].sort((a, b) => a - b);
  const last = sorted.at(-1)!;
  const byAttempt = sorted[Math.min(attempt, sorted.length) - 1] ?? last;
  return Math.max(byAttempt, sorted.find((d) => d >= retryAfterMs) ?? last);
}
