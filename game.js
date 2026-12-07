/*
  PING-PONG PINBALL — game.js
  ---------------------------------------------------------------
  Everything that moves lives here:
    1. Setup        – canvas, constants, HUD references
    2. Table layout – walls, bumpers, slingshots, G-O-A-L rollovers
    3. Game objects – the football, the two racket flippers, the plunger
    4. Physics      – gravity, collisions (walls, circles, rotating rackets)
    5. Drawing      – football pitch, neon walls, rackets, football
    6. Input        – keyboard + touch / mouse
    7. Sound        – tiny 8-bit beeps made with the Web Audio API
    8. Main loop    – fixed-timestep update + render
  ---------------------------------------------------------------
*/

/* =============================================================
   1. SETUP
   ============================================================= */
const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const W = canvas.width;   // 400
const H = canvas.height;  // 700

// HUD elements in index.html
const hud = {
  score: document.getElementById('score'),
  balls: document.getElementById('balls'),
  multi: document.getElementById('multi'),
  hi: document.getElementById('hiscore'),
};
const overlay = document.getElementById('overlay');
const overlayTitle = document.getElementById('overlay-title');
const overlayText = document.getElementById('overlay-text');
const overlayPrompt = document.getElementById('overlay-prompt');

// Physics tuning (units: pixels and seconds)
const GRAVITY = 950;        // downward pull, px/s²  (table is "tilted")
const MAX_SPEED = 1450;     // speed cap so the ball never tunnels through walls
const STEP = 1 / 120;       // fixed physics step
const SUBSTEPS = 4;         // extra precision: 4 sub-steps per step = 1/480 s

// Lane on the right side where the ball is launched from
const LANE_LEFT = 350;      // x of the wall separating lane and playfield
const LANE_RIGHT = 380;     // outer right wall
let nightMode = false;

/* =============================================================
   2. TABLE LAYOUT
   All static geometry is stored as simple shapes:
   - segments {x1,y1,x2,y2}  -> walls, slingshot edges
   - circles  {x,y,r}        -> bumpers
   ============================================================= */
const walls = [];

// Helper: turn a list of points into connected wall segments
function addPolyline(points, extra = {}) {
  for (let i = 0; i < points.length - 1; i++) {
    walls.push({
      x1: points[i][0], y1: points[i][1],
      x2: points[i + 1][0], y2: points[i + 1][1],
      bounce: 0.5,       // how much speed is kept after hitting (0..1)
      ...extra,
    });
  }
}

// Top dome: half circle (center 200,200 radius 180) built from small segments
const dome = [];
for (let i = 0; i <= 28; i++) {
  const a = Math.PI + (i / 28) * Math.PI;           // from left (180°) to right (360°)
  dome.push([200 + 180 * Math.cos(a), 200 + 180 * Math.sin(a)]);
}
addPolyline(dome);

// Left outer wall + slope that guides the ball into the left racket
addPolyline([[20, 200], [20, 560], [118, 616]]);  // slope ends right on top of the racket handle (no pocket)
// Right playfield slope guiding the ball into the right racket
addPolyline([[LANE_LEFT, 560], [252, 616]]);
// Lane divider (ball travels up here when launched)
addPolyline([[LANE_LEFT, 235], [LANE_LEFT, 700]]);
// Outer right wall of the launch lane
addPolyline([[LANE_RIGHT, 200], [LANE_RIGHT, 700]]);

// Slingshots: triangles above the rackets. Only the long inner edge kicks.
const slingshots = [
  { pts: [[50, 450], [50, 520], [95, 555]], kickEdge: [[50, 450], [95, 555]], flash: 0 },
  { pts: [[320, 450], [320, 520], [275, 555]], kickEdge: [[320, 450], [275, 555]], flash: 0 },
];
slingshots.forEach(s => {
  // the two "dead" edges are normal walls
  addPolyline([s.pts[0], s.pts[1], s.pts[2]]);
  // the kick edge is a wall with a kick property linked back to its slingshot
  walls.push({
    x1: s.kickEdge[0][0], y1: s.kickEdge[0][1],
    x2: s.kickEdge[1][0], y2: s.kickEdge[1][1],
    bounce: 0.6, kick: 420, sling: s,
  });
});

// Round bumpers (they glow and fire the ball away)
const bumpers = [
  { x: 110, y: 255, r: 22, flash: 0 },
  { x: 245, y: 255, r: 22, flash: 0 },
  { x: 178, y: 345, r: 22, flash: 0 },
];

// G-O-A-L rollover lanes at the top. Small dividers create 4 lanes.
[97, 142, 187, 232, 277].forEach(x => addPolyline([[x, 95], [x, 135]], { bounce: 0.4 }));
const rollovers = ['H', 'E', 'Y', 'O'].map((letter, i) => ({
  letter, x: 120 + i * 45, y: 115, lit: false,
}));

/* =============================================================
   3. GAME OBJECTS
   ============================================================= */

// The football
const ball = {
  x: 0, y: 0, vx: 0, vy: 0,
  r: 9,
  spin: 0,     // rotation angle, purely visual (makes the patches roll)
};

// The two table-tennis-racket flippers.
// Each rotates around its pivot (the end of the handle).
// Angles are in radians; canvas y points down, so a positive angle tilts downward.
const RACKET_LEN = 56;     // pivot -> far edge of the blade
const HANDLE_LEN = 22;     // first part is the wooden handle
const flippers = [
  { side: 'left',  x: 115, y: 620, rest:  0.52, up: -0.52, angle:  0.52, omega: 0, pressed: false },
  { side: 'right', x: 255, y: 620, rest: Math.PI - 0.52, up: Math.PI + 0.52, angle: Math.PI - 0.52, omega: 0, pressed: false },
];

// Plunger in the launch lane: hold to pull back, release to fire
const plunger = { pull: 0, charging: false, baseY: 672 };

// Overall game state
const game = {
  state: 'title',      // 'title' | 'play' | 'paused' | 'over'
  score: 0,
  balls: 3,
  multiplier: 1,
  nextExtra: 10000,
  multExtra : 250000,
  hi: loadHiScore(),
  popups: [],          // floating "+100" texts
  banner: null,        // big centre message like "GOAL!"
};

/* =============================================================
   4. PHYSICS
   ============================================================= */
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// Put a fresh ball on the plunger
function resetBall() {
  ball.x = (LANE_LEFT + LANE_RIGHT) / 2;
  ball.y = plunger.baseY - ball.r;
  ball.vx = 0; ball.vy = 0;
}

// True when the ball is sitting in the launch lane near the plunger
function ballInLane() {
  return ball.x > LANE_LEFT && ball.y > 560;
}

// Bounce the ball off a straight segment
function collideSegment(s) {
  const dx = s.x2 - s.x1, dy = s.y2 - s.y1;
  const len2 = dx * dx + dy * dy;
  // t = how far along the segment the closest point is (0..1)
  const t = clamp(((ball.x - s.x1) * dx + (ball.y - s.y1) * dy) / len2, 0, 1);
  const cx = s.x1 + dx * t, cy = s.y1 + dy * t;
  let nx = ball.x - cx, ny = ball.y - cy;
  const d = Math.hypot(nx, ny);
  if (d === 0 || d >= ball.r) return;            // not touching

  nx /= d; ny /= d;                               // collision normal
  ball.x = cx + nx * ball.r;                      // push the ball out of the wall
  ball.y = cy + ny * ball.r;

  const vn = ball.vx * nx + ball.vy * ny;         // speed toward the wall
  if (vn < 0) {
    ball.vx -= (1 + s.bounce) * vn * nx;          // reflect
    ball.vy -= (1 + s.bounce) * vn * ny;

    // Slingshot edge: add an extra kick and score
    if (s.kick && vn < -60) {
      ball.vx += nx * s.kick;
      ball.vy += ny * s.kick;
      s.sling.flash = 0.15;
      addScore(50, ball.x, ball.y);
      beep(520, 0.06, 'square');
    }
  }
}

// Bounce off a round bumper and fire the ball away from it
function collideBumper(b) {
  let nx = ball.x - b.x, ny = ball.y - b.y;
  const d = Math.hypot(nx, ny);
  const minD = b.r + ball.r;
  if (d === 0 || d >= minD) return;

  nx /= d; ny /= d;
  ball.x = b.x + nx * minD;
  ball.y = b.y + ny * minD;

  const vn = ball.vx * nx + ball.vy * ny;
  if (vn < 0) { ball.vx -= 2 * vn * nx; ball.vy -= 2 * vn * ny; }

  // guarantee a strong push outward (the "pop" of a real bumper)
  const out = ball.vx * nx + ball.vy * ny;
  if (out < 560) { ball.vx += nx * (560 - out); ball.vy += ny * (560 - out); }

  b.flash = 0.18;
  addScore(100, b.x, b.y - b.r - 6);
  beep(330 + Math.random() * 200, 0.08, 'square');
}

// Collision with a rotating racket.
// The racket is treated as a thick line from pivot to blade tip:
// thin over the handle, thick over the blade.
function collideFlipper(f) {
  const dirX = Math.cos(f.angle), dirY = Math.sin(f.angle);
  const t = clamp((ball.x - f.x) * dirX + (ball.y - f.y) * dirY, 0, RACKET_LEN);
  const cx = f.x + dirX * t, cy = f.y + dirY * t;
  const thickness = t < HANDLE_LEN ? 5 : 12;      // handle vs blade half-width

  let nx = ball.x - cx, ny = ball.y - cy;
  const d = Math.hypot(nx, ny);
  const minD = ball.r + thickness;
  if (d === 0 || d >= minD) return;

  nx /= d; ny /= d;
  ball.x = cx + nx * minD;
  ball.y = cy + ny * minD;

  // Velocity of the racket surface at the contact point (rotation: v = ω × r)
  const surfVX = -f.omega * (cy - f.y);
  const surfVY =  f.omega * (cx - f.x);

  // Relative velocity between ball and racket surface
  const rvx = ball.vx - surfVX, rvy = ball.vy - surfVY;
  const vn = rvx * nx + rvy * ny;
  if (vn < 0) {
    const e = 0.35;                               // rubber bounciness
    ball.vx -= (1 + e) * vn * nx;
    ball.vy -= (1 + e) * vn * ny;
    if (Math.abs(f.omega) > 4) beep(180, 0.04, 'triangle', 0.04); // "pock!" of a racket hit
  }
}

// Move rackets toward their pressed / resting angle
function updateFlippers(dt) {
  for (const f of flippers) {
    const target = f.pressed ? f.up : f.rest;
    const speed = f.pressed ? 24 : 13;            // rad/s: swing up fast, fall back slower
    const prev = f.angle;
    const diff = target - f.angle;
    const stepAng = speed * dt;
    f.angle = Math.abs(diff) <= stepAng ? target : f.angle + Math.sign(diff) * stepAng;
    f.omega = (f.angle - prev) / dt;              // angular velocity, used in collisions
  }
}

// Check h-e-y-o rollovers
function checkRollovers() {
  for (const r of rollovers) {
    if (!r.lit && Math.hypot(ball.x - r.x, ball.y - r.y) < 16) {
      r.lit = true;
      addScore(250, r.x, r.y + 24);
      beep(880, 0.07, 'square');
    }
  }
  // All four letters lit -> GOAL bonus and higher multiplier
  if (rollovers.every(r => r.lit)) {
    addScore(5000, 185, 170);
    game.multiplier = Math.min(game.multiplier + 1, 5);
    game.banner = { text: 'HEYO!', life: 1.6 };
    rollovers.forEach(r => (r.lit = false));
    [523, 659, 784, 1047].forEach((f, i) => setTimeout(() => beep(f, 0.12, 'square'), i * 110));
  }
}

// One physics step: gravity -> movement -> collisions
function physicsStep(dt) {
  updateFlippers(dt);

  // Plunger pulls back while charging
  if (plunger.charging) plunger.pull = Math.min(plunger.pull + dt * 1.1, 1);
  const plungerY = plunger.baseY + plunger.pull * 26;

  const sub = dt / SUBSTEPS;
  for (let i = 0; i < SUBSTEPS; i++) {
    ball.vy += GRAVITY * sub;

    // Speed limit
    const sp = Math.hypot(ball.vx, ball.vy);
    if (sp > MAX_SPEED) { ball.vx *= MAX_SPEED / sp; ball.vy *= MAX_SPEED / sp; }

    ball.x += ball.vx * sub;
    ball.y += ball.vy * sub;

    for (const s of walls) collideSegment(s);
    for (const b of bumpers) collideBumper(b);
    for (const f of flippers) collideFlipper(f);

    // Ball resting on the plunger head
    if (ball.x > LANE_LEFT && ball.y + ball.r > plungerY) {
      ball.y = plungerY - ball.r;
      if (ball.vy > 0) ball.vy = -ball.vy * 0.2;
      ball.vx *= 0.9;
    }
  }

  // Football rolls: spin follows horizontal speed
  ball.spin += (ball.vx / ball.r) * dt;

  checkRollovers();

  // Ball fell between the rackets -> drain
  if (ball.y > H + 30) loseBall();

  // Fade effects
  bumpers.forEach(b => (b.flash = Math.max(0, b.flash - dt)));
  slingshots.forEach(s => (s.flash = Math.max(0, s.flash - dt)));
  game.popups.forEach(p => { p.life -= dt; p.y -= 30 * dt; });
  game.popups = game.popups.filter(p => p.life > 0);
  if (game.banner && (game.banner.life -= dt) <= 0) game.banner = null;
}

// Fire the plunger
function launch() {
  if (ballInLane() && plunger.pull > 0.05) {
    ball.vy = -(650 + plunger.pull * 1000);
    beep(140, 0.15, 'sawtooth', 0.05);
  }
  plunger.pull = 0;
  plunger.charging = false;
}

/* =============================================================
   SCORE / LIVES / GAME FLOW
   ============================================================= */
function addScore(points, x, y) {
  const gained = points * game.multiplier;
  game.score += gained;
  if(game.score >= game.nextExtra) {
    game.balls++;
    game.nextExtra += 10000;
    game.banner = { text: 'EXTRA BALL!', life: 2.1 };
  }
  if(game.score >= game.multExtra) {
    game.multiplier = Math.min(game.multiplier + 1, 7);
    game.multExtra += 250000;
    game.banner = { text: 'ExTRA Multiplier', life: 1.3 };

  }
  game.popups.push({ text: '+' + gained, x, y, life: 0.8 });
  updateHUD();
}

function loseBall() {
  game.balls--;
  game.multiplier = 1;
  beep(200, 0.25, 'sawtooth'); setTimeout(() => beep(120, 0.35, 'sawtooth'), 200);
  if (game.balls <= 0) {
    gameOver();
  } else {
    game.banner = { text: 'BALL LOST', life: 1.2 };
    resetBall();
  }
  updateHUD();
}

function startGame() {
  game.state = 'play';
  game.score = 0;
  game.balls = 3;
  game.multiplier = 1;
  game.popups = [];
  rollovers.forEach(r => (r.lit = false));
  resetBall();
  overlay.classList.add('hidden');
  updateHUD();
  beep(660, 0.1, 'square');
}

function gameOver() {
  game.state = 'over';
  if (game.score > game.hi) { game.hi = game.score; saveHiScore(game.hi); }
  showOverlay('GAME<br>OVER', 'Final score: ' + game.score, 'PRESS SPACE OR TAP');
}

function togglePause() {
  if (game.state === 'play') {
    game.state = 'paused';
    showOverlay('PAUSED', '', 'PRESS P TO RESUME');
  } else if (game.state === 'paused') {
    game.state = 'play';
    overlay.classList.add('hidden');
  }
}

function showOverlay(title, text, prompt) {
  overlayTitle.innerHTML = title;
  overlayText.textContent = text;
  overlayPrompt.textContent = prompt;
  overlay.classList.remove('hidden');
}

function updateHUD() {
  hud.score.textContent = game.score;
  hud.balls.textContent = Math.max(game.balls, 0);
  hud.multi.textContent = 'x' + game.multiplier;
  hud.hi.textContent = Math.max(game.hi, game.score);
}

// High score is kept in the browser. Wrapped in try/catch because
// some browsers block storage for local files or private windows.
function loadHiScore() {
  try { return parseInt(localStorage.getItem('ppp-hiscore'), 10) || 0; } catch { return 0; }
}
function saveHiScore(v) {
  try { localStorage.setItem('ppp-hiscore', String(v)); } catch { /* ignore */ }
}

/* =============================================================
   5. DRAWING
   ============================================================= */

// Football pitch background: mowed grass stripes + faint white markings
function drawPitch() {
  for (let y = 0; y < H; y += 50) {
    if(nightMode){
      ctx.fillStyle = (y / 50) % 2 ? '#130065' : '#01003f';
    } else {
      ctx.fillStyle = (y / 50) % 2 ? '#0d5a2c' : '#0f6a33';
    }
    ctx.fillRect(0, y, W, 50);
  }
  ctx.strokeStyle = 'rgba(255,255,255,0.18)';
  ctx.lineWidth = 3;
  // halfway line + centre circle
  ctx.beginPath(); ctx.moveTo(20, 400); ctx.lineTo(LANE_LEFT, 400); ctx.stroke();
  ctx.beginPath(); ctx.arc(185, 400, 45, 0, Math.PI * 2); ctx.stroke();
  // penalty box above the rackets
  ctx.strokeRect(105, 580, 160, 120);
  // penalty arc
  ctx.beginPath(); ctx.arc(185, 580, 35, Math.PI, 0); ctx.stroke();

  // launch lane gets a darker strip
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  ctx.fillRect(LANE_LEFT, 0, LANE_RIGHT - LANE_LEFT, H);
  // area outside the dome is black (outside the table)
  ctx.fillStyle = '#05050d';
  ctx.beginPath();
  ctx.moveTo(0, 0); ctx.lineTo(W, 0); ctx.lineTo(W, 200); ctx.lineTo(380, 200);
  ctx.arc(200, 200, 180, 0, Math.PI, true);
  ctx.lineTo(0, 200); ctx.closePath(); ctx.fill();
  ctx.fillRect(0, 200, 20, H);
  ctx.fillRect(380, 200, 20, H);
}

// Neon wall lines with a glow
function drawWalls() {
  ctx.save();
  ctx.strokeStyle = '#3df2ff';
  ctx.shadowColor = '#3df2ff';
  ctx.shadowBlur = 8;
  ctx.lineWidth = 4;
  ctx.lineCap = 'round';
  ctx.beginPath();
  for (const s of walls) {
    if (s.kick) continue;          // slingshot kick edges drawn separately
    ctx.moveTo(s.x1, s.y1); ctx.lineTo(s.x2, s.y2);
  }
  ctx.stroke();
  ctx.restore();
}

function drawSlingshots() {
  for (const s of slingshots) {
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(...s.pts[0]); ctx.lineTo(...s.pts[1]); ctx.lineTo(...s.pts[2]); ctx.closePath();
    ctx.fillStyle = s.flash > 0 ? '#ffe14d' : '#7a1f4a';
    ctx.fill();
    // glowing pink rubber on the kick edge
    ctx.strokeStyle = '#ff3d8b';
    ctx.shadowColor = '#ff3d8b';
    ctx.shadowBlur = s.flash > 0 ? 20 : 8;
    ctx.lineWidth = 5;
    ctx.beginPath(); ctx.moveTo(...s.kickEdge[0]); ctx.lineTo(...s.kickEdge[1]); ctx.stroke();
    ctx.restore();
  }
}

// Bumpers look like round ping-pong-table targets
function drawBumpers() {
  for (const b of bumpers) {
    const lit = b.flash > 0;
    ctx.save();
    ctx.shadowColor = lit ? '#ffe14d' : '#ff3d8b';
    ctx.shadowBlur = lit ? 25 : 10;
    ctx.fillStyle = lit ? '#ffe14d' : '#ff3d8b';
    ctx.beginPath(); ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2); ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#1a1033';
    ctx.beginPath(); ctx.arc(b.x, b.y, b.r * 0.62, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = lit ? '#fff' : '#ffe14d';
    ctx.font = '8px "Press Start 2P", monospace';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('100', b.x, b.y + 1);
    ctx.restore();
  }
}

// G-O-A-L letters: dim when off, glowing yellow when lit
function drawRollovers() {
  ctx.save();
  ctx.font = '12px "Press Start 2P", monospace';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  for (const r of rollovers) {
    ctx.shadowColor = '#ffe14d';
    ctx.shadowBlur = r.lit ? 14 : 0;
    ctx.fillStyle = r.lit ? '#ffe14d' : 'rgba(255,255,255,0.25)';
    ctx.fillText(r.letter, r.x, r.y);
  }
  ctx.restore();
}

// Draw a table tennis racket: wooden handle + red rubber blade
function drawRacket(f) {
  ctx.save();
  ctx.translate(f.x, f.y);
  ctx.rotate(f.angle);

  // Right racket is mirrored so its black/red faces match the left one
  if (f.side === 'right') ctx.scale(1, -1);

  // Handle (wood with a darker grip line)
  ctx.fillStyle = '#c8873e';
  ctx.fillRect(-2, -5, HANDLE_LEN + 4, 10);
  ctx.fillStyle = '#8a5523';
  ctx.fillRect(-2, -1, HANDLE_LEN + 4, 2);
  ctx.fillStyle = '#5a3412';
  ctx.fillRect(-4, -5, 4, 10);                    // butt of the handle

  // Blade: black edge band, then red rubber face
  const bladeCX = HANDLE_LEN + (RACKET_LEN - HANDLE_LEN) / 2;
  const rx = (RACKET_LEN - HANDLE_LEN) / 2 + 2;
  ctx.fillStyle = '#111';
  ctx.beginPath(); ctx.ellipse(bladeCX, 0, rx, 14, 0, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = f.pressed ? '#2208b6' : '#d81e2a';
  ctx.beginPath(); ctx.ellipse(bladeCX, 0, rx - 2.5, 11.5, 0, 0, Math.PI * 2); ctx.fill();
  // little white shine = retro highlight pixel
  ctx.fillStyle = 'rgba(255,255,255,0.35)';
  ctx.fillRect(bladeCX - 4, -8, 6, 3);

  ctx.restore();

  // pivot pin
  ctx.fillStyle = '#ffe14d';
  ctx.beginPath(); ctx.arc(f.x, f.y, 3, 0, Math.PI * 2); ctx.fill();
}

// Regular pentagon path helper (used for football patches)
function pentagon(cx, cy, rad, rot) {
  ctx.beginPath();
  for (let i = 0; i < 5; i++) {
    const a = rot + (i * 2 * Math.PI) / 5 - Math.PI / 2;
    const px = cx + rad * Math.cos(a), py = cy + rad * Math.sin(a);
    i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
  }
  ctx.closePath();
}

// Draw the football: white sphere, black pentagon patches, rotating with spin
function drawBall() {
  const r = ball.r;
  ctx.save();
  ctx.translate(ball.x, ball.y);

  // soft shadow on the "table"
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  ctx.beginPath(); ctx.ellipse(3, 4, r, r * 0.8, 0, 0, Math.PI * 2); ctx.fill();

  // white leather
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fill();

  // clip so outer patches are cut by the ball's edge
  ctx.clip();
  ctx.rotate(ball.spin);
  ctx.fillStyle = '#111';
  pentagon(0, 0, r * 0.4, 0); ctx.fill();          // centre patch
  for (let i = 0; i < 5; i++) {                    // 5 patches around the edge
    const a = (i * 2 * Math.PI) / 5 - Math.PI / 2;
    pentagon(Math.cos(a) * r * 1.05, Math.sin(a) * r * 1.05, r * 0.4, Math.PI);
    ctx.fill();
  }
  // seams from centre patch to edge patches
  ctx.strokeStyle = '#555';
  ctx.lineWidth = 0.8;
  for (let i = 0; i < 5; i++) {
    const a = (i * 2 * Math.PI) / 5 - Math.PI / 2 + Math.PI / 5;
    ctx.beginPath();
    ctx.moveTo(Math.cos(a) * r * 0.33, Math.sin(a) * r * 0.33);
    ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    ctx.stroke();
  }
  ctx.restore();

  // outline + highlight (drawn unrotated so light stays top-left)
  ctx.save();
  ctx.strokeStyle = '#222';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(ball.x, ball.y, r, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = 'rgba(255,255,255,0.6)';
  ctx.fillRect(ball.x - r * 0.55, ball.y - r * 0.6, 3, 2);
  ctx.restore();
}

// Plunger spring in the launch lane
function drawPlunger() {
  const x = (LANE_LEFT + LANE_RIGHT) / 2;
  const topY = plunger.baseY + plunger.pull * 26;
  ctx.save();
  // spring zig-zag
  ctx.strokeStyle = '#aaa';
  ctx.lineWidth = 2;
  ctx.beginPath();
  const coils = 6, bottom = H - 2;
  for (let i = 0; i <= coils * 2; i++) {
    const y = topY + 6 + ((bottom - topY - 6) * i) / (coils * 2);
    ctx.lineTo(x + (i % 2 ? 7 : -7), y);
  }
  ctx.stroke();
  // plunger head
  ctx.fillStyle = plunger.charging ? '#ffe14d' : '#ff3d8b';
  ctx.fillRect(LANE_LEFT + 4, topY, LANE_RIGHT - LANE_LEFT - 8, 6);
  ctx.restore();

  // power bar beside the lane while charging
  if (plunger.charging) {
    ctx.fillStyle = '#000';
    ctx.fillRect(386, 560, 8, 100);
    ctx.fillStyle = plunger.pull > 0.8 ? '#ff3d8b' : '#46ff7a';
    ctx.fillRect(386, 660 - plunger.pull * 100, 8, plunger.pull * 100);
  }
}

// Floating score text + big banners
function drawTexts() {
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '9px "Press Start 2P", monospace';
  for (const p of game.popups) {
    ctx.globalAlpha = Math.min(1, p.life * 2);
    ctx.fillStyle = '#000';
    ctx.fillText(p.text, p.x + 1, p.y + 1);
    ctx.fillStyle = '#ffe14d';
    ctx.fillText(p.text, p.x, p.y);
  }
  ctx.globalAlpha = 1;

  if (game.banner) {
    const flicker = Math.floor(game.banner.life * 8) % 2 === 0;
    ctx.font = '28px "Press Start 2P", monospace';
    ctx.shadowColor = '#ff3d8b';
    ctx.shadowBlur = 18;
    ctx.fillStyle = flicker ? '#ffe14d' : '#fff';
    ctx.fillText(game.banner.text, 185, 470);
  }

  // hint while the ball waits on the plunger
  if (game.state === 'play' && ballInLane() && !plunger.charging && Math.abs(ball.vy) < 5) {
    if (Math.floor(performance.now() / 500) % 2) {
      ctx.font = '7px "Press Start 2P", monospace';
      ctx.fillStyle = '#fff';
      ctx.shadowBlur = 0;
      ctx.fillText('HOLD SPACE', 185, 690);
    }
  }
  ctx.restore();
}

function render() {
  drawPitch();
  drawRollovers();
  drawWalls();
  drawSlingshots();
  drawBumpers();
  drawPlunger();
  flippers.forEach(drawRacket);
  if (game.state !== 'title') drawBall();
  drawTexts();
}

/* =============================================================
   6. INPUT
   ============================================================= */
function setFlipper(side, pressed) {
  const f = flippers.find(fl => fl.side === side);
  if (f && f.pressed !== pressed) {
    f.pressed = pressed;
    if (pressed && game.state === 'play') beep(240, 0.03, 'square', 0.03); // solenoid click
  }
}

// Keyboard
window.addEventListener('keydown', e => {
  if (e.repeat) return;
  switch (e.code) {
    case 'KeyZ': case 'ArrowLeft':  setFlipper('left', true); break;
    case 'KeyM': case 'ArrowRight': case 'Slash': setFlipper('right', true); break;
    case 'Space': case 'ArrowDown': case 'Enter':
      e.preventDefault();
      if (game.state === 'title' || game.state === 'over') startGame();
      else if (game.state === 'play') plunger.charging = true;
      break;
    case 'KeyR':
      startGame();
      break;
    case 'KeyN':
      nightMode = !nightMode;
      break;
    case 'KeyP': togglePause(); break;
  }
  // Classic pinball trick: flippers shift the lit G-O-A-L letters left/right
  if (game.state === 'play' && (e.code === 'KeyZ' || e.code === 'ArrowLeft')) shiftLetters(-1);
  if (game.state === 'play' && (e.code === 'KeyM' || e.code === 'ArrowRight')) shiftLetters(1);
});

window.addEventListener('keyup', e => {
  switch (e.code) {
    case 'KeyZ': case 'ArrowLeft':  setFlipper('left', false); break;
    case 'KeyM': case 'ArrowRight': case 'Slash': setFlipper('right', false); break;
    case 'Space': case 'ArrowDown': case 'Enter':
      if (plunger.charging) launch();
      break;
  }
});

// Rotate which letters are lit (lane change)
function shiftLetters(dir) {
  const states = rollovers.map(r => r.lit);
  rollovers.forEach((r, i) => (r.lit = states[(i - dir + 4) % 4]));
}

// Touch / mouse: left half = left racket, right half = right racket.
// If the ball is waiting on the plunger, holding anywhere charges the launch.
const activePointers = new Map();   // pointerId -> 'left' | 'right' | 'plunger'

canvas.addEventListener('pointerdown', e => {
  e.preventDefault();
  if (game.state === 'title' || game.state === 'over') { startGame(); return; }
  if (game.state !== 'play') return;

  if (ballInLane() && Math.abs(ball.vy) < 30) {
    plunger.charging = true;
    activePointers.set(e.pointerId, 'plunger');
  } else {
    const rect = canvas.getBoundingClientRect();
    const side = e.clientX - rect.left < rect.width / 2 ? 'left' : 'right';
    setFlipper(side, true);
    activePointers.set(e.pointerId, side);
  }
});

function releasePointer(e) {
  const what = activePointers.get(e.pointerId);
  if (!what) return;
  if (what === 'plunger') launch();
  else setFlipper(what, false);
  activePointers.delete(e.pointerId);
}
canvas.addEventListener('pointerup', releasePointer);
canvas.addEventListener('pointercancel', releasePointer);
canvas.addEventListener('pointerleave', releasePointer);

// Overlay is on top of the canvas, so it needs its own tap-to-start
overlay.addEventListener('pointerdown', () => {
  if (game.state === 'title' || game.state === 'over') startGame();
  else if (game.state === 'paused') togglePause();
});

// Auto-pause when the tab is hidden
document.addEventListener('visibilitychange', () => {
  if (document.hidden && game.state === 'play') togglePause();
});

/* =============================================================
   7. SOUND — 8-bit beeps generated on the fly (no audio files)
   ============================================================= */
let audioCtx = null;
function beep(freq, duration, type = 'square', volume = 0.05) {
  try {
    // Browsers only allow audio after a user gesture; the first key/tap creates it
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = type;
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(volume, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + duration);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + duration);
  } catch { /* sound is optional */ }
}

/* =============================================================
   8. MAIN LOOP
   Fixed timestep: physics always runs in 1/120 s chunks no matter
   the monitor's refresh rate, so the game feels the same everywhere.
   ============================================================= */
let lastTime = performance.now();
let accumulator = 0;

function loop(now) {
  const frame = Math.min((now - lastTime) / 1000, 0.05);   // cap big gaps (tab switch)
  lastTime = now;

  if (game.state === 'play') {
    accumulator += frame;
    while (accumulator >= STEP) {
      physicsStep(STEP);
      accumulator -= STEP;
    }
  } else {
    // Rackets still animate on menus so they feel alive
    updateFlippers(frame || STEP);
  }

  render();
  requestAnimationFrame(loop);
}

// Kick everything off
resetBall();
updateHUD();
requestAnimationFrame(loop);