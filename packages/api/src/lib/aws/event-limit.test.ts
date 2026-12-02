import { beforeEach, describe, expect, it } from 'vitest';
import { allowEvent, resetEventLimitForTests } from './event-limit.js';

describe('allowEvent', () => {
  beforeEach(resetEventLimitForTests);

  it('allows six events per key in ten minutes, then again once they age out', () => {
    const start = 1_000_000;
    for (let i = 0; i < 6; i++) expect(allowEvent('a', start + i * 1000)).toBe(true);
    expect(allowEvent('a', start + 7000)).toBe(false);
    expect(allowEvent('b', start + 7000)).toBe(true);
    expect(allowEvent('a', start + 10 * 60_000 - 1)).toBe(false);
    expect(allowEvent('a', start + 10 * 60_000)).toBe(true);
  });

  it('does not let refused events extend the block', () => {
    for (let i = 0; i < 6; i++) expect(allowEvent('a', 0)).toBe(true);
    for (let t = 1000; t < 10 * 60_000; t += 1000) expect(allowEvent('a', t)).toBe(false);
    expect(allowEvent('a', 10 * 60_000)).toBe(true);
  });
});
