import { pool } from "../db.js";

const ALLOWED_ROLES = new Set(["admin", "moderator"]);

export async function requireModerator(req, res, next) {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Authentication required." });
    }

    // Snabb koll om rollen redan finns på req.user, annars slå upp i DB
    let role = String(req.user?.role ?? "").toLowerCase();

    if (!role) {
      const { rows } = await pool.query(
        `SELECT role FROM users WHERE id = $1`,
        [userId]
      );
      role = String(rows[0]?.role ?? "").toLowerCase();
    }

    if (!ALLOWED_ROLES.has(role)) {
      return res.status(403).json({
        error: "Moderator or admin privileges required.",
      });
    }

    req.user.role = role;
    return next();
  } catch (err) {
    console.error("Moderator check error:", err);
    return res.status(500).json({ error: "Could not verify permissions." });
  }
}
