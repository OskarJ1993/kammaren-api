import crypto from "crypto";
import { WebSocketServer } from "ws";
import { pool } from "../db.js";
import { userFromToken } from "../middleware/auth.js";
import { moderateWithGemini, screenTextRules } from "./geminiModeration.js";
import { recordModerationOutcome } from "./moderationQueue.js";

const MAX_MESSAGE_BYTES = 8 * 1024;
const WS_RATE_WINDOW_MS = 10_000;
const WS_RATE_MAX_MSGS = 20;

let activeWss = null;

function shortTime(date = new Date()) {
  const h = String(date.getHours()).padStart(2, "0");
  const m = String(date.getMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}

function extractToken(req, url) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  const queryToken = url.searchParams.get("token");
  return queryToken ? queryToken.trim() : null;
}

function checkSocketRateLimit(socket) {
  const now = Date.now();
  const cutoff = now - WS_RATE_WINDOW_MS;
  socket.msgTimestamps = (socket.msgTimestamps || []).filter((ts) => ts > cutoff);
  if (socket.msgTimestamps.length >= WS_RATE_MAX_MSGS) {
    return false;
  }
  socket.msgTimestamps.push(now);
  return true;
}

export function broadcastToChannel(channel, payloadObj) {
  if (!activeWss) return;
  const serialized = typeof payloadObj === "string" ? payloadObj : JSON.stringify(payloadObj);
  for (const client of activeWss.clients) {
    if (client.readyState === 1 && client.meta?.channel === channel) {
      client.send(serialized);
    }
  }
}

export function broadcastToUsers(userIds, payloadObj) {
  if (!activeWss) return;
  const targetSet = new Set(userIds.filter(Boolean));
  const serialized = typeof payloadObj === "string" ? payloadObj : JSON.stringify(payloadObj);
  for (const client of activeWss.clients) {
    if (
      client.readyState === 1 &&
      client.meta?.channel === "/v1/chats/ws" &&
      client.user?.id &&
      targetSet.has(client.user.id)
    ) {
      client.send(serialized);
    }
  }
}

export function attachWebSocketHub(server) {
  const wss = new WebSocketServer({ server, maxPayload: MAX_MESSAGE_BYTES });
  activeWss = wss;

  wss.on("connection", (socket, req) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const channel = url.pathname; // /v1/rooms/:roomId/chat | /v1/listings/:listingId/chat | /v1/chats/ws
    const token = extractToken(req, url);
    const user = userFromToken(token);

    if (!user) {
      socket.send(JSON.stringify({ type: "error", error: "Authentication required for real-time chat." }));
      socket.close(4001, "Unauthorized");
      return;
    }

    socket.user = user;
    socket.meta = { channel };
    socket.isAlive = true;
    socket.msgTimestamps = [];

    socket.send(JSON.stringify({ type: "connected", channel, userId: user.id }));

    socket.on("pong", () => {
      socket.isAlive = true;
    });

    socket.on("message", async (raw) => {
      try {
        if (!checkSocketRateLimit(socket)) {
          socket.send(
            JSON.stringify({
              type: "moderation_blocked",
              error: "You are sending messages too fast. Please slow down.",
            })
          );
          return;
        }

        const rawStr = raw.toString("utf8").trim();
        if (!rawStr) return;

        let parsed = null;
        try {
          parsed = JSON.parse(rawStr);
        } catch {
          parsed = { text: rawStr };
        }

        if (parsed?.type === "ping") {
          socket.send(JSON.stringify({ type: "pong" }));
          return;
        }

        const cleanText = String(parsed?.text ?? "").trim().slice(0, 2000);
        if (!cleanText) return;

        // 1. Fast rule screening
        const ruleVerdict = screenTextRules(cleanText);
        if (ruleVerdict) {
          socket.send(
            JSON.stringify({
              type: "moderation_blocked",
              category: ruleVerdict.category,
              error: ruleVerdict.reason,
            })
          );
          return;
        }

        // 2. Gemini AI moderation
        const verdict = await moderateWithGemini({
          kind: "chat_message",
          text: cleanText,
          metadata: { channel, userId: user.id, handle: user.handle },
        });

        if (verdict?.action === "block") {
          socket.send(
            JSON.stringify({
              type: "moderation_blocked",
              category: verdict.category || "safety",
              error: verdict.reason || "Message blocked by AI safety moderation.",
            })
          );
          return;
        }

        const isFlagged = verdict?.action === "flag";
        const senderHandle = user.handle.startsWith("@") ? user.handle : `@${user.handle}`;

        // Route 1: Room Chat (/v1/rooms/:roomId/chat)
        const roomMatch = channel.match(/^\/v1\/rooms\/([^/]+)\/chat$/);
        if (roomMatch) {
          const roomId = decodeURIComponent(roomMatch[1]);
          const msgId = `rmsg_${crypto.randomUUID()}`;
          const now = new Date();

          await pool.query(
            `INSERT INTO room_messages (id, room_id, sender_handle, sender_user_id, body, is_flagged, is_suspended, moderation_reason)
             VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7)`,
            [msgId, roomId, senderHandle, user.id, cleanText, isFlagged, String(verdict?.reason || "")]
          );

          if (isFlagged) {
            await recordModerationOutcome({
              targetType: "room_message",
              targetId: msgId,
              targetTitle: senderHandle,
              verdict,
            });
          }

          broadcastToChannel(channel, {
            type: "room_message",
            id: msgId,
            roomId,
            sender: senderHandle,
            senderUserId: user.id,
            text: cleanText,
            timestamp: shortTime(now),
            isLocal: false,
            moderationFlagged: isFlagged,
          });
          return;
        }

        // Route 2: Listing Chat (/v1/listings/:listingId/chat)
        const listingMatch = channel.match(/^\/v1\/listings\/([^/]+)\/chat$/);
        if (listingMatch) {
          const listingId = decodeURIComponent(listingMatch[1]);
          const msgId = `lmsg_${crypto.randomUUID()}`;
          const now = new Date();

          await pool.query(
            `INSERT INTO listing_messages (id, listing_id, sender_handle, sender_user_id, body, is_flagged, is_suspended, moderation_reason)
             VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7)`,
            [msgId, listingId, senderHandle, user.id, cleanText, isFlagged, String(verdict?.reason || "")]
          );

          if (isFlagged) {
            await recordModerationOutcome({
              targetType: "message",
              targetId: msgId,
              targetTitle: senderHandle,
              verdict,
            });
          }

          broadcastToChannel(channel, {
            type: "listing_message",
            id: msgId,
            listingId,
            senderHandle,
            senderUserId: user.id,
            text: cleanText,
            timestamp: shortTime(now),
            isLocal: false,
          });
          return;
        }

        // Route 3: Direct 1-on-1 Chat (/v1/chats/ws)
        if (channel === "/v1/chats/ws" && parsed?.threadId) {
          const threadId = String(parsed.threadId);
          const { rows: threadRows } = await pool.query(
            `SELECT id, user_a_id, user_b_id FROM direct_threads WHERE id = $1`,
            [threadId]
          );
          const thread = threadRows[0];
          if (!thread || (thread.user_a_id !== user.id && thread.user_b_id !== user.id)) {
            socket.send(JSON.stringify({ type: "error", error: "Thread not found or unauthorized." }));
            return;
          }

          const msgId = `dmsg_${crypto.randomUUID()}`;
          const now = new Date();

          await pool.query(
            `INSERT INTO direct_messages (id, thread_id, sender_user_id, sender_handle, body, is_read, is_flagged, is_suspended)
             VALUES ($1, $2, $3, $4, $5, FALSE, $6, FALSE)`,
            [msgId, threadId, user.id, senderHandle, cleanText, isFlagged]
          );

          await pool.query(
            `UPDATE direct_threads SET last_message = $2, last_message_at = NOW() WHERE id = $1`,
            [threadId, cleanText]
          );

          broadcastToUsers([thread.user_a_id, thread.user_b_id], {
            type: "direct_message",
            threadId,
            message: {
              id: msgId,
              senderUserId: user.id,
              senderHandle,
              text: cleanText,
              timestamp: shortTime(now),
            },
          });
        }
      } catch (err) {
        console.error("[WS] Message handling error:", err.message);
        socket.send(JSON.stringify({ type: "error", error: "Could not deliver message." }));
      }
    });
  });

  // Keep WebSockets alive behind Render's reverse proxy
  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, 25_000);

  wss.on("close", () => clearInterval(heartbeat));
  return wss;
}
