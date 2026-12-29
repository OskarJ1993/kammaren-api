import crypto from "crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { writeRateLimit } from "../middleware/rateLimit.js";
import { moderateWithGemini, screenTextRules } from "../services/geminiModeration.js";
import { recordModerationOutcome } from "../services/moderationQueue.js";
import { broadcastToChannel, broadcastToUsers } from "../services/wsHub.js";
import { sendPushNotification } from "../services/push.js";

const router = Router();

function shortTime(date) {
  const d = new Date(date);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// GET /v1/chats/users?q=... -> search registered users to start a direct chat
router.get("/chats/users", requireAuth, async (req, res) => {
  try {
    const q = String(req.query?.q ?? "").trim();
    const params = [req.user.id];
    let filterSql = "";
    if (q) {
      params.push(`%${q}%`);
      filterSql = `AND (handle ILIKE $2 OR display_name ILIKE $2)`;
    }

    const { rows } = await pool.query(
      `SELECT id, handle, display_name, bio
       FROM users
       WHERE id <> $1 ${filterSql}
       ORDER BY created_at ASC
       LIMIT 25`,
      params
    );

    res.json({
      users: rows.map((r) => ({
        id: r.id,
        handle: r.handle,
        displayName: r.display_name || r.handle.replace(/^@/, ""),
        bio: r.bio || "",
      })),
    });
  } catch (err) {
    console.error("GET chat users error:", err);
    res.status(500).json({ error: "Could not search users." });
  }
});

// GET /v1/chats/threads -> all direct threads for logged-in user
router.get("/chats/threads", requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { rows } = await pool.query(
      `SELECT
         t.id,
         t.context_label,
         t.last_message,
         t.last_message_at,
         CASE WHEN t.user_a_id = $1 THEN ub.id ELSE ua.id END AS peer_id,
         CASE WHEN t.user_a_id = $1 THEN ub.handle ELSE ua.handle END AS peer_handle,
         CASE WHEN t.user_a_id = $1 THEN COALESCE(NULLIF(ub.display_name, ''), LTRIM(ub.handle, '@'))
              ELSE COALESCE(NULLIF(ua.display_name, ''), LTRIM(ua.handle, '@')) END AS peer_name,
         (
           SELECT COUNT(*)::int
           FROM direct_messages dm
           WHERE dm.thread_id = t.id
             AND dm.sender_user_id <> $1
             AND dm.is_read = FALSE
             AND dm.is_suspended = FALSE
         ) AS unread_count
       FROM direct_threads t
       JOIN users ua ON ua.id = t.user_a_id
       JOIN users ub ON ub.id = t.user_b_id
       WHERE t.user_a_id = $1 OR t.user_b_id = $1
       ORDER BY t.last_message_at DESC
       LIMIT 100`,
      [userId]
    );

    const threadIds = rows.map((r) => r.id);
    let messagesByThread = {};
    if (threadIds.length > 0) {
      const { rows: msgRows } = await pool.query(
        `SELECT id, thread_id, sender_user_id, sender_handle, body, created_at
         FROM direct_messages
         WHERE thread_id = ANY($1::text[])
           AND is_suspended = FALSE
         ORDER BY created_at ASC`,
        [threadIds]
      );
      for (const m of msgRows) {
        if (!messagesByThread[m.thread_id]) messagesByThread[m.thread_id] = [];
        messagesByThread[m.thread_id].push({
          id: m.id,
          senderHandle: m.sender_handle,
          text: m.body,
          timestamp: shortTime(m.created_at),
          isFromMe: m.sender_user_id === userId,
        });
      }
    }

    res.json({
      threads: rows.map((r) => ({
        id: r.id,
        peerUserId: r.peer_id,
        peerHandle: r.peer_handle,
        peerName: r.peer_name,
        contextLabel: r.context_label,
        lastMessage: r.last_message,
        timestamp: shortTime(r.last_message_at),
        unreadCount: Number(r.unread_count) || 0,
        messages: messagesByThread[r.id] || [],
      })),
    });
  } catch (err) {
    console.error("GET direct threads error:", err);
    res.status(500).json({ error: "Could not load chats." });
  }
});

// POST /v1/chats/threads -> open or create a 1-on-1 conversation
router.post("/chats/threads", requireAuth, writeRateLimit, async (req, res) => {
  try {
    const userId = req.user.id;
    const rawPeerHandle = String(req.body?.peerHandle ?? "").trim();
    const peerUserIdInput = req.body?.peerUserId ? String(req.body.peerUserId).trim() : null;
    const contextLabel = String(req.body?.contextLabel ?? "Direct message").trim().slice(0, 120) || "Direct message";
    const initialMessage = String(req.body?.initialMessage ?? "").trim().slice(0, 2000);

    let peerRow = null;
    if (peerUserIdInput) {
      const { rows } = await pool.query(`SELECT id, handle, display_name FROM users WHERE id = $1`, [peerUserIdInput]);
      peerRow = rows[0];
    } else if (rawPeerHandle) {
      const normalized = rawPeerHandle.startsWith("@") ? rawPeerHandle : `@${rawPeerHandle}`;
      const withoutAt = normalized.replace(/^@/, "");
      const { rows } = await pool.query(
        `SELECT id, handle, display_name FROM users
         WHERE LOWER(handle) = LOWER($1) OR LOWER(handle) = LOWER($2)
         LIMIT 1`,
        [normalized, withoutAt]
      );
      peerRow = rows[0];
    }

    if (!peerRow) {
      return res.status(404).json({ error: "Member not found. Check the @username and try again." });
    }
    if (peerRow.id === userId) {
      return res.status(400).json({ error: "You cannot start a chat with yourself." });
    }

    if (initialMessage) {
      const ruleVerdict = screenTextRules(initialMessage);
      if (ruleVerdict) {
        return res.status(422).json({ error: ruleVerdict.reason });
      }
      const verdict = await moderateWithGemini({
        kind: "direct_message",
        text: initialMessage,
        metadata: { userId, peerId: peerRow.id },
      });
      if (verdict?.action === "block") {
        return res.status(422).json({ error: verdict.reason || "Message blocked by safety moderation." });
      }
    }

    const [uA, uB] = [userId, peerRow.id].sort();
    let threadRow = null;
    const existing = await pool.query(
      `SELECT * FROM direct_threads WHERE user_a_id = $1 AND user_b_id = $2`,
      [uA, uB]
    );

    if (existing.rows.length > 0) {
      threadRow = existing.rows[0];
    } else {
      const threadId = `dt_${crypto.randomUUID()}`;
      const { rows } = await pool.query(
        `INSERT INTO direct_threads (id, user_a_id, user_b_id, context_label, last_message, last_message_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         RETURNING *`,
        [threadId, uA, uB, contextLabel, initialMessage || "Started a conversation"]
      );
      threadRow = rows[0];
    }

    if (initialMessage) {
      const msgId = `dmsg_${crypto.randomUUID()}`;
      const senderHandle = req.user.handle.startsWith("@") ? req.user.handle : `@${req.user.handle}`;
      const now = new Date();

      await pool.query(
        `INSERT INTO direct_messages (id, thread_id, sender_user_id, sender_handle, body, is_read)
         VALUES ($1, $2, $3, $4, $5, FALSE)`,
        [msgId, threadRow.id, userId, senderHandle, initialMessage]
      );
      await pool.query(
        `UPDATE direct_threads SET last_message = $2, last_message_at = NOW(), context_label = $3 WHERE id = $1`,
        [threadRow.id, initialMessage, contextLabel]
      );

      broadcastToUsers([uA, uB], {
        type: "direct_message",
        threadId: threadRow.id,
        message: {
          id: msgId,
          senderUserId: userId,
          senderHandle,
          text: initialMessage,
          timestamp: shortTime(now),
        },
      });
    }

    const { rows: msgs } = await pool.query(
      `SELECT id, sender_user_id, sender_handle, body, created_at
       FROM direct_messages
       WHERE thread_id = $1 AND is_suspended = FALSE
       ORDER BY created_at ASC`,
      [threadRow.id]
    );

    res.status(201).json({
      thread: {
        id: threadRow.id,
        peerUserId: peerRow.id,
        peerHandle: peerRow.handle,
        peerName: peerRow.display_name || peerRow.handle.replace(/^@/, ""),
        contextLabel: threadRow.context_label,
        lastMessage: initialMessage || threadRow.last_message,
        timestamp: shortTime(new Date()),
        unreadCount: 0,
        messages: msgs.map((m) => ({
          id: m.id,
          senderHandle: m.sender_handle,
          text: m.body,
          timestamp: shortTime(m.created_at),
          isFromMe: m.sender_user_id === userId,
        })),
      },
    });
  } catch (err) {
    console.error("POST direct thread error:", err);
    res.status(500).json({ error: "Could not start chat." });
  }
});

// POST /v1/chats/threads/:threadId/messages
router.post("/chats/threads/:threadId/messages", requireAuth, writeRateLimit, async (req, res) => {
  try {
    const userId = req.user.id;
    const { threadId } = req.params;
    const text = String(req.body?.text ?? "").trim().slice(0, 2000);
    if (!text) {
      return res.status(400).json({ error: "Message cannot be empty." });
    }

    const { rows: threadRows } = await pool.query(
      `SELECT * FROM direct_threads WHERE id = $1`,
      [threadId]
    );
    const thread = threadRows[0];
    if (!thread || (thread.user_a_id !== userId && thread.user_b_id !== userId)) {
      return res.status(404).json({ error: "Conversation not found." });
    }

    const ruleVerdict = screenTextRules(text);
    if (ruleVerdict) {
      return res.status(422).json({ error: ruleVerdict.reason });
    }

    const verdict = await moderateWithGemini({
      kind: "direct_message",
      text,
      metadata: { threadId, userId },
    });
    if (verdict?.action === "block") {
      return res.status(422).json({ error: verdict.reason || "Message blocked by safety moderation." });
    }

    const senderHandle = req.user.handle.startsWith("@") ? req.user.handle : `@${req.user.handle}`;
    const msgId = `dmsg_${crypto.randomUUID()}`;
    const now = new Date();
    const isFlagged = verdict?.action === "flag";

    await pool.query(
      `INSERT INTO direct_messages (id, thread_id, sender_user_id, sender_handle, body, is_read, is_flagged)
       VALUES ($1, $2, $3, $4, $5, FALSE, $6)`,
      [msgId, threadId, userId, senderHandle, text, isFlagged]
    );
    await pool.query(
      `UPDATE direct_threads SET last_message = $2, last_message_at = NOW() WHERE id = $1`,
      [threadId, text]
    );

    const peerId = thread.user_a_id === userId ? thread.user_b_id : thread.user_a_id;
    const messagePayload = {
      id: msgId,
      senderUserId: userId,
      senderHandle,
      text,
      timestamp: shortTime(now),
      isFromMe: true,
    };

    broadcastToUsers([thread.user_a_id, thread.user_b_id], {
      type: "direct_message",
      threadId,
      message: {
        id: msgId,
        senderUserId: userId,
        senderHandle,
        text,
        timestamp: shortTime(now),
      },
    });

    await sendPushNotification({
      userId: peerId,
      title: `New message from ${senderHandle}`,
      body: text.slice(0, 120),
      data: { threadId },
    });

    res.status(201).json({ message: messagePayload });
  } catch (err) {
    console.error("POST direct message error:", err);
    res.status(500).json({ error: "Could not send message." });
  }
});

// POST /v1/chats/threads/:threadId/read
router.post("/chats/threads/:threadId/read", requireAuth, async (req, res) => {
  try {
    const { threadId } = req.params;
    const userId = req.user.id;
    await pool.query(
      `UPDATE direct_messages dm
       SET is_read = TRUE
       FROM direct_threads dt
       WHERE dm.thread_id = dt.id
         AND dm.thread_id = $1
         AND (dt.user_a_id = $2 OR dt.user_b_id = $2)
         AND dm.sender_user_id <> $2`,
      [threadId, userId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("POST mark read error:", err);
    res.status(500).json({ error: "Could not mark read." });
  }
});

// DELETE /v1/chats/threads/:threadId
router.delete("/chats/threads/:threadId", requireAuth, async (req, res) => {
  try {
    const { threadId } = req.params;
    const userId = req.user.id;
    const { rowCount } = await pool.query(
      `DELETE FROM direct_threads WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2)`,
      [threadId, userId]
    );
    if (rowCount === 0) {
      return res.status(404).json({ error: "Conversation not found." });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("DELETE direct thread error:", err);
    res.status(500).json({ error: "Could not delete conversation." });
  }
});

// GET /v1/rooms/:roomId/messages -> Room Chat history
router.get("/rooms/:roomId/messages", async (req, res) => {
  try {
    const { roomId } = req.params;
    const userId = req.user?.id ?? null;
    const { rows } = await pool.query(
      `SELECT id, room_id, sender_handle, sender_user_id, body, created_at
       FROM room_messages
       WHERE room_id = $1 AND is_suspended = FALSE
       ORDER BY created_at ASC
       LIMIT 150`,
      [roomId]
    );
    res.json({
      messages: rows.map((r) => ({
        id: r.id,
        sender: r.sender_handle,
        senderUserId: r.sender_user_id || null,
        text: r.body,
        timestamp: shortTime(r.created_at),
        isLocal: userId ? r.sender_user_id === userId : false,
      })),
    });
  } catch (err) {
    console.error("GET room messages error:", err);
    res.status(500).json({ error: "Could not fetch room chat." });
  }
});

// POST /v1/rooms/:roomId/messages -> REST fallback for Room Chat (also broadcasts over WebSocket!)
router.post("/rooms/:roomId/messages", requireAuth, writeRateLimit, async (req, res) => {
  try {
    const { roomId } = req.params;
    const text = String(req.body?.text ?? "").trim().slice(0, 2000);
    if (!text) {
      return res.status(400).json({ error: "Message cannot be empty." });
    }

    const ruleVerdict = screenTextRules(text);
    if (ruleVerdict) {
      return res.status(422).json({ error: ruleVerdict.reason });
    }

    const verdict = await moderateWithGemini({
      kind: "chat_message",
      text,
      metadata: { roomId, userId: req.user.id },
    });
    if (verdict?.action === "block") {
      return res.status(422).json({ error: verdict.reason || "Message blocked by safety moderation." });
    }

    const senderHandle = req.user.handle.startsWith("@") ? req.user.handle : `@${req.user.handle}`;
    const msgId = `rmsg_${crypto.randomUUID()}`;
    const now = new Date();
    const isFlagged = verdict?.action === "flag";

    await pool.query(
      `INSERT INTO room_messages (id, room_id, sender_handle, sender_user_id, body, is_flagged, is_suspended, moderation_reason)
       VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7)`,
      [msgId, roomId, senderHandle, req.user.id, text, isFlagged, String(verdict?.reason || "")]
    );

    if (isFlagged) {
      await recordModerationOutcome({
        targetType: "room_message",
        targetId: msgId,
        targetTitle: senderHandle,
        verdict,
      });
    }

    const item = {
      id: msgId,
      sender: senderHandle,
      senderUserId: req.user.id,
      text,
      timestamp: shortTime(now),
      isLocal: true,
    };

    broadcastToChannel(`/v1/rooms/${roomId}/chat`, {
      type: "room_message",
      ...item,
      roomId,
      isLocal: false,
    });

    res.status(201).json({ message: item });
  } catch (err) {
    console.error("POST room message error:", err);
    res.status(500).json({ error: "Could not send room message." });
  }
});

export default router;
