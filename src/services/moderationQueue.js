import crypto from "crypto";
import { pool } from "../db.js";

function normalizeAction(action) {
  const value = String(action || "allow").toLowerCase();
  if (value === "block" || value === "flag" || value === "allow") return value;
  return "allow";
}

export async function recordModerationOutcome({
  targetType,
  targetId,
  targetTitle = "",
  verdict,
  reportCount = 0,
  autoSuspend = false,
  db = pool,
}) {
  const action = normalizeAction(verdict?.action);
  const category = String(verdict?.category || (action === "allow" ? "clean" : "review"));
  const riskScore = Number.isFinite(Number(verdict?.riskScore)) ? Number(verdict.riskScore) : 0;
  const reason = String(verdict?.reason || "");

  const isSuspended = Boolean(autoSuspend || action === "block");
  const isFlagged = Boolean(action === "flag" || isSuspended);

  if (isFlagged || isSuspended || reportCount >= 3) {
    const queueId = `mq_${crypto.randomUUID()}`;
    await db.query(
      `INSERT INTO moderation_queue (
         id, target_type, target_id, target_title, action, category,
         risk_score, reason, report_count, is_flagged, is_suspended, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'open')`,
      [
        queueId,
        targetType,
        targetId,
        targetTitle,
        action,
        category,
        riskScore,
        reason,
        reportCount,
        isFlagged,
        isSuspended,
      ]
    );
  }

  if (targetType === "listing" && targetId) {
    await db.query(
      `UPDATE listings
       SET is_flagged = $2,
           is_suspended = $3,
           moderation_reason = $4
       WHERE id = $1`,
      [targetId, isFlagged, isSuspended, reason]
    );
  } else if (targetType === "message" && targetId) {
    await db.query(
      `UPDATE listing_messages
       SET is_flagged = $2,
           is_suspended = $3,
           moderation_reason = $4
       WHERE id = $1`,
      [targetId, isFlagged, isSuspended, reason]
    );
  } else if (targetType === "room_message" && targetId) {
    await db.query(
      `UPDATE room_messages
       SET is_flagged = $2,
           is_suspended = $3,
           moderation_reason = $4
       WHERE id = $1`,
      [targetId, isFlagged, isSuspended, reason]
    );
  }
}
