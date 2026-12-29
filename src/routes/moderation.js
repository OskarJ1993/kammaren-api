import crypto from "crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { requireModerator } from "../middleware/requireModerator.js";
import { reportRateLimit } from "../middleware/rateLimit.js";
import { moderateWithGemini } from "../services/geminiModeration.js";
import { recordModerationOutcome } from "../services/moderationQueue.js";

const router = Router();

const REPORT_ESCALATION_THRESHOLD = 3;
const ALLOWED_QUEUE_STATUSES = new Set(["open", "resolved", "dismissed"]);
const MAX_THUMBNAIL_BASE64_CHARS = 2_800_000;

function sanitizeThumbnailBase64(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const stripped = trimmed.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
  if (stripped.length > MAX_THUMBNAIL_BASE64_CHARS) return null;
  return stripped;
}

// POST /v1/moderation/reports
router.post("/reports", reportRateLimit, async (req, res) => {
  try {
    const targetTitle = String(req.body?.targetTitle ?? "").trim().slice(0, 200);
    const reason = String(req.body?.reason ?? "").trim().slice(0, 200);
    const details = String(req.body?.details ?? "").trim().slice(0, 2000);
    const targetType = String(req.body?.targetType ?? "general").trim().toLowerCase().slice(0, 40);
    const targetId = String(req.body?.targetId ?? targetTitle).trim().slice(0, 120);
    const thumbnailBase64 = sanitizeThumbnailBase64(req.body?.thumbnailBase64);
    const thumbnailMimeType =
      String(req.body?.thumbnailMimeType ?? "image/jpeg").trim() || "image/jpeg";

    if (!targetTitle || !reason) {
      return res.status(400).json({ error: "targetTitle and reason are required." });
    }

    const id = `rep_${crypto.randomUUID()}`;
    const reporterUserId = req.user?.id ?? null;

    await pool.query(
      `INSERT INTO reports (
         id, reporter_user_id, target_type, target_id, target_title, reason, details
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, reporterUserId, targetType, targetId, targetTitle, reason, details]
    );

    const { rows: countRows } = await pool.query(
      `SELECT COUNT(*)::int AS report_count,
              STRING_AGG(reason || ': ' || details, E'\n') AS combined_reports
       FROM reports
       WHERE target_title = $1
         AND created_at >= NOW() - INTERVAL '60 minutes'`,
      [targetTitle]
    );

    const reportCount = countRows[0]?.report_count ?? 1;
    const combinedReports = countRows[0]?.combined_reports ?? (details || reason);
    const isStreamOrVideo = targetType === "live" || targetType === "video";

    if (isStreamOrVideo && reportCount < REPORT_ESCALATION_THRESHOLD) {
      return res.status(201).json({
        ok: true,
        id,
        reportCount,
        escalated: false,
        autoSuspended: false,
        thumbnailReceived: Boolean(thumbnailBase64),
      });
    }

    const verdict = await moderateWithGemini({
      kind: isStreamOrVideo ? "mass_reported_stream" : "report",
      text: isStreamOrVideo ? combinedReports : details || reason,
      image: thumbnailBase64
        ? { mimeType: thumbnailMimeType, data: thumbnailBase64 }
        : null,
      metadata: {
        reportId: id,
        targetType,
        targetId,
        targetTitle,
        reason,
        reportCount,
        reporterUserId,
        hasThumbnail: Boolean(thumbnailBase64),
      },
    });

    const autoSuspend =
      isStreamOrVideo &&
      (verdict?.action === "block" || (reportCount >= 5 && Number(verdict?.riskScore) >= 0.7));
    const isFlagged = Boolean(verdict?.action === "flag" || autoSuspend || verdict?.action === "block");

    await pool.query(
      `UPDATE reports SET is_flagged = $2, is_suspended = $3 WHERE id = $1`,
      [id, isFlagged, autoSuspend]
    );

    await recordModerationOutcome({
      targetType,
      targetId,
      targetTitle,
      verdict,
      reportCount,
      autoSuspend,
    });

    res.status(201).json({
      ok: true,
      id,
      reportCount,
      escalated: true,
      autoSuspended: autoSuspend,
      thumbnailAnalyzed: Boolean(thumbnailBase64),
      moderation: verdict,
    });
  } catch (err) {
    console.error("POST report error:", err);
    res.status(500).json({ error: "Could not save report." });
  }
});

// GET /v1/moderation/queue (admin/moderator only)
router.get("/queue", requireModerator, async (req, res) => {
  try {
    const status = String(req.query?.status ?? "open").trim().toLowerCase();
    const { rows } = await pool.query(
      `SELECT *
       FROM moderation_queue
       WHERE ($1 = 'all' OR status = $1)
       ORDER BY is_suspended DESC, risk_score DESC, created_at DESC
       LIMIT 100`,
      [status]
    );
    res.json({ items: rows });
  } catch (err) {
    console.error("GET moderation queue error:", err);
    res.status(500).json({ error: "Could not fetch moderation queue." });
  }
});

// POST /v1/moderation/queue/:id/resolve (admin/moderator only)
router.post("/queue/:id/resolve", requireModerator, async (req, res) => {
  try {
    const { id } = req.params;
    const status = String(req.body?.status ?? "resolved").trim().toLowerCase();
    const unsuspend = Boolean(req.body?.unsuspend ?? false);

    if (!ALLOWED_QUEUE_STATUSES.has(status)) {
      return res.status(400).json({ error: "Invalid status. Use open, resolved, or dismissed." });
    }

    const { rows } = await pool.query(
      `UPDATE moderation_queue
       SET status = $2,
           is_suspended = CASE WHEN $3 THEN FALSE ELSE is_suspended END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, status, unsuspend]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: "Queue item not found." });
    }

    const item = rows[0];
    if (unsuspend && item.target_id) {
      if (item.target_type === "listing") {
        await pool.query(`UPDATE listings SET is_suspended = FALSE, is_flagged = FALSE WHERE id = $1`, [item.target_id]);
      } else if (item.target_type === "message") {
        await pool.query(`UPDATE listing_messages SET is_suspended = FALSE, is_flagged = FALSE WHERE id = $1`, [item.target_id]);
      } else if (item.target_type === "room_message") {
        await pool.query(`UPDATE room_messages SET is_suspended = FALSE, is_flagged = FALSE WHERE id = $1`, [item.target_id]);
      }
    }

    res.json({ ok: true, item });
  } catch (err) {
    console.error("POST resolve queue error:", err);
    res.status(500).json({ error: "Could not resolve queue item." });
  }
});

// GET /v1/moderation/blocks
router.get("/blocks", async (req, res) => {
  const userId = req.user?.id;
  if (!userId) return res.json({ blockedHandles: [] });

  try {
    const { rows } = await pool.query(
      `SELECT blocked_handle FROM user_blocks WHERE blocker_user_id = $1 ORDER BY created_at DESC`,
      [userId]
    );
    res.json({ blockedHandles: rows.map((r) => r.blocked_handle) });
  } catch (err) {
    console.error("GET blocks error:", err);
    res.status(500).json({ error: "Could not fetch block list." });
  }
});

// POST /v1/moderation/blocks
router.post("/blocks", async (req, res) => {
  const userId = req.user?.id;
  const blockedHandle = String(req.body?.handle ?? "").trim().toLowerCase();
  if (!blockedHandle) return res.status(400).json({ error: "handle is required." });
  if (!userId) return res.json({ ok: true, stored: "local-only" });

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
    res.status(500).json({ error: "Could not block user." });
  }
});

// DELETE /v1/moderation/blocks/:handle
router.delete("/blocks/:handle", requireAuth, async (req, res) => {
  try {
    const handle = decodeURIComponent(req.params.handle).trim().toLowerCase();
    await pool.query(
      `DELETE FROM user_blocks WHERE blocker_user_id = $1 AND LOWER(blocked_handle) = $2`,
      [req.user.id, handle]
    );
    res.json({ ok: true, unblocked: handle });
  } catch (err) {
    console.error("DELETE block error:", err);
    res.status(500).json({ error: "Could not unblock user." });
  }
});

// Appeals
router.get("/appeals", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, case_id, reason, status, created_at
       FROM moderation_appeals
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [req.user.id]
    );
    res.json({
      appeals: rows.map((r) => ({
        id: r.id,
        caseId: r.case_id,
        reason: r.reason,
        status: r.status,
        submittedAt: r.created_at,
      })),
    });
  } catch (err) {
    console.error("GET appeals error:", err);
    res.status(500).json({ error: "Could not fetch appeals." });
  }
});

router.post("/appeals", requireAuth, reportRateLimit, async (req, res) => {
  try {
    const caseId = String(req.body?.caseId ?? "").trim().slice(0, 120);
    const reason = String(req.body?.reason ?? "").trim().slice(0, 2000);
    if (!caseId || !reason) {
      return res.status(400).json({ error: "caseId and reason are required." });
    }
    const id = `app_${crypto.randomUUID()}`;
    await pool.query(
      `INSERT INTO moderation_appeals (id, user_id, case_id, reason) VALUES ($1, $2, $3, $4)`,
      [id, req.user.id, caseId, reason]
    );
    res.status(201).json({ ok: true, id, caseId, reason, submittedAt: "Just now" });
  } catch (err) {
    console.error("POST appeal error:", err);
    res.status(500).json({ error: "Could not submit appeal." });
  }
});

export default router;
