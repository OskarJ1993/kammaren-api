import crypto from "crypto";

const DEV_FALLBACK_SECRET = "dev-only-insecure-secret-set-JWT_SECRET-in-render";

export function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (secret && secret.length >= 16) {
    return secret;
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("JWT_SECRET environment variable must be set (min 16 chars) in production.");
  }
  return secret || DEV_FALLBACK_SECRET;
}

function base64UrlDecode(str) {
  const normalized = str.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, "base64").toString("utf8");
}

export function verifyJwt(token, secret = getJwtSecret()) {
  try {
    if (!token || typeof token !== "string" || !secret) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const [headerB64, payloadB64, signatureB64] = parts;
    const header = JSON.parse(base64UrlDecode(headerB64));
    if (header?.alg !== "HS256" || header?.typ !== "JWT") return null;

    const data = `${headerB64}.${payloadB64}`;
    const expectedSig = crypto
      .createHmac("sha256", secret)
      .update(data)
      .digest("base64url");

    const actualBuf = Buffer.from(signatureB64, "utf8");
    const expectedBuf = Buffer.from(expectedSig, "utf8");
    if (actualBuf.length !== expectedBuf.length) return null;
    if (!crypto.timingSafeEqual(actualBuf, expectedBuf)) return null;

    const payload = JSON.parse(base64UrlDecode(payloadB64));
    if (!payload || typeof payload !== "object") return null;
    if (payload.exp && Date.now() / 1000 > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

export function signJwt(payload, secret = getJwtSecret(), expiresInSec = 60 * 60 * 24 * 14) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(
    JSON.stringify({
      ...payload,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + expiresInSec,
    })
  ).toString("base64url");

  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${header}.${body}`)
    .digest("base64url");

  return `${header}.${body}.${sig}`;
}

export function userFromToken(token) {
  if (!token) return null;
  try {
    const decoded = verifyJwt(token, getJwtSecret());
    if (!decoded?.sub) return null;
    return {
      id: String(decoded.sub),
      email: String(decoded.email || ""),
      handle: String(decoded.handle || "@member"),
      role: String(decoded.role || "user").toLowerCase(),
    };
  } catch {
    return null;
  }
}

export function optionalAuth(req, _res, next) {
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    const user = userFromToken(token);
    if (user) {
      req.user = user;
    }
  }
  next();
}

export function requireAuth(req, res, next) {
  if (!req.user?.id) {
    return res.status(401).json({ error: "Authentication required." });
  }
  next();
}
