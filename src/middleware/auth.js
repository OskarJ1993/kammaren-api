import crypto from "crypto";

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(padded, "base64").toString("utf8");
}

export function verifyJwt(token, secret) {
  if (!token || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, signatureB64] = parts;
  const data = `${headerB64}.${payloadB64}`;
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");

  const actualBuf = Buffer.from(signatureB64);
  const expectedBuf = Buffer.from(expectedSig);
  if (actualBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(actualBuf, expectedBuf)) return null;

  const payload = JSON.parse(base64UrlDecode(payloadB64));
  if (payload.exp && Date.now() / 1000 > payload.exp) return null;
  return payload;
}

export function signJwt(payload, secret, expiresInSec = 60 * 60 * 24 * 7) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(
    JSON.stringify({
      ...payload,
      exp: Math.floor(Date.now() / 1000) + expiresInSec,
    })
  ).toString("base64url");

  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${header}.${body}`)
    .digest("base64url");

  return `${header}.${body}.${sig}`;
}

export function optionalAuth(req, _res, next) {
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    const secret = process.env.JWT_SECRET;
    const decoded = verifyJwt(token, secret);
    if (decoded?.sub) {
      req.user = {
        id: decoded.sub,
        email: decoded.email || "",
        handle: decoded.handle || "Du",
      };
    }
  }
  next();
}

export function requireAuth(req, res, next) {
  if (!req.user?.id) {
    return res.status(401).json({ error: "Inloggning krävs." });
  }
  next();
}
