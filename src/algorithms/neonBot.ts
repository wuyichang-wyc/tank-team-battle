import {
  angleDiff,
  dist,
  findTacticalPath,
  getTileAt,
  isBulletBlockingTile,
  isCircleWalkable,
  isDestructibleTile,
  isPassableTile,
  normalize,
  raycastBulletWalls,
  tileCenter,
  worldToTile,
  wrapAngle,
} from './helpers';
import type {
  AlgorithmContext,
  BulletView,
  MapView,
  PowerUpView,
  TankAlgorithm,
  TankClassId,
  TankCommand,
  TankController,
  TankObservation,
  TankView,
  TileKind,
  Vec2,
} from './sdk';

// ============================================================================
// Class Doctrines & Physics Helpers
// ============================================================================

interface ClassProfile {
  brawlDist: number;
  idealDist: number;
  kiteMinDist: number;
  brickCostMult: number;
  reinforcedCostMult: number;
  coverPeek: boolean;
  lootBias: number;
  flankAngle: number; // Preferred angular sector offset (rad) in team crossfire
}

const CLASS_PROFILES: Record<TankClassId, ClassProfile> = {
  assault: {
    brawlDist: 84,
    idealDist: 160,
    kiteMinDist: 148,
    brickCostMult: 2.3,
    reinforcedCostMult: 4.2,
    coverPeek: false,
    lootBias: 1.18,
    flankAngle: 0.68,
  },
  heavy: {
    brawlDist: 76,
    idealDist: 118,
    kiteMinDist: 112,
    brickCostMult: 1.35,
    reinforcedCostMult: 1.85,
    coverPeek: false,
    lootBias: 1.12,
    flankAngle: 0.14,
  },
  sniper: {
    brawlDist: 165,
    idealDist: 300,
    kiteMinDist: 255,
    brickCostMult: 3.4,
    reinforcedCostMult: 6.2,
    coverPeek: true,
    lootBias: 1.18,
    flankAngle: 0.42,
  },
  scout: {
    brawlDist: 64,
    idealDist: 115,
    kiteMinDist: 125,
    brickCostMult: 5.0,
    reinforcedCostMult: 9.0,
    coverPeek: false,
    lootBias: 1.45,
    flankAngle: 1.25,
  },
  demolisher: {
    brawlDist: 74,
    idealDist: 145,
    kiteMinDist: 135,
    brickCostMult: 1.2,
    reinforcedCostMult: 1.75,
    coverPeek: false,
    lootBias: 1.12,
    flankAngle: 0.72,
  },
};

// Precomputed 24 unit directions + stationary (0,0) for velocity-space steering
const STEER_DIRS: ReadonlyArray<Vec2> = (() => {
  const dirs: Vec2[] = [{ x: 0, y: 0 }];
  const N = 24;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2;
    dirs.push({ x: Math.cos(a), y: Math.sin(a) });
  }
  return dirs;
})();

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function rotateToward(current: number, target: number, maxStep: number): number {
  const diff = angleDiff(current, target);
  if (Math.abs(diff) <= maxStep) return wrapAngle(target);
  return wrapAngle(current + Math.sign(diff) * maxStep);
}

/**
 * Exact mirror of MapGrid.resolveCirclePosition for accurate wall-slide prediction.
 */
function resolveCirclePos(map: MapView, x: number, y: number, radius: number): Vec2 {
  let px = clamp(x, radius, map.width - radius);
  let py = clamp(y, radius, map.height - radius);
  const rSq = radius * radius;
  const ts = map.tileSize;
  const cols = map.cols;
  const rows = map.rows;
  const tiles = map.tiles;

  for (let iter = 0; iter < 2; iter++) {
    let pushed = false;
    const minCol = Math.max(0, Math.floor((px - radius) / ts));
    const maxCol = Math.min(cols - 1, Math.floor((px + radius) / ts));
    const minRow = Math.max(0, Math.floor((py - radius) / ts));
    const maxRow = Math.min(rows - 1, Math.floor((py + radius) / ts));

    for (let row = minRow; row <= maxRow; row++) {
      const rowOff = row * cols;
      for (let col = minCol; col <= maxCol; col++) {
        if (isPassableTile(tiles[rowOff + col])) continue;
        const rx0 = col * ts;
        const ry0 = row * ts;
        const rx1 = rx0 + ts;
        const ry1 = ry0 + ts;
        const cx = clamp(px, rx0, rx1);
        const cy = clamp(py, ry0, ry1);
        const dx = px - cx;
        const dy = py - cy;
        const dSq = dx * dx + dy * dy;
        if (dSq < rSq) {
          pushed = true;
          if (dSq > 1e-6) {
            const d = Math.sqrt(dSq);
            const overlap = radius - d + 0.01;
            px += (dx / d) * overlap;
            py += (dy / d) * overlap;
          } else {
            const dL = Math.abs(px - rx0);
            const dR = Math.abs(rx1 - px);
            const dT = Math.abs(py - ry0);
            const dB = Math.abs(ry1 - py);
            const m = Math.min(dL, dR, dT, dB);
            if (m === dL) px = rx0 - radius - 0.01;
            else if (m === dR) px = rx1 + radius + 0.01;
            else if (m === dT) py = ry0 - radius - 0.01;
            else py = ry1 + radius + 0.01;
          }
        }
      }
    }
    px = clamp(px, radius, map.width - radius);
    py = clamp(py, radius, map.height - radius);
    if (!pushed) break;
  }
  return { x: px, y: py };
}

function getTerrainSpeedMult(obs: TankObservation, x: number, y: number): number {
  const { map, rules } = obs;
  const col = clamp(Math.floor(x / map.tileSize), 0, map.cols - 1);
  const row = clamp(Math.floor(y / map.tileSize), 0, map.rows - 1);
  const k = map.tiles[row * map.cols + col];
  if (k === 'road') return rules.balance.terrain.roadSpeedMult;
  if (k === 'mud') return rules.balance.terrain.mudSpeedMult;
  return 1.0;
}

function countNearbySolidTiles(map: MapView, x: number, y: number): number {
  const ts = map.tileSize;
  const c = Math.floor(x / ts);
  const r = Math.floor(y / ts);
  let count = 0;
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (dc === 0 && dr === 0) continue;
      if (!isPassableTile(getTileAt(map, c + dc, r + dr))) count++;
    }
  }
  return count;
}

function computeUnavoidableDist(
  bulletSpeed: number,
  bulletRadius: number,
  targetRadius: number,
  targetMoveSpeed: number,
  shooterRadius: number,
): number {
  const dodgeTime = (targetRadius + bulletRadius) / Math.max(30, targetMoveSpeed);
  return bulletSpeed * dodgeTime + shooterRadius * 0.55;
}

function segmentRelativeCPA(
  ax: number,
  ay: number,
  avx: number,
  avy: number,
  bx: number,
  by: number,
  bvx: number,
  bvy: number,
  duration: number,
): { distSq: number; dt: number } {
  const rx = ax - bx;
  const ry = ay - by;
  if (duration <= 1e-6) {
    return { distSq: rx * rx + ry * ry, dt: 0 };
  }
  const rvx = avx - bvx;
  const rvy = avy - bvy;
  const rvSq = rvx * rvx + rvy * rvy;
  let dt = 0;
  if (rvSq > 1e-6) {
    dt = clamp(-(rx * rvx + ry * rvy) / rvSq, 0, duration);
  }
  const cx = rx + rvx * dt;
  const cy = ry + rvy * dt;
  return { distSq: cx * cx + cy * cy, dt };
}

// ============================================================================
// Shared Team Intelligence Blackboard (computed ONCE per tick per team)
// ============================================================================

interface EnemyTrack {
  id: string;
  avgVx: number;
  avgVy: number;
  lastVx: number;
  lastVy: number;
  jitter: number;
  lastTick: number;
}

interface TracedBullet {
  bullet: BulletView;
  dirX: number;
  dirY: number;
  maxTime: number;
  hitsWall: boolean;
  impactX: number;
  impactY: number;
}

interface EnemyTeamCluster {
  teamId: string;
  count: number;
  totalHp: number;
  cx: number;
  cy: number;
}

interface AllyAimRay {
  tankId: string;
  x: number;
  y: number;
  dx: number;
  dy: number;
  dist: number;
  tick: number;
}

interface TeamIntel {
  lastTick: number;
  enemyTracks: Map<string, EnemyTrack>;
  tracedBullets: TracedBullet[];
  enemyTeams: EnemyTeamCluster[];
  isFFA: boolean;
  hasEnemyDemolisher: boolean;
  teamCentroid: Vec2;
  teamFrontline: Vec2;
  teamTotalHp: number;
  enemyTotalHp: number;
  powerUpAssignments: Map<string, { powerUp: PowerUpView; eta: number; urgent: boolean }>;
  focusTargetId: string | null;
  slotIndexByTank: Map<string, number>;
  allyAimRays: Map<string, AllyAimRay>;
  ffaSafeAnchor: Vec2;
  lastAliveTotal: number;
  stagnationTicks: number;
}

function getOrUpdateTeamIntel(obs: TankObservation, teamMemory: Map<string, unknown>): TeamIntel {
  let intel = teamMemory.get('neon_v3_intel') as TeamIntel | undefined;
  if (!intel) {
    intel = {
      lastTick: -1,
      enemyTracks: new Map(),
      tracedBullets: [],
      enemyTeams: [],
      isFFA: false,
      hasEnemyDemolisher: false,
      teamCentroid: { x: obs.self.x, y: obs.self.y },
      teamFrontline: { x: obs.self.x, y: obs.self.y },
      teamTotalHp: obs.self.hp,
      enemyTotalHp: 0,
      powerUpAssignments: new Map(),
      focusTargetId: null,
      slotIndexByTank: new Map(),
      allyAimRays: new Map(),
      ffaSafeAnchor: { x: obs.self.x, y: obs.self.y },
      lastAliveTotal: obs.teammates.length + obs.enemies.length + 1,
      stagnationTicks: 0,
    };
    teamMemory.set('neon_v3_intel', intel);
  }

  if (intel.lastTick === obs.tick) {
    return intel;
  }
  intel.lastTick = obs.tick;

  const { self, teammates, enemies, bullets, powerUps, map, rules } = obs;
  const allAllies: TankView[] = [self, ...teammates.filter((t) => t.alive)];
  allAllies.sort((a, b) => a.id.localeCompare(b.id));

  const totalAlive = allAllies.length + enemies.length;
  if (totalAlive < intel.lastAliveTotal) {
    intel.lastAliveTotal = totalAlive;
    intel.stagnationTicks = 0;
  } else {
    intel.stagnationTicks++;
  }

  for (const [tid, ray] of intel.allyAimRays) {
    if (obs.tick - ray.tick > 3) intel.allyAimRays.delete(tid);
  }

  intel.slotIndexByTank.clear();
  for (let i = 0; i < allAllies.length; i++) {
    intel.slotIndexByTank.set(allAllies[i].id, i);
  }

  // 1. Update enemy velocity tracks & jitter scores
  const aliveEnemyIds = new Set<string>();
  let hasEnemyDemo = false;
  for (const e of enemies) {
    if (!e.alive) continue;
    aliveEnemyIds.add(e.id);
    if (e.tankClass === 'demolisher') hasEnemyDemo = true;
    const tr = intel.enemyTracks.get(e.id);
    if (!tr || obs.tick - tr.lastTick > 10) {
      intel.enemyTracks.set(e.id, {
        id: e.id,
        avgVx: e.vx,
        avgVy: e.vy,
        lastVx: e.vx,
        lastVy: e.vy,
        jitter: 0,
        lastTick: obs.tick,
      });
    } else {
      const prevSpd = Math.hypot(tr.lastVx, tr.lastVy);
      const curSpd = Math.hypot(e.vx, e.vy);
      let flipSignal = 0;
      if (prevSpd > 20 && curSpd > 20) {
        const cos = (tr.lastVx * e.vx + tr.lastVy * e.vy) / (prevSpd * curSpd);
        if (cos < 0.35) flipSignal = (0.35 - cos) * 0.9;
      } else if (Math.abs(curSpd - prevSpd) > 65) {
        flipSignal = 0.25;
      }
      tr.jitter = clamp(tr.jitter * 0.92 + flipSignal, 0, 1);
      const alpha = tr.jitter > 0.35 ? 0.25 : 0.45;
      tr.avgVx = tr.avgVx * (1 - alpha) + e.vx * alpha;
      tr.avgVy = tr.avgVy * (1 - alpha) + e.vy * alpha;
      tr.lastVx = e.vx;
      tr.lastVy = e.vy;
      tr.lastTick = obs.tick;
    }
  }
  intel.hasEnemyDemolisher = hasEnemyDemo;
  for (const id of intel.enemyTracks.keys()) {
    if (!aliveEnemyIds.has(id)) intel.enemyTracks.delete(id);
  }

  // 2. Enemy team clustering (detect FFA vs 2-team!)
  const teamMap = new Map<string, EnemyTeamCluster>();
  let enemyTotalHp = 0;
  for (const e of enemies) {
    if (!e.alive) continue;
    const ehp = e.hp + e.shield;
    enemyTotalHp += ehp;
    let c = teamMap.get(e.teamId);
    if (!c) {
      c = { teamId: e.teamId, count: 0, totalHp: 0, cx: 0, cy: 0 };
      teamMap.set(e.teamId, c);
    }
    c.count++;
    c.totalHp += ehp;
    c.cx += e.x;
    c.cy += e.y;
  }
  intel.enemyTeams = [];
  for (const c of teamMap.values()) {
    c.cx /= c.count;
    c.cy /= c.count;
    intel.enemyTeams.push(c);
  }
  intel.isFFA = intel.enemyTeams.length >= 2;
  intel.enemyTotalHp = enemyTotalHp;

  // 3. Team centroid & frontline anchor
  let sumX = 0;
  let sumY = 0;
  let fSumX = 0;
  let fSumY = 0;
  let fW = 0;
  let teamTotalHp = 0;
  for (const a of allAllies) {
    sumX += a.x;
    sumY += a.y;
    teamTotalHp += a.hp + a.shield;
    const w =
      a.tankClass === 'heavy'
        ? 2.2
        : a.tankClass === 'assault'
          ? 1.5
          : a.tankClass === 'demolisher'
            ? 1.2
            : 0.6;
    fSumX += a.x * w;
    fSumY += a.y * w;
    fW += w;
  }
  intel.teamCentroid = { x: sumX / allAllies.length, y: sumY / allAllies.length };
  intel.teamFrontline = { x: fSumX / Math.max(0.1, fW), y: fSumY / Math.max(0.1, fW) };
  intel.teamTotalHp = teamTotalHp;

  // 3b. Compute Safest Quadrant Anchor for FFA (every 15 ticks or first tick)
  if (intel.isFFA && (obs.tick % 15 === 1 || obs.tick <= 2)) {
    intel.ffaSafeAnchor = computeFFASafeAnchor(obs, intel);
  }

  // 4. Pre-trace all bullets against map walls ONCE per tick!
  intel.tracedBullets = [];
  for (const b of bullets) {
    const spd = Math.max(1, b.speed);
    const dirX = b.vx / spd;
    const dirY = b.vy / spd;
    const remDist = Math.max(0, b.remainingRange);
    const endX = b.x + dirX * remDist;
    const endY = b.y + dirY * remDist;
    const hit = raycastBulletWalls(map, b.x, b.y, endX, endY, b.radius);
    const travelDist = hit.blocked ? hit.distance : remDist;
    intel.tracedBullets.push({
      bullet: b,
      dirX,
      dirY,
      maxTime: travelDist / spd,
      hitsWall: hit.blocked,
      impactX: hit.blocked ? hit.hitX : endX,
      impactY: hit.blocked ? hit.hitY : endY,
    });
  }

  // 5. Team Focus Target selection
  let bestFocusId: string | null = null;
  let bestFocusScore = -Infinity;
  for (const e of enemies) {
    if (!e.alive) continue;
    let dSum = 0;
    let losCount = 0;
    for (const a of allAllies) {
      const d = dist(a.x, a.y, e.x, e.y);
      dSum += d;
      if (d < rules.balance.classes[a.tankClass].bulletRange * 1.1) {
        const w = raycastBulletWalls(map, a.x, a.y, e.x, e.y, 4);
        if (!w.blocked) losCount++;
      }
    }
    const avgD = dSum / allAllies.length;
    const hpFrac = (e.hp + e.shield) / Math.max(1, e.maxHp);
    let score = (1 - clamp(hpFrac, 0, 1.3)) * 280 + losCount * 95 - avgD * 0.28;
    score += Math.max(0, 140 - (e.hp + e.shield)) * 1.1;
    if (e.tankClass === 'sniper' || e.tankClass === 'scout') score += 40;
    if (score > bestFocusScore) {
      bestFocusScore = score;
      bestFocusId = e.id;
    }
  }
  intel.focusTargetId = bestFocusId;

  // 6. Coordinated Team Power-Up Assignment
  intel.powerUpAssignments.clear();
  if (powerUps.length > 0) {
    interface CandAssign {
      tankId: string;
      powerUp: PowerUpView;
      eta: number;
      score: number;
      urgent: boolean;
    }
    const cands: CandAssign[] = [];

    for (const p of powerUps) {
      if (!p.ready && p.spawnEta > 2.4) continue;
      if (
        map.safeZone.active &&
        dist(p.x, p.y, map.safeZone.cx, map.safeZone.cy) > map.safeZone.currentRadius - 22
      ) {
        continue;
      }

      let minEnemyEta = Infinity;
      let nearestEnemyWounded = false;
      let enemiesNearPU = 0;
      for (const e of enemies) {
        if (!e.alive) continue;
        const dE = dist(e.x, e.y, p.x, p.y);
        if (dE < 220) enemiesNearPU++;
        const eSpd = rules.balance.classes[e.tankClass].moveSpeed;
        const eEta = dE / Math.max(50, eSpd);
        if (eEta < minEnemyEta) {
          minEnemyEta = eEta;
          nearestEnemyWounded = e.hp < e.maxHp * 0.85;
        }
      }

      // In FFA (3+ teams), NEVER suicide into a contested power-up surrounded by 2+ enemies!
      if (intel.isFFA && enemiesNearPU >= 2) continue;

      for (const a of allAllies) {
        const clsStats = rules.balance.classes[a.tankClass];
        const moveSpd = a.id === self.id ? self.effectiveMoveSpeed : clsStats.moveSpeed;
        const d = dist(a.x, a.y, p.x, p.y);
        const eta = d / Math.max(50, moveSpd);
        const effectiveEta = Math.max(eta, p.spawnEta);
        if (eta > (intel.isFFA ? 5.4 : 9.0)) continue;

        if (minEnemyEta + 1.3 < eta && d > 210) continue;
        // In FFA, only claim power-ups we clearly win the race to!
        if (intel.isFFA && minEnemyEta < eta + 0.45 && d > 140) continue;

        const hpFrac = a.hp / Math.max(1, a.maxHp);
        let value = 0;
        switch (p.kind) {
          case 'repair': {
            const missing = 1 - hpFrac;
            if (missing >= 0.08) {
              value = 1.5 + missing * 3.5 + (a.tankClass === 'heavy' ? 0.35 : 0);
            } else if (!intel.isFFA && nearestEnemyWounded && minEnemyEta < eta + 3.2) {
              value = 1.35;
            } else if (allAllies.length === 1 && minEnemyEta < 5.0) {
              value = 0.85;
            } else {
              continue;
            }
            break;
          }
          case 'shield':
            value =
              a.shield > 30
                ? 0.8
                : 2.2 + (1 - hpFrac) * 1.1 + (a.tankClass === 'sniper' || a.tankClass === 'scout' ? 0.35 : 0);
            break;
          case 'overclock':
            value =
              2.1 +
              (a.tankClass === 'sniper' || a.tankClass === 'assault' || a.tankClass === 'scout'
                ? 0.35
                : 0);
            break;
          case 'turbo':
            value = 2.0 + (a.tankClass === 'heavy' || a.tankClass === 'demolisher' ? 0.55 : 0.15);
            break;
          case 'ap_rounds':
            value = 2.0 + (a.tankClass === 'sniper' || a.tankClass === 'heavy' ? 0.35 : 0);
            break;
        }

        const racingEnemy = !intel.isFFA && minEnemyEta < eta + 2.2 && minEnemyEta > eta - 1.1;
        if (racingEnemy) value *= 1.35;

        let alliesNearPU = 0;
        for (const al of allAllies) {
          if (dist(al.x, al.y, p.x, p.y) < 260) alliesNearPU++;
        }
        if (enemiesNearPU >= 2 && enemiesNearPU > alliesNearPU + 1 && hpFrac < 0.75) {
          value *= 0.2;
        }

        const profile = CLASS_PROFILES[a.tankClass];
        const score = (value * profile.lootBias) / (0.45 + effectiveEta * 0.32);
        const urgent =
          score > 0.72 ||
          (p.kind === 'repair' && hpFrac < 0.65 && eta < 5.5) ||
          (d < 220 && enemiesNearPU <= alliesNearPU);

        if (score > 0.45) {
          cands.push({ tankId: a.id, powerUp: p, eta, score, urgent });
        }
      }
    }

    cands.sort((a, b) => b.score - a.score);
    const assignedTanks = new Set<string>();
    const assignedPUs = new Set<string>();
    for (const c of cands) {
      if (assignedTanks.has(c.tankId) || assignedPUs.has(c.powerUp.id)) continue;
      assignedTanks.add(c.tankId);
      assignedPUs.add(c.powerUp.id);
      intel.powerUpAssignments.set(c.tankId, {
        powerUp: c.powerUp,
        eta: c.eta,
        urgent: c.urgent,
      });
    }
  }

  return intel;
}

/**
 * Computes the safest high-value staging anchor in multi-team FFA:
 * stays inside safe zone, maximizes minimum clearance from all enemy teams,
 * avoids being in the center between warring teams, and favors staying close to our squad.
 */
function computeFFASafeAnchor(obs: TankObservation, intel: TeamIntel): Vec2 {
  const { map, enemies, powerUps } = obs;
  const cx = map.safeZone.cx;
  const cy = map.safeZone.cy;
  const effectiveSafeR = map.safeZone.active
    ? Math.max(70, map.safeZone.currentRadius - 56)
    : Math.min(cx, cy) * 0.9;

  let bestPos: Vec2 = { x: intel.teamCentroid.x, y: intel.teamCentroid.y };
  let bestScore = -Infinity;

  const rings = effectiveSafeR < 260 ? [0.82, 0.48, 0.15] : [0.76, 0.5, 0.25];
  for (const rFrac of rings) {
    const r = effectiveSafeR * rFrac;
    const count = rFrac < 0.2 ? 4 : 10;
    for (let i = 0; i < count; i++) {
      const ang = (i / count) * Math.PI * 2 + Math.PI / 10;
      const aspectX = map.safeZone.active ? 1.0 : 1.15;
      const aspectY = map.safeZone.active ? 1.0 : 0.92;
      const wx = clamp(cx + Math.cos(ang) * r * aspectX, 88, map.width - 88);
      const wy = clamp(cy + Math.sin(ang) * r * aspectY, 88, map.height - 88);
      if (map.safeZone.active && dist(wx, wy, cx, cy) > map.safeZone.currentRadius - 50) continue;
      if (!isCircleWalkable(map, wx, wy, 15)) continue;

      let minEnemyDist = Infinity;
      let totalEnemyDist = 0;
      let nearEnemies = 0;
      let losEnemies = 0;
      for (const e of enemies) {
        if (!e.alive) continue;
        const d = dist(wx, wy, e.x, e.y);
        if (d < minEnemyDist) minEnemyDist = d;
        totalEnemyDist += Math.min(800, d);
        if (d < 400) nearEnemies++;
        if (d < 560 && !raycastBulletWalls(map, wx, wy, e.x, e.y, 4).blocked) {
          losEnemies++;
        }
      }

      // Check multi-team sandwich risk
      let sandwichPenalty = 0;
      for (let a = 0; a < intel.enemyTeams.length; a++) {
        const va = normalize(intel.enemyTeams[a].cx - wx, intel.enemyTeams[a].cy - wy);
        for (let b = a + 1; b < intel.enemyTeams.length; b++) {
          const vb = normalize(intel.enemyTeams[b].cx - wx, intel.enemyTeams[b].cy - wy);
          const dot = va.x * vb.x + va.y * vb.y;
          if (dot < -0.1) sandwichPenalty += (-dot) * 210;
        }
      }

      // Bonus for safe nearby power-ups (sustain advantage!)
      let puBonus = 0;
      for (const p of powerUps) {
        if (!p.ready && p.spawnEta > 2.4) continue;
        const dp = dist(wx, wy, p.x, p.y);
        if (dp < 220) puBonus += (220 - dp) * 0.25;
      }

      const dTeam = dist(wx, wy, intel.teamCentroid.x, intel.teamCentroid.y);
      const score =
        Math.min(640, minEnemyDist) * 1.45 +
        (totalEnemyDist / Math.max(1, enemies.length)) * 0.35 +
        puBonus -
        nearEnemies * 135 -
        losEnemies * 78 -
        sandwichPenalty -
        dTeam * 0.38;

      if (score > bestScore) {
        bestScore = score;
        bestPos = { x: wx, y: wy };
      }
    }
  }

  return bestPos;
}

// ============================================================================
// Cover Finding (Sniper & Wounded) & Indirect Demolisher Wall-Splash
// ============================================================================

interface CoverSpot {
  pos: Vec2;
  score: number;
}

function findNearbyCover(
  obs: TankObservation,
  threat: TankView,
  maxRadiusTiles = 3,
): CoverSpot | null {
  const { self, map } = obs;
  const sc = worldToTile(map, self.x, self.y);
  const enemySplash = obs.rules.balance.classes[threat.tankClass].splashRadius;
  let best: CoverSpot | null = null;

  for (let dr = -maxRadiusTiles; dr <= maxRadiusTiles; dr++) {
    for (let dc = -maxRadiusTiles; dc <= maxRadiusTiles; dc++) {
      const col = sc.col + dc;
      const row = sc.row + dr;
      if (col < 1 || col >= map.cols - 1 || row < 1 || row >= map.rows - 1) continue;
      const kind = getTileAt(map, col, row);
      if (!isPassableTile(kind)) continue;

      const pos = tileCenter(map, col, row);
      const dSelf = dist(self.x, self.y, pos.x, pos.y);
      if (dSelf > maxRadiusTiles * map.tileSize) continue;
      if (!isCircleWalkable(map, pos.x, pos.y, self.radius + 2)) continue;
      if (countNearbySolidTiles(map, pos.x, pos.y) >= 4) continue; // never tuck into a dead-end pocket!

      if (
        map.safeZone.active &&
        dist(pos.x, pos.y, map.safeZone.cx, map.safeZone.cy) > map.safeZone.currentRadius - 40
      ) {
        continue;
      }

      const wallFromEnemy = raycastBulletWalls(map, threat.x, threat.y, pos.x, pos.y, 5);
      if (!wallFromEnemy.blocked) continue;
      if (enemySplash > 0 && dist(pos.x, pos.y, wallFromEnemy.hitX, wallFromEnemy.hitY) < enemySplash + self.radius + 14) {
        continue;
      }

      const selfToSpot = raycastBulletWalls(map, self.x, self.y, pos.x, pos.y, self.radius * 0.65);
      if (selfToSpot.blocked && dSelf > 38) continue;

      const durability =
        wallFromEnemy.hitKind === 'steel' ? 75 : wallFromEnemy.hitKind === 'reinforced' ? 40 : 12;
      const score = durability - dSelf * 1.05 + (kind === 'road' ? 12 : kind === 'mud' ? -25 : 0);
      if (!best || score > best.score) {
        best = { pos, score };
      }
    }
  }
  return best;
}

function findDemolisherSplashWallPoint(
  obs: TankObservation,
  fromX: number,
  fromY: number,
  enemy: TankView,
): Vec2 | null {
  const { self, map } = obs;
  const splashR = self.effectiveSplashRadius;
  if (splashR <= 0) return null;

  const ec = worldToTile(map, enemy.x, enemy.y);
  const maxImpactToEnemy = splashR + enemy.radius - 6;
  let bestPt: Vec2 | null = null;
  let bestEnemyDist = Infinity;

  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const col = ec.col + dc;
      const row = ec.row + dr;
      const k = getTileAt(map, col, row);
      if (!isBulletBlockingTile(k)) continue;
      const tc = tileCenter(map, col, row);
      if (dist(tc.x, tc.y, enemy.x, enemy.y) > maxImpactToEnemy + map.tileSize * 0.65) continue;
      if (dist(fromX, fromY, tc.x, tc.y) > self.effectiveRange * 0.96) continue;

      const ray = raycastBulletWalls(map, fromX, fromY, tc.x, tc.y, self.effectiveBulletRadius);
      if (!ray.blocked || ray.distance > self.effectiveRange * 0.96) continue;
      const dImp = dist(ray.hitX, ray.hitY, enemy.x, enemy.y);
      if (dImp <= maxImpactToEnemy && dImp < bestEnemyDist) {
        bestEnemyDist = dImp;
        bestPt = { x: tc.x, y: tc.y };
      }
    }
  }
  return bestPt;
}

// ============================================================================
// Strict Exact Friendly-Fire Safety Check
// ============================================================================

interface ExactFFResult {
  unsafe: boolean;
  blockingAlly: TankView | null;
}

function checkExactFriendlyFire(
  obs: TankObservation,
  startX: number,
  startY: number,
  fireAngle: number,
  targetDist: number,
  guaranteedDirectHit: boolean,
): ExactFFResult {
  if (!obs.rules.friendlyFire) {
    return { unsafe: false, blockingAlly: null };
  }
  const { self, teammates, map } = obs;
  const dx = Math.cos(fireAngle);
  const dy = Math.sin(fireAngle);
  const muzzleOffset = self.radius * 0.55;
  const sx = startX + dx * muzzleOffset;
  const sy = startY + dy * muzzleOffset;
  const maxTravel = self.effectiveRange;
  const endX = sx + dx * maxTravel;
  const endY = sy + dy * maxTravel;

  const wallRay = raycastBulletWalls(map, sx, sy, endX, endY, self.effectiveBulletRadius);
  const wallDist = wallRay.blocked ? wallRay.distance : maxTravel;
  const effectiveTargetDist = Math.max(0, targetDist - muzzleOffset);
  const checkDist = guaranteedDirectHit
    ? Math.min(wallDist, effectiveTargetDist + 12)
    : Math.min(wallDist, Math.min(maxTravel, effectiveTargetDist + 210));

  const splashR = self.effectiveSplashRadius;
  const impactDist = Math.min(wallDist, effectiveTargetDist);
  const impactX = sx + dx * impactDist;
  const impactY = sy + dy * impactDist;
  const bSpd = Math.max(1, self.effectiveBulletSpeed);
  const bvx = dx * bSpd;
  const bvy = dy * bSpd;

  for (const ally of teammates) {
    if (!ally.alive) continue;

    const checkTime = checkDist / bSpd;
    const cpa = segmentRelativeCPA(ally.x, ally.y, ally.vx, ally.vy, sx, sy, bvx, bvy, checkTime);
    const pad = splashR > 0 ? 11.5 : guaranteedDirectHit ? 6.5 : 8.0;
    const hitR = ally.radius + self.effectiveBulletRadius + pad;
    if (cpa.distSq <= hitR * hitR) {
      return { unsafe: true, blockingAlly: ally };
    }

    const cpaStatic = segmentRelativeCPA(ally.x, ally.y, 0, 0, sx, sy, bvx, bvy, checkTime);
    const staticR = ally.radius + self.effectiveBulletRadius + (splashR > 0 ? 9.5 : 6.0);
    if (cpaStatic.distSq <= staticR * staticR) {
      return { unsafe: true, blockingAlly: ally };
    }

    if (splashR > 0) {
      const tImp = impactDist / bSpd;
      const splashSafeR = splashR + ally.radius + 10;
      const dNow = dist(ally.x, ally.y, impactX, impactY);
      const dFut = dist(ally.x + ally.vx * tImp, ally.y + ally.vy * tImp, impactX, impactY);
      if (dNow <= splashSafeR || dFut <= splashSafeR) {
        return { unsafe: true, blockingAlly: ally };
      }
      if (!guaranteedDirectHit && wallRay.blocked && wallDist < maxTravel) {
        const tWall = wallDist / bSpd;
        const dWNow = dist(ally.x, ally.y, wallRay.hitX, wallRay.hitY);
        const dWFut = dist(ally.x + ally.vx * tWall, ally.y + ally.vy * tWall, wallRay.hitX, wallRay.hitY);
        if (dWNow <= splashSafeR || dWFut <= splashSafeR) {
          return { unsafe: true, blockingAlly: ally };
        }
      }
    }
  }

  return { unsafe: false, blockingAlly: null };
}

// ============================================================================
// Neon v3 Controller
// ============================================================================

interface ShotSolution {
  enemy: TankView;
  aimPoint: Vec2;
  aimAngle: number;
  aimDist: number;
  score: number;
  isWallSplash: boolean;
  guaranteedDirect: boolean;
  ffBlocked: boolean;
  blockingAlly: TankView | null;
}

class NeonTankController implements TankController {
  private strafeSign: number;
  private strafeTimer = 1.1;
  private cachedPath: Vec2[] = [];
  private pathGoal: Vec2 | null = null;
  private replanTimer = 0;
  private lastMoveDir: Vec2 = { x: 0, y: 0 };
  private stuckTimer = 0;
  private unstuckTimer = 0;
  private unstuckDir: Vec2 = { x: 0, y: 0 };
  private lastPos: Vec2 | null = null;
  private coverCommitTimer = 0;
  private committedCover: Vec2 | null = null;
  private seed: number;

  constructor(ctx: AlgorithmContext) {
    this.seed = ctx.seed;
    this.strafeSign = ctx.seed % 2 === 0 ? 1 : -1;
  }

  update(obs: TankObservation, teamMemory: Map<string, unknown>): TankCommand {
    const { self, teammates, enemies, map, rules } = obs;
    const intel = getOrUpdateTeamIntel(obs, teamMemory);
    const profile = CLASS_PROFILES[self.tankClass];

    this.replanTimer -= obs.dt;
    this.coverCommitTimer = Math.max(0, this.coverCommitTimer - obs.dt);
    this.strafeTimer -= obs.dt;
    if (this.strafeTimer <= 0) {
      this.strafeSign *= -1;
      this.strafeTimer = 0.85 + (((obs.tick * 17 + this.seed) >>> 0) % 15) * 0.07;
    }

    // ------------------------------------------------------------------------
    // 1. Situational Assessment
    // ------------------------------------------------------------------------
    const distToCenter = dist(self.x, self.y, map.safeZone.cx, map.safeZone.cy);
    const zoneRadius = map.safeZone.currentRadius;
    const zoneCritical = map.safeZone.active && distToCenter > zoneRadius - 30;
    const zoneUrgent = map.safeZone.active && distToCenter > zoneRadius - 90;
    const zonePreWarn =
      map.safeZone.enabled &&
      !map.safeZone.active &&
      (map.safeZone.remainingCountdown ?? 999) < 10 &&
      distToCenter > zoneRadius * 0.7;

    const myEhp = self.hp + self.shield;
    const hpRatio = self.hp / Math.max(1, self.maxHp);
    const ehpRatio = myEhp / Math.max(1, self.maxHp);
    const hasCombatBuff =
      self.overclockTimer > 0.5 ||
      self.apTimer > 0.5 ||
      self.turboTimer > 0.5 ||
      self.shield > 25;

    let localAllies = 1;
    let nearestAlly: TankView | null = null;
    let nearestAllyDist = Infinity;
    for (const a of teammates) {
      if (!a.alive) continue;
      const d = dist(self.x, self.y, a.x, a.y);
      if (d < 420) localAllies++;
      if (d < nearestAllyDist) {
        nearestAllyDist = d;
        nearestAlly = a;
      }
    }

    let localEnemies = 0;
    let nearestEnemy: TankView | null = null;
    let nearestEnemyDist = Infinity;
    for (const e of enemies) {
      if (!e.alive) continue;
      const d = dist(self.x, self.y, e.x, e.y);
      if (d < 440) localEnemies++;
      if (d < nearestEnemyDist) {
        nearestEnemyDist = d;
        nearestEnemy = e;
      }
    }

    const navTargetPick = this.selectNavigationTarget(obs, intel, profile);
    const navTarget = navTargetPick?.enemy ?? nearestEnemy;
    const assignedPU = intel.powerUpAssignments.get(self.id) ?? null;

    const aliveTeammatesCount = teammates.filter((t) => t.alive).length;
    const isDuel = aliveTeammatesCount === 0 && enemies.length === 1;
    const teamAdvantage =
      !intel.isFFA &&
      (aliveTeammatesCount + 1 > enemies.length ||
        intel.teamTotalHp > intel.enemyTotalHp * 1.24);

    // ------------------------------------------------------------------------
    // 2. High-Level Tactical Intent
    // ------------------------------------------------------------------------
    let stateLabel = 'PATROL';
    let desiredVec: Vec2 = { x: 0, y: 0 };
    let navGoal: Vec2 | null = null;
    let usePathing = false;
    let breachTilePos: Vec2 | null = null;
    let combatMode: 'brawl' | 'skirmish' | 'kite' | 'cover' | 'loot' | 'flank' = 'skirmish';

    const ffaEscapeVec = intel.isFFA ? this.computeFFAAntiSandwich(obs, intel) : null;

    // Priority 1: Safe Zone Critical
    if (zoneCritical) {
      stateLabel = 'ZONE';
      navGoal = { x: map.safeZone.cx, y: map.safeZone.cy };
      usePathing = true;
    }
    // Priority 2: FFA Multi-Team Anti-Sandwich Escape
    else if (ffaEscapeVec) {
      stateLabel = 'FFA_EVADE';
      combatMode = 'kite';
      desiredVec = ffaEscapeVec;
    }
    // Priority 3: Team-Assigned Power-Up
    else if (
      assignedPU &&
      (assignedPU.urgent ||
        hpRatio < 0.65 ||
        !navTargetPick?.hasLos ||
        dist(self.x, self.y, assignedPU.powerUp.x, assignedPU.powerUp.y) < 260)
    ) {
      const pu = assignedPU.powerUp;
      const dPU = dist(self.x, self.y, pu.x, pu.y);
      stateLabel = pu.kind === 'repair' && hpRatio < 0.55 ? 'HEAL' : 'LOOT';
      combatMode = 'loot';
      if (!pu.ready && dPU < 44 && pu.spawnEta > 0.16) {
        const toPU = normalize(pu.x - self.x, pu.y - self.y);
        const tangent = { x: -toPU.y * this.strafeSign, y: toPU.x * this.strafeSign };
        desiredVec = normalize(
          tangent.x * 0.9 + (dPU > 32 ? toPU.x * 0.4 : -toPU.x * 0.3),
          tangent.y * 0.9 + (dPU > 32 ? toPU.y * 0.4 : -toPU.y * 0.3),
        );
      } else if (
        dPU < 120 &&
        !raycastBulletWalls(map, self.x, self.y, pu.x, pu.y, self.radius * 0.7).blocked
      ) {
        desiredVec = normalize(pu.x - self.x, pu.y - self.y);
      } else {
        navGoal = { x: pu.x, y: pu.y };
        usePathing = true;
      }
    }
    // Priority 4: FFA Survival & Third-Party Positioning (when 3+ teams alive!)
    else if (intel.isFFA) {
      const canThirdPartyKill =
        navTarget &&
        navTargetPick &&
        navTarget.hp + navTarget.shield <= self.effectiveDamage * 2.1 &&
        navTargetPick.distance < 340 &&
        localEnemies <= localAllies;

      if (canThirdPartyKill && navTarget && navTargetPick) {
        // Opportunistic third-party finish on weakened straggler!
        stateLabel = 'FFA_KILL';
        combatMode = 'skirmish';
        if (navTargetPick.hasLos) {
          const toE = normalize(navTarget.x - self.x, navTarget.y - self.y);
          const tang = { x: -toE.y * this.strafeSign, y: toE.x * this.strafeSign };
          const ideal = Math.max(95, profile.idealDist * 0.85);
          const radial = navTargetPick.distance > ideal ? 0.65 : -0.25;
          desiredVec = normalize(toE.x * radial + tang.x * 0.8, toE.y * radial + tang.y * 0.8);
        } else {
          navGoal = { x: navTarget.x, y: navTarget.y };
          usePathing = true;
        }
      } else if (nearestEnemy && nearestEnemyDist < 340) {
        // Defend our quadrant by kiting back toward our safe anchor & teammates without stepping into toxic zone!
        stateLabel = 'FFA_KITE';
        combatMode = 'kite';
        const awayE = normalize(self.x - nearestEnemy.x, self.y - nearestEnemy.y);
        const toAnchor = normalize(intel.ffaSafeAnchor.x - self.x, intel.ffaSafeAnchor.y - self.y);
        const perp = { x: -awayE.y * this.strafeSign, y: awayE.x * this.strafeSign };
        const nearZoneEdge = map.safeZone.active && distToCenter > zoneRadius - 95;
        if (nearZoneEdge) {
          const toCen = normalize(map.safeZone.cx - self.x, map.safeZone.cy - self.y);
          desiredVec = normalize(
            toAnchor.x * 0.95 + toCen.x * 0.75 + perp.x * 0.45,
            toAnchor.y * 0.95 + toCen.y * 0.75 + perp.y * 0.45,
          );
        } else {
          desiredVec = normalize(
            awayE.x * 0.65 + toAnchor.x * 0.8 + perp.x * 0.45,
            awayE.y * 0.65 + toAnchor.y * 0.8 + perp.y * 0.45,
          );
        }
      } else {
        // Hold our safest staging quadrant inside safe zone (let other teams bleed each other!)
        stateLabel = 'FFA_HOLD';
        combatMode = 'flank';
        const slot = intel.slotIndexByTank.get(self.id) ?? 0;
        const spreadAng = (slot * 2.1) + 0.4;
        const holdGoal = {
          x: clamp(intel.ffaSafeAnchor.x + Math.cos(spreadAng) * 75, 64, map.width - 64),
          y: clamp(intel.ffaSafeAnchor.y + Math.sin(spreadAng) * 75, 64, map.height - 64),
        };
        if (dist(self.x, self.y, holdGoal.x, holdGoal.y) > 55) {
          navGoal = holdGoal;
          usePathing = true;
        } else {
          // Gentle patrol circle so we're never a stationary sniper target
          desiredVec = {
            x: Math.cos(obs.elapsedTime * 1.1 + slot * 2) * 0.6,
            y: Math.sin(obs.elapsedTime * 1.1 + slot * 2) * 0.6,
          };
        }
      }
    }
    // Priority 5: Locally outnumbered in 2-team fight -> kite back toward squad!
    else if (
      !isDuel &&
      aliveTeammatesCount > 0 &&
      nearestAlly &&
      localEnemies >= localAllies + 1 &&
      nearestAllyDist > 180 &&
      !hasCombatBuff &&
      (ehpRatio < 0.88 || self.tankClass === 'scout' || self.tankClass === 'sniper')
    ) {
      stateLabel = 'REGROUP';
      combatMode = 'kite';
      navGoal = { x: intel.teamFrontline.x, y: intel.teamFrontline.y };
      usePathing = true;
    }
    // Priority 6: Early-game squad timing (Scout flanks wide instead of suiciding 1v5 ahead of Heavy!)
    else if (
      !isDuel &&
      aliveTeammatesCount >= 2 &&
      obs.elapsedTime < 13 &&
      self.tankClass === 'scout' &&
      dist(self.x, self.y, intel.teamFrontline.x, intel.teamFrontline.y) > 250 &&
      nearestEnemyDist < 420
    ) {
      stateLabel = 'FORM';
      desiredVec = normalize(intel.teamFrontline.x - self.x, intel.teamFrontline.y - self.y);
    }
    // Priority 7: 2-Team & 1v1 Combat Engagement
    else if (navTarget && navTargetPick) {
      const target = navTarget;
      const tDist = navTargetPick.distance;
      const hasLos = navTargetPick.hasLos;
      const targetEhp = target.hp + target.shield;
      const enemyStats = rules.balance.classes[target.tankClass];
      const enemyReloading = target.fireCooldown > 0.36;

      const myUnavoidable = computeUnavoidableDist(
        self.effectiveBulletSpeed,
        self.effectiveBulletRadius,
        target.radius,
        enemyStats.moveSpeed,
        self.radius,
      );
      const enemyUnavoidable = computeUnavoidableDist(
        enemyStats.bulletSpeed,
        enemyStats.bulletRadius,
        self.radius,
        self.effectiveMoveSpeed,
        target.radius,
      );

      const hpEdge =
        myEhp > targetEhp * 1.12 ||
        (myEhp >= targetEhp * 0.95 && self.effectiveDamage >= enemyStats.bulletDamage);
      const isScoutMirror = isDuel && self.tankClass === 'scout' && target.tankClass === 'scout';
      const wantsBreakStalemate =
        isDuel &&
        (intel.stagnationTicks > 60 * 10 || myEhp > targetEhp || hasCombatBuff);

      const wantsDive =
        (teamAdvantage ||
          localAllies > localEnemies ||
          hasCombatBuff ||
          (self.tankClass === 'heavy' && (ehpRatio > 0.35 || hpEdge || isDuel)) ||
          (self.tankClass === 'demolisher' &&
            (ehpRatio > 0.4 || hpEdge || isDuel) &&
            (enemyReloading || tDist < 240 || isDuel)) ||
          (self.tankClass === 'scout' &&
            (!isScoutMirror
              ? enemyReloading ||
                target.tankClass === 'sniper' ||
                target.tankClass === 'demolisher' ||
                hpEdge
              : myEhp > targetEhp + 10 || hasCombatBuff) &&
            localEnemies <= localAllies) ||
          (self.tankClass === 'assault' && (hpEdge || enemyReloading || wantsBreakStalemate)) ||
          (self.tankClass === 'sniper' &&
            isDuel &&
            (enemyReloading || myEhp > targetEhp + 15 || self.shield > 20 || wantsBreakStalemate)));

      // Cover peeking ONLY for Sniper (during long reload > 0.42s) or critically wounded non-heavy, with hysteresis!
      const wantsCover =
        hasLos &&
        tDist > 160 &&
        tDist < enemyStats.bulletRange * 1.05 &&
        ((profile.coverPeek && self.fireCooldown > 0.42 && !wantsDive) ||
          (ehpRatio < 0.36 && targetEhp > self.effectiveDamage * 1.3 && self.tankClass !== 'heavy'));

      if (wantsCover) {
        if (!this.committedCover || this.coverCommitTimer <= 0) {
          const cov = findNearbyCover(obs, target, 3);
          this.committedCover = cov && dist(self.x, self.y, cov.pos.x, cov.pos.y) < 95 ? cov.pos : null;
          this.coverCommitTimer = 0.45;
        }
      } else {
        this.committedCover = null;
      }

      if (this.committedCover && wantsCover) {
        stateLabel = 'PEEK_HIDE';
        combatMode = 'cover';
        const dC = dist(self.x, self.y, this.committedCover.x, this.committedCover.y);
        desiredVec = dC > 10 ? normalize(this.committedCover.x - self.x, this.committedCover.y - self.y) : { x: 0, y: 0 };
      } else if (hasLos && tDist <= Math.max(self.effectiveRange * 1.05, profile.idealDist + 90)) {
        const toEnemy = normalize(target.x - self.x, target.y - self.y);
        const perp = { x: -toEnemy.y * this.strafeSign, y: toEnemy.x * this.strafeSign };

        const probeSideX = self.x + perp.x * (self.radius + 30);
        const probeSideY = self.y + perp.y * (self.radius + 30);
        if (!isCircleWalkable(map, probeSideX, probeSideY, self.radius)) {
          this.strafeSign *= -1;
          perp.x = -perp.x;
          perp.y = -perp.y;
        }

        let desiredDist = profile.idealDist;
        if (ehpRatio < 0.32 && targetEhp > self.effectiveDamage * 1.2 && self.tankClass !== 'heavy') {
          desiredDist = Math.max(profile.kiteMinDist + 95, enemyUnavoidable + 65);
          combatMode = 'kite';
          stateLabel = 'RETREAT';
        } else if (wantsDive) {
          // Close into/near our unavoidable hit distance while avoiding enemy point-blank traps!
          const diveFloor =
            self.tankClass === 'sniper'
              ? 125
              : self.tankClass === 'scout' && hasCombatBuff && myEhp > targetEhp
                ? 52
                : 58;
          desiredDist = Math.max(
            diveFloor,
            Math.min(profile.brawlDist, myUnavoidable * 0.98 + 12),
          );
          // Cooldown-sync pull-back for fragile classes right before heavy enemy fires
          if (
            (self.tankClass === 'scout' || self.tankClass === 'sniper') &&
            target.fireCooldown < 0.16 &&
            enemyStats.bulletDamage >= 24 &&
            tDist < enemyUnavoidable + 20 &&
            targetEhp > self.effectiveDamage * 2.2 &&
            myEhp <= targetEhp + 20
          ) {
            desiredDist = enemyUnavoidable + 32;
          }
          combatMode = 'brawl';
          stateLabel = 'PRESS';
        } else {
          // Skirmish just outside enemy's unavoidable distance while applying pressure
          desiredDist = Math.max(
            profile.kiteMinDist,
            Math.min(profile.idealDist, enemyUnavoidable + 36),
          );
          combatMode = 'skirmish';
          stateLabel = 'ENGAGE';
        }

        let radial = 0;
        if (tDist > desiredDist + 20) {
          radial = clamp((tDist - desiredDist) / 80, 0.32, 0.98);
        } else if (tDist < desiredDist - 20) {
          radial = -clamp((desiredDist - tDist) / 70, 0.3, 0.92);
        }

        // WIDE CROSSFIRE ARC SPREADING in team fights!
        let crossfireLat = 0;
        if (aliveTeammatesCount > 0 && tDist < 480) {
          const slot = intel.slotIndexByTank.get(self.id) ?? 0;
          const arcSign = slot % 2 === 0 ? 1 : -1;
          const myAngle = Math.atan2(self.y - target.y, self.x - target.x);
          let angularPush = 0;
          for (const a of teammates) {
            if (!a.alive) continue;
            if (dist(a.x, a.y, target.x, target.y) > 540) continue;
            const allyAng = Math.atan2(a.y - target.y, a.x - target.x);
            const diff = angleDiff(allyAng, myAngle);
            if (Math.abs(diff) < 0.95) {
              const strength = (0.95 - Math.abs(diff)) / 0.95;
              angularPush += (diff >= 0 ? 1 : -1) * strength * 1.15;
            }
          }
          crossfireLat =
            Math.abs(angularPush) > 0.08
              ? clamp(angularPush, -1.25, 1.25)
              : arcSign * profile.flankAngle * 0.7;
        }

        const tangX = -toEnemy.y;
        const tangY = toEnemy.x;
        const strafeW = combatMode === 'brawl' ? 0.58 : 0.82;
        const latTotal =
          Math.abs(crossfireLat) > 0.35
            ? crossfireLat * 0.95 + this.strafeSign * 0.25
            : this.strafeSign * strafeW + crossfireLat * 0.65;
        desiredVec = normalize(
          toEnemy.x * radial + tangX * latTotal,
          toEnemy.y * radial + tangY * latTotal,
        );
      } else {
        // Flanking A* pathing: spread teammates onto DIFFERENT angular sectors around the enemy!
        stateLabel = 'FLANK';
        combatMode = 'flank';
        if (aliveTeammatesCount > 0 && tDist > 170) {
          const slot = intel.slotIndexByTank.get(self.id) ?? 0;
          const baseAng = Math.atan2(intel.teamCentroid.y - target.y, intel.teamCentroid.x - target.x);
          const sign = slot % 2 === 0 ? 1 : -1;
          const sectorAng = baseAng + sign * profile.flankAngle;
          const flankRadius = Math.min(tDist * 0.65, Math.max(profile.idealDist, 145));
          const fx = clamp(target.x + Math.cos(sectorAng) * flankRadius, 56, map.width - 56);
          const fy = clamp(target.y + Math.sin(sectorAng) * flankRadius, 56, map.height - 56);
          navGoal = isCircleWalkable(map, fx, fy, self.radius)
            ? { x: fx, y: fy }
            : { x: target.x, y: target.y };
        } else {
          const cutX = clamp(target.x + target.vx * 0.32, 48, map.width - 48);
          const cutY = clamp(target.y + target.vy * 0.32, 48, map.height - 48);
          navGoal = { x: cutX, y: cutY };
        }
        usePathing = true;
      }
    } else if (assignedPU) {
      stateLabel = 'LOOT';
      combatMode = 'loot';
      navGoal = { x: assignedPU.powerUp.x, y: assignedPU.powerUp.y };
      usePathing = true;
    } else {
      navGoal = { x: map.safeZone.cx, y: map.safeZone.cy };
      usePathing = true;
    }

    // ------------------------------------------------------------------------
    // 3. Weighted A* Pathing with LOS Waypoint Shortcutting & Smart Breaching
    // ------------------------------------------------------------------------
    if (usePathing && navGoal) {
      const path = this.getOrComputePath(obs, navGoal, profile);
      if (path.length > 0) {
        for (let i = 0; i < Math.min(2, path.length); i++) {
          const wp = path[i];
          const tc = worldToTile(map, wp.x, wp.y);
          if (isDestructibleTile(getTileAt(map, tc.col, tc.row))) {
            breachTilePos = wp;
            break;
          }
        }

        let targetWp = path[0];
        if (!breachTilePos) {
          for (let i = Math.min(path.length - 1, 5); i >= 1; i--) {
            const cand = path[i];
            if (this.isCorridorWalkable(map, self.x, self.y, cand.x, cand.y, self.radius)) {
              targetWp = cand;
              break;
            }
          }
        }

        const toWp = normalize(targetWp.x - self.x, targetWp.y - self.y);
        if (breachTilePos && dist(self.x, self.y, breachTilePos.x, breachTilePos.y) < 82) {
          stateLabel = 'BREACH';
          const dB = dist(self.x, self.y, breachTilePos.x, breachTilePos.y);
          if (dB < 46) {
            desiredVec = { x: -toWp.x * 0.5, y: -toWp.y * 0.5 };
          } else if (dB > 64) {
            desiredVec = { x: toWp.x * 0.7, y: toWp.y * 0.7 };
          } else {
            desiredVec = { x: -toWp.y * this.strafeSign * 0.35, y: toWp.x * this.strafeSign * 0.35 };
          }
        } else {
          desiredVec = toWp;
        }
      } else {
        desiredVec = normalize(navGoal.x - self.x, navGoal.y - self.y);
      }
    }

    if ((zoneUrgent && !zoneCritical) || zonePreWarn) {
      const toIn = normalize(map.safeZone.cx - self.x, map.safeZone.cy - self.y);
      const w = zoneUrgent ? 0.95 : 0.42;
      desiredVec = normalize(
        desiredVec.x * (1 - w * 0.5) + toIn.x * w,
        desiredVec.y * (1 - w * 0.5) + toIn.y * w,
      );
    }

    // ------------------------------------------------------------------------
    // 4. Pre-Check Friendly-Fire Lane Clearing
    // ------------------------------------------------------------------------
    const prelimShot = this.selectBestShot(obs, intel, self.x, self.y, self.turretAngle, true);
    if (prelimShot?.ffBlocked && prelimShot.blockingAlly) {
      const toT = normalize(prelimShot.aimPoint.x - self.x, prelimShot.aimPoint.y - self.y);
      const cross =
        toT.x * (prelimShot.blockingAlly.y - self.y) - toT.y * (prelimShot.blockingAlly.x - self.x);
      const stepSide = cross >= 0 ? -1 : 1;
      const laneStep = { x: -toT.y * stepSide, y: toT.x * stepSide };
      desiredVec = normalize(
        desiredVec.x * 0.2 + laneStep.x * 1.35,
        desiredVec.y * 0.2 + laneStep.y * 1.35,
      );
    }

    // ------------------------------------------------------------------------
    // 5. UNIFIED VELOCITY-SPACE STEERING & EXACT BULLET EVASION
    // ------------------------------------------------------------------------
    const steerResult = this.chooseBestVelocity(obs, intel, desiredVec, combatMode, navTarget);
    let moveVec = steerResult.move;
    const activeThreatIds = steerResult.threatIds;

    // Anti-stuck safeguard
    const tryingToMove = Math.hypot(moveVec.x, moveVec.y) > 0.25;
    const actualMove = this.lastPos
      ? dist(self.x, self.y, this.lastPos.x, this.lastPos.y) / Math.max(0.001, obs.dt)
      : Math.hypot(self.vx, self.vy);
    this.lastPos = { x: self.x, y: self.y };

    if (
      tryingToMove &&
      actualMove < 14 &&
      stateLabel !== 'BREACH' &&
      stateLabel !== 'PEEK_HIDE' &&
      !steerResult.dodging
    ) {
      this.stuckTimer += obs.dt;
      if (this.stuckTimer > 0.35) {
        this.replanTimer = 0;
        this.unstuckTimer = 0.32;
        const baseA = Math.atan2(moveVec.y, moveVec.x) + Math.PI * 0.6 * this.strafeSign;
        this.unstuckDir = { x: Math.cos(baseA), y: Math.sin(baseA) };
        this.stuckTimer = 0;
      }
    } else {
      this.stuckTimer = Math.max(0, this.stuckTimer - obs.dt * 2.5);
    }

    if (this.unstuckTimer > 0 && !steerResult.dodging) {
      this.unstuckTimer -= obs.dt;
      moveVec = this.unstuckDir;
    }

    if (steerResult.dodging && stateLabel !== 'ZONE') {
      stateLabel = 'DODGE';
    }

    const moveMag = Math.hypot(moveVec.x, moveVec.y);
    const finalMove =
      moveMag > 0.08 ? { x: moveVec.x / moveMag, y: moveVec.y / moveMag } : { x: 0, y: 0 };
    this.lastMoveDir = finalMove;

    // ------------------------------------------------------------------------
    // 6. Exact Post-Move Position & Precision Multi-Target Aiming / Firing
    // ------------------------------------------------------------------------
    const terrainMult = getTerrainSpeedMult(obs, self.x, self.y);
    const stepSpeed = self.effectiveMoveSpeed * terrainMult;
    const nextPos = resolveCirclePos(
      map,
      self.x + finalMove.x * stepSpeed * obs.dt,
      self.y + finalMove.y * stepSpeed * obs.dt,
      self.radius,
    );

    const bestShot = this.selectBestShot(obs, intel, nextPos.x, nextPos.y, self.turretAngle, true);

    let aimAngle = self.turretAngle;
    let aimPoint: Vec2 | undefined;
    let fire = false;
    let friendlyBlocked = false;
    let targetIdForDebug = navTarget?.id;

    if (bestShot) {
      aimAngle = bestShot.aimAngle;
      aimPoint = bestShot.aimPoint;
      targetIdForDebug = bestShot.enemy.id;

      const nextTurret = rotateToward(
        self.turretAngle,
        aimAngle,
        self.effectiveTurretTurnSpeed * obs.dt,
      );
      const postTurnErr = Math.abs(angleDiff(nextTurret, aimAngle));

      const hitHalfWidth = bestShot.isWallSplash
        ? Math.max(10, self.effectiveSplashRadius * 0.35)
        : (bestShot.enemy.radius + self.effectiveBulletRadius) * 0.62;
      const precisionTol = clamp(
        Math.atan2(hitHalfWidth, Math.max(22, bestShot.aimDist)),
        0.012,
        0.075,
      );

      if (bestShot.ffBlocked) {
        friendlyBlocked = true;
        if (self.fireCooldown <= 0.12) stateLabel = 'HOLD_ALLY';
        fire = false;
      } else if (postTurnErr <= precisionTol && self.fireCooldown <= 0) {
        const startOff = self.radius * 0.55;
        const actualWall = raycastBulletWalls(
          map,
          nextPos.x + Math.cos(nextTurret) * startOff,
          nextPos.y + Math.sin(nextTurret) * startOff,
          nextPos.x + Math.cos(nextTurret) * bestShot.aimDist,
          nextPos.y + Math.sin(nextTurret) * bestShot.aimDist,
          self.effectiveBulletRadius,
        );
        const wallOk =
          !actualWall.blocked ||
          bestShot.isWallSplash ||
          (isDestructibleTile(actualWall.hitKind) &&
            dist(actualWall.hitX, actualWall.hitY, bestShot.enemy.x, bestShot.enemy.y) <
              Math.max(40, self.effectiveSplashRadius + 14));

        if (wallOk) {
          const ffPost = checkExactFriendlyFire(
            obs,
            nextPos.x,
            nextPos.y,
            nextTurret,
            bestShot.aimDist,
            bestShot.guaranteedDirect,
          );
          if (ffPost.unsafe) {
            friendlyBlocked = true;
            stateLabel = 'HOLD_ALLY';
          } else {
            fire = true;
          }
        }
      }

      if (!friendlyBlocked && self.fireCooldown < 0.25) {
        intel.allyAimRays.set(self.id, {
          tankId: self.id,
          x: nextPos.x,
          y: nextPos.y,
          dx: Math.cos(aimAngle),
          dy: Math.sin(aimAngle),
          dist: bestShot.aimDist,
          tick: obs.tick,
        });
      }
    } else if (breachTilePos) {
      const bDist = dist(nextPos.x, nextPos.y, breachTilePos.x, breachTilePos.y);
      if (bDist <= self.effectiveRange * 0.88) {
        aimPoint = breachTilePos;
        aimAngle = Math.atan2(breachTilePos.y - nextPos.y, breachTilePos.x - nextPos.x);
        const nextTurret = rotateToward(
          self.turretAngle,
          aimAngle,
          self.effectiveTurretTurnSpeed * obs.dt,
        );
        if (Math.abs(angleDiff(nextTurret, aimAngle)) < 0.08 && self.fireCooldown <= 0) {
          const ff = checkExactFriendlyFire(obs, nextPos.x, nextPos.y, nextTurret, bDist, true);
          if (ff.unsafe) {
            friendlyBlocked = true;
            stateLabel = 'HOLD_ALLY';
          } else {
            fire = true;
            stateLabel = 'BREACH';
          }
        }
      }
    } else if (navTarget) {
      aimPoint = { x: navTarget.x, y: navTarget.y };
      aimAngle = Math.atan2(navTarget.y - nextPos.y, navTarget.x - nextPos.x);
    }

    return {
      moveX: finalMove.x,
      moveY: finalMove.y,
      aimAngle,
      fire,
      debug: {
        stateLabel,
        path: usePathing ? this.cachedPath : undefined,
        aimPoint,
        targetId: targetIdForDebug,
        dodgeVector: steerResult.dodging ? finalMove : undefined,
        moveVector: finalMove,
        friendlyFireBlocked: friendlyBlocked,
        threatBulletIds: activeThreatIds,
      },
    };
  }

  // ==========================================================================
  // Unified 25-Candidate Velocity-Space Steering & Mathematically Exact Evasion
  // ==========================================================================

  private chooseBestVelocity(
    obs: TankObservation,
    intel: TeamIntel,
    desiredVec: Vec2,
    combatMode: string,
    navTarget: TankView | null,
  ): { move: Vec2; dodging: boolean; threatIds: string[] } {
    const { self, teammates, enemies, map, rules } = obs;
    const terrainMult = getTerrainSpeedMult(obs, self.x, self.y);
    const baseSpeed = self.effectiveMoveSpeed * terrainMult;

    // 1. Collect all potentially relevant bullets + precompute their static urgency!
    interface ActiveBullet {
      tb: TracedBullet;
      urgency: number; // Direction-independent urgency based on current time-to-arrival!
      dmgWeight: number;
      hitR: number;
      padR: number;
      maxSimT: number;
    }

    const activeBullets: ActiveBullet[] = [];
    const threatIds: string[] = [];
    const maxHorizon = 0.95;

    for (const tb of intel.tracedBullets) {
      const b = tb.bullet;
      if (b.ownerId === self.id) continue;
      if (b.teamId === self.teamId && !rules.friendlyFire) continue;

      const dNow = dist(self.x, self.y, b.x, b.y);
      const maxReach = Math.min(
        b.remainingRange + b.splashRadius + 45,
        b.speed * maxHorizon + self.effectiveMoveSpeed * maxHorizon + 45,
      );
      if (dNow > maxReach) continue;

      const toSelfX = self.x - b.x;
      const toSelfY = self.y - b.y;
      const proj = toSelfX * tb.dirX + toSelfY * tb.dirY;
      if (proj < -(self.radius + b.radius + b.splashRadius + 24)) continue;

      const tStatic = Math.max(0, (dNow - self.radius - b.radius) / Math.max(1, b.speed));
      // Quadratic urgency: imminent bullets (t=0.05s) get ~40x higher priority than distant bullets (t=0.60s)!
      const urgency = 1 / ((tStatic + 0.07) * (tStatic + 0.07));
      const dmgScale = clamp(b.damage / 24, 0.6, 2.5);
      const lethalBoost = b.damage >= self.hp + self.shield ? 1.85 : 1.0;
      const hitR = self.radius + b.radius;

      activeBullets.push({
        tb,
        urgency,
        dmgWeight: dmgScale * lethalBoost,
        hitR,
        padR: hitR + 14,
        maxSimT: Math.min(tb.maxTime + 0.02, maxHorizon),
      });
    }

    // 3-stage fine trajectory times for accurate wall-slide & multi-bullet simulation!
    const t1 = 0.08;
    const t2 = 0.2;
    const t3 = 0.36;

    const evalBulletDanger = (
      p1: Vec2,
      p2: Vec2,
      p3: Vec2,
      v1x: number,
      v1y: number,
      v2x: number,
      v2y: number,
      v3x: number,
      v3y: number,
      recordThreats: boolean,
    ): number => {
      let totalDanger = 0;
      for (const ab of activeBullets) {
        const tb = ab.tb;
        const b = tb.bullet;
        const maxT = ab.maxSimT;
        let minDistSq = Infinity;

        // Segment 1: [0, min(maxT, t1)]
        const d1 = Math.min(maxT, t1);
        if (d1 > 0) {
          const r1 = segmentRelativeCPA(self.x, self.y, v1x, v1y, b.x, b.y, b.vx, b.vy, d1);
          if (r1.distSq < minDistSq) minDistSq = r1.distSq;
        }

        // Segment 2: [t1, min(maxT, t2)]
        if (maxT > t1) {
          const d2 = Math.min(maxT, t2) - t1;
          const r2 = segmentRelativeCPA(
            p1.x,
            p1.y,
            v2x,
            v2y,
            b.x + b.vx * t1,
            b.y + b.vy * t1,
            b.vx,
            b.vy,
            d2,
          );
          if (r2.distSq < minDistSq) minDistSq = r2.distSq;
        }

        // Segment 3: [t2, min(maxT, t3)]
        if (maxT > t2) {
          const d3 = Math.min(maxT, t3) - t2;
          const r3 = segmentRelativeCPA(
            p2.x,
            p2.y,
            v3x,
            v3y,
            b.x + b.vx * t2,
            b.y + b.vy * t2,
            b.vx,
            b.vy,
            d3,
          );
          if (r3.distSq < minDistSq) minDistSq = r3.distSq;
        }

        // Segment 4: [t3, maxT] — extrapolate with v3
        if (maxT > t3) {
          const d4 = maxT - t3;
          const r4 = segmentRelativeCPA(
            p3.x,
            p3.y,
            v3x,
            v3y,
            b.x + b.vx * t3,
            b.y + b.vy * t3,
            b.vx,
            b.vy,
            d4,
          );
          if (r4.distSq < minDistSq) minDistSq = r4.distSq;
        }

        const minDist = Math.sqrt(minDistSq);
        // NOTE: NO bogus wall-chord check! Bullet path is ALREADY clipped at tb.maxTime by wall trace.
        // Using direction-independent `ab.urgency` ensures running parallel along the bullet
        // NEVER gets a fake time discount — ONLY increasing perpendicular clearance reduces penalty!
        if (minDist < ab.padR) {
          const hardR = ab.hitR + 2.8;
          if (minDist < hardR) {
            const pen = hardR - minDist;
            totalDanger += (1800 + pen * 165) * ab.urgency * ab.dmgWeight;
            if (recordThreats) threatIds.push(b.id);
          } else {
            const frac = (ab.padR - minDist) / Math.max(1, ab.padR - hardR);
            totalDanger += frac * frac * 340 * ab.urgency * ab.dmgWeight;
            if (recordThreats && ab.urgency > 1.8) threatIds.push(b.id);
          }
        }

        // Demolisher wall-impact splash zone check!
        if (b.splashRadius > 0 && tb.hitsWall && tb.maxTime <= maxHorizon) {
          const tImp = tb.maxTime;
          const tx =
            tImp <= t1
              ? self.x + v1x * tImp
              : tImp <= t2
                ? p1.x + v2x * (tImp - t1)
                : tImp <= t3
                  ? p2.x + v3x * (tImp - t2)
                  : p3.x + v3x * (tImp - t3);
          const ty =
            tImp <= t1
              ? self.y + v1y * tImp
              : tImp <= t2
                ? p1.y + v2y * (tImp - t1)
                : tImp <= t3
                  ? p2.y + v3y * (tImp - t2)
                  : p3.y + v3y * (tImp - t3);
          const dImp = dist(tx, ty, tb.impactX, tb.impactY);
          const splashHitR = b.splashRadius + self.radius + 6;
          if (dImp < splashHitR) {
            const pen = splashHitR - dImp;
            const sUrg = 1 / ((tImp + 0.12) * (tImp + 0.12));
            totalDanger += (1100 + pen * 45) * sUrg;
            if (recordThreats) threatIds.push(b.id);
          }
        }
      }
      return totalDanger;
    };

    const simulateDir = (dir: Vec2, isStop: boolean) => {
      if (isStop) {
        const p = { x: self.x, y: self.y };
        return { p1: p, p2: p, p3: p, v1x: 0, v1y: 0, v2x: 0, v2y: 0, v3x: 0, v3y: 0 };
      }
      const p1 = resolveCirclePos(
        map,
        self.x + dir.x * baseSpeed * t1,
        self.y + dir.y * baseSpeed * t1,
        self.radius,
      );
      const s1 = self.effectiveMoveSpeed * getTerrainSpeedMult(obs, p1.x, p1.y);
      const p2 = resolveCirclePos(
        map,
        p1.x + dir.x * s1 * (t2 - t1),
        p1.y + dir.y * s1 * (t2 - t1),
        self.radius,
      );
      const s2 = self.effectiveMoveSpeed * getTerrainSpeedMult(obs, p2.x, p2.y);
      const p3 = resolveCirclePos(
        map,
        p2.x + dir.x * s2 * (t3 - t2),
        p2.y + dir.y * s2 * (t3 - t2),
        self.radius,
      );
      return {
        p1,
        p2,
        p3,
        v1x: (p1.x - self.x) / t1,
        v1y: (p1.y - self.y) / t1,
        v2x: (p2.x - p1.x) / (t2 - t1),
        v2y: (p2.y - p1.y) / (t2 - t1),
        v3x: (p3.x - p2.x) / (t3 - t2),
        v3y: (p3.y - p2.y) / (t3 - t2),
      };
    };

    const desiredLen = Math.hypot(desiredVec.x, desiredVec.y);
    const hasGoalDir = desiredLen > 0.05;
    const desX = hasGoalDir ? desiredVec.x / desiredLen : 0;
    const desY = hasGoalDir ? desiredVec.y / desiredLen : 0;

    // Baseline danger along desiredVec
    let baselineDanger = 0;
    if (activeBullets.length > 0) {
      const bs = simulateDir({ x: desX, y: desY }, !hasGoalDir);
      baselineDanger = evalBulletDanger(
        bs.p1,
        bs.p2,
        bs.p3,
        bs.v1x,
        bs.v1y,
        bs.v2x,
        bs.v2y,
        bs.v3x,
        bs.v3y,
        true,
      );
    }

    // Imminent enemy shot detection ONLY when no active bullet threat (never juke into a live bullet!)
    const imminentShooters: Array<{ dirX: number; dirY: number; dist: number; urgency: number }> = [];
    if (baselineDanger < 120) {
      for (const e of enemies) {
        if (!e.alive || e.fireCooldown > 0.13) continue;
        const d = dist(self.x, self.y, e.x, e.y);
        const eStats = rules.balance.classes[e.tankClass];
        if (d < 90 || d > eStats.bulletRange * 0.95) continue;
        const toSelfAng = Math.atan2(self.y - e.y, self.x - e.x);
        if (Math.abs(angleDiff(e.turretAngle, toSelfAng)) > 0.3) continue;
        if (raycastBulletWalls(map, e.x, e.y, self.x, self.y, eStats.bulletRadius).blocked) continue;
        imminentShooters.push({
          dirX: Math.cos(toSelfAng),
          dirY: Math.sin(toSelfAng),
          dist: d,
          urgency: (0.14 - e.fireCooldown) / 0.14,
        });
      }
    }

    const prevSpd = Math.hypot(self.vx, self.vy);
    const prevDirX = prevSpd > 15 ? self.vx / prevSpd : this.lastMoveDir.x;
    const prevDirY = prevSpd > 15 ? self.vy / prevSpd : this.lastMoveDir.y;

    // Wide teammate separation radius (stops 98px clumping, triple-splash, and HOLD_ALLY!)
    const allyComfortDist = intel.hasEnemyDemolisher ? 132 : 108;

    let bestScore = -Infinity;
    let bestDir: Vec2 = { x: desX, y: desY };
    let bestBulletDanger = Infinity;

    for (let i = 0; i < STEER_DIRS.length; i++) {
      const dir = STEER_DIRS[i];
      const isStop = i === 0;
      const sim = simulateDir(dir, isStop);
      const p3 = sim.p3;

      let score = 0;

      // (A) Exact Multi-Bullet Survival
      const bDanger =
        activeBullets.length > 0
          ? evalBulletDanger(
              sim.p1,
              sim.p2,
              sim.p3,
              sim.v1x,
              sim.v1y,
              sim.v2x,
              sim.v2y,
              sim.v3x,
              sim.v3y,
              false,
            )
          : 0;
      score -= bDanger;

      // (B) Pre-fire anti-lead juke (only when no active bullet danger)
      if (imminentShooters.length > 0 && prevSpd > 25) {
        for (const sh of imminentShooters) {
          const sameAsPrev = isStop ? 0 : dir.x * prevDirX + dir.y * prevDirY;
          if (sameAsPrev > 0.6) {
            score -= (sameAsPrev - 0.5) * 140 * sh.urgency;
          }
          const perpComp = Math.abs(dir.x * -sh.dirY + dir.y * sh.dirX);
          if (!isStop && sameAsPrev < 0.25) {
            score += perpComp * 70 * sh.urgency;
          }
        }
      }

      // (C) Tactical Goal Alignment (evaluated on actual wall-slid displacement!)
      if (hasGoalDir) {
        if (isStop) {
          score -= 60;
        } else {
          const dispX = p3.x - self.x;
          const dispY = p3.y - self.y;
          const dispLen = Math.hypot(dispX, dispY);
          const rawAlign = dir.x * desX + dir.y * desY;
          const actualProgress = (dispX * desX + dispY * desY) / Math.max(1, baseSpeed * t3);
          score += rawAlign * 95 + actualProgress * 120;
          if (dispLen < baseSpeed * t3 * 0.35) {
            score -= 140;
          }
        }
      } else if (isStop) {
        score += 75;
      }

      // (D) Safe Zone Enforcement
      if (map.safeZone.active) {
        const dZone = dist(p3.x, p3.y, map.safeZone.cx, map.safeZone.cy);
        const over = dZone - (map.safeZone.currentRadius - 14);
        if (over > 0) {
          score -= 520 + over * 20;
        }
      }

      // (E) Wall-Trap & Map-Border Avoidance in active combat
      if (combatMode !== 'cover' && navTarget && dist(self.x, self.y, navTarget.x, navTarget.y) < 380) {
        const solidCount = countNearbySolidTiles(map, p3.x, p3.y);
        if (solidCount >= 4) score -= 140;
        else if (solidCount === 3) score -= 65;
        else if (solidCount === 2) score -= 18;
        const edgeDist = Math.min(p3.x, map.width - p3.x, p3.y, map.height - p3.y);
        if (edgeDist < 42) score -= 95;
      }

      // (F) Wide Teammate Anti-Clumping + Active Firing-Lane Avoidance
      for (const ally of teammates) {
        if (!ally.alive) continue;
        const dAlly = dist(p3.x, p3.y, ally.x, ally.y);
        if (dAlly < allyComfortDist) {
          const frac = (allyComfortDist - dAlly) / allyComfortDist;
          // Hard inner repulsion (< 70px), smooth outer spread (70..132px)
          score -= frac * frac * 240 + (dAlly < 68 ? 90 : 0);
        }
      }
      if (rules.friendlyFire) {
        for (const ray of intel.allyAimRays.values()) {
          if (ray.tankId === self.id) continue;
          const rx = p3.x - ray.x;
          const ry = p3.y - ray.y;
          const proj = rx * ray.dx + ry * ray.dy;
          if (proj > 10 && proj < ray.dist + 25) {
            const perpDist = Math.abs(rx * -ray.dy + ry * ray.dx);
            if (perpDist < self.radius + 22) {
              score -= (self.radius + 22 - perpDist) * 16;
            }
          }
        }
      }

      // (G) Enemy Body-Block Avoidance
      for (const e of enemies) {
        if (!e.alive) continue;
        const dE = dist(p3.x, p3.y, e.x, e.y);
        const minE = self.radius + e.radius + (self.tankClass === 'sniper' ? 90 : 22);
        if (dE < minE) {
          score -= ((minE - dE) / minE) * (self.tankClass === 'sniper' ? 260 : 85);
        }
      }

      // (H) Terrain Speed
      const tileAtP3 = getTileAt(map, Math.floor(p3.x / map.tileSize), Math.floor(p3.y / map.tileSize));
      if (tileAtP3 === 'road') score += 24;
      else if (tileAtP3 === 'mud') score -= 50;

      // (I) Velocity continuity hysteresis (stronger during active dodge to prevent flip-flop!)
      if (imminentShooters.length === 0 && !isStop) {
        const cont = dir.x * this.lastMoveDir.x + dir.y * this.lastMoveDir.y;
        score += cont * (baselineDanger > 150 ? 28 : 16);
      }

      if (score > bestScore) {
        bestScore = score;
        bestDir = dir;
        bestBulletDanger = bDanger;
      }
    }

    const dodging =
      baselineDanger > 140 && (bestBulletDanger < baselineDanger * 0.85 || baselineDanger > 450);
    return { move: bestDir, dodging, threatIds };
  }

  // ==========================================================================
  // Elite Multi-Target Ballistics & Adaptive Lead / Dodge-Trap Aiming
  // ==========================================================================

  private selectBestShot(
    obs: TankObservation,
    intel: TeamIntel,
    fromX: number,
    fromY: number,
    currentTurret: number,
    includeFFCheck: boolean,
  ): ShotSolution | null {
    const { self, enemies, map, rules } = obs;
    const bSpd = self.effectiveBulletSpeed;
    const bRad = self.effectiveBulletRadius;
    const startOff = self.radius * 0.55;
    const maxHitCenterDist = self.effectiveRange + startOff + 10;

    let best: ShotSolution | null = null;

    for (const e of enemies) {
      if (!e.alive) continue;
      const rawDist = dist(fromX, fromY, e.x, e.y);
      if (rawDist > maxHitCenterDist + 45) continue;

      const enemyStats = rules.balance.classes[e.tankClass];
      const track = intel.enemyTracks.get(e.id);
      const jitter = track?.jitter ?? 0;

      const leadDamp = jitter > 0.38 ? clamp(1 - (jitter - 0.3) * 0.85, 0.35, 0.85) : 0.97;
      const estVx = (track ? track.avgVx * 0.6 + e.vx * 0.4 : e.vx) * leadDamp;
      const estVy = (track ? track.avgVy * 0.6 + e.vy * 0.4 : e.vy) * leadDamp;

      const effectiveFlightDist = Math.max(0, rawDist - startOff);
      const maxLeadT = Math.min(1.15, (effectiveFlightDist / Math.max(1, bSpd)) * 1.25);
      const lead = this.solveIntercept(fromX, fromY, e.x, e.y, estVx, estVy, bSpd, startOff, maxLeadT);

      let predPos = resolveCirclePos(map, lead.x, lead.y, e.radius);

      // Multi-bullet Dodge-Trap Synergy (using enemy's PREDICTED position against incoming friendly bullet!)
      const trapShift = this.computeDodgeTrapShift(obs, intel, e, lead.t);
      if (trapShift) {
        predPos = resolveCirclePos(map, predPos.x + trapShift.x, predPos.y + trapShift.y, e.radius);
      } else if (rawDist > 85) {
        // Wall-Pin Bias: shift slightly toward enemy's ONLY open escape side!
        const toEx = (e.x - fromX) / Math.max(1, rawDist);
        const toEy = (e.y - fromY) / Math.max(1, rawDist);
        const leftX = -toEy;
        const leftY = toEx;
        const probeR = e.radius + 24;
        const leftBlocked = !isCircleWalkable(
          map,
          predPos.x + leftX * probeR,
          predPos.y + leftY * probeR,
          e.radius,
        );
        const rightBlocked = !isCircleWalkable(
          map,
          predPos.x - leftX * probeR,
          predPos.y - leftY * probeR,
          e.radius,
        );
        if (leftBlocked && !rightBlocked) {
          predPos = resolveCirclePos(map, predPos.x - leftX * 11, predPos.y - leftY * 11, e.radius);
        } else if (rightBlocked && !leftBlocked) {
          predPos = resolveCirclePos(map, predPos.x + leftX * 11, predPos.y + leftY * 11, e.radius);
        }
      }

      const predDist = dist(fromX, fromY, predPos.x, predPos.y);
      const dirPred = normalize(predPos.x - fromX, predPos.y - fromY);
      const rayPred = raycastBulletWalls(
        map,
        fromX + dirPred.x * startOff,
        fromY + dirPred.y * startOff,
        predPos.x,
        predPos.y,
        bRad,
      );

      let chosenPt = predPos;
      let chosenDist = predDist;
      let isWallSplash = false;
      let canShoot = !rayPred.blocked && predDist <= maxHitCenterDist;

      if (!canShoot) {
        const dirRaw = normalize(e.x - fromX, e.y - fromY);
        const rayRaw = raycastBulletWalls(
          map,
          fromX + dirRaw.x * startOff,
          fromY + dirRaw.y * startOff,
          e.x,
          e.y,
          bRad,
        );
        if (!rayRaw.blocked && rawDist <= maxHitCenterDist) {
          chosenPt = { x: e.x, y: e.y };
          chosenDist = rawDist;
          canShoot = true;
        } else if (self.effectiveSplashRadius > 0 && rawDist <= self.effectiveRange + 42) {
          const splashPt = findDemolisherSplashWallPoint(obs, fromX, fromY, e);
          if (splashPt) {
            chosenPt = splashPt;
            chosenDist = dist(fromX, fromY, splashPt.x, splashPt.y);
            isWallSplash = true;
            canShoot = true;
          }
        } else if (
          rayRaw.blocked &&
          isDestructibleTile(rayRaw.hitKind) &&
          rawDist <= self.effectiveRange * 0.85 &&
          dist(rayRaw.hitX, rayRaw.hitY, e.x, e.y) < 42 &&
          self.effectiveWallDamage >= 2
        ) {
          chosenPt = { x: e.x, y: e.y };
          chosenDist = rawDist;
          isWallSplash = true;
          canShoot = true;
        }
      }

      if (!canShoot) continue;

      const aimAngle = Math.atan2(chosenPt.y - fromY, chosenPt.x - fromX);
      const unavoidableD = computeUnavoidableDist(
        bSpd,
        bRad,
        e.radius,
        enemyStats.moveSpeed * getTerrainSpeedMult(obs, e.x, e.y),
        self.radius,
      );
      const guaranteedDirect = !isWallSplash && rawDist <= unavoidableD * 0.92;

      let ffBlocked = false;
      let blockingAlly: TankView | null = null;
      if (includeFFCheck && rules.friendlyFire) {
        const ff = checkExactFriendlyFire(obs, fromX, fromY, aimAngle, chosenDist, guaranteedDirect);
        ffBlocked = ff.unsafe;
        blockingAlly = ff.blockingAlly;
      }

      const ehp = e.hp + e.shield;
      let score = 0;

      const ratioToUnavoid = chosenDist / Math.max(40, unavoidableD);
      if (guaranteedDirect) {
        score += 350;
      } else if (ratioToUnavoid < 1.55) {
        score += 245 - (ratioToUnavoid - 0.9) * 140;
      } else {
        score += Math.max(0, 145 - (chosenDist - unavoidableD) * 0.25);
      }
      if (isWallSplash && self.effectiveSplashRadius > 0) score += 170;
      if (trapShift) score += 105;

      // Kill confirmation bonus
      if (ehp <= self.effectiveDamage * 1.05) score += 330;
      else if (ehp <= self.effectiveDamage * 2.1) score += 155;
      score += (1 - clamp(ehp / Math.max(1, e.maxHp), 0, 1)) * 165;

      if (intel.focusTargetId === e.id) score += 135;
      if (e.tankClass === 'sniper' || e.tankClass === 'demolisher') score += 45;
      if (rawDist < 220) score += 80;

      if (self.effectiveSplashRadius > 0) {
        let cluster = 0;
        for (const o of enemies) {
          if (
            o.id !== e.id &&
            o.alive &&
            dist(e.x, e.y, o.x, o.y) < self.effectiveSplashRadius * 1.6
          ) {
            cluster++;
          }
        }
        score += cluster * 135;
      }

      const angErr = Math.abs(angleDiff(currentTurret, aimAngle));
      score -= angErr * 42;
      if (ffBlocked) score -= 450;

      if (!best || score > best.score) {
        best = {
          enemy: e,
          aimPoint: chosenPt,
          aimAngle,
          aimDist: chosenDist,
          score,
          isWallSplash,
          guaranteedDirect,
          ffBlocked,
          blockingAlly,
        };
      }
    }

    return best;
  }

  private solveIntercept(
    sx: number,
    sy: number,
    tx: number,
    ty: number,
    tvx: number,
    tvy: number,
    bSpd: number,
    startOffset: number,
    maxT: number,
  ): { x: number; y: number; t: number } {
    let t = clamp(Math.max(0, dist(sx, sy, tx, ty) - startOffset) / Math.max(1, bSpd), 0, maxT);
    for (let i = 0; i < 3; i++) {
      const px = tx + tvx * t;
      const py = ty + tvy * t;
      const d = dist(sx, sy, px, py);
      t = clamp(Math.max(0, d - startOffset) / Math.max(1, bSpd), 0, maxT);
    }
    return { x: tx + tvx * t, y: ty + tvy * t, t };
  }

  /**
   * Predicts where an enemy is forced to dodge when another friendly bullet is already
   * on a collision course with them (creates multi-bullet scissor traps!).
   */
  private computeDodgeTrapShift(
    obs: TankObservation,
    intel: TeamIntel,
    enemy: TankView,
    myFlightTime: number,
  ): Vec2 | null {
    if (myFlightTime < 0.08 || myFlightTime > 0.72) return null;
    const { self, map, rules } = obs;
    const eSpd = rules.balance.classes[enemy.tankClass].moveSpeed;

    for (const tb of intel.tracedBullets) {
      const b = tb.bullet;
      if (b.teamId !== self.teamId) continue;
      if (tb.maxTime < 0.04) continue;

      const cpa = segmentRelativeCPA(
        enemy.x,
        enemy.y,
        enemy.vx,
        enemy.vy,
        b.x,
        b.y,
        b.vx,
        b.vy,
        Math.min(tb.maxTime, 0.65),
      );
      const hitR = enemy.radius + b.radius + 9;
      if (cpa.distSq > hitR * hitR || cpa.dt < 0.03) continue;

      const exAtT = enemy.x + enemy.vx * cpa.dt;
      const eyAtT = enemy.y + enemy.vy * cpa.dt;
      const bxAtT = b.x + b.vx * cpa.dt;
      const byAtT = b.y + b.vy * cpa.dt;

      const perpA = { x: -tb.dirY, y: tb.dirX };
      const perpB = { x: tb.dirY, y: -tb.dirX };
      const dodgeDist = clamp(eSpd * Math.min(myFlightTime, cpa.dt + 0.14), 14, 34);

      const aOk = isCircleWalkable(map, exAtT + perpA.x * dodgeDist, eyAtT + perpA.y * dodgeDist, enemy.radius);
      const bOk = isCircleWalkable(map, exAtT + perpB.x * dodgeDist, eyAtT + perpB.y * dodgeDist, enemy.radius);
      let chosen: Vec2;
      if (aOk && !bOk) chosen = perpA;
      else if (bOk && !aOk) chosen = perpB;
      else {
        const dotA = (exAtT - bxAtT) * perpA.x + (eyAtT - byAtT) * perpA.y;
        chosen = dotA >= 0 ? perpA : perpB;
      }
      return { x: chosen.x * dodgeDist * 0.75, y: chosen.y * dodgeDist * 0.75 };
    }
    return null;
  }

  // ==========================================================================
  // Macro Target Selection & Multi-Team FFA Anti-Sandwich
  // ==========================================================================

  private selectNavigationTarget(
    obs: TankObservation,
    intel: TeamIntel,
    profile: ClassProfile,
  ): { enemy: TankView; distance: number; hasLos: boolean; score: number } | null {
    const { self, enemies, map } = obs;
    let best: { enemy: TankView; distance: number; hasLos: boolean; score: number } | null = null;

    for (const e of enemies) {
      if (!e.alive) continue;
      const d = dist(self.x, self.y, e.x, e.y);
      const wall = raycastBulletWalls(map, self.x, self.y, e.x, e.y, self.effectiveBulletRadius);
      const hasLos = !wall.blocked;

      let score = Math.max(0, 720 - d * 0.55) - Math.abs(d - profile.idealDist) * 0.18;
      if (hasLos && d <= self.effectiveRange) score += 260;
      else if (hasLos) score += 120;

      const ehp = e.hp + e.shield;
      const hpFrac = ehp / Math.max(1, e.maxHp);
      score += (1 - clamp(hpFrac, 0, 1)) * 230;
      if (ehp <= self.effectiveDamage * 1.15) score += 185;

      if (intel.focusTargetId === e.id && d < self.effectiveRange * 1.5) {
        score += 145;
      }

      if (self.tankClass === 'scout' && (e.tankClass === 'sniper' || e.tankClass === 'demolisher')) {
        score += 95;
      } else if (self.tankClass === 'sniper' && (e.tankClass === 'sniper' || e.tankClass === 'heavy')) {
        score += 55;
      }

      if (intel.isFFA) {
        const teamCluster = intel.enemyTeams.find((c) => c.teamId === e.teamId);
        if (teamCluster && teamCluster.count === 1) score += 110;
        if (hpFrac < 0.5) score += 130;
      }

      if (!best || score > best.score) {
        best = { enemy: e, distance: d, hasLos, score };
      }
    }
    return best;
  }

  private computeFFAAntiSandwich(obs: TankObservation, intel: TeamIntel): Vec2 | null {
    const { self, map } = obs;
    const nearbyTeams = intel.enemyTeams.filter(
      (c) => dist(self.x, self.y, c.cx, c.cy) < 620,
    );
    if (nearbyTeams.length < 2) return null;

    let threatX = 0;
    let threatY = 0;
    let bracketed = false;
    for (let i = 0; i < nearbyTeams.length; i++) {
      const d = Math.max(120, dist(self.x, self.y, nearbyTeams[i].cx, nearbyTeams[i].cy));
      const a = normalize(nearbyTeams[i].cx - self.x, nearbyTeams[i].cy - self.y);
      threatX += a.x / d;
      threatY += a.y / d;
      for (let j = i + 1; j < nearbyTeams.length; j++) {
        const b = normalize(nearbyTeams[j].cx - self.x, nearbyTeams[j].cy - self.y);
        if (a.x * b.x + a.y * b.y < 0.15) {
          bracketed = true;
        }
      }
    }

    if (!bracketed) return null;

    const toAnchor = normalize(intel.ffaSafeAnchor.x - self.x, intel.ffaSafeAnchor.y - self.y);
    const awayThreats = normalize(-threatX, -threatY);
    const toCenter = normalize(map.safeZone.cx - self.x, map.safeZone.cy - self.y);
    const dCen = dist(self.x, self.y, map.safeZone.cx, map.safeZone.cy);
    const nearEdge = map.safeZone.active && dCen > map.safeZone.currentRadius - 95;
    if (nearEdge) {
      // Never get pushed backward into toxic zone; circle inward toward safe anchor!
      return normalize(
        toAnchor.x * 0.95 + toCenter.x * 0.8 + awayThreats.x * 0.35,
        toAnchor.y * 0.95 + toCenter.y * 0.8 + awayThreats.y * 0.35,
      );
    }
    return normalize(
      awayThreats.x * 0.85 + toAnchor.x * 0.85 + toCenter.x * 0.25,
      awayThreats.y * 0.85 + toAnchor.y * 0.85 + toCenter.y * 0.25,
    );
  }

  // ==========================================================================
  // Weighted A* Pathfinding & Corridor Check
  // ==========================================================================

  private getOrComputePath(obs: TankObservation, goal: Vec2, profile: ClassProfile): Vec2[] {
    const { self, map } = obs;

    while (
      this.cachedPath.length > 0 &&
      dist(self.x, self.y, this.cachedPath[0].x, this.cachedPath[0].y) < map.tileSize * 0.72
    ) {
      this.cachedPath.shift();
    }

    const goalMoved = !this.pathGoal || dist(goal.x, goal.y, this.pathGoal.x, this.pathGoal.y) > 72;
    if (this.replanTimer <= 0 || goalMoved || this.cachedPath.length === 0) {
      const wallDmg = Math.max(0.5, self.effectiveWallDamage);
      const szActive = map.safeZone.active;
      const szCx = map.safeZone.cx;
      const szCy = map.safeZone.cy;
      const szR = map.safeZone.currentRadius - 20;
      const ts = map.tileSize;

      const tileCost = (kind: TileKind, c: number, r: number, hp: number): number => {
        let base: number;
        switch (kind) {
          case 'road':
            base = 0.76;
            break;
          case 'empty':
            base = 1.0;
            break;
          case 'mud':
            base = 1.7;
            break;
          case 'brick':
            base = 1.15 + (Math.max(1, hp) / wallDmg) * profile.brickCostMult;
            break;
          case 'reinforced':
            base = 1.5 + (Math.max(1, hp) / wallDmg) * profile.reinforcedCostMult;
            break;
          case 'steel':
          case 'water':
            return Infinity;
        }
        if (szActive) {
          const wx = (c + 0.5) * ts;
          const wy = (r + 0.5) * ts;
          if (Math.hypot(wx - szCx, wy - szCy) > szR) {
            base += 8.0;
          }
        }
        return base;
      };

      this.cachedPath = findTacticalPath(map, self.x, self.y, goal.x, goal.y, tileCost, 1400);
      this.pathGoal = { x: goal.x, y: goal.y };
      this.replanTimer = 0.26;
    }

    return this.cachedPath;
  }

  private isCorridorWalkable(
    map: MapView,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    radius: number,
  ): boolean {
    const d = dist(x0, y0, x1, y1);
    const steps = Math.max(2, Math.ceil(d / 14));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const sx = x0 + (x1 - x0) * t;
      const sy = y0 + (y1 - y0) * t;
      if (!isCircleWalkable(map, sx, sy, radius + 1.5)) return false;
    }
    return true;
  }
}

export const neonBotAlgorithm: TankAlgorithm = {
  meta: {
    id: 'neon',
    name: 'Neon 坦克',
    shortLabel: 'NEON',
    version: '2.0.0',
    author: 'Neon',
    description:
      '新一代高阶战术算法：25向三段连续相对轨迹精确躲弹、零友伤精准后置解算与多弹夹杀预判、宽弧交叉火力阵型、全队道具协同与多队混战防夹击。',
    badgeColor: '#22d3ee',
  },
  createController(ctx) {
    return new NeonTankController(ctx);
  },
};
