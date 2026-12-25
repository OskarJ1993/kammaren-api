import crypto from "crypto";
import { Router } from "express";
import { pool } from "../db.js";

const router = Router();

// POST /v1/moderation/reports
router.post("/reports", async (req, res) => {
  try {
    const targetTitle = String(req.body?.targetTitle ?? "").trim();
    const reason = String(req.body?.reason ?? "").trim();
    const details = String(req.body?.details ?? "").trim();

    if (!targetTitle || !reason) {
      return res.status(400).json({ error: "targetTitle och reason krävs." });
    }

    const id = `rep_${crypto.randomUUID()}`;
    const reporterUserId = req.user?.id ?? null;

    await pool.query(
      `INSERT INTO reports (id, reporter_user_id, target_title, reason, details)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, reporterUserId, targetTitle, reason, details]
    );

    res.status(201).json({ ok: true, id });
  } catch (err) {
    console.error("POST report error:", err);
    res.status(500).json({ error: "Kunde inte spara rapport." });
  }
});

// GET /v1/moderation/blocks
router.get("/blocks", async (req, res) => {
  const userId = req.user?.id;
  if (!userId) {
    return res.json({ blockedHandles: [] });
  }

  try {
    const { rows } = await pool.query(
      `SELECT blocked_handle FROM user_blocks WHERE blocker_user_id = $1`,
      [userId]
    );
    res.json({ blockedHandles: rows.map((r) => r.blocked_handle) });
  } catch (err) {
    console.error("GET blocks error:", err);
    res.status(500).json({ error: "Kunde inte hämta blocklista." });
  }
});

// POST /v1/moderation/blocks
router.post("/blocks", async (req, res) => {
  const userId = req.user?.id;
  const blockedHandle = String(req.body?.handle ?? "").trim();
  if (!blockedHandle) {
    return res.status(400).json({ error: "handle saknas." });
  }

  if (!userId) {
    return res.json({ ok: true, stored: "local-only" });
  }

  try {
    await pool.query(
      `INSERT INTO user_blocks (blocker_user_id, blocked_handle)
       VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [userId, blockedHandle]
    );
    res.status(201).json({ ok: true, handle: blockedHandle });
  } catch (err) {
    console.error("POST block error:", err);
    res.status(500).json({ error: "Kunde inte blockera användare." });
  }
});

export default router;
