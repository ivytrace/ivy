const WINDOW_MS = 10 * 60_000;
const MAX_EVENTS = 6;
const SWEEP_SIZE = 10_000;

const seen = new Map<string, number[]>();

/**
 * Circuit breaker for event-triggered syncs: false once `key` has had MAX_EVENTS events within WINDOW_MS.
 * An event can only cause another event through an update Ivy makes, so this bounds any such chain.
 */
export function allowEvent(key: string, now = Date.now()): boolean {
  const recent = (seen.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  const allowed = recent.length < MAX_EVENTS;
  if (allowed) recent.push(now);
  seen.set(key, recent);
  if (seen.size > SWEEP_SIZE) {
    for (const [k, times] of seen) if (now - (times.at(-1) ?? 0) >= WINDOW_MS) seen.delete(k);
  }
  return allowed;
}

export function resetEventLimitForTests() {
  seen.clear();
}
