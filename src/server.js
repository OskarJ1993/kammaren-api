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

app.use("/v1/media", mediaRouter);
app.use(optionalAuth);
app.use("/v1/auth", authRouter);
app.use("/v1/moderation", moderationRouter);
app.use("/v1/rooms", listingsRouter);
app.use("/v1/listings", messagesRouter);


dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));

const port = Number(process.env.PORT) || 3000;

// Healthcheck för Render
app.get("/health", async (_req, res) => {
  try {
    const dbOk = await checkDbConnection();
    res.json({ ok: true, service: "kammaren-api", db: dbOk });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// TODO: Montera routes när de skapas:
// app.use("/v1/auth", authRouter);
// app.use("/v1/rooms", listingsRouter);
// app.use("/v1/listings", messagesRouter);
// app.use("/v1/media", mediaRouter);
// app.use("/v1/moderation", moderationRouter);

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on("connection", (socket, req) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const channel = url.pathname; // t.ex. /v1/rooms/cars/chat eller /v1/listings/123/chat

  socket.meta = { channel };
  socket.isAlive = true;

  socket.on("pong", () => {
    socket.isAlive = true;
  });

  socket.on("message", (raw) => {
    const payload = raw.toString();
    for (const client of wss.clients) {
      if (client.readyState === 1 && client.meta?.channel === socket.meta.channel) {
        client.send(payload);
      }
    }
  });
});

// Håll WebSockets vid liv bakom proxies/Render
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
  console.log(`Kammaren API kör på http://localhost:${port}`);
});
