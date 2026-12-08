interface Bucket {
  timestamps: number[];
}

const WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const MAX_REQUESTS_PER_WINDOW = 25;

const globalForRateLimit = globalThis as typeof globalThis & {
  __tiktokExtractorRateLimits?: Map<string, Bucket>;
};

const buckets = globalForRateLimit.__tiktokExtractorRateLimits ?? new Map<string, Bucket>();
globalForRateLimit.__tiktokExtractorRateLimits = buckets;

export function getClientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 64);
  return "local";
}

export function checkRateLimit(clientKey: string): {
  allowed: boolean;
  retryAfterSeconds: number;
} {
  const now = Date.now();
  const cutoff = now - WINDOW_MS;

  // Periodic lightweight cleanup to prevent unbounded map growth
  if (buckets.size > 500) {
    for (const [key, bucket] of buckets) {
      if (bucket.timestamps.length === 0 || bucket.timestamps[bucket.timestamps.length - 1] < cutoff) {
        buckets.delete(key);
      }
    }
  }

  const bucket = buckets.get(clientKey) ?? { timestamps: [] };
  bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);

  if (bucket.timestamps.length >= MAX_REQUESTS_PER_WINDOW) {
    const oldest = bucket.timestamps[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000));
    buckets.set(clientKey, bucket);
    return { allowed: false, retryAfterSeconds };
  }

  bucket.timestamps.push(now);
  buckets.set(clientKey, bucket);
  return { allowed: true, retryAfterSeconds: 0 };
}
