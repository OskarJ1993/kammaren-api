import crypto from "crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { moderateWithGemini } from "../services/geminiModeration.js";
import { recordModerationOutcome } from "../services/moderationQueue.js";

const router = Router();

const blockedChatPatterns = [
  "seed phrase",
  "recovery phrase",
  "bankid code",
  "bankid-kod",
  "send gift card",
  "wire transfer only",
  "telegram only",
  "whatsapp escrow",
  "add me on snap",
  "move to telegram",
  "move to whatsapp",
  "don't tell your parents",
  "dont tell your parents",
  "keep this secret",
  "berätta inte för dina föräldrar",
  "håll det hemligt",
];

function containsBlockedChatContent(text) {
  if (!text || typeof text !== "string") return false;
  const lower = text.toLowerCase();
  return blockedChatPatterns.some((pattern) => lower.includes(pattern));
}

function mapMessageRow(row, currentUserId = null) {
  return {
    id: row.id,
    listingId: row.listing_id,
    senderHandle: row.sender_handle,
    text: row.body,
    isFlagged: Boolean(row.is_flagged),
    isSuspended: Boolean(row.is_suspended),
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
         AND is_suspended = FALSE
       ORDER BY created_at ASC`,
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
router.post("/:listingId/messages", async (req, res) => {
  try {
    const { listingId } = req.params;
    const text = String(req.body?.text ?? "").trim();
    if (!text) {
      return res.status(400).json({ error: "Message cannot be empty." });
    }

    const senderHandle = String(req.body?.senderHandle ?? req.user?.handle ?? "You").trim() || "You";
    const senderUserId = req.user?.id ?? null;
    const id = `msg_${crypto.randomUUID()}`;

    if (containsBlockedChatContent(text)) {
      const ruleVerdict = {
        action: "block",
        category: "safety",
        riskScore: 1,
        reason: "Message blocked by automated safety screening.",
      };
      await recordModerationOutcome({
        targetType: "message",
        targetId: id,
        targetTitle: senderHandle,
        verdict: ruleVerdict,
      });

      return res.status(422).json({
        error: ruleVerdict.reason,
        category: ruleVerdict.category,
      });
    }

    const verdict = await moderateWithGemini({
      kind: "chat_message",
      text,
      metadata: {
        listingId,
        senderHandle,
        senderUserId,
      },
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
    if (isFlagged) {
      mapped.moderationFlagged = true;
      mapped.moderationCategory = verdict.category || "flag";
    }

    res.status(201).json(mapped);
  } catch (err) {
    console.error("POST message error:", err);
    res.status(500).json({ error: "Could not send message." });
  }
});

export default router;
