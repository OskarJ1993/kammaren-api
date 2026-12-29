import crypto from "crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { signJwt, requireAuth, getJwtSecret } from "../middleware/auth.js";
import { authRateLimit } from "../middleware/rateLimit.js";

const router = Router();

// Cache Apple's public JWKS keys for 1 hour
let appleJwksCache = { keys: [], fetchedAt: 0 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const [salt, keyHex] = String(storedHash).split(":");
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(keyHex, "hex");
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function sanitizeHandle(raw, email) {
  const base = String(raw || "").trim() || String(email || "").split("@")[0] || "member";
  const cleaned = base.replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 30) || "member";
  return cleaned.startsWith("@") ? cleaned : `@${cleaned}`;
}

function mapUser(row) {
  return {
    id: row.id,
    email: row.email,
    handle: row.handle,
    displayName: row.display_name || row.handle.replace(/^@/, ""),
    bio: row.bio || "",
    role: row.role || "user",
    birthYear: row.birth_year ?? null,
  };
}

async function getApplePublicKeys() {
  const now = Date.now();
  if (appleJwksCache.keys.length > 0 && now - appleJwksCache.fetchedAt < 3600_000) {
    return appleJwksCache.keys;
  }
  const res = await fetch("https://appleid.apple.com/auth/keys");
  if (!res.ok) throw new Error(`Apple JWKS fetch failed (${res.status})`);
  const data = await res.json();
  appleJwksCache = { keys: data.keys || [], fetchedAt: now };
  return appleJwksCache.keys;
}

async function verifyAppleIdentityToken(identityToken) {
  const parts = String(identityToken).split(".");
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));

  if (header?.alg !== "RS256" || !header?.kid) return null;
  if (payload?.iss !== "https://appleid.apple.com") return null;
  if (!payload?.sub || !payload?.exp || Date.now() / 1000 > payload.exp) return null;

  const allowedAudiences = [
    process.env.APPLE_CLIENT_ID,
    process.env.APNS_BUNDLE_ID,
    "com.oskarjohansson.App",
  ].filter(Boolean);

  if (allowedAudiences.length > 0 && !allowedAudiences.includes(payload.aud)) {
    return null;
  }

  const keys = await getApplePublicKeys();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) return null;

  const publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const isValid = crypto.verify(
    "RSA-SHA256",
    Buffer.from(`${headerB64}.${payloadB64}`),
    publicKey,
    Buffer.from(sigB64, "base64url")
  );
  return isValid ? payload : null;
}

// POST /v1/auth/register
router.post("/register", authRateLimit, async (req, res) => {
  try {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const password = String(req.body?.password ?? "");
    const rawHandle = String(req.body?.handle ?? "").trim();
    const birthYear = req.body?.birthYear ? Number(req.body.birthYear) : null;

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: "Please provide a valid email address." });
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: "Password must be between 8 and 128 characters." });
    }

    const currentYear = new Date().getFullYear();
    if (birthYear !== null) {
      if (!Number.isInteger(birthYear) || birthYear < 1900 || birthYear > currentYear) {
        return res.status(400).json({ error: "Invalid birth year." });
      }
      if (currentYear - birthYear < 15) {
        return res.status(403).json({ error: "You must be at least 15 years old to register." });
      }
    }

    const existing = await pool.query(`SELECT id FROM users WHERE email = $1`, [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: "Email is already registered." });
    }

    const id = `usr_${crypto.randomUUID()}`;
    const handle = sanitizeHandle(rawHandle, email);
    const displayName = rawHandle.replace(/^@/, "") || handle.replace(/^@/, "");
    const passwordHash = hashPassword(password);

    const { rows } = await pool.query(
      `INSERT INTO users (id, email, handle, display_name, bio, role, birth_year, password_hash)
       VALUES ($1, $2, $3, $4, '', 'user', $5, $6)
       RETURNING id, email, handle, display_name, bio, role, birth_year`,
      [id, email, handle, displayName, birthYear, passwordHash]
    );

    const user = mapUser(rows[0]);
    const token = signJwt(
      { sub: user.id, email: user.email, handle: user.handle, role: user.role },
      getJwtSecret()
    );

    res.status(201).json({ accessToken: token, user });
  } catch (err) {
    console.error("POST register error:", err);
    res.status(500).json({ error: "Could not register account." });
  }
});

// POST /v1/auth/login
router.post("/login", authRateLimit, async (req, res) => {
  try {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const password = String(req.body?.password ?? "");

    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required." });
    }

    const { rows } = await pool.query(
      `SELECT id, email, handle, display_name, bio, role, birth_year, password_hash
       FROM users WHERE email = $1`,
      [email]
    );
    const row = rows[0];
    if (!row || !verifyPassword(password, row.password_hash)) {
      return res.status(401).json({ error: "Invalid email or password." });
    }

    const user = mapUser(row);
    const token = signJwt(
      { sub: user.id, email: user.email, handle: user.handle, role: user.role },
      getJwtSecret()
    );

    res.json({ accessToken: token, user });
  } catch (err) {
    console.error("POST login error:", err);
    res.status(500).json({ error: "Could not sign in." });
  }
});

// POST /v1/auth/apple (cryptographically verified against Apple JWKS)
router.post("/apple", authRateLimit, async (req, res) => {
  try {
    const identityToken = String(req.body?.identityToken ?? "").trim();
    if (!identityToken) {
      return res.status(400).json({ error: "identityToken is required." });
    }

    const claims = await verifyAppleIdentityToken(identityToken);
    if (!claims?.sub) {
      return res.status(401).json({ error: "Invalid or expired Apple identity token." });
    }

    const appleSub = String(claims.sub);
    const verifiedEmail = String(claims.email ?? req.body?.email ?? `apple_${appleSub}@privaterelay.appleid.com`)
      .trim()
      .toLowerCase();
    const requestedName = String(req.body?.fullName ?? "").trim();
    const handle = sanitizeHandle(requestedName, verifiedEmail);

    const existing = await pool.query(
      `SELECT id, email, handle, display_name, bio, role, birth_year, apple_sub
       FROM users WHERE apple_sub = $1 LIMIT 1`,
      [appleSub]
    );

    let row = existing.rows[0];
    if (!row) {
      // Only link by email if Apple explicitly marked email_verified
      const emailVerified = claims.email_verified === true || claims.email_verified === "true";
      if (emailVerified && claims.email) {
        const byEmail = await pool.query(
          `SELECT id, email, handle, display_name, bio, role, birth_year, apple_sub
           FROM users WHERE email = $1 LIMIT 1`,
          [verifiedEmail]
        );
        if (byEmail.rows[0]) {
          row = byEmail.rows[0];
          await pool.query(`UPDATE users SET apple_sub = $1 WHERE id = $2`, [appleSub, row.id]);
        }
      }
    }

    if (!row) {
      const id = `usr_${crypto.randomUUID()}`;
      const randomSecretHash = hashPassword(crypto.randomUUID());
      const { rows: inserted } = await pool.query(
        `INSERT INTO users (id, email, handle, display_name, bio, role, password_hash, apple_sub)
         VALUES ($1, $2, $3, $4, '', 'user', $5, $6)
         RETURNING id, email, handle, display_name, bio, role, birth_year`,
        [id, verifiedEmail, handle, requestedName || handle.replace(/^@/, ""), randomSecretHash, appleSub]
      );
      row = inserted[0];
    }

    const user = mapUser(row);
    const token = signJwt(
      { sub: user.id, email: user.email, handle: user.handle, role: user.role },
      getJwtSecret()
    );
    res.json({ accessToken: token, user });
  } catch (err) {
    console.error("POST apple auth error:", err);
    res.status(500).json({ error: "Could not sign in with Apple." });
  }
});

// GET /v1/auth/me
router.get("/me", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, email, handle, display_name, bio, role, birth_year, created_at
       FROM users WHERE id = $1`,
      [req.user.id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "User not found." });
    }
    res.json({ user: mapUser(rows[0]) });
  } catch (err) {
    console.error("GET me error:", err);
    res.status(500).json({ error: "Could not fetch profile." });
  }
});

// PATCH /v1/auth/me
router.patch("/me", requireAuth, async (req, res) => {
  try {
    const displayName = String(req.body?.displayName ?? "").trim().slice(0, 60);
    const rawHandle = String(req.body?.handle ?? "").trim();
    const bio = String(req.body?.bio ?? "").trim().slice(0, 280);

    const { rows: currentRows } = await pool.query(
      `SELECT email, handle, display_name, bio FROM users WHERE id = $1`,
      [req.user.id]
    );
    if (currentRows.length === 0) {
      return res.status(404).json({ error: "User not found." });
    }

    const current = currentRows[0];
    const nextHandle = rawHandle ? sanitizeHandle(rawHandle, current.email) : current.handle;
    const nextDisplayName = displayName || current.display_name || nextHandle.replace(/^@/, "");

    const { rows } = await pool.query(
      `UPDATE users
       SET handle = $2, display_name = $3, bio = $4
       WHERE id = $1
       RETURNING id, email, handle, display_name, bio, role, birth_year`,
      [req.user.id, nextHandle, nextDisplayName, bio]
    );

    const user = mapUser(rows[0]);
    const token = signJwt(
      { sub: user.id, email: user.email, handle: user.handle, role: user.role },
      getJwtSecret()
    );
    res.json({ user, accessToken: token });
  } catch (err) {
    console.error("PATCH me error:", err);
    res.status(500).json({ error: "Could not update profile." });
  }
});

// DELETE /v1/auth/account (Apple App Store Guideline 5.1.1(v) compliant)
router.delete("/account", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user.id;
    await client.query("BEGIN");
    await client.query(`DELETE FROM user_blocks WHERE blocker_user_id = $1`, [userId]);
    await client.query(`DELETE FROM user_saved_listings WHERE user_id = $1`, [userId]);
    await client.query(`DELETE FROM user_joined_rooms WHERE user_id = $1`, [userId]);
    await client.query(`DELETE FROM direct_messages WHERE sender_user_id = $1`, [userId]);
    await client.query(`DELETE FROM direct_threads WHERE user_a_id = $1 OR user_b_id = $1`, [userId]);
    await client.query(`DELETE FROM room_messages WHERE sender_user_id = $1`, [userId]);
    await client.query(`DELETE FROM listing_messages WHERE sender_user_id = $1`, [userId]);
    await client.query(`DELETE FROM listings WHERE owner_user_id = $1`, [userId]);
    await client.query(`DELETE FROM projects WHERE owner_user_id = $1`, [userId]);
    await client.query(`DELETE FROM help_thread_replies WHERE author_user_id = $1`, [userId]);
    await client.query(`DELETE FROM help_threads WHERE author_user_id = $1`, [userId]);
    await client.query(`DELETE FROM short_clips WHERE creator_user_id = $1`, [userId]);
    await client.query(`DELETE FROM media_blobs WHERE owner_user_id = $1`, [userId]);
    await client.query(`DELETE FROM reports WHERE reporter_user_id = $1`, [userId]);
    await client.query(`DELETE FROM moderation_appeals WHERE user_id = $1`, [userId]);
    const deleted = await client.query(`DELETE FROM users WHERE id = $1 RETURNING id`, [userId]);
    await client.query("COMMIT");

    if (deleted.rowCount === 0) {
      return res.status(404).json({ error: "User not found." });
    }

    res.json({ ok: true, deletedUserId: userId });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("DELETE account error:", err);
    res.status(500).json({ error: "Could not delete account." });
  } finally {
    client.release();
  }
});

export default router;
