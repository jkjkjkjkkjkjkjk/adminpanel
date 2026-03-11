const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const cors = require("cors");
const crypto = require("crypto");
const path = require("path");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ─── CONFIG ───────────────────────────────────────────────
const ADMIN_KEY = process.env.ADMIN_KEY || "admin-secret-change-me";
const API_KEY   = process.env.API_KEY   || "roblox-api-key-change-me";
const PORT      = process.env.PORT      || 3000;

// ─── STATE ────────────────────────────────────────────────
const servers   = new Map(); // serverId -> serverData
const commands  = new Map(); // serverId -> [pending commands]
const eventLog  = [];

function addLog(type, msg, serverId = null) {
  const entry = {
    time: new Date().toISOString(),
    type,
    msg,
    serverId,
    id: crypto.randomBytes(4).toString("hex"),
  };
  eventLog.unshift(entry);
  if (eventLog.length > 200) eventLog.pop();
  broadcast({ event: "log", data: entry });
  return entry;
}

function broadcast(payload) {
  const json = JSON.stringify(payload);
  wss.clients.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) ws.send(json);
  });
}

function broadcastState() {
  broadcast({
    event: "state",
    data: {
      servers: [...servers.values()],
      logCount: eventLog.length,
    },
  });
}

// ─── AUTH MIDDLEWARE ──────────────────────────────────────
function requireApiKey(req, res, next) {
  const key = req.headers["x-api-key"];
  if (key !== API_KEY) return res.status(401).json({ error: "Unauthorized" });
  next();
}

function requireAdminKey(req, res, next) {
  const key = req.headers["x-admin-key"] || req.body?.adminKey;
  if (key !== ADMIN_KEY) return res.status(401).json({ error: "Unauthorized" });
  next();
}

// ─── ROBLOX ENDPOINTS ─────────────────────────────────────

// Roblox server registers itself on startup
app.post("/api/server/register", requireApiKey, (req, res) => {
  const { serverId, placeId, placeName, jobId, region, maxPlayers } = req.body;
  if (!serverId) return res.status(400).json({ error: "serverId required" });

  servers.set(serverId, {
    serverId,
    placeId:    placeId    || "unknown",
    placeName:  placeName  || "Unknown Game",
    jobId:      jobId      || serverId,
    region:     region     || "auto",
    maxPlayers: maxPlayers || 20,
    players:    [],
    playerCount: 0,
    status:     "online",
    startedAt:  Date.now(),
    lastSeen:   Date.now(),
    ping:       0,
  });

  commands.set(serverId, []);

  addLog("success", `Server registered: ${placeName || serverId} (${placeId})`, serverId);
  broadcastState();

  res.json({ ok: true, serverId });
});

// Heartbeat — keeps server alive + syncs player list
app.post("/api/server/heartbeat", requireApiKey, (req, res) => {
  const { serverId, players, ping } = req.body;
  if (!serverId || !servers.has(serverId)) {
    return res.status(404).json({ error: "Server not found. Re-register." });
  }

  const srv = servers.get(serverId);
  srv.players     = players    || srv.players;
  srv.playerCount = (players || srv.players).length;
  srv.ping        = ping       || 0;
  srv.lastSeen    = Date.now();
  srv.status      = "online";

  servers.set(serverId, srv);
  broadcastState();

  // Return pending commands for this server
  const pending = commands.get(serverId) || [];
  commands.set(serverId, []);

  res.json({ ok: true, commands: pending });
});

// Roblox sends events (chat, join, leave, kick, ban, etc.)
app.post("/api/server/event", requireApiKey, (req, res) => {
  const { serverId, type, data } = req.body;
  if (!serverId) return res.status(400).json({ error: "serverId required" });

  const srv = servers.get(serverId);
  const srvName = srv ? srv.placeName : serverId;

  let msg = "";
  switch (type) {
    case "player_join":  msg = `[${srvName}] ${data?.name} joined`; break;
    case "player_leave": msg = `[${srvName}] ${data?.name} left`; break;
    case "chat":         msg = `[${srvName}] ${data?.name}: ${data?.message}`; break;
    case "kick":         msg = `[${srvName}] ${data?.name} was kicked: ${data?.reason}`; break;
    case "ban":          msg = `[${srvName}] ${data?.name} was banned: ${data?.reason}`; break;
    case "error":        msg = `[${srvName}] ERROR: ${data?.message}`; break;
    default:             msg = `[${srvName}] ${type}: ${JSON.stringify(data)}`;
  }

  addLog(type === "error" ? "error" : type === "ban" || type === "kick" ? "warn" : "info", msg, serverId);
  res.json({ ok: true });
});

// Server unregisters (shutdown)
app.post("/api/server/unregister", requireApiKey, (req, res) => {
  const { serverId } = req.body;
  if (servers.has(serverId)) {
    const srv = servers.get(serverId);
    addLog("warn", `Server offline: ${srv.placeName} (${serverId})`, serverId);
    servers.delete(serverId);
    commands.delete(serverId);
    broadcastState();
  }
  res.json({ ok: true });
});

// ─── ADMIN ENDPOINTS ──────────────────────────────────────

// Send a command to a specific server (or all)
app.post("/api/admin/command", requireAdminKey, (req, res) => {
  const { serverId, command, args } = req.body;

  if (serverId === "all") {
    let count = 0;
    servers.forEach((_, id) => {
      const q = commands.get(id) || [];
      q.push({ command, args, id: crypto.randomBytes(4).toString("hex") });
      commands.set(id, q);
      count++;
    });
    addLog("info", `Admin → ALL (${count} servers): ${command} ${args || ""}`);
    return res.json({ ok: true, queued: count });
  }

  if (!servers.has(serverId)) return res.status(404).json({ error: "Server not found" });

  const q = commands.get(serverId) || [];
  q.push({ command, args, id: crypto.randomBytes(4).toString("hex") });
  commands.set(serverId, q);

  const srv = servers.get(serverId);
  addLog("info", `Admin → ${srv.placeName}: ${command} ${args || ""}`);
  res.json({ ok: true });
});

// Get all connected servers
app.get("/api/admin/servers", requireAdminKey, (req, res) => {
  res.json({ servers: [...servers.values()] });
});

// Get event log
app.get("/api/admin/logs", requireAdminKey, (req, res) => {
  res.json({ logs: eventLog.slice(0, 100) });
});

// Kick a player from a server
app.post("/api/admin/kick", requireAdminKey, (req, res) => {
  const { serverId, playerName, reason } = req.body;
  if (!servers.has(serverId)) return res.status(404).json({ error: "Server not found" });

  const q = commands.get(serverId) || [];
  q.push({ command: "kick", args: `${playerName}|${reason || "Kicked by admin"}` });
  commands.set(serverId, q);

  addLog("warn", `Admin kicked ${playerName} from ${servers.get(serverId).placeName}: ${reason}`);
  res.json({ ok: true });
});

// Ban a player globally
app.post("/api/admin/ban", requireAdminKey, (req, res) => {
  const { serverId, playerName, reason } = req.body;

  servers.forEach((_, id) => {
    const q = commands.get(id) || [];
    q.push({ command: "ban", args: `${playerName}|${reason || "Banned by admin"}` });
    commands.set(id, q);
  });

  addLog("error", `Admin BANNED ${playerName} across all servers: ${reason}`);
  res.json({ ok: true });
});

// ─── ADMIN PANEL (served from public/) ───────────────────
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ─── WEBSOCKET ────────────────────────────────────────────
wss.on("connection", (ws, req) => {
  console.log("Admin panel connected");

  // Send initial state
  ws.send(JSON.stringify({
    event: "init",
    data: {
      servers: [...servers.values()],
      logs: eventLog.slice(0, 50),
    },
  }));

  ws.on("message", (raw) => {
    try {
      const { event, data } = JSON.parse(raw);
      if (event === "ping") ws.send(JSON.stringify({ event: "pong" }));
    } catch {}
  });

  ws.on("close", () => console.log("Admin panel disconnected"));
});

// ─── STALE SERVER CLEANUP ─────────────────────────────────
setInterval(() => {
  const now = Date.now();
  servers.forEach((srv, id) => {
    if (now - srv.lastSeen > 30000) { // 30s timeout
      srv.status = "stale";
      servers.set(id, srv);
      if (now - srv.lastSeen > 120000) { // 2min → remove
        addLog("warn", `Server timed out and removed: ${srv.placeName}`);
        servers.delete(id);
        commands.delete(id);
      }
      broadcastState();
    }
  });
}, 10000);

// ─── START ────────────────────────────────────────────────
server.listen(PORT, () => {
  console.log(`\n🎮 ROBLOX ADMIN BACKEND RUNNING`);
  console.log(`   Panel: http://localhost:${PORT}`);
  console.log(`   API Key: ${API_KEY}`);
  console.log(`   Admin Key: ${ADMIN_KEY}\n`);
});
