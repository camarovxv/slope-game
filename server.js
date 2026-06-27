const http = require("http");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

const PORT = Number(process.env.PORT || 3000);
const ARENA_W = 1600;
const ARENA_H = 900;
const GSCALE = Math.max(0.6, Math.min(2.2, ((ARENA_W + ARENA_H) / 2) / 630));
const TANK_R = 20 * GSCALE;
const TANK_SPEED = 140 * GSCALE;
const BULLET_SPEED = 480 * GSCALE;
const RAIL_SPEED = 620 * GSCALE;
const FRONT_ARC = 95 * Math.PI / 180;
const DEFLECT_ANGLE = 55 * Math.PI / 180;
const TICK = 1000 / 60;

const walls = buildWalls();
const powerupDefs = [
  { type: "BIG", color: "#ffae42", letter: "B" },
  { type: "RAIL", color: "#b46bff", letter: "R" },
  { type: "MULTI", color: "#fff066", letter: "M" },
  { type: "JUGGER", color: "#52e07a", letter: "J" },
  { type: "NITRO", color: "#5ec9ff", letter: "N" },
  { type: "OVER", color: "#6fa8ff", letter: "O" }
];

const clients = new Map();
let nextClientId = 1;
let state = newMatch();
let lastTick = Date.now();

function buildWalls() {
  const barW = 18 * GSCALE;
  const barH = 170 * GSCALE;
  const cx = ARENA_W / 2;
  const cy = ARENA_H / 2;
  const cs = 70 * GSCALE;
  return [
    { x: ARENA_W * 0.24, y: 0, w: barW, h: barH },
    { x: ARENA_W * 0.24, y: ARENA_H - barH, w: barW, h: barH },
    { x: ARENA_W * 0.76 - barW, y: 0, w: barW, h: barH },
    { x: ARENA_W * 0.76 - barW, y: ARENA_H - barH, w: barW, h: barH },
    { x: cx - cs / 2, y: cy - cs / 2, w: cs, h: cs }
  ];
}

function newMatch() {
  return {
    tanks: [
      makeTank(ARENA_W * 0.12, ARENA_H * 0.85, angleTo(ARENA_W * 0.12, ARENA_H * 0.85, ARENA_W / 2, ARENA_H / 2), 0),
      makeTank(ARENA_W * 0.88, ARENA_H * 0.15, angleTo(ARENA_W * 0.88, ARENA_H * 0.15, ARENA_W / 2, ARENA_H / 2), 1)
    ],
    bullets: [],
    particles: [],
    ricochets: [],
    powerups: [],
    powerupTimer: 2.5,
    t: 0,
    running: true,
    winner: "",
    seq: 0
  };
}

function makeTank(x, y, angle, slot) {
  return {
    x, y, angle, turret: angle, slot,
    hullHp: 100, hullMax: 100,
    shieldHp: 60, shieldMax: 60,
    lastHit: -99, regenDelay: 2, regenRate: 14,
    cooldown: 0, fireRate: 0.45,
    flash: 0, alive: true,
    bigShotTimer: 0, multishotTimer: 0, nitroTimer: 0,
    railgunReady: false, charging: false, chargeTimer: 0, chargeAngle: angle
  };
}

function defaultInput() {
  return { up: false, down: false, left: false, right: false, fire: false, mx: ARENA_W / 2, my: ARENA_H / 2, restart: false, inputSeq: 0 };
}

const server = http.createServer((req, res) => {
  const urlPath = req.url === "/" ? "/tank_wallz_prototype.html" : req.url.split("?")[0];
  const filePath = path.join(__dirname, path.normalize(urlPath));
  if (!filePath.startsWith(__dirname)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "content-type": contentType(filePath) });
    res.end(data);
  });
});

const wss = new WebSocket.Server({ server });

wss.on("connection", ws => {
  const id = nextClientId++;
  const slot = firstOpenSlot();
  const client = { id, ws, slot, input: defaultInput() };
  clients.set(ws, client);
  send(ws, { type: "hello", id, slot, arena: { w: ARENA_W, h: ARENA_H, scale: GSCALE, tankR: TANK_R }, walls });
  broadcastRoster();

  ws.on("message", raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type !== "input") return;
    client.input = {
      up: !!msg.up,
      down: !!msg.down,
      left: !!msg.left,
      right: !!msg.right,
      fire: !!msg.fire,
      mx: clamp(Number(msg.mx) || 0, 0, ARENA_W),
      my: clamp(Number(msg.my) || 0, 0, ARENA_H),
      restart: !!msg.restart,
      inputSeq: Number(msg.inputSeq) || client.input.inputSeq
    };
  });

  ws.on("close", () => {
    clients.delete(ws);
    broadcastRoster();
  });
});

function firstOpenSlot() {
  const used = new Set([...clients.values()].map(c => c.slot).filter(s => s === 0 || s === 1));
  if (!used.has(0)) return 0;
  if (!used.has(1)) return 1;
  return null;
}

function tick() {
  const now = Date.now();
  const dt = Math.min((now - lastTick) / 1000, 0.05);
  lastTick = now;
  update(dt);
  broadcast({ type: "state", ...snapshot() });
}

function update(dt) {
  if (restartRequested()) {
    state = newMatch();
    clearRestartFlags();
  }
  if (!state.running) return;
  state.t += dt;

  for (const client of clients.values()) {
    if (client.slot !== 0 && client.slot !== 1) continue;
    updateTankFromInput(state.tanks[client.slot], client.input, dt);
  }

  for (const tank of state.tanks) {
    tank.flash = Math.max(0, tank.flash - dt);
    updateCharging(tank, dt);
    decayBuffs(tank, dt);
    if (state.t - tank.lastHit > tank.regenDelay && tank.shieldHp < tank.shieldMax) {
      tank.shieldHp = Math.min(tank.shieldMax, tank.shieldHp + tank.regenRate * dt);
    }
  }

  updateBullets(dt);
  updateEffects(dt);
  updatePowerups(dt);
  state.seq += 1;
}

function updateTankFromInput(tank, input, dt) {
  if (!tank.alive) return;
  tank.turret = Math.atan2(input.my - tank.y, input.mx - tank.x);
  let rot = 0;
  if (input.left) rot -= 1;
  if (input.right) rot += 1;
  tank.angle += rot * 2.6 * (tank.nitroTimer > 0 ? 1.4 : 1) * dt;

  let throttle = 0;
  if (input.up) throttle += 1;
  if (input.down) throttle -= 1;
  moveTank(tank, throttle, dt);

  tank.cooldown = Math.max(0, tank.cooldown - dt);
  if (input.fire) fire(tank);
}

function updateBullets(dt) {
  for (let i = state.bullets.length - 1; i >= 0; i--) {
    const b = state.bullets[i];
    b.x += b.vx * dt;
    b.y += b.vy * dt;
    let dead = b.x < 0 || b.x > ARENA_W || b.y < 0 || b.y > ARENA_H;
    if (!dead) {
      for (const w of walls) {
        if (rectHitsPoint(w, b.x, b.y)) {
          dead = true;
          spawnSpark(b.x, b.y, "#888");
          break;
        }
      }
    }
    if (!dead) {
      const target = state.tanks[b.owner === 0 ? 1 : 0];
      if (target.alive && Math.hypot(b.x - target.x, b.y - target.y) < TANK_R) {
        applyHit(target, b);
        dead = true;
      }
    }
    if (dead) state.bullets.splice(i, 1);
  }
}

function updateEffects(dt) {
  for (let i = state.particles.length - 1; i >= 0; i--) {
    const p = state.particles[i];
    p.life -= dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    if (p.life <= 0) state.particles.splice(i, 1);
  }
  for (let i = state.ricochets.length - 1; i >= 0; i--) {
    const r = state.ricochets[i];
    r.x += r.vx * dt;
    r.y += r.vy * dt;
    r.life -= dt;
    if (r.life <= 0 || r.x < 0 || r.x > ARENA_W || r.y < 0 || r.y > ARENA_H) state.ricochets.splice(i, 1);
  }
}

function updatePowerups(dt) {
  state.powerupTimer -= dt;
  if (state.powerupTimer <= 0 && state.powerups.length < 3) {
    spawnPowerupSafe();
    state.powerupTimer = 7 + Math.random() * 5;
  }
  for (let i = state.powerups.length - 1; i >= 0; i--) {
    const p = state.powerups[i];
    let picked = false;
    for (const tank of state.tanks) {
      if (tank.alive && Math.hypot(tank.x - p.x, tank.y - p.y) < TANK_R + 16 * GSCALE) {
        applyPowerup(tank, p.type);
        spawnSpark(p.x, p.y, p.color);
        picked = true;
        break;
      }
    }
    if (picked) state.powerups.splice(i, 1);
  }
}

function fire(tank) {
  if (!tank.alive || tank.charging || tank.cooldown > 0) return;
  if (tank.railgunReady) {
    tank.railgunReady = false;
    tank.charging = true;
    tank.chargeTimer = 0.5;
    tank.chargeAngle = tank.turret;
    tank.cooldown = tank.fireRate;
    return;
  }
  spawnShot(tank, tank.turret, false);
  tank.cooldown = tank.fireRate;
}

function spawnShot(tank, angle, isRailgun) {
  const big = !isRailgun && tank.bigShotTimer > 0;
  const multi = !isRailgun && tank.multishotTimer > 0;
  const speed = isRailgun ? RAIL_SPEED : BULLET_SPEED;
  const dmgMult = (isRailgun ? 3.2 : (big ? 1.6 : 1)) * (multi ? 0.7 : 1);
  const sizeMult = isRailgun ? 2.3 : (big ? 1.7 : 1);

  const makeBullet = a => ({
    x: tank.x + Math.cos(a) * 28 * GSCALE,
    y: tank.y + Math.sin(a) * 28 * GSCALE,
    vx: Math.cos(a) * speed,
    vy: Math.sin(a) * speed,
    owner: tank.slot,
    dmgMult,
    sizeMult,
    railgun: isRailgun
  });

  if (multi) [-0.22, 0, 0.22].forEach(off => state.bullets.push(makeBullet(angle + off)));
  else state.bullets.push(makeBullet(angle));

  const fx = tank.x + Math.cos(angle) * 28 * GSCALE;
  const fy = tank.y + Math.sin(angle) * 28 * GSCALE;
  for (let i = 0; i < (isRailgun ? 12 : 5); i++) {
    state.particles.push({
      x: fx, y: fy,
      vx: Math.cos(angle) * 160 + (Math.random() - 0.5) * 80,
      vy: Math.sin(angle) * 160 + (Math.random() - 0.5) * 80,
      life: isRailgun ? 0.22 : 0.1,
      color: "#ffffff"
    });
  }
}

function updateCharging(tank, dt) {
  if (!tank.charging) return;
  tank.chargeTimer -= dt;
  if (tank.chargeTimer <= 0) {
    tank.charging = false;
    spawnShot(tank, tank.chargeAngle, true);
  }
}

function decayBuffs(tank, dt) {
  tank.bigShotTimer = Math.max(0, tank.bigShotTimer - dt);
  tank.multishotTimer = Math.max(0, tank.multishotTimer - dt);
  tank.nitroTimer = Math.max(0, tank.nitroTimer - dt);
}

function applyHit(tank, bullet) {
  const backAngle = Math.atan2(-bullet.vy, -bullet.vx);
  const delta = angleDiff(tank.angle, backAngle);
  const base = 22 * (bullet.dmgMult || 1);
  tank.flash = 0.15;

  if (delta <= FRONT_ARC) {
    tank.lastHit = state.t;
    const factor = Math.max(0, 1 - delta / DEFLECT_ANGLE);
    const dmg = base * factor;
    if (dmg <= 0.05) {
      spawnRicochet(tank, bullet);
      spawnSpark(bullet.x, bullet.y, "#bdeeff");
    } else if (tank.shieldHp > 0) {
      tank.shieldHp -= dmg;
      if (tank.shieldHp < 0) {
        tank.hullHp += tank.shieldHp;
        tank.shieldHp = 0;
      }
      spawnSpark(bullet.x, bullet.y, "#5ec9ff");
    } else {
      tank.hullHp -= dmg;
      spawnSpark(bullet.x, bullet.y, "#5ec9ff");
    }
  } else {
    tank.hullHp -= base;
    spawnSpark(bullet.x, bullet.y, "#ff6b4a");
  }

  if (tank.hullHp <= 0) {
    tank.hullHp = 0;
    tank.alive = false;
    state.running = false;
    state.winner = tank.slot === 0 ? "RED WINS" : "CYAN WINS";
  }
}

function spawnRicochet(tank, bullet) {
  const nx = Math.cos(tank.angle);
  const ny = Math.sin(tank.angle);
  const dot = bullet.vx * nx + bullet.vy * ny;
  state.ricochets.push({
    x: bullet.x,
    y: bullet.y,
    vx: bullet.vx - 2 * dot * nx,
    vy: bullet.vy - 2 * dot * ny,
    life: 0.35,
    color: bullet.owner === 0 ? "#4fd1c5" : "#e2543d"
  });
}

function randomOpenPoint() {
  for (let i = 0; i < 24; i++) {
    const x = 60 * GSCALE + Math.random() * (ARENA_W - 120 * GSCALE);
    const y = 60 * GSCALE + Math.random() * (ARENA_H - 120 * GSCALE);
    let ok = true;
    for (const w of walls) {
      if (rectsOverlapCircle(w, x, y, 40 * GSCALE)) {
        ok = false;
        break;
      }
    }
    if (ok && state.tanks.every(t => Math.hypot(x - t.x, y - t.y) > 90 * GSCALE)) return { x, y };
  }
  return null;
}

function spawnPowerupSafe() {
  const spot = randomOpenPoint();
  if (!spot) return;
  const def = powerupDefs[Math.floor(Math.random() * powerupDefs.length)];
  state.powerups.push({ x: spot.x, y: spot.y, type: def.type, color: def.color, letter: def.letter, bob: Math.random() * Math.PI * 2 });
}

function applyPowerup(tank, type) {
  if (type === "BIG") tank.bigShotTimer = 9;
  if (type === "RAIL") tank.railgunReady = true;
  if (type === "MULTI") tank.multishotTimer = 9;
  if (type === "JUGGER") {
    tank.hullMax = Math.min(220, tank.hullMax + 40);
    tank.hullHp = Math.min(tank.hullMax, tank.hullHp + 40);
  }
  if (type === "NITRO") tank.nitroTimer = 7;
  if (type === "OVER") {
    tank.shieldMax = Math.min(150, tank.shieldMax + 30);
    tank.shieldHp = tank.shieldMax;
  }
}

function moveTank(tank, throttle, dt) {
  if (throttle === 0) return;
  const speed = TANK_SPEED * (tank.nitroTimer > 0 ? 1.6 : 1);
  const nx = tank.x + Math.cos(tank.angle) * speed * throttle * dt;
  const ny = tank.y + Math.sin(tank.angle) * speed * throttle * dt;
  let blocked = false;
  for (const w of walls) {
    if (rectsOverlapCircle(w, nx, ny, TANK_R)) {
      blocked = true;
      break;
    }
  }
  const other = state.tanks[tank.slot === 0 ? 1 : 0];
  if (Math.hypot(nx - other.x, ny - other.y) < TANK_R * 2) blocked = true;
  if (!blocked && nx > TANK_R && nx < ARENA_W - TANK_R && ny > TANK_R && ny < ARENA_H - TANK_R) {
    tank.x = nx;
    tank.y = ny;
  }
}

function restartRequested() {
  if (state.running) return false;
  return [...clients.values()].some(c => (c.slot === 0 || c.slot === 1) && c.input.restart);
}

function clearRestartFlags() {
  for (const c of clients.values()) c.input.restart = false;
}

function snapshot() {
  const ack = {};
  for (const c of clients.values()) {
    if (c.slot === 0 || c.slot === 1) ack[c.slot] = c.input.inputSeq;
  }
  return {
    seq: state.seq,
    serverTime: Date.now(),
    running: state.running,
    winner: state.winner,
    tanks: state.tanks,
    bullets: state.bullets,
    particles: state.particles,
    ricochets: state.ricochets,
    powerups: state.powerups,
    players: [...clients.values()].filter(c => c.slot === 0 || c.slot === 1).length,
    ack
  };
}

function spawnSpark(x, y, color) {
  for (let i = 0; i < 6; i++) {
    state.particles.push({ x, y, vx: (Math.random() - 0.5) * 220, vy: (Math.random() - 0.5) * 220, life: 0.35, color });
  }
}

function rectsOverlapCircle(r, cx, cy, rad) {
  const nx = Math.max(r.x, Math.min(cx, r.x + r.w));
  const ny = Math.max(r.y, Math.min(cy, r.y + r.h));
  const dx = cx - nx;
  const dy = cy - ny;
  return dx * dx + dy * dy < rad * rad;
}

function rectHitsPoint(r, x, y) {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

function angleDiff(a, b) {
  let d = (a - b) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return Math.abs(d);
}

function angleTo(x1, y1, x2, y2) {
  return Math.atan2(y2 - y1, x2 - x1);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function broadcastRoster() {
  broadcast({ type: "roster", players: [...clients.values()].filter(c => c.slot === 0 || c.slot === 1).length });
}

function broadcast(msg) {
  const text = JSON.stringify(msg);
  for (const client of clients.values()) {
    if (client.ws.readyState === WebSocket.OPEN) client.ws.send(text);
  }
}

function send(ws, msg) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function contentType(filePath) {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  return "application/octet-stream";
}

setInterval(tick, TICK);
server.listen(PORT, () => {
  console.log(`Tank Wallz multiplayer listening on http://localhost:${PORT}`);
});
