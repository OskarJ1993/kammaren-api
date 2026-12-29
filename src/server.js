import http from "http";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { ensureSchema } from "./db.js";
import { seedDemoData } from "./services/seedData.js";
import { attachWebSocketHub } from "./services/wsHub.js";
import { optionalAuth } from "./middleware/auth.js";
import { apiRateLimit } from "./middleware/rateLimit.js";
import healthRouter from "./routes/health.js";
import authRouter from "./routes/auth.js";
import listingsRouter from "./routes/listings.js";
import messagesRouter from "./routes/messages.js";
import chatsRouter from "./routes/chats.js";
import communityRouter from "./routes/community.js";
import mediaRouter from "./routes/media.js";
import moderationRouter from "./routes/moderation.js";

dotenv.config();

const app = express();
const port = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === "production";

// Render runs behind a reverse proxy — needed for accurate req.ip rate limiting & HTTPS proto detection
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Security headers
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  if (isProduction) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

// CORS (native iOS requests have no Origin header and are always allowed; web origins respect CORS_ORIGIN)
const allowedOrigins = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error("CORS origin not allowed"));
    },
    credentials: true,
  })
);

app.use(express.json({ limit: "3mb" }));
app.use(optionalAuth);
app.use("/v1", apiRateLimit);

// Routes
app.use("/health", healthRouter);
app.use("/v1/auth", authRouter);
app.use("/v1", listingsRouter);
app.use("/v1/listings", messagesRouter);
app.use("/v1", chatsRouter);
app.use("/v1", communityRouter);
app.use("/v1/media", mediaRouter);
app.use("/v1/moderation", moderationRouter);

// 404 JSON fallback
app.use((_req, res) => {
  res.status(404).json({ error: "Endpoint not found." });
});

// Global JSON error handler (never leaks stack traces in production)
app.use((err, _req, res, _next) => {
  console.error("Unhandled API error:", err);
  const status = Number(err.status) || 500;
  const message =
    status >= 500 && isProduction
      ? "Internal server error."
      : err.message || "Internal server error.";
  res.status(status).json({ error: message });
});

const server = http.createServer(app);
attachWebSocketHub(server);

async function start() {
  try {
    await ensureSchema();
    await seedDemoData();
  } catch (err) {
    console.error("[Boot] Schema/seed initialization warning:", err.message);
  }

  server.listen(port, () => {
    console.log(`Kammaren API running on http://localhost:${port}`);
  });
}

start();
