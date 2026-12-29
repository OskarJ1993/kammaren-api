import crypto from "crypto";
import express, { Router } from "express";
import { pool } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { writeRateLimit } from "../middleware/rateLimit.js";

const router = Router();
const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_BYTES = 3 * 1024 * 1024; // 3 MB

function publicBaseUrl(req) {
  if (process.env.API_PUBLIC_URL) {
    return process.env.API_PUBLIC_URL.replace(/\/$/, "");
  }
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
  return `${proto}://${req.get("host")}`;
}

// POST /v1/media/presign -> returns a direct upload URL served by this API (works out of the box on Render without R2/S3!)
router.post("/presign", requireAuth, writeRateLimit, async (req, res) => {
  try {
    const contentType = String(req.body?.contentType ?? "image/jpeg").trim().toLowerCase();
    const byteCount = Number(req.body?.byteCount ?? 0);

    if (!ALLOWED_TYPES.has(contentType)) {
      return res.status(400).json({ error: "Only JPEG, PNG, or WebP images are supported." });
    }
    if (byteCount > MAX_BYTES) {
      return res.status(413).json({ error: "Image is too large (max 3 MB)." });
    }

    const mediaId = `med_${crypto.randomUUID()}`;
    const base = publicBaseUrl(req);
    const uploadURL = `${base}/v1/media/upload/${mediaId}`;
    const publicURL = `${base}/v1/media/${mediaId}`;

    res.json({
      uploadURL,
      objectKey: mediaId,
      publicURL,
    });
  } catch (err) {
    console.error("POST presign error:", err);
    res.status(500).json({ error: "Could not prepare upload." });
  }
});

// PUT /v1/media/upload/:id -> binary image upload stored safely in PostgreSQL media_blobs
router.put(
  "/upload/:id",
  requireAuth,
  writeRateLimit,
  express.raw({ type: ["image/jpeg", "image/png", "image/webp"], limit: "3mb" }),
  async (req, res) => {
    try {
      const id = String(req.params.id || "").trim();
      const contentType = String(req.headers["content-type"] || "image/jpeg").split(";")[0].trim().toLowerCase();

      if (!id.startsWith("med_") || id.length > 80) {
        return res.status(400).json({ error: "Invalid media ID." });
      }
      if (!ALLOWED_TYPES.has(contentType)) {
        return res.status(400).json({ error: "Unsupported image format." });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: "Empty upload body." });
      }

      await pool.query(
        `INSERT INTO media_blobs (id, owner_user_id, content_type, data, byte_size)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, content_type = EXCLUDED.content_type, byte_size = EXCLUDED.byte_size`,
        [id, req.user.id, contentType, req.body, req.body.length]
      );

      res.status(200).json({ ok: true, objectKey: id, publicURL: `${publicBaseUrl(req)}/v1/media/${id}` });
    } catch (err) {
      console.error("PUT media upload error:", err);
      res.status(500).json({ error: "Could not store image." });
    }
  }
);

// GET /v1/media/:id -> serves uploaded image with immutable cache headers
router.get("/:id", async (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    const { rows } = await pool.query(
      `SELECT content_type, data FROM media_blobs WHERE id = $1`,
      [id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Media not found." });
    }
    res.setHeader("Content-Type", rows[0].content_type);
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(rows[0].data);
  } catch (err) {
    console.error("GET media error:", err);
    res.status(500).json({ error: "Could not load media." });
  }
});

export default router;
