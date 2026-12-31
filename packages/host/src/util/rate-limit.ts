import { HttpError } from './http.js';

export const MAX_BUCKETS = 10_000;

interface Bucket {
  timestamps: number[];
  windowMs: number;
}

/**
 * Sliding-window in-memory rate limiter for auth, voice, webhook, and migration endpoints.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly maxBuckets: number;
  private ops = 0;

  constructor(maxBuckets = MAX_BUCKETS) {
    this.maxBuckets = Math.max(1, Math.floor(maxBuckets));
  }

  get bucketCount(): number {
    return this.buckets.size;
  }

  peek(
    key: string,
    limit: number,
    windowMs: number,
    nowMs = Date.now(),
  ): { ok: boolean; remaining: number; retryAfterSec: number } {
    this.ops += 1;
    if (this.ops % 512 === 0) {
      this.prune(nowMs);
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

  record(key: string, windowMs: number, nowMs = Date.now()): void {
    this.ops += 1;
    if (this.ops % 512 === 0 || this.buckets.size >= this.maxBuckets) {
      this.prune(nowMs);
    }
    const cutoff = nowMs - windowMs;
    const bucket = this.getOrCreateBucket(key, windowMs);
    while (bucket.timestamps.length > 0 && bucket.timestamps[0]! <= cutoff) {
      bucket.timestamps.shift();
    }
    bucket.windowMs = bucket.timestamps.length === 0 ? windowMs : Math.max(bucket.windowMs, windowMs);
    bucket.timestamps.push(nowMs);
  }

  check(
    key: string,
    limit: number,
    windowMs: number,
    nowMs = Date.now(),
  ): { ok: boolean; remaining: number; retryAfterSec: number } {
    this.ops += 1;
    if (this.ops % 512 === 0 || this.buckets.size >= this.maxBuckets) {
      this.prune(nowMs);
    }
    const cutoff = nowMs - windowMs;
    const bucket = this.getOrCreateBucket(key, windowMs);
    while (bucket.timestamps.length > 0 && bucket.timestamps[0]! <= cutoff) {
      bucket.timestamps.shift();
    }
    bucket.windowMs = bucket.timestamps.length === 0 ? windowMs : Math.max(bucket.windowMs, windowMs);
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

  private getOrCreateBucket(key: string, windowMs: number): Bucket {
    let bucket = this.buckets.get(key);
    if (bucket) {
      // Refresh insertion order for LRU eviction when at capacity.
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
      return bucket;
    }
    while (this.buckets.size >= this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
    bucket = { timestamps: [], windowMs };
    this.buckets.set(key, bucket);
    return bucket;
  }

  private prune(nowMs: number): void {
    for (const [key, bucket] of this.buckets) {
      const cutoff = nowMs - Math.max(bucket.windowMs, 5 * 60_000);
      if (bucket.timestamps.length === 0 || bucket.timestamps[bucket.timestamps.length - 1]! <= cutoff) {
        this.buckets.delete(key);
      }
    }
  }
}
