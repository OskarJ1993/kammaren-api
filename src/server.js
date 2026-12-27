import http from "http";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { WebSocketServer } from "ws";
import { checkDbConnection } from "./db.js";
import listingsRouter from "./routes/listings.js";
import messagesRouter from "./routes/messages.js";
import moderationRouter from "./routes/moderation.js";
import { optionalAuth } from "./middleware/auth.js";
import authRouter from "./routes/auth.js";
import mediaRouter from "./routes/media.js";
import { moderateWithGemini } from "./services/geminiModeration.js";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(optionalAuth);

const port = Number(process.env.PORT) || 3000;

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
  "håll det hemligt"
];

function containsBlockedChatContent(text) {
  if (!text || typeof text !== "string") return false;
  const lower = text.toLowerCase();
  return blockedChatPatterns.some((pattern) => lower.includes(pattern));
}

function broadcastToChannel(wss, channel, payload) {
  for (const client of wss.clients) {
    if (client.readyState === 1 && client.meta?.channel === channel) {
      client.send(payload);
    }
  }
}

// Healthcheck for Render
app.get("/health", async (_req, res) => {
  try {
    const dbOk = await checkDbConnection();
    res.json({ ok: true, service: "kammaren-api", db: dbOk });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Routes
app.use("/v1/auth", authRouter);
app.use("/v1/rooms", listingsRouter);
app.use("/v1/listings", messagesRouter);
app.use("/v1/media", mediaRouter);
app.use("/v1/moderation", moderationRouter);

// Global JSON error handler (matches APIClient.parseServerError)
app.use((err, _req, res, _next) => {
  console.error("Unhandled API error:", err);
  res.status(err.status || 500).json({
    error: err.message || "Internal server error"
  });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on("connection", (socket, req) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const channel = url.pathname; // e.g. /v1/rooms/cars/chat or /v1/listings/123/chat

  socket.meta = { channel };
  socket.isAlive = true;

  socket.on("pong", () => {
    socket.isAlive = true;
  });

  socket.on("message", async (raw) => {
    const payload = raw.toString();

    let textToCheck = payload;
    let parsedJson = null;
    try {
      parsedJson = JSON.parse(payload);
      if (typeof parsedJson?.text === "string") {
        textToCheck = parsedJson.text;
      }
    } catch {
      // Plain text payload
    }

    if (containsBlockedChatContent(textToCheck)) {
      socket.send(
        JSON.stringify({
          type: "moderation_blocked",
          error: "Message blocked by automated safety screening."
        })
      );
      return;
    }

    try {
      const verdict = await moderateWithGemini({
        kind: "chat_message",
        text: textToCheck,
        metadata: {
          channel,
          userId: socket.user?.id ?? null
        }
      });

      if (verdict?.action === "block") {
        socket.send(
          JSON.stringify({
            type: "moderation_blocked",
            category: verdict.category || "safety",
            error: verdict.reason || "Message blocked by AI safety moderation."
          })
        );
        return;
      }

      if (verdict?.action === "flag" && parsedJson && typeof parsedJson === "object") {
        broadcastToChannel(
          wss,
          channel,
          JSON.stringify({
            ...parsedJson,
            moderationFlagged: true,
            moderationCategory: verdict.category || "flag"
          })
        );
        return;
      }
    } catch (err) {
      console.error("WebSocket Gemini moderation error:", err.message);
    }

    broadcastToChannel(wss, channel, payload);
  });
});

// Keep WebSockets alive behind proxies/Render
const heartbeat = setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      client.terminate();
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, 25000);

wss.on("close", () => clearInterval(heartbeat));

server.listen(port, () => {
  console.log(`Kammaren API running on http://localhost:${port}`);
});
