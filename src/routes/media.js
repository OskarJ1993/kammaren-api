import crypto from "crypto";
import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";

const router = Router();

function isMediaConfigured() {
  return Boolean(
    process.env.MEDIA_BUCKET &&
      process.env.MEDIA_ENDPOINT &&
      process.env.MEDIA_ACCESS_KEY_ID &&
      process.env.MEDIA_SECRET_ACCESS_KEY
  );
}

// POST /v1/media/presign
router.post("/presign", requireAuth, async (req, res) => {
  try {
    const contentType = String(req.body?.contentType ?? "image/jpeg").trim();
    const allowed = new Set(["image/jpeg", "image/png", "image/webp"]);
    if (!allowed.has(contentType)) {
      return res.status(400).json({ error: "Endast JPEG, PNG eller WebP stöds." });
    }

    const ext = contentType === "image/png" ? "png" : contentType === "image/webp" ? "webp" : "jpg";
    const key = `listings/${req.user.id}/${crypto.randomUUID()}.${ext}`;

    if (!isMediaConfigured()) {
      // Dev-läge innan R2/S3-nycklar är ifyllda i Render
      return res.status(200).json({
        configured: false,
        key,
        uploadUrl: null,
        publicUrl: null,
        note: "MEDIA_* saknas i env – använd lokal/fallback-uppladdning tills R2/S3 är kopplat.",
      });
    }

    // När du lägger till @aws-sdk/s3-request-presigner:
    // generera PutObjectCommand presigned URL mot process.env.MEDIA_BUCKET
    const publicBase = (process.env.MEDIA_PUBLIC_BASE_URL || "").replace(/\/$/, "");
    return res.status(501).json({
      configured: true,
      key,
      publicUrl: publicBase ? `${publicBase}/${key}` : null,
      error: "Installera @aws-sdk/client-s3 och @aws-sdk/s3-request-presigner för att signera URL:er.",
    });
  } catch (err) {
    console.error("POST presign error:", err);
    res.status(500).json({ error: "Kunde inte skapa uppladdningslänk." });
  }
});

export default router;
