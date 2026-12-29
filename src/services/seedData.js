import crypto from "crypto";
import { pool } from "../db.js";

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

export const DEMO_ACCOUNTS = [
  {
    id: "usr_demo_oskar",
    email: "oskar@therooms.app",
    handle: "@oskar_admin",
    displayName: "Oskar",
    bio: "Founder & community moderator at The Rooms. Cars, watches & woodworking.",
    role: "admin",
    birthYear: 1992,
    password: process.env.DEMO_ADMIN_PASSWORD || "RoomsTest2026!",
  },
  {
    id: "usr_demo_mikael",
    email: "mikael@therooms.app",
    handle: "@mikael_builds",
    displayName: "Mikael",
    bio: "Volvo turbo builds, engine swaps, and weekend garage troubleshooting.",
    role: "user",
    birthYear: 1990,
    password: process.env.DEMO_USER_PASSWORD || "RoomsTest2026!",
  },
  {
    id: "usr_demo_erik",
    email: "erik@therooms.app",
    handle: "@erik_watches",
    displayName: "Erik",
    bio: "Mechanical watch collector, movement servicing & vintage Seiko/Omega finds.",
    role: "user",
    birthYear: 1988,
    password: process.env.DEMO_USER_PASSWORD || "RoomsTest2026!",
  },
  {
    id: "usr_demo_sara",
    email: "sara@therooms.app",
    handle: "@studio_sara",
    displayName: "Sara",
    bio: "Painter, frame restorer, and Scandinavian antiques enthusiast.",
    role: "user",
    birthYear: 1994,
    password: process.env.DEMO_USER_PASSWORD || "RoomsTest2026!",
  },
  {
    id: "usr_demo_review",
    email: "review@therooms.app",
    handle: "@app_reviewer",
    displayName: "App Reviewer",
    bio: "Official App Store & TestFlight review account with access to all rooms, chats & marketplace.",
    role: "user",
    birthYear: 1991,
    password: process.env.DEMO_REVIEW_PASSWORD || "AppReview2026!",
  },
];

export async function seedDemoData() {
  if (!process.env.DATABASE_URL) return;
  if (process.env.SEED_DEMO_DATA === "false") return;

  const client = await pool.connect();
  try {
    // 1. Seed test accounts idempotently
    for (const acc of DEMO_ACCOUNTS) {
      const existing = await client.query(`SELECT id FROM users WHERE email = $1`, [acc.email]);
      if (existing.rows.length === 0) {
        await client.query(
          `INSERT INTO users (id, email, handle, display_name, bio, role, birth_year, password_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (id) DO NOTHING`,
          [
            acc.id,
            acc.email,
            acc.handle,
            acc.displayName,
            acc.bio,
            acc.role,
            acc.birthYear,
            hashPassword(acc.password),
          ]
        );
      }
    }

    // 2. Seed Projects (if empty)
    const { rows: projCount } = await client.query(`SELECT COUNT(*)::int AS c FROM projects`);
    if (projCount[0].c === 0) {
      const projects = [
        {
          id: "proj_seed_1",
          roomId: "cars",
          ownerId: "usr_demo_mikael",
          ownerHandle: "@mikael_builds",
          title: "Volvo 245 Turbo Build",
          summary: "Full cooling system overhaul, aluminum intercooler, and fresh engine bay harness before summer.",
          status: "In Progress",
          progress: 75,
          specs: { Engine: "B230FK", Transmission: "M90", Boost: "0.9 bar" },
          likes: 38,
          updates: [
            { id: "pu_seed_1", part: 1, title: "Engine bay wash & rust treatment", notes: "Degreased crossmember and replaced manifold gaskets." },
            { id: "pu_seed_2", part: 2, title: "Aluminum intercooler fitted", notes: "Mounted core cleanly behind grill with silicone couplers." },
          ],
        },
        {
          id: "proj_seed_2",
          roomId: "watches",
          ownerId: "usr_demo_erik",
          ownerHandle: "@erik_watches",
          title: "1972 Seiko 6139 Chronograph Service",
          summary: "Full teardown, ultrasonic cleaning, mainspring swap, and case ultrasonic refresh without over-polishing.",
          status: "In Progress",
          progress: 65,
          specs: { Caliber: "6139B", Amplitude: "278 deg", Crystal: "Hardlex NOS" },
          likes: 47,
          updates: [
            { id: "pu_seed_3", part: 1, title: "Movement disassembly", notes: "Vertical clutch looks clean; zero rust on keyless works." },
          ],
        },
        {
          id: "proj_seed_3",
          roomId: "woodworking",
          ownerId: "usr_demo_oskar",
          ownerHandle: "@oskar_admin",
          title: "19th-Century Solid Oak Dresser",
          summary: "Stripping old shellac, tightening hand-cut dovetails, and finishing in cold-pressed linseed oil.",
          status: "In Progress",
          progress: 60,
          specs: { Wood: "European Oak", Finish: "Raw Linseed Oil", Era: "c. 1885" },
          likes: 51,
          updates: [
            { id: "pu_seed_4", part: 1, title: "Brass hardware cleaned", notes: "Original keyhole escutcheons restored without harsh buffing." },
          ],
        },
        {
          id: "proj_seed_4",
          roomId: "tech",
          ownerId: "usr_demo_mikael",
          ownerHandle: "@mikael_builds",
          title: "Restoring 1978 Pioneer SX-780 Receiver",
          summary: "Recapping power supply board, replacing thermal paste on Darlington packs, and walnut veneer oiling.",
          status: "In Progress",
          progress: 50,
          specs: { Output: "45W/ch", Caps: "Nichicon Gold", Case: "Walnut" },
          likes: 32,
          updates: [],
        },
        {
          id: "proj_seed_5",
          roomId: "art",
          ownerId: "usr_demo_sara",
          ownerHandle: "@studio_sara",
          title: "Acrylic Series: Northern Current",
          summary: "Three large-format linen canvases exploring slate blue, raw umber, and muted brass tones.",
          status: "Planned",
          progress: 35,
          specs: { Medium: "Acrylic on linen", Size: "80x100 cm" },
          likes: 24,
          updates: [
            { id: "pu_seed_5", part: 1, title: "Pigment swatches complete", notes: "Tested matte medium ratios against dark gesso." },
          ],
        },
      ];

      for (const p of projects) {
        await client.query(
          `INSERT INTO projects (id, room_id, owner_user_id, owner_handle, title, summary, status, progress_percent, specs, likes_count)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
           ON CONFLICT (id) DO NOTHING`,
          [p.id, p.roomId, p.ownerId, p.ownerHandle, p.title, p.summary, p.status, p.progress, JSON.stringify(p.specs), p.likes]
        );
        for (const u of p.updates) {
          await client.query(
            `INSERT INTO project_updates (id, project_id, part_number, title, notes)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (id) DO NOTHING`,
            [u.id, p.id, u.part, u.title, u.notes]
          );
        }
      }
    }

    // 3. Seed Help Threads across ALL popular interest rooms
    const { rows: htCount } = await client.query(`SELECT COUNT(*)::int AS c FROM help_threads`);
    if (htCount[0].c === 0) {
      const threads = [
        {
          id: "ht_seed_1",
          roomId: "cars",
          authorId: "usr_demo_mikael",
          authorHandle: "@mikael_builds",
          title: "Rough idle after cold start — IAC valve or coolant temp sensor?",
          body: "Replaced spark plugs and checked all vacuum lines, but RPM hunts between 700 and 1100 until operating temp.",
          tag: "Troubleshooting",
          isSolved: false,
          likes: 14,
          replies: [
            { id: "htr_seed_1", authorId: "usr_demo_oskar", handle: "@oskar_admin", body: "Pull the IAC valve and spray throttle body cleaner through it — fixed the exact same bounce on my 240." },
            { id: "htr_seed_2", authorId: "usr_demo_erik", handle: "@erik_watches", body: "Also measure the ECU coolant temp sensor ohm reading cold vs warm." },
          ],
        },
        {
          id: "ht_seed_2",
          roomId: "watches",
          authorId: "usr_demo_erik",
          authorHandle: "@erik_watches",
          title: "Best ultrasonic cleaning fluid for vintage Omega 565 parts?",
          body: "Doing a home service on a 1968 Seamaster — looking for safe rinse solutions that won't haze gold-plated bridges.",
          tag: "Servicing",
          isSolved: true,
          likes: 22,
          replies: [
            { id: "htr_seed_3", authorId: "usr_demo_oskar", handle: "@oskar_admin", body: "Elma 1:9 ammoniated followed by two clean IPA or Elma Suprol Pro rinses works reliably." },
          ],
        },
        {
          id: "ht_seed_3",
          roomId: "watches",
          authorId: "usr_demo_oskar",
          authorHandle: "@oskar_admin",
          title: "How to spot a redial on 1960s Constellation pie-pan dials?",
          body: "Looking at a steel 168.005 locally. What font tells should I check under a 10x loupe?",
          tag: "Authentication",
          isSolved: false,
          likes: 19,
          replies: [
            { id: "htr_seed_4", authorId: "usr_demo_erik", handle: "@erik_watches", body: "Check the MOY test (line through M, O, Y in 'AUTOMATIC CHRONOMETER OFFICIALLY CERTIFIED') and crisp minute track serifs." },
          ],
        },
        {
          id: "ht_seed_4",
          roomId: "woodworking",
          authorId: "usr_demo_oskar",
          authorHandle: "@oskar_admin",
          title: "Best cold-pressed linseed oil ratio for an oak dining table?",
          body: "Want a matte, water-resistant surface without sticky curing.",
          tag: "Materials",
          isSolved: true,
          likes: 16,
          replies: [
            { id: "htr_seed_5", authorId: "usr_demo_sara", handle: "@studio_sara", body: "50/50 raw linseed oil and pine turpentine on coat 1, wipe completely dry after 20 min, then two thin pure coats." },
          ],
        },
        {
          id: "ht_seed_5",
          roomId: "art",
          authorId: "usr_demo_sara",
          authorHandle: "@studio_sara",
          title: "Preventing corner warp on 80x100 cm stretched linen canvases?",
          body: "Working with wet acrylic washes and seeing subtle twist on pine stretcher bars.",
          tag: "Technique",
          isSolved: false,
          likes: 9,
          replies: [],
        },
        {
          id: "ht_seed_6",
          roomId: "tech",
          authorId: "usr_demo_mikael",
          authorHandle: "@mikael_builds",
          title: "Best bookshelf speakers under 4000 SEK for a warm vintage amp?",
          body: "Pairing with a 1978 Pioneer SX-780 in a 22 sqm living room.",
          tag: "Audio & Hi-Fi",
          isSolved: false,
          likes: 17,
          replies: [
            { id: "htr_seed_6", authorId: "usr_demo_erik", handle: "@erik_watches", body: "Used Dali Oberon 3 or Wharfedale Denton 80th sound magic with 70s receivers." },
          ],
        },
        {
          id: "ht_seed_7",
          roomId: "garden",
          authorId: "usr_demo_sara",
          authorHandle: "@studio_sara",
          title: "Gravel base depth for a 10 sqm glass greenhouse in Nordic frost?",
          body: "Planning a brick-base greenhouse on clay soil — how deep should we dig for drainage?",
          tag: "Outdoor Build",
          isSolved: false,
          likes: 12,
          replies: [],
        },
        {
          id: "ht_seed_8",
          roomId: "outdoor",
          authorId: "usr_demo_oskar",
          authorHandle: "@oskar_admin",
          title: "2-stroke Yamaha 30hp impeller replacement interval & tips?",
          body: "Bought a fiberglass archipelago boat for summer — water telltale is slightly weak at idle.",
          tag: "Marine & Engines",
          isSolved: true,
          likes: 15,
          replies: [
            { id: "htr_seed_7", authorId: "usr_demo_mikael", handle: "@mikael_builds", body: "Swap impeller every 2 seasons and grease the shift shaft splines while the lower unit is off." },
          ],
        },
        {
          id: "ht_seed_9",
          roomId: "gaming",
          authorId: "usr_demo_erik",
          authorHandle: "@erik_watches",
          title: "IPS screen mod battery life on Game Boy Advance SP?",
          body: "Comparing FunnyPlaying V5 IPS vs original AGS-101 brightness and runtime.",
          tag: "Retro Mods",
          isSolved: false,
          likes: 11,
          replies: [],
        },
      ];

      for (const t of threads) {
        await client.query(
          `INSERT INTO help_threads (id, room_id, author_user_id, author_handle, title, body, tag, is_solved, likes_count)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (id) DO NOTHING`,
          [t.id, t.roomId, t.authorId, t.authorHandle, t.title, t.body, t.tag, t.isSolved, t.likes]
        );
        for (const r of t.replies) {
          await client.query(
            `INSERT INTO help_thread_replies (id, thread_id, author_user_id, author_handle, body)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (id) DO NOTHING`,
            [r.id, t.id, r.authorId, r.handle, r.body]
          );
        }
      }
    }

    // 4. Seed Short Clips across EVERY room so Shorts are super discoverable
    const { rows: clipCount } = await client.query(`SELECT COUNT(*)::int AS c FROM short_clips`);
    if (clipCount[0].c === 0) {
      const clips = [
        { id: "clip_seed_1", roomId: "cars", userId: "usr_demo_mikael", handle: "@mikael_builds", title: "First cold start after the intercooler swap", caption: "Spools cleanly at 2800 rpm — zero boost leaks!", duration: "0:34", project: "Volvo 245 Turbo Build", likes: 142, views: 1820 },
        { id: "clip_seed_2", roomId: "cars", userId: "usr_demo_oskar", handle: "@oskar_admin", title: "30-second valve clearance check tip", caption: "Feeler gauge trick for redblock engines.", duration: "0:28", project: "Garage Tips", likes: 87, views: 940 },
        { id: "clip_seed_3", roomId: "watches", userId: "usr_demo_erik", handle: "@erik_watches", title: "Macro lume & sweep shot: 1974 Omega Seamaster", caption: "Caliber 1012 fresh off the timegrapher at +2s/day.", duration: "0:22", project: "Vintage Collection", likes: 164, views: 2310 },
        { id: "clip_seed_4", roomId: "watches", userId: "usr_demo_erik", handle: "@erik_watches", title: "Installing a balance wheel without bending hairspring", caption: "Slow-mo macro under 20x microscope.", duration: "0:41", project: "1972 Seiko 6139 Service", likes: 118, views: 1510 },
        { id: "clip_seed_5", roomId: "woodworking", userId: "usr_demo_oskar", handle: "@oskar_admin", title: "Turning a solid ash bowl on the lathe", caption: "Final shear cut before raw linseed oil.", duration: "0:48", project: "Woodshop Series", likes: 114, views: 1690 },
        { id: "clip_seed_6", roomId: "art", userId: "usr_demo_sara", handle: "@studio_sara", title: "Slate & brass underpainting timelapse", caption: "Building texture on raw linen.", duration: "0:39", project: "Acrylic Series: Northern Current", likes: 96, views: 1120 },
        { id: "clip_seed_7", roomId: "tech", userId: "usr_demo_mikael", handle: "@mikael_builds", title: "Sound check: 1978 Pioneer SX-780 after recap", caption: "Zero hum on phono stage now!", duration: "0:31", project: "Pioneer SX-780 Restore", likes: 73, views: 880 },
        { id: "clip_seed_8", roomId: "garden", userId: "usr_demo_sara", handle: "@studio_sara", title: "Cedar raised bed corner joinery in 45 seconds", caption: "Hidden stainless screws for a clean look.", duration: "0:45", project: "Spring Garden", likes: 62, views: 720 },
        { id: "clip_seed_9", roomId: "outdoor", userId: "usr_demo_oskar", handle: "@oskar_admin", title: "Mirror finish gelcoat buffing on bow hull", caption: "2-stage compound before launching.", duration: "0:36", project: "Summer Boat Prep", likes: 81, views: 990 },
        { id: "clip_seed_10", roomId: "gaming", userId: "usr_demo_erik", handle: "@erik_watches", title: "GBA SP V5 IPS screen side-by-side comparison", caption: "Pixel grid mode looks unreal.", duration: "0:29", project: "Retro Handhelds", likes: 95, views: 1340 },
      ];

      for (const c of clips) {
        await client.query(
          `INSERT INTO short_clips (id, room_id, creator_user_id, creator_handle, title, caption, duration_text, linked_project_title, likes_count, views_count)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (id) DO NOTHING`,
          [c.id, c.roomId, c.userId, c.handle, c.title, c.caption, c.duration, c.project, c.likes, c.views]
        );
      }
    }

    // 5. Seed Marketplace Listings (if empty)
    const { rows: lstCount } = await client.query(`SELECT COUNT(*)::int AS c FROM listings`);
    if (lstCount[0].c === 0) {
      const listings = [
        { id: "lst_seed_1", roomId: "cars", type: "sell", cat: "Tools", title: "Complete tool set (Knipex + Wera)", price: 1850, loc: "Norrköping, SE", city: "Norrköping", region: "Östergötland", cond: "Like new", seller: "@mikael_builds", ownerId: "usr_demo_mikael", desc: "Used twice, original case included. Local pickup or tracked shipping." },
        { id: "lst_seed_2", roomId: "watches", type: "sell", cat: "Watches", title: "1974 Omega Seamaster Automatic", price: 8900, loc: "Malmö, SE", city: "Malmö", region: "Skåne", cond: "Serviced 2025", seller: "@erik_watches", ownerId: "usr_demo_erik", desc: "Caliber 1012 keeping +3s/day. Fresh calfskin strap and signed crown." },
        { id: "lst_seed_3", roomId: "woodworking", type: "sell", cat: "Furniture", title: "Restored Mid-Century Oak Sideboard", price: 4200, loc: "Stockholm, SE", city: "Stockholm", region: "Stockholm", cond: "Restored", seller: "@oskar_admin", ownerId: "usr_demo_oskar", desc: "Solid oak finished in raw linseed oil with original brass pulls." },
        { id: "lst_seed_4", roomId: "art", type: "sell", cat: "Art & Antiques", title: "Framed 1960s Swedish Lithograph", price: 1450, loc: "Gothenburg, SE", city: "Gothenburg", region: "Västra Götaland", cond: "Very good", seller: "@studio_sara", ownerId: "usr_demo_sara", desc: "Signed numbered edition (42/120) in solid ash frame with museum glass." },
        { id: "lst_seed_5", roomId: "tech", type: "sell", cat: "Tech & Audio", title: "Technics SL-1200MK2 Turntable", price: 6500, loc: "Uppsala, SE", city: "Uppsala", region: "Uppsala", cond: "Excellent", seller: "@mikael_builds", ownerId: "usr_demo_mikael", desc: "Serviced pitch fader, fresh Ortofon cartridge, dust cover intact." },
        { id: "lst_seed_6", roomId: "cars", type: "buy", cat: "Tools", title: "Wanted: Torque wrench 10–100 Nm", price: 900, loc: "Linköping, SE", city: "Linköping", region: "Östergötland", cond: "Calibrated", seller: "@studio_sara", ownerId: "usr_demo_sara", desc: "Looking for a clean Teng Tools or Bahco click wrench." },
      ];

      for (const l of listings) {
        await client.query(
          `INSERT INTO listings (id, room_id, type, category, title, price_sek, currency, country_code, region, city, location, condition, seller_handle, owner_user_id, description)
           VALUES ($1, $2, $3, $4, $5, $6, 'SEK', 'SE', $7, $8, $9, $10, $11, $12, $13)
           ON CONFLICT (id) DO NOTHING`,
          [l.id, l.roomId, l.type, l.cat, l.title, l.price, l.region, l.city, l.loc, l.cond, l.seller, l.ownerId, l.desc]
        );
      }
    }

    // 6. Seed starter Direct Chat for the Review & Admin test accounts
    const { rows: dtCount } = await client.query(`SELECT COUNT(*)::int AS c FROM direct_threads`);
    if (dtCount[0].c === 0) {
      const threads = [
        {
          id: "dt_seed_1",
          a: "usr_demo_erik",
          b: "usr_demo_review",
          context: "Watches & Collectibles · Omega Seamaster",
          messages: [
            { id: "dm_seed_1", sender: "usr_demo_erik", handle: "@erik_watches", body: "Welcome to The Rooms! Feel free to test real-time chat anytime." },
          ],
        },
        {
          id: "dt_seed_2",
          a: "usr_demo_mikael",
          b: "usr_demo_oskar",
          context: "Marketplace · Tool set",
          messages: [
            { id: "dm_seed_2", sender: "usr_demo_mikael", handle: "@mikael_builds", body: "Still available if you want to pick it up tonight." },
          ],
        },
      ];

      for (const dt of threads) {
        const [uA, uB] = [dt.a, dt.b].sort();
        const last = dt.messages[dt.messages.length - 1];
        await client.query(
          `INSERT INTO direct_threads (id, user_a_id, user_b_id, context_label, last_message, last_message_at)
           VALUES ($1, $2, $3, $4, $5, NOW())
           ON CONFLICT (user_a_id, user_b_id) DO NOTHING`,
          [dt.id, uA, uB, dt.context, last.body]
        );
        for (const m of dt.messages) {
          await client.query(
            `INSERT INTO direct_messages (id, thread_id, sender_user_id, sender_handle, body, is_read)
             VALUES ($1, $2, $3, $4, $5, FALSE)
             ON CONFLICT (id) DO NOTHING`,
            [m.id, dt.id, m.sender, m.handle, m.body]
          );
        }
      }
    }

    console.log("[Seed] Demo accounts and community content verified.");
  } catch (err) {
    console.error("[Seed] Error seeding demo data:", err.message);
  } finally {
    client.release();
  }
}
