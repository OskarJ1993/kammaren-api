import crypto from "crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { writeRateLimit } from "../middleware/rateLimit.js";
import { moderateWithGemini, screenTextRules } from "../services/geminiModeration.js";
import { recordModerationOutcome } from "../services/moderationQueue.js";

const router = Router();

function publicBaseUrl(req) {
  if (process.env.API_PUBLIC_URL) {
    return process.env.API_PUBLIC_URL.replace(/\/$/, "");
  }
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
  return `${proto}://${req.get("host")}`;
}

function mapListingRow(row, req) {
  let imageURL = row.image_url || null;
  if (!imageURL && row.image_upload_key) {
    if (row.image_upload_key.startsWith("http://") || row.image_upload_key.startsWith("https://")) {
      imageURL = row.image_upload_key;
    } else if (row.image_upload_key.startsWith("med_")) {
      imageURL = `${publicBaseUrl(req)}/v1/media/${row.image_upload_key}`;
    } else if (process.env.MEDIA_PUBLIC_BASE_URL) {
      imageURL = `${process.env.MEDIA_PUBLIC_BASE_URL.replace(/\/$/, "")}/${row.image_upload_key}`;
    }
  }

  return {
    id: row.id,
    roomId: row.room_id,
    type: row.type,
    category: row.category || "Tools",
    title: row.title,
    priceSEK: Number(row.price_sek) || 0,
    currency: row.currency || "SEK",
    countryCode: row.country_code || "SE",
    region: row.region || "",
    city: row.city || "",
    location: row.location || "",
    condition: row.condition || "",
    sellerHandle: row.seller_handle,
    description: row.description || "",
    imageURL,
    imageUploadKey: row.image_upload_key || null,
    isSold: Boolean(row.is_sold),
    isFlagged: Boolean(row.is_flagged),
    isSuspended: Boolean(row.is_suspended),
    createdAt: row.created_at,
  };
}

async function queryListings(req, roomId = null) {
  const conditions = ["is_suspended = FALSE"];
  const params = [];

  if (roomId && roomId !== "all") {
    params.push(roomId);
    conditions.push(`room_id = $${params.length}`);
  }
  if (req.query?.type && (req.query.type === "buy" || req.query.type === "sell")) {
    params.push(req.query.type);
    conditions.push(`type = $${params.length}`);
  }
  if (req.query?.category && req.query.category !== "All") {
    params.push(String(req.query.category));
    conditions.push(`LOWER(category) = LOWER($${params.length})`);
  }
  if (req.query?.countryCode) {
    params.push(String(req.query.countryCode).toUpperCase());
    conditions.push(`UPPER(country_code) = $${params.length}`);
  }
  if (req.query?.region) {
    params.push(`%${String(req.query.region).trim()}%`);
    conditions.push(`region ILIKE $${params.length}`);
  }
  if (req.query?.city) {
    params.push(`%${String(req.query.city).trim()}%`);
    conditions.push(`city ILIKE $${params.length}`);
  }
  if (req.query?.q) {
    params.push(`%${String(req.query.q).trim()}%`);
    conditions.push(`(title ILIKE $${params.length} OR description ILIKE $${params.length} OR location ILIKE $${params.length})`);
  }

  const { rows } = await pool.query(
    `SELECT * FROM listings
     WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC
     LIMIT 120`,
    params
  );
  return rows.map((row) => mapListingRow(row, req));
}

// GET /v1/listings (all rooms)
router.get("/listings", async (req, res) => {
  try {
    const roomId = req.query?.roomId ? String(req.query.roomId) : null;
    const listings = await queryListings(req, roomId);
    res.json(listings);
  } catch (err) {
    console.error("GET all listings error:", err);
    res.status(500).json({ error: "Could not fetch listings." });
  }
});

// GET /v1/rooms/:roomId/listings
router.get("/rooms/:roomId/listings", async (req, res) => {
  try {
    const listings = await queryListings(req, req.params.roomId);
    res.json(listings);
  } catch (err) {
    console.error("GET room listings error:", err);
    res.status(500).json({ error: "Could not fetch listings." });
  }
});

// POST /v1/rooms/:roomId/listings
router.post("/rooms/:roomId/listings", requireAuth, writeRateLimit, async (req, res) => {
  try {
    const { roomId } = req.params;
    const {
      type = "sell",
      category = "Tools",
      title,
      priceSEK = 0,
      currency = "SEK",
      countryCode = "SE",
      region = "",
      city = "",
      location = "",
      condition = "",
      description = "",
      imageUploadKey = null,
    } = req.body ?? {};

    if (!title || typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ error: "Title is required." });
    }

    const cleanTitle = title.trim().slice(0, 140);
    const cleanDescription = String(description).trim().slice(0, 2000);
    const combinedText = `${cleanTitle}\n${cleanDescription}`;
    const id = `lst_${crypto.randomUUID()}`;
    const userId = req.user.id;
    const sellerHandle = req.user.handle.startsWith("@") ? req.user.handle : `@${req.user.handle}`;

    // 1. Fast rule screening
    const ruleVerdict = screenTextRules(combinedText);
    if (ruleVerdict) {
      await recordModerationOutcome({
        targetType: "listing",
        targetId: id,
        targetTitle: cleanTitle,
        verdict: ruleVerdict,
      });
      return res.status(422).json({ error: ruleVerdict.reason, category: ruleVerdict.category });
    }

    // 2. Gemini AI moderation
    const verdict = await moderateWithGemini({
      kind: "listing",
      text: combinedText,
      metadata: { roomId, type, priceSEK: Math.max(0, Number(priceSEK) || 0), userId },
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
    const cleanKey = imageUploadKey ? String(imageUploadKey).trim() : null;
    const resolvedImageURL = cleanKey && cleanKey.startsWith("med_")
      ? `${publicBaseUrl(req)}/v1/media/${cleanKey}`
      : null;

    const { rows } = await pool.query(
      `INSERT INTO listings (
         id, room_id, type, category, title, price_sek, currency, country_code, region, city,
         location, condition, seller_handle, owner_user_id, description, image_upload_key, image_url,
         is_sold, is_flagged, is_suspended, moderation_reason
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, FALSE, $18, FALSE, $19)
       RETURNING *`,
      [
        id,
        String(roomId).slice(0, 60),
        normalizedType,
        String(category).trim().slice(0, 60) || "Tools",
        cleanTitle,
        Math.max(0, Math.min(100_000_000, Number(priceSEK) || 0)),
        String(currency).trim().toUpperCase().slice(0, 6) || "SEK",
        String(countryCode).trim().toUpperCase().slice(0, 4) || "SE",
        String(region).trim().slice(0, 80),
        String(city).trim().slice(0, 80),
        String(location).trim().slice(0, 140),
        String(condition).trim().slice(0, 80),
        sellerHandle,
        userId,
        cleanDescription,
        cleanKey,
        resolvedImageURL,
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

    const responsePayload = mapListingRow(rows[0], req);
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

async function handleToggleSold(req, res) {
  try {
    const { listingId } = req.params;
    const isSold = Boolean(req.body?.isSold ?? true);

    const existing = await pool.query(`SELECT id, owner_user_id FROM listings WHERE id = $1`, [listingId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: "Listing not found." });
    }

    const isOwner = existing.rows[0].owner_user_id === req.user.id;
    const isMod = req.user.role === "admin" || req.user.role === "moderator";
    if (!isOwner && !isMod) {
      return res.status(403).json({ error: "Only the listing owner can update this listing." });
    }

    const { rows } = await pool.query(
      `UPDATE listings SET is_sold = $1 WHERE id = $2 RETURNING *`,
      [isSold, listingId]
    );
    res.json(mapListingRow(rows[0], req));
  } catch (err) {
    console.error("PATCH sold error:", err);
    res.status(500).json({ error: "Could not update sold status." });
  }
}

// Support both route shapes for backwards + iOS compatibility
router.patch("/listings/:listingId/sold", requireAuth, handleToggleSold);
router.patch("/rooms/:roomId/listings/:listingId/sold", requireAuth, handleToggleSold);

// DELETE /v1/listings/:listingId
router.delete("/listings/:listingId", requireAuth, async (req, res) => {
  try {
    const { listingId } = req.params;
    const existing = await pool.query(`SELECT id, owner_user_id FROM listings WHERE id = $1`, [listingId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: "Listing not found." });
    }

    const isOwner = existing.rows[0].owner_user_id === req.user.id;
    const isMod = req.user.role === "admin" || req.user.role === "moderator";
    if (!isOwner && !isMod) {
      return res.status(403).json({ error: "Only the listing owner can delete this listing." });
    }

    await pool.query(`DELETE FROM listings WHERE id = $1`, [listingId]);
    res.json({ ok: true, id: listingId });
  } catch (err) {
    console.error("DELETE listing error:", err);
    res.status(500).json({ error: "Could not delete listing." });
  }
});

// Saved / Bookmarked Listings
router.get("/listings/saved", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT listing_id FROM user_saved_listings WHERE user_id = $1`,
      [req.user.id]
    );
    res.json({ listingIds: rows.map((r) => r.listing_id) });
  } catch (err) {
    console.error("GET saved listings error:", err);
    res.status(500).json({ error: "Could not fetch saved listings." });
  }
});

router.post("/listings/:listingId/save", requireAuth, async (req, res) => {
  try {
    await pool.query(
      `INSERT INTO user_saved_listings (user_id, listing_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [req.user.id, req.params.listingId]
    );
    res.status(201).json({ ok: true });
  } catch (err) {
    console.error("POST save listing error:", err);
    res.status(500).json({ error: "Could not save listing." });
  }
});

router.delete("/listings/:listingId/save", requireAuth, async (req, res) => {
  try {
    await pool.query(
      `DELETE FROM user_saved_listings WHERE user_id = $1 AND listing_id = $2`,
      [req.user.id, req.params.listingId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("DELETE save listing error:", err);
    res.status(500).json({ error: "Could not remove saved listing." });
  }
});

export default router;
