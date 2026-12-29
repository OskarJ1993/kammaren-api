// In-memory sliding-window rate limiter (zero external dependencies, safe behind Render proxy)

export function createRateLimiter({
  windowMs = 60_000,
  max = 120,
  keyPrefix = "global",
  message = "Too many requests. Please wait a moment and try again.",
} = {}) {
  const hits = new Map();

  // Periodic cleanup to avoid unbounded memory growth
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of hits.entries()) {
      const fresh = timestamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        hits.delete(key);
      } else {
        hits.set(key, fresh);
      }
    }
  }, Math.max(windowMs, 30_000));

  if (typeof cleanupTimer.unref === "function") {
    cleanupTimer.unref();
  }

  return function rateLimitMiddleware(req, res, next) {
    const now = Date.now();
    const cutoff = now - windowMs;
    const identity = req.user?.id || req.ip || req.socket?.remoteAddress || "unknown";
    const key = `${keyPrefix}:${identity}`;

    const existing = hits.get(key) || [];
    const recent = existing.filter((ts) => ts > cutoff);

    if (recent.length >= max) {
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      res.setHeader("X-RateLimit-Limit", String(max));
      res.setHeader("X-RateLimit-Remaining", "0");
      return res.status(429).json({ error: message });
    }

    recent.push(now);
    hits.set(key, recent);

    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(Math.max(0, max - recent.length)));
    return next();
  };
}

export const apiRateLimit = createRateLimiter({
  windowMs: 60_000,
  max: 180,
  keyPrefix: "api",
});

export const authRateLimit = createRateLimiter({
  windowMs: 15 * 60_000,
  max: 25,
  keyPrefix: "auth",
  message: "Too many sign-in attempts. Please wait a few minutes.",
});

export const writeRateLimit = createRateLimiter({
  windowMs: 60_000,
  max: 35,
  keyPrefix: "write",
  message: "You are posting too quickly. Please wait a few seconds.",
});

export const reportRateLimit = createRateLimiter({
  windowMs: 10 * 60_000,
  max: 15,
  keyPrefix: "report",
  message: "Too many reports submitted recently. Please wait before submitting another.",
});
