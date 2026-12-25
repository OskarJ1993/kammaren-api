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

// POST /v1/auth/register
router.post("/register", async (req, res) => {
  try {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const password = String(req.body?.password ?? "");
    const handle = String(req.body?.handle ?? email.split("@")[0] ?? "Medlem").trim();

    if (!email || !email.includes("@") || password.length < 8) {
      return res.status(400).json({ error: "Ange giltig e-post och lösenord (minst 8 tecken)." });
    }

    const existing = await pool.query(`SELECT id FROM users WHERE email = $1`, [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: "E-postadressen är redan registrerad." });
    }

    const id = `usr_${crypto.randomUUID()}`;
    const passwordHash = hashPassword(password);

    await pool.query(
      `INSERT INTO users (id, email, handle, password_hash)
       VALUES ($1, $2, $3, $4)`,
      [id, email, handle || "Medlem", passwordHash]
    );

    const token = signJwt({ sub: id, email, handle: handle || "Medlem" }, getSecret());
    res.status(201).json({
      accessToken: token,
      user: { id, email, handle: handle || "Medlem" },
    });
  } catch (err) {
    console.error("POST register error:", err);
    res.status(500).json({ error: "Kunde inte registrera konto." });
  }
});

// POST /v1/auth/login
router.post("/login", async (req, res) => {
  try {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const password = String(req.body?.password ?? "");

    if (!email || !password) {
      return res.status(400).json({ error: "E-post och lösenord krävs." });
    }

    const { rows } = await pool.query(
      `SELECT id, email, handle, password_hash FROM users WHERE email = $1`,
      [email]
    );
    const user = rows[0];
    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: "Fel e-post eller lösenord." });
    }

    const token = signJwt({ sub: user.id, email: user.email, handle: user.handle }, getSecret());
    res.json({
      accessToken: token,
      user: { id: user.id, email: user.email, handle: user.handle },
    });
  } catch (err) {
    console.error("POST login error:", err);
    res.status(500).json({ error: "Kunde inte logga in." });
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
      return res.status(404).json({ error: "Användare hittades inte." });
    }
    res.json({ user: rows[0] });
  } catch (err) {
    console.error("GET me error:", err);
    res.status(500).json({ error: "Kunde inte hämta profil." });
  }
});

export default router;
