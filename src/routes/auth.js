import crypto from "crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { signJwt, requireAuth } from "../middleware/auth.js";

const router = Router();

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

function getSecret() {
  return process.env.JWT_SECRET || "dev-only-change-me";
}

function decodeJwtPayload(token) {
  try {
    const parts = String(token).split(".");
    if (parts.length !== 3) return null;
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

// POST /v1/auth/register
router.post("/register", async (req, res) => {
  try {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const password = String(req.body?.password ?? "");
    const handle = String(req.body?.handle ?? email.split("@")[0] ?? "Member").trim();

    if (!email || !email.includes("@") || password.length < 8) {
      return res.status(400).json({ error: "Provide a valid email and password (min 8 chars)." });
    }

    const existing = await pool.query(`SELECT id FROM users WHERE email = $1`, [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: "Email is already registered." });
    }

    const id = `usr_${crypto.randomUUID()}`;
    const passwordHash = hashPassword(password);

    await pool.query(
      `INSERT INTO users (id, email, handle, password_hash)
       VALUES ($1, $2, $3, $4)`,
      [id, email, handle || "Member", passwordHash]
    );

    const token = signJwt({ sub: id, email, handle: handle || "Member" }, getSecret());
    res.status(201).json({
      accessToken: token,
      user: { id, email, handle: handle || "Member" },
    });
  } catch (err) {
    console.error("POST register error:", err);
    res.status(500).json({ error: "Could not register account." });
  }
});

// POST /v1/auth/login
router.post("/login", async (req, res) => {
  try {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const password = String(req.body?.password ?? "");

    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required." });
    }

    const { rows } = await pool.query(
      `SELECT id, email, handle, password_hash FROM users WHERE email = $1`,
      [email]
    );
    const user = rows[0];
    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: "Invalid email or password." });
    }

    const token = signJwt({ sub: user.id, email: user.email, handle: user.handle }, getSecret());
    res.json({
      accessToken: token,
      user: { id: user.id, email: user.email, handle: user.handle },
    });
  } catch (err) {
    console.error("POST login error:", err);
    res.status(500).json({ error: "Could not sign in." });
  }
});

// POST /v1/auth/apple
router.post("/apple", async (req, res) => {
  try {
    const identityToken = String(req.body?.identityToken ?? "").trim();
    if (!identityToken) {
      return res.status(400).json({ error: "identityToken is required." });
    }

    const claims = decodeJwtPayload(identityToken);
    if (!claims?.sub) {
      return res.status(401).json({ error: "Invalid Apple identity token." });
    }

    const appleSub = String(claims.sub);
    const email = String(req.body?.email ?? claims.email ?? `apple_${appleSub}@privaterelay.appleid.com`)
      .trim()
      .toLowerCase();
    const requestedName = String(req.body?.fullName ?? "").trim();
    const handle = requestedName || email.split("@")[0] || "Member";

    const existing = await pool.query(
      `SELECT id, email, handle FROM users WHERE apple_sub = $1 OR email = $2 LIMIT 1`,
      [appleSub, email]
    );

    let user = existing.rows[0];
    if (!user) {
      const id = `usr_${crypto.randomUUID()}`;
      const randomSecretHash = hashPassword(crypto.randomUUID());
      await pool.query(
        `INSERT INTO users (id, email, handle, password_hash, apple_sub)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, email, handle, randomSecretHash, appleSub]
      );
      user = { id, email, handle };
    } else if (!user.apple_sub) {
      await pool.query(`UPDATE users SET apple_sub = $1 WHERE id = $2`, [appleSub, user.id]);
    }

    const token = signJwt({ sub: user.id, email: user.email, handle: user.handle }, getSecret());
    res.json({
      accessToken: token,
      user: { id: user.id, email: user.email, handle: user.handle },
    });
  } catch (err) {
    console.error("POST apple auth error:", err);
    res.status(500).json({ error: "Could not sign in with Apple." });
  }
});

// GET /v1/auth/me
router.get("/me", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, email, handle, created_at FROM users WHERE id = $1`,
      [req.user.id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "User not found." });
    }
    res.json({ user: rows[0] });
  } catch (err) {
    console.error("GET me error:", err);
    res.status(500).json({ error: "Could not fetch profile." });
  }
});

// DELETE /v1/auth/account
router.delete("/account", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user.id;
    await client.query("BEGIN");
    await client.query(`DELETE FROM user_blocks WHERE blocker_user_id = $1`, [userId]);
    await client.query(`DELETE FROM listing_messages WHERE sender_user_id = $1`, [userId]);
    await client.query(`DELETE FROM listings WHERE owner_user_id = $1`, [userId]);
    await client.query(`DELETE FROM reports WHERE reporter_user_id = $1`, [userId]);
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
