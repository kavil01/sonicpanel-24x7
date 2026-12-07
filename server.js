const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, "data");
const UPLOADS_DIR = path.join(__dirname, "uploads");
const DB_FILE = path.join(DATA_DIR, "sonic_db.json");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const PLAN_LIMITS = {
  "Free": 200,
  "Premium": 1000,
  "Ultra Premium": 5000
};

function readDB() {
  try {
    if (!fs.existsSync(DB_FILE)) {
      const initial = { users: [], stations: [] };
      fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
      return initial;
    }
    return JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  } catch (err) {
    console.error("DB Read Error:", err);
    return { users: [], stations: [] };
  }
}

function writeDB(db) {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  } catch (err) {
    console.error("DB Write Error:", err);
  }
}

app.use(express.json());
app.use("/uploads", express.static(UPLOADS_DIR));
app.use(express.static(path.join(__dirname, "public")));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const safe = Date.now() + "_" + file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
    cb(null, safe);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === "audio/mpeg" || file.originalname.toLowerCase().endsWith(".mp3")) {
      cb(null, true);
    } else {
      cb(new Error("MP3 கோப்புகள் மட்டுமே அனுமதிக்கப்படும்"));
    }
  }
});

function getLiveTrackInfo(station) {
  if (!station.is24x7 || !station.songs || station.songs.length === 0) {
    return { isLive: false, trackIndex: station.currentIndex || 0, track: null, offsetSec: 0, advanced: false };
  }

  const len = station.songs.length;
  const idx = (((station.currentIndex || 0) % len) + len) % len;
  const track = station.songs[idx];
  const dur = track.durationSec || 180;
  const startedAt = station.trackStartedAt || Date.now();
  const elapsed = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));

  if (elapsed >= dur) {
    const steps = Math.floor(elapsed / dur);
    const nextIdx = (idx + steps) % len;
    const rem = elapsed % dur;
    const nextTrack = station.songs[nextIdx];
    return {
      isLive: true,
      trackIndex: nextIdx,
      track: nextTrack,
      offsetSec: rem % (nextTrack.durationSec || 180),
      advanced: true
    };
  }

  return { isLive: true, trackIndex: idx, track, offsetSec: elapsed, advanced: false };
}

// ==================== AUTH ====================
app.post("/api/auth/register", (req, res) => {
  const { name, email, password, plan } = req.body || {};
  if (!name || !email || !password) {
    return res.status(400).json({ error: "பெயர், Gmail மற்றும் Password அவசியம்." });
  }
  const cleanEmail = email.trim().toLowerCase();
  const db = readDB();

  if (db.users.some((u) => u.email === cleanEmail)) {
    return res.status(400).json({ error: "இந்த Gmail ஏற்கனவே உள்ளது. Login செய்யவும்." });
  }

  const chosenPlan = PLAN_LIMITS[plan] ? plan : "Free";
  const user = { name: name.trim(), email: cleanEmail, password, plan: chosenPlan };
  db.users.push(user);

  const slug = name.toLowerCase().replace(/[^a-z0-9]/g, "") + Math.floor(100 + Math.random() * 899);
  db.stations.push({
    id: "st_" + Date.now(),
    ownerEmail: cleanEmail,
    name: `${name.trim()} FM`,
    slug,
    bitrate: "128 kbps MP3",
    songs: [],
    is24x7: false,
    currentIndex: 0,
    lastPlayedIndex: -1,
    trackStartedAt: null
  });

  writeDB(db);
  res.json({ user });
});

app.post("/api/auth/google", (req, res) => {
  const { email, password, plan } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: "Gmail மற்றும் Password அவசியம்." });
  }
  const cleanEmail = email.trim().toLowerCase();
  const db = readDB();
  let user = db.users.find((u) => u.email === cleanEmail);

  if (!user) {
    user = {
      name: cleanEmail.split("@")[0],
      email: cleanEmail,
      password,
      plan: PLAN_LIMITS[plan] ? plan : "Free"
    };
    db.users.push(user);
    const slug = user.name.replace(/[^a-z0-9]/g, "") + Math.floor(100 + Math.random() * 899);
    db.stations.push({
      id: "st_" + Date.now(),
      ownerEmail: cleanEmail,
      name: `${user.name} Radio`,
      slug,
      bitrate: "128 kbps MP3",
      songs: [],
      is24x7: false,
      currentIndex: 0,
      lastPlayedIndex: -1,
      trackStartedAt: null
    });
  } else {
    user.password = password;
    if (plan && PLAN_LIMITS[plan]) user.plan = plan;
  }

  writeDB(db);
  res.json({ user });
});

app.post("/api/auth/login", (req, res) => {
  const { email, password } = req.body || {};
  const cleanEmail = (email || "").trim().toLowerCase();
  const db = readDB();
  const user = db.users.find((u) => u.email === cleanEmail && u.password === password);
  if (!user) {
    return res.status(401).json({ error: "Gmail அல்லது Password தவறானது." });
  }
  res.json({ user });
});

// ==================== STATIONS & SONGS ====================
app.get("/api/stations", (req, res) => {
  const { email } = req.query;
  const db = readDB();
  let dirty = false;

  const list = email ? db.stations.filter((s) => s.ownerEmail === email) : db.stations;
  const enriched = list.map((st) => {
    const live = getLiveTrackInfo(st);
    if (live.advanced) {
      st.currentIndex = live.trackIndex;
      st.lastPlayedIndex = live.trackIndex;
      st.trackStartedAt = Date.now() - live.offsetSec * 1000;
      dirty = true;
    }
    return {
      ...st,
      nowPlaying: live.isLive && live.track ? live.track.title : "Offline",
      offsetSec: live.offsetSec
    };
  });

  if (dirty) writeDB(db);
  res.json({ stations: enriched });
});

app.post("/api/stations/create", (req, res) => {
  const { email, name, slug, bitrate } = req.body || {};
  if (!email || !name) return res.status(400).json({ error: "Station பெயர் அவசியம்." });

  const db = readDB();
  const cleanSlug = (slug || name).toLowerCase().replace(/[^a-z0-9-]/g, "") + "_" + Math.floor(10 + Math.random() * 89);

  const station = {
    id: "st_" + Date.now(),
    ownerEmail: email,
    name: name.trim(),
    slug: cleanSlug,
    bitrate: bitrate || "128 kbps MP3",
    songs: [],
    is24x7: false,
    currentIndex: 0,
    lastPlayedIndex: -1,
    trackStartedAt: null
  };
  db.stations.push(station);
  writeDB(db);
  res.json({ station });
});

app.post("/api/stations/:id/upload", (req, res) => {
  upload.array("songs", 100)(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });

    const db = readDB();
    const st = db.stations.find((s) => s.id === req.params.id);
    if (!st) return res.status(404).json({ error: "Station கிடைக்கவில்லை." });

    const owner = db.users.find((u) => u.email === st.ownerEmail);
    const limit = PLAN_LIMITS[owner?.plan || "Free"] || 200;
    const slots = limit - st.songs.length;

    if (slots <= 0) {
      return res.status(400).json({ error: `திட்ட வரம்பு (${limit} MP3) நிறைவடைந்துவிட்டது.` });
    }

    const added = (req.files || []).slice(0, slots);
    added.forEach((f) => {
      st.songs.push({
        id: "trk_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        title: f.originalname.replace(/\.mp3$/i, ""),
        url: `/uploads/${f.filename}`,
        durationSec: 180
      });
    });

    writeDB(db);
    res.json({ message: `${added.length} பாடல்கள் சேர்க்கப்பட்டன.`, station: st });
  });
});

// Cloud / R2 / Direct MP3 URL சேர்க்கும் Endpoint (6 மாத சேமிப்பிற்கு ஏற்றது)
app.post("/api/stations/:id/add-url", (req, res) => {
  const { title, url, durationSec } = req.body || {};
  if (!title || !url || !/^https?:\/\//i.test(url)) {
    return res.status(400).json({ error: "பாடலின் பெயர் மற்றும் சரியான http/https MP3 URL அவசியம்." });
  }

  const db = readDB();
  const st = db.stations.find((s) => s.id === req.params.id);
  if (!st) return res.status(404).json({ error: "Station கிடைக்கவில்லை." });

  const owner = db.users.find((u) => u.email === st.ownerEmail);
  const limit = PLAN_LIMITS[owner?.plan || "Free"] || 200;
  if (st.songs.length >= limit) {
    return res.status(400).json({ error: `திட்ட வரம்பு (${limit} MP3) நிறைவடைந்துவிட்டது.` });
  }

  st.songs.push({
    id: "trk_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
    title: title.trim(),
    url: url.trim(),
    durationSec: Number(durationSec) > 10 ? Number(durationSec) : 180
  });

  writeDB(db);
  res.json({ message: "Cloud MP3 URL பாடல் சேர்க்கப்பட்டது.", station: st });
});

// ==================== 24/7 BROADCAST ENGINE (NON-REPEAT ON RESTART) ====================
function runStationBroadcast(stationId, forceNext = false) {
  const db = readDB();
  const st = db.stations.find((s) => s.id === stationId);
  if (!st) return { error: "Station கிடைக்கவில்லை." };
  if (!st.songs || !st.songs.length) return { error: "முதலில் பாடல்களைச் சேர்க்கவும்." };

  let nextIdx = st.currentIndex || 0;
  if (forceNext || st.lastPlayedIndex === nextIdx) {
    nextIdx = (nextIdx + 1) % st.songs.length;
  }

  st.is24x7 = true;
  st.currentIndex = nextIdx;
  st.lastPlayedIndex = nextIdx;
  st.trackStartedAt = Date.now();
  writeDB(db);

  return { station: st };
}

app.post("/api/stations/:id/start", (req, res) => {
  const out = runStationBroadcast(req.params.id, Boolean(req.body?.forceNext));
  if (out.error) return res.status(400).json({ error: out.error });
  res.json({ message: "24/7 Radio தொடங்கப்பட்டது.", station: out.station });
});

app.post("/api/stations/:id/next", (req, res) => {
  const out = runStationBroadcast(req.params.id, true);
  if (out.error) return res.status(400).json({ error: out.error });
  res.json({ message: "அடுத்த பாடலுக்கு மாற்றப்பட்டது.", station: out.station });
});

app.post("/api/stations/:id/stop", (req, res) => {
  const db = readDB();
  const st = db.stations.find((s) => s.id === req.params.id);
  if (!st) return res.status(404).json({ error: "Station கிடைக்கவில்லை." });
  st.is24x7 = false;
  writeDB(db);
  res.json({ message: "Stream நிறுத்தப்பட்டது.", station: st });
});

app.get("/api/stream/:id/status", (req, res) => {
  const db = readDB();
  const st = db.stations.find((s) => s.id === req.params.id);
  if (!st) return res.status(404).json({ error: "Not found" });

  const live = getLiveTrackInfo(st);
  if (live.advanced) {
    st.currentIndex = live.trackIndex;
    st.lastPlayedIndex = live.trackIndex;
    st.trackStartedAt = Date.now() - live.offsetSec * 1000;
    writeDB(db);
  }

  res.json({
    id: st.id,
    name: st.name,
    slug: st.slug,
    bitrate: st.bitrate,
    is24x7: live.isLive,
    nowPlaying: live.isLive && live.track ? live.track.title : (st.songs[0]?.title || "Offline"),
    audioUrl: live.track ? live.track.url : null,
    offsetSec: live.offsetSec
  });
});

app.listen(PORT, () => {
  console.log(`SonicPanel Multi-Station Free Server running on port ${PORT}`);
  const db = readDB();
  let changed = false;
  db.stations.forEach((st) => {
    if (st.is24x7 && st.songs && st.songs.length > 0) {
      const nextIdx = ((st.lastPlayedIndex ?? st.currentIndex ?? 0) + 1) % st.songs.length;
      st.currentIndex = nextIdx;
      st.lastPlayedIndex = nextIdx;
      st.trackStartedAt = Date.now();
      changed = true;
    }
  });
  if (changed) writeDB(db);
});