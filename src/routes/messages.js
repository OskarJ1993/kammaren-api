import crypto from "crypto";
import { Router } from "express";
import { pool } from "../db.js";

const router = Router();

function mapMessageRow(row, currentUserId = null) {
  return {
    id: row.id,
    listingId: row.listing_id,
    senderHandle: row.sender_handle,
    text: row.body,
    timestamp: new Date(row.created_at).toLocaleTimeString("sv-SE", {
      hour: "2-digit",
      minute: "2-digit",
    }),
    isLocal: currentUserId ? row.sender_user_id === currentUserId : false,
  };
}

// GET /v1/listings/:listingId/messages
router.get("/:listingId/messages", async (req, res) => {
  try {
    const { listingId } = req.params;
    const { rows } = await pool.query(
      `SELECT * FROM listing_messages
       WHERE listing_id = $1
       ORDER BY created_at ASC`,
      [listingId]
    );
    const currentUserId = req.user?.id ?? null;
    res.json(rows.map((r) => mapMessageRow(r, currentUserId)));
  } catch (err) {
    console.error("GET messages error:", err);
    res.status(500).json({ error: "Kunde inte hämta meddelanden." });
  }
});

// POST /v1/listings/:listingId/messages
router.post("/:listingId/messages", async (req, res) => {
  try {
    const { listingId } = req.params;
    const text = String(req.body?.text ?? "").trim();
    if (!text) {
      return res.status(400).json({ error: "Meddelandet är tomt." });
    }

    const senderHandle = String(req.body?.senderHandle ?? req.user?.handle ?? "Du").trim() || "Du";
    const senderUserId = req.user?.id ?? null;
    const id = `msg_${crypto.randomUUID()}`;

    const { rows } = await pool.query(
      `INSERT INTO listing_messages (id, listing_id, sender_handle, sender_user_id, body)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [id, listingId, senderHandle, senderUserId, text]
    );

    res.status(201).json(mapMessageRow(rows[0], senderUserId));
  } catch (err) {
    console.error("POST message error:", err);
    res.status(500).json({ error: "Kunde inte skicka meddelande." });
  }
});

export default router;
