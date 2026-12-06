import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../../src/utils/rate-limit';

describe('RateLimiter', () => {
  it('allows up to maxRequests in a window and blocks subsequent requests until reset', () => {
    const limiter = new RateLimiter({ windowMs: 1000, maxRequests: 2 });

    expect(limiter.consume('ip:1.2.3.4', 100)).toMatchObject({ allowed: true, remaining: 1 });
    expect(limiter.consume('ip:1.2.3.4', 200)).toMatchObject({ allowed: true, remaining: 0 });

    const blocked = limiter.consume('ip:1.2.3.4', 300);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSeconds).toBe(1);

    // Window resets at 100 + 1000 = 1100
    expect(limiter.consume('ip:1.2.3.4', 1100)).toMatchObject({ allowed: true, remaining: 1 });
  });

  it('bounds internal map size under high key cardinality', () => {
    const limiter = new RateLimiter({ windowMs: 1000, maxRequests: 5, maxEntries: 3 });

    limiter.consume('k1', 100);
    limiter.consume('k2', 100);
    limiter.consume('k3', 100);
    expect(limiter.size()).toBe(3);

    // Expired entries are cleaned up before inserting k4
    limiter.consume('k4', 1200);
    expect(limiter.size()).toBe(1);

    // Active keys respect maxEntries via oldest eviction
    limiter.consume('k5', 1200);
    limiter.consume('k6', 1200);
    limiter.consume('k7', 1200);
    expect(limiter.size()).toBe(3);
  });
});
