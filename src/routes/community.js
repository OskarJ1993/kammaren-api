import crypto from "crypto";
import { Router } from "express";
import { pool } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { writeRateLimit } from "../middleware/rateLimit.js";
import { moderateWithGemini, screenTextRules } from "../services/geminiModeration.js";

const router = Router();

function relativeTime(dateValue) {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(dateValue).getTime()) / 1000));
  if (diffSec < 60) return "Just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  const days = Math.floor(diffSec / 86400);
  return days === 1 ? "Yesterday" : `${days}d ago`;
}

// GET /v1/community/feed -> full synced community snapshot (projects, help threads, shorts, likes, joined rooms)
router.get("/community/feed", async (req, res) => {
  try {
    const userId = req.user?.id ?? null;

    const [projRes, updRes, htRes, htrRes, clipsRes] = await Promise.all([
      pool.query(`SELECT * FROM projects WHERE is_suspended = FALSE ORDER BY created_at DESC LIMIT 80`),
      pool.query(`SELECT * FROM project_updates ORDER BY part_number ASC`),
      pool.query(`SELECT * FROM help_threads WHERE is_suspended = FALSE ORDER BY created_at DESC LIMIT 100`),
      pool.query(`SELECT * FROM help_thread_replies ORDER BY created_at ASC`),
      pool.query(`SELECT * FROM short_clips WHERE is_suspended = FALSE ORDER BY created_at DESC LIMIT 100`),
    ]);

    const updatesByProject = {};
    for (const u of updRes.rows) {
      if (!updatesByProject[u.project_id]) updatesByProject[u.project_id] = [];
      updatesByProject[u.project_id].push({
        id: u.id,
        partNumber: u.part_number,
        title: u.title,
        notes: u.notes,
        createdAt: relativeTime(u.created_at),
      });
    }

    const repliesByThread = {};
    for (const r of htrRes.rows) {
      if (!repliesByThread[r.thread_id]) repliesByThread[r.thread_id] = [];
      repliesByThread[r.thread_id].push({
        id: r.id,
        authorHandle: r.author_handle,
        text: r.body,
        createdAt: relativeTime(r.created_at),
      });
    }

    let likedProjectIds = [];
    let likedHelpThreadIds = [];
    let likedShortClipIds = [];
    let joinedRoomIds = [];
    let savedListingIds = [];

    if (userId) {
      const [pl, hl, sl, jr, sv] = await Promise.all([
        pool.query(`SELECT project_id FROM project_likes WHERE user_id = $1`, [userId]),
        pool.query(`SELECT thread_id FROM help_thread_likes WHERE user_id = $1`, [userId]),
        pool.query(`SELECT clip_id FROM short_clip_likes WHERE user_id = $1`, [userId]),
        pool.query(`SELECT room_id FROM user_joined_rooms WHERE user_id = $1`, [userId]),
        pool.query(`SELECT listing_id FROM user_saved_listings WHERE user_id = $1`, [userId]),
      ]);
      likedProjectIds = pl.rows.map((r) => r.project_id);
      likedHelpThreadIds = hl.rows.map((r) => r.thread_id);
      likedShortClipIds = sl.rows.map((r) => r.clip_id);
      joinedRoomIds = jr.rows.map((r) => r.room_id);
      savedListingIds = sv.rows.map((r) => r.listing_id);
    }

    res.json({
      projects: projRes.rows.map((p) => ({
        id: p.id,
        ownerId: p.owner_user_id || "community",
        ownerHandle: p.owner_handle,
        categoryId: p.room_id,
        title: p.title,
        summary: p.summary,
        status: p.status,
        progressPercent: p.progress_percent,
        specs: p.specs || {},
        updates: updatesByProject[p.id] || [],
        likesCount: p.likes_count,
        createdAt: relativeTime(p.created_at),
      })),
      helpThreads: htRes.rows.map((t) => ({
        id: t.id,
        roomId: t.room_id,
        title: t.title,
        body: t.body,
        tag: t.tag,
        author: t.author_handle,
        createdAt: relativeTime(t.created_at),
        isSolved: Boolean(t.is_solved),
        replies: repliesByThread[t.id] || [],
        likesCount: t.likes_count,
      })),
      shortClips: clipsRes.rows.map((c) => ({
        id: c.id,
        roomId: c.room_id,
        title: c.title,
        caption: c.caption,
        creator: c.creator_handle,
        durationText: c.duration_text,
        linkedProjectTitle: c.linked_project_title,
        mediaURL: c.media_url,
        thumbnailURL: c.thumbnail_url,
        likesCount: c.likes_count,
        viewsCount: c.views_count,
        createdAt: relativeTime(c.created_at),
      })),
      likedProjectIds,
      likedHelpThreadIds,
      likedShortClipIds,
      joinedRoomIds,
      savedListingIds,
    });
  } catch (err) {
    console.error("GET community feed error:", err);
    res.status(500).json({ error: "Could not load community feed." });
  }
});

// POST /v1/projects
router.post("/projects", requireAuth, writeRateLimit, async (req, res) => {
  try {
    const roomId = String(req.body?.categoryId || req.body?.roomId || "cars").trim();
    const title = String(req.body?.title || "").trim().slice(0, 140);
    const summary = String(req.body?.summary || "").trim().slice(0, 2000);
    const status = String(req.body?.status || "In Progress").trim();
    const progressPercent = Math.max(0, Math.min(100, Number(req.body?.progressPercent) || 0));
    const specs = req.body?.specs && typeof req.body.specs === "object" ? req.body.specs : {};

    if (!title) return res.status(400).json({ error: "Project title is required." });

    const rule = screenTextRules(`${title}\n${summary}`);
    if (rule) return res.status(422).json({ error: rule.reason });

    const verdict = await moderateWithGemini({ kind: "project", text: `${title}\n${summary}` });
    if (verdict?.action === "block") return res.status(422).json({ error: verdict.reason || "Blocked by safety review." });

    const id = `proj_${crypto.randomUUID()}`;
    const handle = req.user.handle.startsWith("@") ? req.user.handle : `@${req.user.handle}`;

    await pool.query(
      `INSERT INTO projects (id, room_id, owner_user_id, owner_handle, title, summary, status, progress_percent, specs)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
      [id, roomId, req.user.id, handle, title, summary, status, progressPercent, JSON.stringify(specs)]
    );

    res.status(201).json({
      id,
      ownerId: req.user.id,
      ownerHandle: handle,
      categoryId: roomId,
      title,
      summary,
      status,
      progressPercent,
      specs,
      updates: [],
      likesCount: 0,
      createdAt: "Just now",
    });
  } catch (err) {
    console.error("POST project error:", err);
    res.status(500).json({ error: "Could not create project." });
  }
});

// POST /v1/projects/:id/updates
router.post("/projects/:id/updates", requireAuth, writeRateLimit, async (req, res) => {
  try {
    const projectId = req.params.id;
    const title = String(req.body?.title || "").trim().slice(0, 140);
    const notes = String(req.body?.notes || req.body?.note || "").trim().slice(0, 2000);
    const progressPercent = Math.max(0, Math.min(100, Number(req.body?.newProgressPercent) || 0));

    if (!title) return res.status(400).json({ error: "Update headline is required." });

    const { rows: cnt } = await pool.query(`SELECT COUNT(*)::int AS c FROM project_updates WHERE project_id = $1`, [projectId]);
    const partNumber = (cnt[0]?.c || 0) + 1;
    const updateId = `pu_${crypto.randomUUID()}`;
    const nextStatus = progressPercent >= 100 ? "Completed" : progressPercent === 0 ? "Planned" : "In Progress";

    await pool.query(
      `INSERT INTO project_updates (id, project_id, part_number, title, notes) VALUES ($1, $2, $3, $4, $5)`,
      [updateId, projectId, partNumber, title, notes]
    );
    await pool.query(
      `UPDATE projects SET progress_percent = $2, status = $3 WHERE id = $1`,
      [projectId, progressPercent, nextStatus]
    );

    res.status(201).json({
      update: { id: updateId, partNumber, title, notes, createdAt: "Just now" },
      progressPercent,
      status: nextStatus,
    });
  } catch (err) {
    console.error("POST project update error:", err);
    res.status(500).json({ error: "Could not add update." });
  }
});

// POST /v1/projects/:id/like
router.post("/projects/:id/like", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await pool.query(`SELECT 1 FROM project_likes WHERE project_id = $1 AND user_id = $2`, [id, req.user.id]);
    if (existing.rows.length > 0) {
      await pool.query(`DELETE FROM project_likes WHERE project_id = $1 AND user_id = $2`, [id, req.user.id]);
      await pool.query(`UPDATE projects SET likes_count = GREATEST(0, likes_count - 1) WHERE id = $1`, [id]);
      return res.json({ liked: false });
    }
    await pool.query(`INSERT INTO project_likes (project_id, user_id) VALUES ($1, $2)`, [id, req.user.id]);
    await pool.query(`UPDATE projects SET likes_count = likes_count + 1 WHERE id = $1`, [id]);
    res.json({ liked: true });
  } catch (err) {
    console.error("POST project like error:", err);
    res.status(500).json({ error: "Could not toggle like." });
  }
});

// DELETE /v1/projects/:id
router.delete("/projects/:id", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT owner_user_id FROM projects WHERE id = $1`, [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: "Project not found." });
    if (rows[0].owner_user_id !== req.user.id && req.user.role !== "admin") {
      return res.status(403).json({ error: "Not authorized to delete this project." });
    }
    await pool.query(`DELETE FROM projects WHERE id = $1`, [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error("DELETE project error:", err);
    res.status(500).json({ error: "Could not delete project." });
  }
});

// POST /v1/help-threads
router.post("/help-threads", requireAuth, writeRateLimit, async (req, res) => {
  try {
    const roomId = String(req.body?.roomId || "cars").trim();
    const title = String(req.body?.title || "").trim().slice(0, 180);
    const body = String(req.body?.body || "").trim().slice(0, 3000);
    const tag = String(req.body?.tag || "Discussion").trim().slice(0, 40);

    if (!title) return res.status(400).json({ error: "Question title is required." });

    const rule = screenTextRules(`${title}\n${body}`);
    if (rule) return res.status(422).json({ error: rule.reason });

    const verdict = await moderateWithGemini({ kind: "help_thread", text: `${title}\n${body}` });
    if (verdict?.action === "block") return res.status(422).json({ error: verdict.reason || "Blocked by safety review." });

    const id = `ht_${crypto.randomUUID()}`;
    const handle = req.user.handle.startsWith("@") ? req.user.handle : `@${req.user.handle}`;

    await pool.query(
      `INSERT INTO help_threads (id, room_id, author_user_id, author_handle, title, body, tag)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, roomId, req.user.id, handle, title, body || "No extra details provided.", tag]
    );

    res.status(201).json({
      id,
      roomId,
      title,
      body: body || "No extra details provided.",
      tag,
      author: handle,
      createdAt: "Just now",
      isSolved: false,
      replies: [],
      likesCount: 0,
    });
  } catch (err) {
    console.error("POST help thread error:", err);
    res.status(500).json({ error: "Could not post help thread." });
  }
});

// POST /v1/help-threads/:id/replies
router.post("/help-threads/:id/replies", requireAuth, writeRateLimit, async (req, res) => {
  try {
    const threadId = req.params.id;
    const text = String(req.body?.text || "").trim().slice(0, 2000);
    if (!text) return res.status(400).json({ error: "Reply cannot be empty." });

    const rule = screenTextRules(text);
    if (rule) return res.status(422).json({ error: rule.reason });

    const verdict = await moderateWithGemini({ kind: "help_reply", text });
    if (verdict?.action === "block") return res.status(422).json({ error: verdict.reason || "Blocked by safety review." });

    const id = `htr_${crypto.randomUUID()}`;
    const handle = req.user.handle.startsWith("@") ? req.user.handle : `@${req.user.handle}`;

    await pool.query(
      `INSERT INTO help_thread_replies (id, thread_id, author_user_id, author_handle, body)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, threadId, req.user.id, handle, text]
    );

    res.status(201).json({ id, authorHandle: handle, text, createdAt: "Just now" });
  } catch (err) {
    console.error("POST reply error:", err);
    res.status(500).json({ error: "Could not post reply." });
  }
});

// PATCH /v1/help-threads/:id/solved
router.patch("/help-threads/:id/solved", requireAuth, async (req, res) => {
  try {
    const isSolved = Boolean(req.body?.isSolved ?? true);
    await pool.query(`UPDATE help_threads SET is_solved = $2 WHERE id = $1`, [req.params.id, isSolved]);
    res.json({ ok: true, isSolved });
  } catch (err) {
    console.error("PATCH solved error:", err);
    res.status(500).json({ error: "Could not update thread." });
  }
});

// POST /v1/help-threads/:id/like
router.post("/help-threads/:id/like", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await pool.query(`SELECT 1 FROM help_thread_likes WHERE thread_id = $1 AND user_id = $2`, [id, req.user.id]);
    if (existing.rows.length > 0) {
      await pool.query(`DELETE FROM help_thread_likes WHERE thread_id = $1 AND user_id = $2`, [id, req.user.id]);
      await pool.query(`UPDATE help_threads SET likes_count = GREATEST(0, likes_count - 1) WHERE id = $1`, [id]);
      return res.json({ liked: false });
    }
    await pool.query(`INSERT INTO help_thread_likes (thread_id, user_id) VALUES ($1, $2)`, [id, req.user.id]);
    await pool.query(`UPDATE help_threads SET likes_count = likes_count + 1 WHERE id = $1`, [id]);
    res.json({ liked: true });
  } catch (err) {
    console.error("POST help like error:", err);
    res.status(500).json({ error: "Could not toggle like." });
  }
});

// POST /v1/shorts
router.post("/shorts", requireAuth, writeRateLimit, async (req, res) => {
  try {
    const roomId = String(req.body?.roomId || "cars").trim();
    const title = String(req.body?.title || "").trim().slice(0, 140);
    const caption = String(req.body?.caption || "").trim().slice(0, 500);
    const durationText = String(req.body?.durationText || "0:30").trim().slice(0, 12);
    const linkedProjectTitle = req.body?.linkedProjectTitle ? String(req.body.linkedProjectTitle).trim().slice(0, 120) : null;

    if (!title) return res.status(400).json({ error: "Short title is required." });

    const rule = screenTextRules(`${title}\n${caption}`);
    if (rule) return res.status(422).json({ error: rule.reason });

    const verdict = await moderateWithGemini({ kind: "short_clip", text: `${title}\n${caption}` });
    if (verdict?.action === "block") return res.status(422).json({ error: verdict.reason || "Blocked by safety review." });

    const id = `clip_${crypto.randomUUID()}`;
    const handle = req.user.handle.startsWith("@") ? req.user.handle : `@${req.user.handle}`;

    await pool.query(
      `INSERT INTO short_clips (id, room_id, creator_user_id, creator_handle, title, caption, duration_text, linked_project_title)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, roomId, req.user.id, handle, title, caption, durationText, linkedProjectTitle]
    );

    res.status(201).json({
      id,
      roomId,
      title,
      caption,
      creator: handle,
      durationText,
      linkedProjectTitle,
      mediaURL: null,
      thumbnailURL: null,
      likesCount: 0,
      viewsCount: 1,
      createdAt: "Just now",
    });
  } catch (err) {
    console.error("POST short error:", err);
    res.status(500).json({ error: "Could not publish short." });
  }
});

// POST /v1/shorts/:id/like
router.post("/shorts/:id/like", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await pool.query(`SELECT 1 FROM short_clip_likes WHERE clip_id = $1 AND user_id = $2`, [id, req.user.id]);
    if (existing.rows.length > 0) {
      await pool.query(`DELETE FROM short_clip_likes WHERE clip_id = $1 AND user_id = $2`, [id, req.user.id]);
      await pool.query(`UPDATE short_clips SET likes_count = GREATEST(0, likes_count - 1) WHERE id = $1`, [id]);
      return res.json({ liked: false });
    }
    await pool.query(`INSERT INTO short_clip_likes (clip_id, user_id) VALUES ($1, $2)`, [id, req.user.id]);
    await pool.query(`UPDATE short_clips SET likes_count = likes_count + 1 WHERE id = $1`, [id]);
    res.json({ liked: true });
  } catch (err) {
    console.error("POST short like error:", err);
    res.status(500).json({ error: "Could not toggle like." });
  }
});

// PUT /v1/rooms/joined
router.put("/rooms/joined", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const roomIds = Array.isArray(req.body?.roomIds)
      ? req.body.roomIds.map((r) => String(r).trim()).filter(Boolean).slice(0, 30)
      : [];

    await client.query("BEGIN");
    await client.query(`DELETE FROM user_joined_rooms WHERE user_id = $1`, [req.user.id]);
    for (const roomId of roomIds) {
      await client.query(
        `INSERT INTO user_joined_rooms (user_id, room_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [req.user.id, roomId]
      );
    }
    await client.query("COMMIT");
    res.json({ ok: true, joinedRoomIds: roomIds });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("PUT joined rooms error:", err);
    res.status(500).json({ error: "Could not update joined rooms." });
  } finally {
    client.release();
  }
});

export default router;
