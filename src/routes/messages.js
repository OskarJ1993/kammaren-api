import crypto from "crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { writeRateLimit } from "../middleware/rateLimit.js";
import { moderateWithGemini, screenTextRules } from "../services/geminiModeration.js";
import { recordModerationOutcome } from "../services/moderationQueue.js";
import { broadcastToChannel } from "../services/wsHub.js";

const router = Router();

function shortTime(date) {
  const d = new Date(date);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function mapMessageRow(row, currentUserId = null) {
  return {
    id: row.id,
    listingId: row.listing_id,
    senderHandle: row.sender_handle,
    senderUserId: row.sender_user_id || null,
    text: row.body,
    isFlagged: Boolean(row.is_flagged),
    isSuspended: Boolean(row.is_suspended),
    timestamp: shortTime(row.created_at),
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
         AND is_suspended = FALSE
       ORDER BY created_at ASC
       LIMIT 200`,
      [listingId]
    );
    const currentUserId = req.user?.id ?? null;
    res.json(rows.map((r) => mapMessageRow(r, currentUserId)));
  } catch (err) {
    console.error("GET messages error:", err);
    res.status(500).json({ error: "Could not fetch messages." });
  }
});

// POST /v1/listings/:listingId/messages
router.post("/:listingId/messages", requireAuth, writeRateLimit, async (req, res) => {
  try {
    const { listingId } = req.params;
    const text = String(req.body?.text ?? "").trim().slice(0, 2000);
    if (!text) {
      return res.status(400).json({ error: "Message cannot be empty." });
    }

    const senderHandle = req.user.handle.startsWith("@") ? req.user.handle : `@${req.user.handle}`;
    const senderUserId = req.user.id;
    const id = `lmsg_${crypto.randomUUID()}`;

    const ruleVerdict = screenTextRules(text);
    if (ruleVerdict) {
      await recordModerationOutcome({
        targetType: "message",
        targetId: id,
        targetTitle: senderHandle,
        verdict: ruleVerdict,
      });
      return res.status(422).json({ error: ruleVerdict.reason, category: ruleVerdict.category });
    }

    const verdict = await moderateWithGemini({
      kind: "chat_message",
      text,
      metadata: { listingId, senderHandle, senderUserId },
    });

    const isFlagged = verdict?.action === "flag";
    const isBlocked = verdict?.action === "block";

    await pool.query(
      `INSERT INTO listing_messages (
         id, listing_id, sender_handle, sender_user_id, body,
         is_flagged, is_suspended, moderation_reason
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        listingId,
        senderHandle,
        senderUserId,
        text,
        isFlagged || isBlocked,
        isBlocked,
        String(verdict?.reason || ""),
      ]
    );

    await recordModerationOutcome({
      targetType: "message",
      targetId: id,
      targetTitle: senderHandle,
      verdict,
    });

    if (isBlocked) {
      return res.status(422).json({
        error: verdict.reason || "Message blocked by AI safety moderation.",
        category: verdict.category || "safety",
      });
    }

    const { rows } = await pool.query(`SELECT * FROM listing_messages WHERE id = $1`, [id]);
    const mapped = mapMessageRow(rows[0], senderUserId);

    broadcastToChannel(`/v1/listings/${listingId}/chat`, {
      type: "listing_message",
      ...mapped,
      isLocal: false,
    });

    res.status(201).json(mapped);
  } catch (err) {
    console.error("POST message error:", err);
    res.status(500).json({ error: "Could not send message." });
  }
});

export default router;
