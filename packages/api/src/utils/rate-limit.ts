export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
}

interface WindowEntry {
  count: number;
  resetAt: number;
}

/**
 * Fixed-window in-memory rate limiter with bounded storage and lazy eviction.
 * Designed to protect endpoints without external dependencies or unbounded memory growth.
 */
export class RateLimiter {
  private readonly store = new Map<string, WindowEntry>();
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly maxEntries: number;

  constructor(options: { windowMs: number; maxRequests: number; maxEntries?: number }) {
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
    this.maxEntries = options.maxEntries ?? 10_000;
  }

  public consume(key: string, now = Date.now()): RateLimitResult {
    const existing = this.store.get(key);

    if (!existing || now >= existing.resetAt) {
      if (!existing && this.store.size >= this.maxEntries) {
        this.evict(now);
      }
      const resetAt = now + this.windowMs;
      this.store.set(key, { count: 1, resetAt });
      return {
        allowed: true,
        limit: this.maxRequests,
        remaining: Math.max(0, this.maxRequests - 1),
        resetAtMs: resetAt,
        retryAfterSeconds: 0,
      };
    }

    if (existing.count >= this.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        resetAtMs: existing.resetAt,
        retryAfterSeconds,
      };
    }

    existing.count += 1;
    // Refresh insertion order for approximate LRU eviction under saturation.
    this.store.delete(key);
    this.store.set(key, existing);

    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - existing.count),
      resetAtMs: existing.resetAt,
      retryAfterSeconds: 0,
    };
  }

  public size(): number {
    return this.store.size;
  }

  private evict(now: number): void {
    for (const [key, entry] of this.store) {
      if (now >= entry.resetAt) {
        this.store.delete(key);
      }
    }
    while (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
  }
}
