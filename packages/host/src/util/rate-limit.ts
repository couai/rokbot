import { HttpError } from './http.js';

interface Bucket {
  timestamps: number[];
}

/**
 * Sliding-window in-memory rate limiter for auth, voice, webhook, and migration endpoints.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private ops = 0;

  peek(
    key: string,
    limit: number,
    windowMs: number,
    nowMs = Date.now(),
  ): { ok: boolean; remaining: number; retryAfterSec: number } {
    this.ops += 1;
    if (this.ops % 512 === 0) {
      this.prune(nowMs, windowMs);
    }
    const cutoff = nowMs - windowMs;
    const bucket = this.buckets.get(key);
    if (!bucket) {
      return { ok: true, remaining: limit, retryAfterSec: 0 };
    }
    while (bucket.timestamps.length > 0 && bucket.timestamps[0]! <= cutoff) {
      bucket.timestamps.shift();
    }
    if (bucket.timestamps.length >= limit) {
      const oldest = bucket.timestamps[0] ?? nowMs;
      const retryAfterMs = Math.max(1000, windowMs - (nowMs - oldest));
      return { ok: false, remaining: 0, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
    }
    return { ok: true, remaining: Math.max(0, limit - bucket.timestamps.length), retryAfterSec: 0 };
  }

  record(key: string, _windowMs: number, nowMs = Date.now()): void {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [] };
      this.buckets.set(key, bucket);
    }
    bucket.timestamps.push(nowMs);
  }

  check(
    key: string,
    limit: number,
    windowMs: number,
    nowMs = Date.now(),
  ): { ok: boolean; remaining: number; retryAfterSec: number } {
    this.ops += 1;
    if (this.ops % 512 === 0) {
      this.prune(nowMs, windowMs);
    }
    const cutoff = nowMs - windowMs;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [] };
      this.buckets.set(key, bucket);
    }
    while (bucket.timestamps.length > 0 && bucket.timestamps[0]! <= cutoff) {
      bucket.timestamps.shift();
    }
    if (bucket.timestamps.length >= limit) {
      const oldest = bucket.timestamps[0] ?? nowMs;
      const retryAfterMs = Math.max(1000, windowMs - (nowMs - oldest));
      return {
        ok: false,
        remaining: 0,
        retryAfterSec: Math.ceil(retryAfterMs / 1000),
      };
    }
    bucket.timestamps.push(nowMs);
    return {
      ok: true,
      remaining: Math.max(0, limit - bucket.timestamps.length),
      retryAfterSec: 0,
    };
  }

  consumeOrThrow(key: string, limit: number, windowMs: number, message = 'rate limit exceeded'): void {
    const res = this.check(key, limit, windowMs);
    if (!res.ok) {
      throw new HttpError(429, message, { 'Retry-After': String(res.retryAfterSec) });
    }
  }

  private prune(nowMs: number, windowMs: number): void {
    const cutoff = nowMs - Math.max(windowMs, 5 * 60_000);
    for (const [key, bucket] of this.buckets) {
      if (bucket.timestamps.length === 0 || bucket.timestamps[bucket.timestamps.length - 1]! <= cutoff) {
        this.buckets.delete(key);
      }
    }
  }
}
