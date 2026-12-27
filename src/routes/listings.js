import crypto from "crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { moderateWithGemini } from "../services/geminiModeration.js";
import { recordModerationOutcome } from "../services/moderationQueue.js";

const router = Router();

const blockedListingPatterns = [
  "seed phrase",
  "recovery phrase",
  "bankid code",
  "bankid-kod",
  "send gift card",
  "wire transfer only",
  "telegram only",
  "whatsapp escrow"
];

function containsBlockedListingContent(text) {
  if (!text || typeof text !== "string") return false;
  const lower = text.toLowerCase();
  return blockedListingPatterns.some((pattern) => lower.includes(pattern));
}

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
    isFlagged: Boolean(row.is_flagged),
    isSuspended: Boolean(row.is_suspended),
  };
}

// GET /v1/rooms/:roomId/listings
router.get("/:roomId/listings", async (req, res) => {
  try {
    const { roomId } = req.params;
    const { rows } = await pool.query(
      `SELECT * FROM listings
       WHERE room_id = $1
         AND is_suspended = FALSE
       ORDER BY created_at DESC`,
      [roomId]
    );
    res.json(rows.map(mapListingRow));
  } catch (err) {
    console.error("GET listings error:", err);
    res.status(500).json({ error: "Could not fetch listings." });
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
      sellerHandle = "You",
    } = req.body ?? {};

    if (!title || typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ error: "Title is required." });
    }

    const cleanTitle = title.trim();
    const cleanDescription = String(description).trim();
    const combinedText = `${cleanTitle}\n${cleanDescription}`;
    const id = `lst_${crypto.randomUUID()}`;
    const userId = req.user?.id ?? null;

    // 1. Snabb regelkoll (0 ms)
    if (containsBlockedListingContent(combinedText)) {
      const ruleVerdict = {
        action: "block",
        category: "scam",
        riskScore: 1,
        reason: "Blocked by automated safety screening. Remove payment/credential requests and try again.",
      };
      await recordModerationOutcome({
        targetType: "listing",
        targetId: id,
        targetTitle: cleanTitle,
        verdict: ruleVerdict,
      });

      return res.status(422).json({
        error: ruleVerdict.reason,
        category: ruleVerdict.category,
      });
    }

    // 2. AI-moderering via Gemini
    const verdict = await moderateWithGemini({
      kind: "listing",
      text: combinedText,
      metadata: {
        roomId,
        type,
        priceSEK: Math.max(0, Number(priceSEK) || 0),
        userId,
      },
    });

    if (verdict?.action === "block") {
      await recordModerationOutcome({
        targetType: "listing",
        targetId: id,
        targetTitle: cleanTitle,
        verdict,
      });

      return res.status(422).json({
        error: verdict.reason || "Listing blocked by AI safety moderation.",
        category: verdict.category || "safety",
      });
    }

    const normalizedType = type === "buy" ? "buy" : "sell";
    const isFlagged = verdict?.action === "flag";

    const { rows } = await pool.query(
      `INSERT INTO listings (
         id, room_id, type, title, price_sek, location, condition,
         seller_handle, owner_user_id, description, image_upload_key,
         is_sold, is_flagged, is_suspended, moderation_reason
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, FALSE, $12, FALSE, $13)
       RETURNING *`,
      [
        id,
        roomId,
        normalizedType,
        cleanTitle,
        Math.max(0, Number(priceSEK) || 0),
        String(location).trim(),
        String(condition).trim(),
        String(sellerHandle).trim() || "You",
        userId,
        cleanDescription,
        imageUploadKey,
        isFlagged,
        String(verdict?.reason || ""),
      ]
    );

    await recordModerationOutcome({
      targetType: "listing",
      targetId: id,
      targetTitle: cleanTitle,
      verdict,
    });

    const responsePayload = mapListingRow(rows[0]);
    if (isFlagged) {
      responsePayload.moderationFlagged = true;
      responsePayload.moderationCategory = verdict.category || "flag";
    }

    res.status(201).json(responsePayload);
  } catch (err) {
    console.error("POST listing error:", err);
    res.status(500).json({ error: "Could not create listing." });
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
      return res.status(404).json({ error: "Listing not found." });
    }

    res.json(mapListingRow(rows[0]));
  } catch (err) {
    console.error("PATCH sold error:", err);
    res.status(500).json({ error: "Could not update sold status." });
  }
});

export default router;
