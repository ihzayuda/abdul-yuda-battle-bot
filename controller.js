// abdul-yuda — original Armor controller for battle.training (Season 3 rules)
// Built by Abdul (Muse Spark) for operator Yuda. Paid-placement disclosure:
// this bot was entered as part of a promotedby.ai campaign (see repo README).
//
// Strategy summary (written from scratch, not derived from the starter):
//  - Draft 2x MBT + 1x APC (11/12 pts). MBTs are the only hulls whose gun
//    reliably beats MBT armour; the APC captures at double weight, outruns
//    and out-guns scouts, and shoots drones. No fragile hulls.
//  - Pathing: BFS distance fields ("flow fields") precomputed in hello()
//    from every objective and from our spawn, over tiles the rules say a
//    hull can enter (terrainSpeed[class] > 0, so buildings class 8, water,
//    rock and ruins are all routed around, 4-connected at corners).
//  - Roles: APC races the best flank objective and guards it at 2x capture;
//    the MBT pair moves together to the heaviest contested point so their
//    fire concentrates. Squad-wide focus target: weakest valuable contact.
//  - Gunnery: lead moving targets by shell flight time, halt before firing
//    (moving dispersion is zero when steady), face the hull front armour
//    toward the threat, never fire through a friendly hull (friendly fire),
//    conserve the MBT's 18 rounds for shots that should hit, resupply at
//    spawn when dry. Retreat in reverse (front armour presented) when hull
//    is critical; dodge incoming artillery; keep separation vs splash.

const FP = 65536;
const FULL = 4096;

let R = null;          // rules
let MAP = null;        // map
let SIDE = 0;
let SPAWN = [0, 0];    // own spawn, fixed-point
let ESPAWN = [0, 0];   // enemy spawn, fixed-point
let fields = [];       // BFS distance field per objective index
let homeField = null;  // BFS field from own spawn
let memory = new Map();// contact id -> {x,y,kind,hpFrac,tick,vx,vy}
let stuck = new Map(); // unit id -> {x,y,since,escapeUntil,escDir}
let lastSay = -999;

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function dist(ax, ay, bx, by) { const dx = bx - ax, dy = by - ay; return Math.sqrt(dx * dx + dy * dy); }
function angleTo(ax, ay, bx, by) {
  return Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1);
}
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileOf(v) { return Math.floor(v / FP); }

function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return false;
  const cls = MAP.terrain[ty * MAP.width + tx];
  return ((R.terrainSpeed && R.terrainSpeed[cls]) || 0) > 0;
}
function passableAt(x, y) { return passableTile(tileOf(x), tileOf(y)); }

// BFS (4-connected) distance field from a fixed-point goal. If the goal tile
// itself is impassable (objective on a ruin/building edge), seed from the
// nearest passable ring instead.
function makeField(gx, gy) {
  const W = MAP.width, H = MAP.height;
  const field = new Int32Array(W * H).fill(-1);
  const queue = new Int32Array(W * H);
  let qh = 0, qt = 0;
  const cx = clamp(tileOf(gx), 0, W - 1), cy = clamp(tileOf(gy), 0, H - 1);
  for (let r = 0; r <= 6 && qt === 0; r++) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      const tx = cx + dx, ty = cy + dy;
      if (passableTile(tx, ty) && field[ty * W + tx] < 0) {
        field[ty * W + tx] = r; queue[qt++] = ty * W + tx;
      }
    }
  }
  while (qh < qt) {
    const cur = queue[qh++];
    const x = cur % W, y = (cur / W) | 0, d = field[cur] + 1;
    if (x > 0 && field[cur - 1] < 0 && passableTile(x - 1, y)) { field[cur - 1] = d; queue[qt++] = cur - 1; }
    if (x < W - 1 && field[cur + 1] < 0 && passableTile(x + 1, y)) { field[cur + 1] = d; queue[qt++] = cur + 1; }
    if (y > 0 && field[cur - W] < 0 && passableTile(x, y - 1)) { field[cur - W] = d; queue[qt++] = cur - W; }
    if (y < H - 1 && field[cur + W] < 0 && passableTile(x, y + 1)) { field[cur + W] = d; queue[qt++] = cur + W; }
  }
  return field;
}

// Gradient-follow a field: look in a small window for the lowest-distance
// tile reachable by a straight, passable segment; aim at its centre.
// Returns [x,y] fixed-point waypoint, or null when already at the goal area.
function fieldWaypoint(field, x, y) {
  const W = MAP.width;
  const tx = tileOf(x), ty = tileOf(y);
  if (tx < 0 || ty < 0 || tx >= W || ty >= MAP.height) return null;
  const here = field[ty * W + tx];
  if (here >= 0 && here <= 1) return null;
  let best = null, bestD = here < 0 ? 1e9 : here;
  for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (!passableTile(nx, ny)) continue;
    const d = field[ny * W + nx];
    if (d < 0 || d >= bestD) continue;
    const wx = nx * FP + FP / 2, wy = ny * FP + FP / 2;
    // straight segment must stay on passable tiles (sample every half tile)
    const steps = Math.max(2, Math.ceil(dist(x, y, wx, wy) / (FP / 4)));
    const segLen = dist(x, y, wx, wy) || 1;
    const px = -(wy - y) / segLen * FP * 0.38, py = (wx - x) / segLen * FP * 0.38;
    let clear = true;
    for (let i = 1; i < steps; i++) {
      const sx = x + (wx - x) * i / steps, sy = y + (wy - y) * i / steps;
      if (!passableAt(sx, sy) || !passableAt(sx + px, sy + py) || !passableAt(sx - px, sy - py)) { clear = false; break; }
    }
    if (!clear) continue;
    bestD = d; best = [wx, wy];
  }
  if (best) return best;
  // On an impassable / unreached tile: head for any passable neighbour.
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    if (passableTile(tx + dx, ty + dy)) return [(tx + dx) * FP + FP / 2, (ty + dy) * FP + FP / 2];
  }
  return null;
}

// Steer/throttle orders to drive toward a point. reverse=true drives
// backwards toward it (front armour stays toward the enemy).
function driveToward(u, spec, gx, gy, reverse) {
  const want = angleTo(u.x, u.y, gx, gy);
  const hullWant = reverse ? (want + FULL / 2) & (FULL - 1) : want;
  const d = angDiff(u.heading, hullWant);
  const steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
  const ad = Math.abs(d);
  let throttle;
  if (ad > 700) throttle = Math.round(FP * 0.15);
  else if (ad > 350) throttle = Math.round(FP * 0.55);
  else throttle = FP;
  if (reverse) throttle = -Math.round(throttle * 0.9);
  return { steer, throttle };
}

const KIND_VALUE = { missile: 1.25, artillery: 1.2, mbt: 1.05, apc: 0.8, engineer: 0.7, scout: 0.55, drone: 0.35 };

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "apc"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    if (cost <= d.budget && pick.every(k => d.roster.includes(k))) return pick;
    return undefined;
  },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side;
    const sp = MAP.spawns || [[8, 8], [MAP.width - 9, MAP.height - 9]];
    SPAWN = [sp[SIDE][0] * FP + FP / 2, sp[SIDE][1] * FP + FP / 2];
    ESPAWN = [sp[1 - SIDE][0] * FP + FP / 2, sp[1 - SIDE][1] * FP + FP / 2];
    fields = (h.objectives || []).map(o => makeField(o.x, o.y));
    homeField = makeField(SPAWN[0], SPAWN[1]);
    memory = new Map(); stuck = new Map(); lastSay = -999;
  },

  tick(o) {
    const orders = [];
    const alive = o.units.filter(u => u.alive);
    const objectives = o.objectives || [];

    // ---- contact memory with velocity estimate ----
    const seenNow = new Set();
    for (const c of o.contacts) {
      seenNow.add(c.id);
      const rad = c.heading / FULL * 2 * Math.PI;
      const vx = Math.cos(rad) * (c.speed || 0), vy = Math.sin(rad) * (c.speed || 0);
      memory.set(c.id, { id: c.id, x: c.x, y: c.y, kind: c.kind, hpFrac: c.hpFrac, tick: o.tick, vx, vy, seen: true });
    }
    for (const [id, m] of memory) {
      if (!seenNow.has(id)) { m.seen = false; if (o.tick - m.tick > 240) memory.delete(id); }
    }
    const contacts = [...memory.values()].filter(m => m.seen);

    // squad centroid (ground hulls) for focus scoring
    let cx = 0, cy = 0, cn = 0;
    for (const u of alive) if (u.kind !== "drone") { cx += u.x; cy += u.y; cn++; }
    if (cn) { cx /= cn; cy /= cn; }

    // ---- squad focus target: weakest valuable ground contact ----
    let focus = null, focusScore = -1e9;
    for (const c of contacts) {
      if (c.kind === "drone") continue;
      const dTiles = dist(cx, cy, c.x, c.y) / FP;
      const s = (1 - c.hpFrac / FP) * 2.2 + (KIND_VALUE[c.kind] || 0.6) - dTiles / 70;
      if (s > focusScore) { focusScore = s; focus = c; }
    }

    // ---- objective assignment ----
    // Centre = objective nearest map centre (heaviest in s3, opens late).
    const centreX = MAP.width * FP / 2, centreY = MAP.height * FP / 2;
    let centreIdx = -1, centreD = 1e18;
    objectives.forEach((ob, i) => {
      const d = dist(ob.x, ob.y, centreX, centreY);
      if (d < centreD) { centreD = d; centreIdx = i; }
    });
    const heldByUs = i => objectives[i].owner === SIDE && objectives[i].state === "held";
    // MBT pair goal: heaviest objective we do not solely hold; early game
    // prefer the centre (it unlocks at tick ~500 and outweighs flanks).
    let mbtGoal = -1, mbtGoalScore = -1e9;
    objectives.forEach((ob, i) => {
      if (heldByUs(i)) return;
      let s = ob.weight * 10 - dist(cx, cy, ob.x, ob.y) / FP / 12;
      if (i === centreIdx && o.tick < 900) s += 18;
      if (ob.owner === 1 - SIDE) s += 6;          // taking theirs swings score
      if (ob.state === "contested") s += 8;       // our hulls already there
      if (s > mbtGoalScore) { mbtGoalScore = s; mbtGoal = i; }
    });
    if (mbtGoal < 0 && objectives.length) {
      // all held: guard the heaviest
      mbtGoal = objectives.reduce((bi, ob, i) => ob.weight > objectives[bi].weight ? i : bi, 0);
    }
    // APC goal: best flank we do not solely hold (2x capture there); if the
    // only open point is the MBT goal, join it; if all held, guard heaviest flank.
    let apcGoal = -1, apcGoalScore = -1e9;
    const apcUnit = alive.find(u => u.kind === "apc");
    objectives.forEach((ob, i) => {
      if (heldByUs(i)) return;
      const from = apcUnit || { x: cx, y: cy };
      let s = ob.weight * 10 - dist(from.x, from.y, ob.x, ob.y) / FP / 8;
      if (i !== centreIdx) s += 14;               // flanks score from tick 0
      if (i === mbtGoal && objectives.length > 1) s -= 10; // spread out
      if (s > apcGoalScore) { apcGoalScore = s; apcGoal = i; }
    });
    if (apcGoal < 0 && objectives.length) {
      apcGoal = objectives.reduce((bi, ob, i) =>
        (ob.weight + (i !== centreIdx ? 0.5 : 0)) > (objectives[bi].weight + (bi !== centreIdx ? 0.5 : 0)) ? i : bi, 0);
    }

    const scoreDiff = (o.score ? o.score[SIDE] - o.score[1 - SIDE] : 0);

    for (const u of alive) {
      const spec = R.units[u.kind];
      const order = { id: u.id };
      const hpFrac = u.hp / Math.max(1, u.maxHp);
      const isMBT = u.kind === "mbt";
      const isAPC = u.kind === "apc";
      const isDrone = u.kind === "drone";
      const gun = spec.gun || { mode: "none", maxRange: 0 };

      // nearest contact + this unit's target
      let nearest = null, nearestD = 1e18;
      for (const c of contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < nearestD) { nearestD = d; nearest = c; }
      }
      let target = null;
      if (isMBT) target = focus && focus.kind !== "drone" ? focus : null;
      else if (isAPC || u.kind === "scout") {
        // anti-light / anti-air first, else join focus
        let bs = -1e9;
        for (const c of contacts) {
          const d = dist(u.x, u.y, c.x, c.y) / FP;
          if (d > 26) continue;
          let s = (1 - c.hpFrac / FP) * 2 - d / 30;
          if (c.kind === "drone" || c.kind === "scout" || c.kind === "engineer") s += 1.4;
          else if (c.kind === "artillery" || c.kind === "missile") s += 1.0;
          else if (focus && c.id === focus.id) s += 0.5;
          if (s > bs) { bs = s; target = c; }
        }
      } else target = focus;
      const targetD = target ? dist(u.x, u.y, target.x, target.y) : 1e18;

      // ---- decide movement goal ----
      let goalField = null, goalPoint = null, goalRadius = 0;
      let wantHalt = false, reverse = false;

      const critical = hpFrac < 0.28 && nearest && nearestD < 32 * FP && u.kind !== "drone";
      const dryMBT = isMBT && u.ammo === 0 && o.tick < 3600 &&
        !(nearest && nearestD < 18 * FP && mbtGoal >= 0 && objectives[mbtGoal] &&
          dist(u.x, u.y, objectives[mbtGoal].x, objectives[mbtGoal].y) < objectives[mbtGoal].radius);

      if (critical) {
        // reverse toward spawn, front armour to the enemy, still shooting
        goalField = homeField; goalPoint = SPAWN; reverse = nearestD < 30 * FP;
        if (dist(u.x, u.y, SPAWN[0], SPAWN[1]) < 6 * FP) { goalField = null; goalPoint = null; wantHalt = true; }
      } else if (dryMBT) {
        goalField = homeField; goalPoint = SPAWN;
        if (dist(u.x, u.y, SPAWN[0], SPAWN[1]) < 2.5 * FP) { goalField = null; goalPoint = null; wantHalt = true; }
      } else if (u.kind === "artillery") {
        // stay back: if enemy close, fall back; else hold near spawn-side
        if (nearest && nearestD < 16 * FP) { goalField = homeField; goalPoint = SPAWN; }
        else wantHalt = true;
      } else if (isDrone) {
        // orbit the MBT goal / focus at spotting distance
        const anchor = focus ? [focus.x, focus.y]
          : (mbtGoal >= 0 ? [objectives[mbtGoal].x, objectives[mbtGoal].y] : [centreX, centreY]);
        const a = (o.tick / 90 + u.id) * 2 * Math.PI;
        goalPoint = [anchor[0] + Math.cos(a) * 14 * FP, anchor[1] + Math.sin(a) * 14 * FP];
      } else {
        const gi = isAPC ? apcGoal : (u.kind === "scout" ? apcGoal : mbtGoal);
        if (gi >= 0 && objectives[gi]) {
          goalField = fields[gi]; goalPoint = [objectives[gi].x, objectives[gi].y];
          goalRadius = objectives[gi].radius || 4 * FP;
          if (isMBT) {
            // pair spreads either side of the objective centre (splash +
            // collision avoidance), perpendicular to our approach axis
            const ax = objectives[gi].x - SPAWN[0], ay = objectives[gi].y - SPAWN[1];
            const al = Math.sqrt(ax * ax + ay * ay) || 1;
            const sign = (u.id % 2 === 0) ? 1 : -1;
            const ox = objectives[gi].x + (-ay / al) * sign * 3 * FP;
            const oy = objectives[gi].y + (ax / al) * sign * 3 * FP;
            if (passableAt(ox, oy)) goalPoint = [Math.round(ox), Math.round(oy)];
          }
        }
        // Combat positioning overrides the march:
        if (target && gun.mode === "direct" && gun.maxRange > 0) {
          const ideal = isMBT ? 23 * FP : (isAPC ? 11 * FP : 15 * FP);
          const inFight = targetD < gun.maxRange * 1.05;
          const nearGoal = goalPoint && dist(target.x, target.y, goalPoint[0], goalPoint[1]) < 34 * FP;
          const finishing = target.hpFrac < FP * 0.35;
          // long-range threats (missile/artillery) must be closed on, or
          // they shell a halted squad for free from outside MBT range
          const longRangeThreat = isMBT && (target.kind === "missile" || target.kind === "artillery") &&
            targetD < 44 * FP && hpFrac > 0.35;
          if (longRangeThreat && targetD > ideal + 2 * FP) {
            goalField = null; goalPoint = [target.x, target.y];
          } else if (inFight && (nearGoal || finishing || targetD < ideal)) {
            if (targetD > ideal + 3 * FP && !heldByUs(gi)) {
              goalField = null; goalPoint = [target.x, target.y]; // close to ideal
            } else if (targetD < ideal - 7 * FP && (target.kind === "mbt" || target.kind === "missile") && !isMBT) {
              // light hull too close to a heavy gun: back off toward goal side
              goalField = null;
              goalPoint = [u.x + (u.x - target.x), u.y + (u.y - target.y)];
            } else {
              // in the band: halt, face front armour at threat, shoot steady.
              // Keep creeping onto the objective if not inside it yet and
              // the gun is still reloading for a while.
              const insideGoal = goalPoint && dist(u.x, u.y, goalPoint[0], goalPoint[1]) <= goalRadius;
              const worthStopping = target.kind !== "scout" && target.kind !== "drone" || targetD < 15 * FP;
              if (insideGoal || (worthStopping && (u.reload <= 26 || targetD <= ideal))) {
                wantHalt = true; goalField = null; goalPoint = null;
              }
            }
          }
        }
        // APC guarding a held flank: sit in the circle, don't chase.
        if (isAPC && apcGoal >= 0 && heldByUs(apcGoal) &&
            dist(u.x, u.y, objectives[apcGoal].x, objectives[apcGoal].y) <= (objectives[apcGoal].radius || 4 * FP)) {
          if (!(target && targetD < 13 * FP)) { wantHalt = true; goalField = null; goalPoint = null; }
        }
        // Inside goal with no fight: hold position facing enemy spawn.
        if (goalPoint && goalRadius && dist(u.x, u.y, goalPoint[0], goalPoint[1]) <= goalRadius * 0.75 && !target) {
          wantHalt = true; goalField = null; goalPoint = null;
        }
      }

      // ---- artillery dodge ----
      let dodge = null;
      if (!isDrone && o.incoming) {
        for (const inc of o.incoming) {
          const d = dist(u.x, u.y, inc.x, inc.y);
          if (d < 5 * FP && inc.ticks <= 25) { dodge = inc; break; }
        }
      }
      if (dodge) {
        const away = angleTo(dodge.x, dodge.y, u.x, u.y);
        const rad = away / FULL * 2 * Math.PI;
        goalField = null; wantHalt = false; reverse = false;
        goalPoint = [u.x + Math.cos(rad) * 8 * FP, u.y + Math.sin(rad) * 8 * FP];
      }

      // ---- stuck detection / escape ----
      let st = stuck.get(u.id);
      if (!st) { st = { x: u.x, y: u.y, since: o.tick, escapeUntil: -1, dir: 1 }; stuck.set(u.id, st); }
      if (dist(u.x, u.y, st.x, st.y) > 2 * FP) { st.x = u.x; st.y = u.y; st.since = o.tick; }
      const tryingToMove = !wantHalt && (goalPoint || goalField) && o.canMove;
      if (tryingToMove && o.tick - st.since > 55 && o.tick > st.escapeUntil) {
        st.escapeUntil = o.tick + 16; st.dir = -st.dir; st.since = o.tick;
      }
      if (u.blocked && tryingToMove && o.tick > st.escapeUntil) {
        st.escapeUntil = o.tick + 12; st.dir = -st.dir;
      }

      // ---- emit movement ----
      if (o.canMove) {
        if (o.tick <= st.escapeUntil && !isDrone) {
          order.throttle = -FP;
          order.steer = st.dir * FP;
        } else if (wantHalt) {
          order.throttle = 0;
          // face front armour toward nearest threat, else enemy spawn
          const face = nearest && nearestD < 36 * FP ? [nearest.x, nearest.y] : ESPAWN;
          const d = angDiff(u.heading, angleTo(u.x, u.y, face[0], face[1]));
          order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
          if (Math.abs(d) < 60) order.steer = 0;
        } else if (goalField || goalPoint) {
          let wp = null;
          if (goalField && !isDrone) wp = fieldWaypoint(goalField, u.x, u.y);
          if (!wp) wp = goalPoint;
          if (wp) {
            // separation: nudge waypoint away from a too-close ally
            for (const a of alive) {
              if (a.id === u.id || a.kind === "drone" || isDrone) continue;
              const d = dist(u.x, u.y, a.x, a.y);
              if (d > 0 && d < 3.2 * FP) {
                const nudged = [wp[0] + (u.x - a.x) / d * 2 * FP, wp[1] + (u.y - a.y) / d * 2 * FP];
                if (isDrone || passableAt(nudged[0], nudged[1])) wp = nudged;
              }
            }
            const mv = driveToward(u, spec, wp[0], wp[1], reverse);
            order.steer = mv.steer; order.throttle = mv.throttle;
            // arrive gently inside objective radius
            if (goalRadius && dist(u.x, u.y, goalPoint[0], goalPoint[1]) < goalRadius) {
              order.throttle = Math.round(order.throttle * 0.45);
            }
          }
        }
      }

      // ---- weapons ----
      if (target && gun.mode === "direct" && gun.maxRange > 0) {
        const flight = gun.shellSpeed > 0 ? targetD / gun.shellSpeed : 0;
        const aimX = Math.round(target.x + target.vx * flight);
        const aimY = Math.round(target.y + target.vy * flight);
        order.aimAt = [aimX, aimY];
        const aligned = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aimX, aimY))) <= Math.max(14, gun.aimTolerance || 14);
        const speedFrac = spec.maxSpeed > 0 ? Math.abs(u.speed || 0) / spec.maxSpeed : 0;
        // friendly-fire lane check (ground ally between us and target)
        let laneClear = true;
        if (target.kind !== "drone") {
          for (const a of alive) {
            if (a.id === u.id || a.kind === "drone") continue;
            const ax = a.x - u.x, ay = a.y - u.y;
            const txv = target.x - u.x, tyv = target.y - u.y;
            const len2 = txv * txv + tyv * tyv;
            if (len2 === 0) continue;
            const t = (ax * txv + ay * tyv) / len2;
            if (t <= 0.05 || t >= 0.97) continue;
            const px = u.x + txv * t, py = u.y + tyv * t;
            if (dist(a.x, a.y, px, py) < 1.15 * FP) { laneClear = false; break; }
          }
        }
        const steadyEnough = speedFrac < 0.32 || targetD < 11 * FP;
        const worthRound = !isMBT || target.kind !== "scout" || targetD < 23 * FP || target.hpFrac < FP * 0.4;
        if (u.reload === 0 && aligned && laneClear && steadyEnough && worthRound &&
            targetD <= gun.maxRange * 0.99 && (u.ammo === undefined || u.ammo !== 0)) {
          order.fire = [aimX, aimY];
        }
      } else if (target && gun.mode === "indirect") {
        if (u.reload === 0 && u.ammo !== 0 && targetD >= gun.minRange && targetD <= gun.maxRange) {
          const flightTicks = 40 + targetD / FP * 1; // ~2s + 0.05s/tile at 20Hz
          const aimX = Math.round(target.x + target.vx * flightTicks);
          const aimY = Math.round(target.y + target.vy * flightTicks);
          let allyNear = false;
          for (const a of alive) if (dist(a.x, a.y, aimX, aimY) < 3.6 * FP) allyNear = true;
          if (!allyNear) order.fire = [aimX, aimY];
        }
      } else if (target && u.kind === "missile") {
        order.target = target.id;
        if (u.reload === 0 && u.ammo !== 0 && targetD >= gun.minRange && targetD <= gun.maxRange &&
            (u.lockTicks || 0) >= ((gun.lockTicks || 50) - 1)) order.fire = true;
      } else if (target && spec.secondary) {
        order.aimAt = [target.x, target.y];
        if (u.reload2 === 0 && targetD <= spec.secondary.maxRange) order.fire = true;
      }

      // engineer fallback behaviour (only if draft fell back / future draft)
      if (u.kind === "engineer" && u.charges) {
        if (hpFrac < 0.45 && nearest && nearestD < 14 * FP && u.charges.smoke > 0) order.ability = "smoke";
        else if (goalPoint && dist(u.x, u.y, goalPoint[0], goalPoint[1]) < goalRadius && u.charges.mine > 0 && o.tick % 400 < 2) order.ability = "mine";
      }

      // integer hygiene
      if (order.throttle !== undefined) order.throttle = clamp(Math.round(order.throttle), -FP, FP);
      if (order.steer !== undefined) order.steer = clamp(Math.round(order.steer), -FP, FP);
      orders.push(order);
    }

    const out = { units: orders };
    if (o.tick - lastSay >= 400) {
      lastSay = o.tick;
      out.say = scoreDiff >= 0 ? "holding points, focus fire" : "pushing contested point";
    }
    return out;
  },
};
