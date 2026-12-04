/** Exponential-backoff schedule shared by durable and in-memory outboxes. */
export interface BackoffPolicy {
  readonly baseMs: number;
  readonly maxMs: number;
  readonly jitter?: number;
}

/** Delay for `attempt`: min(baseMs * 2^attempt, maxMs). */
export function backoffDelayMs(policy: BackoffPolicy, attempt: number): number {
  return Math.min(policy.baseMs * 2 ** attempt, policy.maxMs);
}

/** Next retry time for `attempt`. Pure and deterministic unless jitter is set. */
export function backoffAt(policy: BackoffPolicy, now: number, attempt: number): Date {
  const delay = backoffDelayMs(policy, attempt);
  if (!policy.jitter) return new Date(now + delay);
  return new Date(now + delay + delay * policy.jitter * (Math.random() * 2 - 1));
}
