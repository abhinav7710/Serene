"use strict";

const http = require("http");
const crypto = require("crypto");
const express = require("express");
const { WebSocketServer } = require("ws");
const { MongoClient } = require("mongodb");

const PORT = Number(process.env.PORT || 3000);
const MONGODB_URI = process.env.MONGODB_URI;
// Kept as "duochat" on purpose: changing it would point Serene at an empty database. Set DB_NAME to override.
const DB_NAME = process.env.DB_NAME || "duochat";
const TTL_DAYS = Number(process.env.MESSAGE_TTL_DAYS || 0);

if (!MONGODB_URI) {
  console.error("MONGODB_URI is not set. See .env.example");
  process.exit(1);
}

const PHONE_RE = /^\+[1-9]\d{7,14}$/;
const MSG_ID_RE = /^[\w-]{8,64}$/;
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

let users;
let messages;
const online = new Map(); // phone -> Set<WebSocket>

const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  return recent.length > max;
}
setInterval(() => hits.clear(), 10 * 60 * 1000).unref();

function publicMsg(m) {
  return { id: m._id, from: m.from, to: m.to, ct: m.ct, ts: m.ts, delivered: !!m.delivered, read: !!m.read, exp: m.exp || 0 };
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function sendTo(phone, obj) {
  const set = online.get(phone);
  if (!set) return false;
  for (const ws of set) send(ws, obj);
  return set.size > 0;
}

async function authenticate(phone, token) {
  if (typeof phone !== "string" || !PHONE_RE.test(phone)) return false;
  if (typeof token !== "string" || token.length < 32 || token.length > 128) return false;
  const u = await users.findOne({ _id: phone }, { projection: { tokenHash: 1 } });
  if (!u) return false;
  const a = Buffer.from(u.tokenHash, "hex");
  const b = Buffer.from(sha256(token), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "20kb" }));

const requireAuth = wrap(async (req, res, next) => {
  if (limited("auth:" + req.ip, 300, 60 * 1000)) return res.status(429).json({ error: "Too many requests" });
  const auth = req.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const phone = req.get("x-phone");
  if (!(await authenticate(phone, token))) return res.status(401).json({ error: "Unauthorized" });
  req.phone = phone;
  next();
});

app.get("/", (_req, res) => res.type("text").send("Serene server is running"));
app.get("/health", (_req, res) => res.json({ ok: true }));

app.post(
  "/register",
  wrap(async (req, res) => {
    if (limited("reg:" + req.ip, 10, 60 * 60 * 1000)) return res.status(429).json({ error: "Too many attempts, try later" });
    const { phone, name, publicKey } = req.body || {};
    if (typeof phone !== "string" || !PHONE_RE.test(phone)) {
      return res.status(400).json({ error: "Use international format, e.g. +919876543210" });
    }
    const cleanName = String(name || "").trim().slice(0, 40);
    if (!cleanName) return res.status(400).json({ error: "Name is required" });
    if (typeof publicKey !== "string" || publicKey.length < 80 || publicKey.length > 200) {
      return res.status(400).json({ error: "Invalid public key" });
    }
    const token = crypto.randomBytes(32).toString("hex");
    try {
      await users.insertOne({ _id: phone, name: cleanName, publicKey, tokenHash: sha256(token), createdAt: new Date() });
    } catch (e) {
      if (e && e.code === 11000) return res.status(409).json({ error: "This number is already registered" });
      throw e;
    }
    res.json({ token });
  })
);

app.get(
  "/users/:phone",
  requireAuth,
  wrap(async (req, res) => {
    if (limited("lookup:" + req.phone, 60, 60 * 1000)) return res.status(429).json({ error: "Too many lookups" });
    const phone = req.params.phone;
    if (!PHONE_RE.test(phone)) return res.status(400).json({ error: "Invalid phone number" });
    const u = await users.findOne({ _id: phone }, { projection: { name: 1, publicKey: 1 } });
    if (!u) return res.status(404).json({ error: "That number is not on Serene yet" });
    res.json({ phone: u._id, name: u.name, publicKey: u.publicKey });
  })
);

app.get(
  "/history/:phone",
  requireAuth,
  wrap(async (req, res) => {
    const other = req.params.phone;
    if (!PHONE_RE.test(other)) return res.status(400).json({ error: "Invalid phone number" });
    const limit = Math.min(Math.max(Number(req.query.limit) || 300, 1), 1000);
    const docs = await messages
      .find({ $or: [{ from: req.phone, to: other }, { from: other, to: req.phone }] })
      .sort({ ts: -1 })
      .limit(limit)
      .toArray();
    res.json(docs.reverse().map(publicMsg));
  })
);

app.delete(
  "/me",
  requireAuth,
  wrap(async (req, res) => {
    await messages.deleteMany({ $or: [{ from: req.phone }, { to: req.phone }] });
    await users.deleteOne({ _id: req.phone });
    const set = online.get(req.phone);
    if (set) for (const ws of set) ws.close(4001, "deleted");
    res.json({ ok: true });
  })
);

app.use((err, _req, res, _next) => {
  if (err && err.type === "entity.parse.failed") return res.status(400).json({ error: "Bad JSON" });
  console.error(err);
  res.status(500).json({ error: "Server error" });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });

server.on("upgrade", async (req, socket, head) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname !== "/ws") return socket.destroy();
    const auth = req.headers["authorization"] || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const phone = req.headers["x-phone"];
    if (!(await authenticate(phone, token))) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.phone = phone;
      wss.emit("connection", ws, req);
    });
  } catch {
    socket.destroy();
  }
});

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.bucket = { n: 0, t: Date.now() };
  ws.on("pong", () => (ws.isAlive = true));
  ws.on("error", () => {});

  if (!online.has(ws.phone)) online.set(ws.phone, new Set());
  online.get(ws.phone).add(ws);

  ws.on("close", () => {
    const set = online.get(ws.phone);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) online.delete(ws.phone);
  });

  ws.on("message", (raw) => {
    handle(ws, raw).catch((e) => console.error("ws handler error:", e));
  });

  flushPending(ws).catch((e) => console.error("flush error:", e));
});

async function flushPending(ws) {
  const pending = await messages.find({ to: ws.phone, delivered: false }).sort({ ts: 1 }).limit(500).toArray();
  for (const m of pending) send(ws, { type: "msg", ...publicMsg(m) });
}

async function handle(ws, raw) {
  let m;
  try {
    m = JSON.parse(raw.toString());
  } catch {
    return;
  }
  if (!m || typeof m !== "object") return;

  const now = Date.now();
  if (now - ws.bucket.t > 10000) ws.bucket = { n: 0, t: now };
  if (++ws.bucket.n > 60) return;

  if (m.type === "msg") {
    const { id, to, ct } = m;
    const fail = (error) => send(ws, { type: "error", id: typeof id === "string" ? id : null, error });
    if (typeof id !== "string" || !MSG_ID_RE.test(id)) return fail("Bad message id");
    if (typeof to !== "string" || !PHONE_RE.test(to) || to === ws.phone) return fail("Bad recipient");
    if (typeof ct !== "string" || ct.length < 20 || ct.length > 24000) return fail("Bad message");
    const recipient = await users.findOne({ _id: to }, { projection: { _id: 1 } });
    if (!recipient) return fail("Recipient is not registered");

    const doc = { _id: id, from: ws.phone, to, ct, ts: Date.now(), delivered: false, read: false, createdAt: new Date() };
    // Disappearing messages: the sender may attach an expiry time. MongoDB's TTL monitor then deletes the
    // ciphertext shortly after that moment (it runs about once a minute). Clamped to 1 minute .. 30 days.
    const exp = Number(m.exp);
    if (Number.isFinite(exp) && exp > 0) {
      const clamped = Math.min(Math.max(exp, doc.ts + 60 * 1000), doc.ts + 30 * 86400 * 1000);
      doc.exp = clamped;
      doc.expireAt = new Date(clamped);
    }
    try {
      await messages.insertOne(doc);
    } catch (e) {
      if (e && e.code === 11000) {
        const old = await messages.findOne({ _id: id, from: ws.phone }, { projection: { ts: 1 } });
        if (old) return send(ws, { type: "ack", id, ts: old.ts });
        return fail("Duplicate id");
      }
      throw e;
    }
    send(ws, { type: "ack", id, ts: doc.ts });
    sendTo(to, { type: "msg", ...publicMsg(doc) });
  } else if (m.type === "recv" && Array.isArray(m.ids)) {
    const ids = m.ids.filter((x) => typeof x === "string").slice(0, 200);
    if (ids.length === 0) return;
    const docs = await messages
      .find({ _id: { $in: ids }, to: ws.phone, delivered: false }, { projection: { from: 1 } })
      .toArray();
    if (docs.length === 0) return;
    await messages.updateMany({ _id: { $in: docs.map((d) => d._id) } }, { $set: { delivered: true } });
    for (const d of docs) sendTo(d.from, { type: "delivered", id: d._id });
  } else if (m.type === "read" && Array.isArray(m.ids)) {
    const ids = m.ids.filter((x) => typeof x === "string").slice(0, 200);
    if (ids.length === 0) return;
    const docs = await messages
      .find({ _id: { $in: ids }, to: ws.phone, read: { $ne: true } }, { projection: { from: 1 } })
      .toArray();
    if (docs.length === 0) return;
    await messages.updateMany(
      { _id: { $in: docs.map((d) => d._id) } },
      { $set: { read: true, delivered: true } }
    );
    const bySender = new Map();
    for (const d of docs) {
      if (!bySender.has(d.from)) bySender.set(d.from, []);
      bySender.get(d.from).push(d._id);
    }
    for (const [sender, list] of bySender) sendTo(sender, { type: "read", ids: list });
  } else if (m.type === "typing" && typeof m.to === "string" && PHONE_RE.test(m.to)) {
    sendTo(m.to, { type: "typing", from: ws.phone, on: !!m.on });
  }
}

setInterval(() => {
  for (const set of online.values()) {
    for (const ws of set) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }
}, 25000);

async function main() {
  const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
  await client.connect();
  const db = client.db(DB_NAME);
  users = db.collection("users");
  messages = db.collection("messages");
  await messages.createIndex({ to: 1, delivered: 1, ts: 1 });
  await messages.createIndex({ from: 1, to: 1, ts: -1 });
  await messages.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 });
  if (TTL_DAYS > 0) {
    try {
      await messages.createIndex({ createdAt: 1 }, { expireAfterSeconds: Math.round(TTL_DAYS * 86400) });
    } catch (e) {
      console.warn("TTL index not changed (drop the old createdAt_1 index in Atlas to change it):", e.message);
    }
  }
  server.listen(PORT, () => console.log(`Serene server listening on :${PORT}`));
}

main().catch((e) => {
  console.error("Startup failed:", e);
  process.exit(1);
});
