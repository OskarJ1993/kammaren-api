import { Router } from "express";
import { checkDbConnection } from "../db.js";

const router = Router();

router.get("/", async (_req, res) => {
  try {
    const dbOk = await checkDbConnection();
    res.json({
      ok: true,
      service: "kammaren-api",
      db: dbOk,
      version: "1.1.0",
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error("Health check error:", err.message);
    res.status(500).json({ ok: false, service: "kammaren-api", db: false });
  }
});

export default router;
