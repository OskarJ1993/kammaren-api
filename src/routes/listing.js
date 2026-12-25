import crypto from "crypto";
import { Router } from "express";
import { pool } from "../db.js";

const router = Router();

function mapListingRow(row) {
  return {
    id: row.id,
    roomId: row.room_id,
    type: row.type,
    title: row.title,
    priceSEK: Number(row.price_sek) || 0,
    location: row.location,
    condition: row.condition,
    sellerHandle: row.seller_handle,
    description: row.description,
    imageUploadKey: row.image_upload_key,
    isSold: Boolean(row.is_sold),
  };
}

// GET /v1/rooms/:roomId/listings
router.get("/:roomId/listings", async (req, res) => {
  try {
    const { roomId } = req.params;
    const { rows } = await pool.query(
      `SELECT * FROM listings WHERE room_id = $1 ORDER BY created_at DESC`,
      [roomId]
    );
    res.json(rows.map(mapListingRow));
  } catch (err) {
    console.error("GET listings error:", err);
    res.status(500).json({ error: "Kunde inte hämta annonser." });
  }
});

// POST /v1/rooms/:roomId/listings
router.post("/:roomId/listings", async (req, res) => {
  try {
    const { roomId } = req.params;
    const {
      type = "sell",
      title,
      priceSEK = 0,
      location = "",
      condition = "",
      description = "",
      imageUploadKey = null,
      sellerHandle = "Du",
    } = req.body ?? {};

    if (!title || typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ error: "Titel saknas." });
    }

    const normalizedType = type === "buy" ? "buy" : "sell";
    const id = `lst_${crypto.randomUUID()}`;
    const userId = req.user?.id ?? null;

    const { rows } = await pool.query(
      `INSERT INTO listings (
         id, room_id, type, title, price_sek, location, condition,
         seller_handle, owner_user_id, description, image_upload_key, is_sold
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, FALSE)
       RETURNING *`,
      [
        id,
        roomId,
        normalizedType,
        title.trim(),
        Math.max(0, Number(priceSEK) || 0),
        String(location).trim(),
        String(condition).trim(),
        String(sellerHandle).trim() || "Du",
        userId,
        String(description).trim(),
        imageUploadKey,
      ]
    );

    res.status(201).json(mapListingRow(rows[0]));
  } catch (err) {
    console.error("POST listing error:", err);
    res.status(500).json({ error: "Kunde inte skapa annons." });
  }
});

// PATCH /v1/rooms/:roomId/listings/:listingId/sold
router.patch("/:roomId/listings/:listingId/sold", async (req, res) => {
  try {
    const { roomId, listingId } = req.params;
    const isSold = Boolean(req.body?.isSold ?? true);

    const { rows } = await pool.query(
      `UPDATE listings
       SET is_sold = $1
       WHERE id = $2 AND room_id = $3
       RETURNING *`,
      [isSold, listingId, roomId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: "Annons hittades inte." });
    }

    res.json(mapListingRow(rows[0]));
  } catch (err) {
    console.error("PATCH sold error:", err);
    res.status(500).json({ error: "Kunde inte uppdatera såld-status." });
  }
});

export default router;
