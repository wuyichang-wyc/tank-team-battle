import type {
  BulletView, MapView, SafeZoneState, TankAlgorithm, TankObservation,
  TankView, Vec2,
} from './sdk';
import {
  angleDiff, checkFriendlyFireRisk, computeLeadAim, findTacticalPath, isCircleWalkable,
  isDestructibleTile, isPassableTile, normalize, raycastBulletWalls, tileCenter, worldToTile,
} from './helpers';
import type { WallRayResult } from './helpers';

const ID = 'astra-6.3';
const MEMORY = ID + '/plan';
const TAU = Math.PI * 2;
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
const length = (x: number, y: number) => Math.sqrt(x * x + y * y);
const distance = (a: Vec2, b: Vec2) => length(a.x - b.x, a.y - b.y);
const toward = (a: Vec2, b: Vec2) => normalize(b.x - a.x, b.y - a.y);
const from = (p: Vec2, v: Vec2, k: number): Vec2 => ({ x: p.x + k * v.x, y: p.y + k * v.y });
const direction = (a: number): Vec2 => ({ x: Math.cos(a), y: Math.sin(a) });
const center = (z: SafeZoneState): Vec2 => ({ x: z.cx, y: z.cy });

function radiusAfter(z: SafeZoneState, seconds: number) {
  const speed = z.shrinkSpeedMult ?? 1;
  if (!z.enabled || speed <= 0) return z.currentRadius;
  let wait = z.active ? 0 : (z.remainingCountdown ?? 0) / speed;
  if (!z.active && z.noKillAccelEnabled &&
      (z.noKillInterval ?? 15) - (z.timeSinceLastKill ?? 0) <= seconds) {
    wait = Math.max(0, wait - (z.noKillReduction ?? 15) / speed);
  }
  const duration = z.active ? z.remainingShrinkTime ?? 0 : (z.shrinkDuration ?? 75) / speed;
  return z.currentRadius + (z.minRadius - z.currentRadius) *
    clamp((seconds - wait) / Math.max(0.01, duration), 0, 1);
}

function speedAt(obs: TankObservation, p: Vec2) {
  const { tileSize, tiles, cols } = obs.map;
  const kind = tiles[Math.floor(p.y / tileSize) * cols + Math.floor(p.x / tileSize)];
  const t = obs.rules.balance.terrain;
  return kind === 'road' ? t.roadSpeedMult : kind === 'mud' ? t.mudSpeedMult : 1;
}

interface Track {
  vx: number;
  vy: number;
  change: number;
}

interface Plan {
  tick: number;
  count: number;
  groups: number;
  crowdedRing: boolean;
  anchor: Vec2;
  focus: string;
  strong: boolean;
  trailing: boolean;
  items: Map<string, string>;
  tracks: Map<string, Track>;
  reservations: Map<string, Vec2>;
  walls: Map<string, (Vec2 & { cell: number }) | null>;
}

// One plan per team, including when the first member of the previous frame died.
function teamPlan(obs: TankObservation, memory: Map<string, unknown>): Plan {
  const { self: s, teammates, enemies, map, tick } = obs;
  const prev = memory.get(MEMORY) as Plan | undefined;
  const count = teammates.length + enemies.length;
  if (prev && prev.count === count && tick - prev.tick < 12) return prev;
  const members = [s, ...teammates].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const ours = members.filter(t => t.algorithmId === s.algorithmId);
  const mean = { x: 0, y: 0 };
  for (const t of members) {
    mean.x += t.x / members.length;
    mean.y += t.y / members.length;
  }
  const hp = members.reduce((v, t) => v + t.hp + t.shield, 0);
  const groups = new Map<string, number>();
  const tracks = new Map<string, Track>();
  const z = map.safeZone;
  const c = center(z);
  let best = -Infinity;
  let focus: TankView | undefined;
  for (const e of enemies) {
    groups.set(e.teamId, (groups.get(e.teamId) ?? 0) + e.hp + e.shield);
    const old = prev?.tracks.get(e.id);
    tracks.set(e.id, old ? {
      vx: old.vx * 0.45 + e.vx * 0.55,
      vy: old.vy * 0.45 + e.vy * 0.55,
      change: old.change * 0.55 + length(e.vx - old.vx, e.vy - old.vy) * 0.45,
    } : { vx: e.vx, vy: e.vy, change: 0 });
    const score = -distance(mean, e) - 0.65 * (e.hp + e.shield) +
      (prev?.focus === e.id ? 65 : 0) - Math.max(0, distance(e, c) - z.currentRadius);
    if (score > best) { best = score; focus = e; }
  }
  // With six teams and permanent obstacles in the final ring, stagger the return.
  // Decide once, before the first elimination changes the number of visible teams.
  const crowdedRing = prev?.crowdedRing ?? (groups.size === 5 && z.enabled &&
    map.tiles.some((tile, i) => tile === 'steel' &&
      distance(c, tileCenter(map, i % map.cols, Math.floor(i / map.cols))) <= z.minRadius));
  const strong = hp > Math.max(0, ...groups.values()) * 1.2;
  // At the engine's 300 s cap only living tanks and actual HP count first.
  // Total damage is unavailable to the controller, so treat ties as uncertain.
  const trailing = obs.elapsedTime >= 285 && [...groups.keys()].some(id => {
    const rivals = enemies.filter(t => t.teamId === id);
    return rivals.length > members.length || (rivals.length === members.length &&
      rivals.reduce((n, t) => n + t.hp, 0) >= members.reduce((n, t) => n + t.hp, 0));
  });
  // In a free-for-all, prefer a reachable, less crowded sector on our side.
  let anchor: Vec2 = focus ?? c;
  if (groups.size > 1 && !trailing) {
    const r = crowdedRing
      ? Math.min(Math.hypot(c.x, c.y), radiusAfter(z, 1) - 12)
      : Math.min(Math.hypot(c.x, c.y) * 0.93, radiusAfter(z, 5) * 0.87);
    const margin = crowdedRing ? 62 : 84;
    let min = Infinity;
    for (let i = 0; i < 48; i++) {
      const p = from(c, direction(i * TAU / 48), r);
      p.x = clamp(p.x, margin, map.width - margin);
      p.y = clamp(p.y, margin, map.height - margin);
      if (!isCircleWalkable(map, p.x, p.y, s.radius)) continue;
      let cost = distance(mean, p) * 0.78 + (prev ? 0.35 * distance(prev.anchor, p) : 0);
      for (const e of enemies) cost += Math.max(0, 600 - distance(e, p)) * 0.44;
      if (cost < min) { min = cost; anchor = p; }
    }
  }

  // Each member and each item can win at most one bid. Rebuild expired claims.
  const bids: { value: number; member: string; item: string }[] = [];
  for (const p of obs.powerUps) {
    for (const t of ours) {
      const time = distance(t, p) / obs.rules.balance.classes[t.tankClass].moveSpeed;
      if (time > p.ttl + p.spawnEta || distance(p, c) > radiusAfter(z, time + 1)) continue;
      const benefit = p.kind === 'repair'
        ? Math.min(t.maxHp - t.hp, t.maxHp * obs.rules.balance.powerUps.repairPercent) * 1.65
        : p.kind === 'shield' ? obs.rules.balance.powerUps.shieldAmount - t.shield : 36;
      const value = benefit - Math.max(time, p.spawnEta) * 14 +
        (prev?.items.get(t.id) === p.id ? 10 : 0);
      if (value > 0 && benefit > 0) bids.push({ value, member: t.id, item: p.id });
    }
  }
  const items = new Map<string, string>();
  const taken = new Set<string>();
  for (const b of bids.sort((a, b) => b.value - a.value)) {
    if (items.has(b.member) || taken.has(b.item)) continue;
    items.set(b.member, b.item);
    taken.add(b.item);
  }
  const plan: Plan = {
    tick, count, groups: groups.size, crowdedRing, anchor, focus: focus?.id ?? '', strong, trailing,
    items, tracks, reservations: new Map(), walls: new Map(),
  };
  memory.set(MEMORY, plan);
  return plan;
}

// Find a usable cell even when the zone center lies inside water or steel.
function landing(map: MapView, goal: Vec2, radius: number): Vec2 {
  if (isCircleWalkable(map, goal.x, goal.y, radius)) return goal;
  const { col, row } = worldToTile(map, goal.x, goal.y);
  let nearest = Infinity;
  let result = goal;
  for (let n = 1; n <= 6; n++) {
    for (let y = Math.max(0, row - n); y <= Math.min(map.rows - 1, row + n); y++) {
      for (let x = Math.max(0, col - n); x <= Math.min(map.cols - 1, col + n); x++) {
        if (!isPassableTile(map.tiles[y * map.cols + x])) continue;
        const p = tileCenter(map, x, y);
        const d = distance(goal, p);
        if (d < nearest && isCircleWalkable(map, p.x, p.y, radius)) {
          result = p;
          nearest = d;
        }
      }
    }
    if (nearest < n * map.tileSize) break;
  }
  return result;
}

interface Route {
  goal: Vec2;
  until: number;
  path: Vec2[];
  seconds: number;
  partial: boolean;
  signature: number;
}

function routeSignature(map: MapView, path: Vec2[]) {
  // The engine updates tiles in place. Snapshot costs, not the array reference.
  let sum = 0;
  for (const p of path) {
    const i = Math.floor(p.y / map.tileSize) * map.cols + Math.floor(p.x / map.tileSize);
    if (isDestructibleTile(map.tiles[i])) sum += map.tileHp[i];
  }
  return sum;
}

function straight(map: MapView, start: Vec2, end: Vec2, radius: number) {
  const n = Math.ceil(distance(start, end) / 8);
  for (let k = 1; k <= n; k++) {
    if (!isCircleWalkable(map, start.x + (end.x - start.x) * k / n,
      start.y + (end.y - start.y) * k / n, radius)) return false;
  }
  return true;
}

function navigate(obs: TankObservation, goal: Vec2, old: Route | undefined, stuck: boolean): Route {
  const { self: s, map, tick } = obs;
  if (old && !stuck && tick < old.until && distance(old.goal, goal) < 44 &&
      old.signature === routeSignature(map, old.path)) {
    while (old.path.length && distance(s, old.path[0]) < 9) old.path.shift();
    if (old.path.length) return old;
  }
  const dest = landing(map, goal, s.radius);
  const terrain = obs.rules.balance.terrain;
  const z = map.safeZone;
  const c = center(z);
  const future = radiusAfter(z, 3);
  const walkTime = map.tileSize / s.effectiveMoveSpeed;
  const path = straight(map, s, dest, s.radius) ? [dest] :
    findTacticalPath(map, s.x, s.y, dest.x, dest.y, (kind, col, row, hp) => {
      let cost = 1;
      if (kind === 'road') cost = Math.max(0.78, 1 / terrain.roadSpeedMult);
      if (kind === 'mud') cost = 1 / terrain.mudSpeedMult;
      if (isDestructibleTile(kind)) {
        cost += (Math.ceil(hp / s.effectiveWallDamage) * s.effectiveFireCooldown + 0.22) / walkTime;
      } else if (!isPassableTile(kind)) return Infinity;
      const p = tileCenter(map, col, row);
      if (distance(p, c) > future) cost += 2;
      if (stuck && obs.teammates.some(t => distance(p, t) < 36)) cost += 6;
      return cost;
    }, map.rows * map.cols);
  const partial = !path.length || distance(path[path.length - 1], dest) > 1;
  let seconds = 0;
  let prev: Vec2 = s;
  for (const p of path) {
    const { col, row } = worldToTile(map, p.x, p.y);
    const idx = row * map.cols + col;
    if (isDestructibleTile(map.tiles[idx])) {
      seconds += Math.ceil(map.tileHp[idx] / s.effectiveWallDamage) * s.effectiveFireCooldown;
    }
    // A straight segment can cross multiple roads or mud tiles.
    const dist = distance(prev, p);
    const samples = Math.max(1, Math.ceil(dist / (map.tileSize * 0.5)));
    for (let k = 0; k < samples; k++) {
      const t = (k + 0.5) / samples;
      const mid = { x: prev.x + (p.x - prev.x) * t, y: prev.y + (p.y - prev.y) * t };
      seconds += dist / (samples * speedAt(obs, mid) * s.effectiveMoveSpeed);
    }
    prev = p;
  }
  for (let i = Math.min(5, path.length - 1); i > 0; i--) {
    if (straight(map, s, path[i], s.radius)) {
      path.splice(0, i);
      break;
    }
  }
  return { goal, path, seconds, partial, signature: routeSignature(map, path), until: tick + (partial ? 6 : 16) };
}

interface Aim {
  enemy: TankView;
  point: Vec2;
  range: number;
  wall: WallRayResult;
  score: number;
}

function selectAim(obs: TankObservation, plan: Plan, last?: string) {
  const { self: s, map } = obs;
  let best: Aim | undefined;
  const speed = s.effectiveBulletSpeed;
  for (const e of obs.enemies) {
    const d = distance(s, e);
    if (d > s.effectiveRange + 160 && e.id !== plan.focus && best) continue;
    const track = plan.tracks.get(e.id);
    const trust = d < 130 ? 0.1 : clamp(0.58 - (track?.change ?? 0) / 500, 0.2, 0.45);
    const vx = (0.78 * e.vx + 0.22 * (track?.vx ?? e.vx)) * trust;
    const vy = (0.78 * e.vy + 0.22 * (track?.vy ?? e.vy)) * trust;
    const lead = computeLeadAim(s.x, s.y, e.x, e.y, vx, vy, speed);
    // A moving sprite can stop or slide along the next blocked tile.
    const point = isCircleWalkable(map, lead.x, lead.y, e.radius) ? lead :
      from(e, { x: vx, y: vy }, lead.timeToHit * 0.25);
    const r = distance(s, point);
    const angle = Math.atan2(point.y - s.y, point.x - s.x);
    const turn = Math.abs(angleDiff(s.turretAngle, angle)) / s.effectiveTurretTurnSpeed;
    const wall = raycastBulletWalls(map, s.x, s.y, point.x, point.y, s.effectiveBulletRadius);
    const clear = !wall.blocked || wall.distance > r - e.radius;
    const canReach = r < s.effectiveRange + e.radius;
    const score = (clear ? 280 : isDestructibleTile(wall.hitKind) ? 100 : 0) +
      (canReach ? 130 : 0) - d * 0.64 - Math.max(0, turn - s.fireCooldown) * 180 +
      (e.id === plan.focus ? 54 : 0) + (e.id === last ? 35 : 0) +
      (e.hp + e.shield <= s.effectiveDamage ? 85 : 0) - (e.hp + e.shield) * 0.24;
    if (!best || score > best.score) best = { enemy: e, point, range: r, wall, score };
  }
  return best;
}

// Screen-space distance at which the other sprite can move one collision radius.
function reactionDistance(obs: TankObservation, enemy: TankView) {
  const s = obs.self;
  return (s.effectiveBulletRadius + enemy.radius) * s.effectiveBulletSpeed /
    obs.rules.balance.classes[enemy.tankClass].moveSpeed;
}

function action(obs: TankObservation, move: Vec2, aim?: Aim, breach?: Vec2) {
  const { self: s, map } = obs;
  const point = breach ?? aim?.point;
  const idle = { fire: false, blocked: false, angle: s.turretAngle, point };
  if (!point) return idle;
  const next = from(s, move, s.effectiveMoveSpeed * speedAt(obs, s) * obs.dt);
  const p = isCircleWalkable(map, next.x, next.y, s.radius) ? next : s;
  idle.angle = Math.atan2(point.y - p.y, point.x - p.x);
  const delta = angleDiff(s.turretAngle, idle.angle);
  const step = s.effectiveTurretTurnSpeed * obs.dt;
  const actual = s.turretAngle + clamp(delta, -step, step);
  if (s.fireCooldown > 0) return idle;
  const v = direction(actual);
  const origin = from(p, v, s.radius * 0.55);
  const r = distance(origin, point);
  if (Math.abs(delta) > step + Math.atan2((aim?.enemy.radius ?? 12) * 0.58, r)) return idle;
  const end = from(origin, v, r);
  const wall = raycastBulletWalls(map, origin.x, origin.y, end.x, end.y, s.effectiveBulletRadius);
  const hitWall = wall.blocked && (breach !== undefined || wall.distance < r - (aim?.enemy.radius ?? 0));
  if (hitWall && !isDestructibleTile(wall.hitKind) &&
      wall.distance + s.effectiveSplashRadius < r) return idle;
  const impact = hitWall ? wall.distance : r;
  if (impact > s.effectiveRange + (hitWall ? 0 : aim?.enemy.radius ?? 0)) return idle;
  // Avoid spending the next cooldown on a marginal attempt just before closing the gap.
  if (aim && !hitWall && !breach && (aim.enemy.fireCooldown < 0.6 || aim.enemy.vx || aim.enemy.vy)) {
    const window = reactionDistance(obs, aim.enemy) + aim.enemy.radius;
    if (r > window && r < window + s.effectiveMoveSpeed * s.effectiveFireCooldown * 1.4 &&
        (p.x - s.x) * v.x + (p.y - s.y) * v.y > 0.25) return idle;
  }
  if (obs.rules.friendlyFire && obs.teammates.length) {
    // A miss can continue past the intended target. Check the whole lane, then
    // check the earlier splash separately as the helper only models its endpoint.
    const risk = checkFriendlyFireRisk(origin.x, origin.y, actual, s.effectiveBulletSpeed,
      s.effectiveBulletRadius, s.effectiveRange, 0, obs.teammates, map, 4);
    if (risk.unsafe) return { ...idle, blocked: true };
    if (s.effectiveSplashRadius > 0) {
      const splash = checkFriendlyFireRisk(origin.x, origin.y, actual, s.effectiveBulletSpeed,
        s.effectiveBulletRadius, impact, s.effectiveSplashRadius, obs.teammates, map, 8);
      if (splash.unsafe) return { ...idle, blocked: true };
      // An intervening sprite can trigger the splash before the intended endpoint.
      for (const e of obs.enemies) {
        const along = (e.x - origin.x) * v.x + (e.y - origin.y) * v.y;
        if (along <= 0 || along >= impact - e.radius) continue;
        const time = along / s.effectiveBulletSpeed;
        const pos = { x: e.x + e.vx * time, y: e.y + e.vy * time };
        const off = Math.abs((pos.x - origin.x) * v.y - (pos.y - origin.y) * v.x);
        if (off > s.effectiveBulletRadius + e.radius + 3) continue;
        for (const t of obs.teammates) {
          const gap = length(pos.x - t.x - t.vx * time, pos.y - t.y - t.vy * time);
          if (gap < s.effectiveSplashRadius + t.radius + 6) return { ...idle, blocked: true };
        }
      }
    }
  }
  return { ...idle, fire: true };
}

interface Hazard {
  b: BulletView;
  end: number;
  burst: Vec2 | null;
}

function hazards(obs: TankObservation, plan: Plan) {
  const { self: s, map } = obs;
  const list: Hazard[] = [];
  for (const b of obs.bullets) {
    if (b.ownerId === s.id || (!obs.rules.friendlyFire && b.teamId === s.teamId)) continue;
    const dx = b.x - s.x;
    const dy = b.y - s.y;
    const reach = Math.min(b.remainingRange, b.speed * 0.68);
    const margin = b.splashRadius + s.radius + b.radius + 0.68 * s.effectiveMoveSpeed * 1.25;
    if (dx * dx + dy * dy > (reach + margin) ** 2 || dx * b.vx + dy * b.vy > b.speed * margin) continue;
    if (Math.abs(dx * b.vy - dy * b.vx) > b.speed * margin) continue;
    let wall = plan.walls.get(b.id);
    if (wall === undefined || (wall && wall.cell >= 0 && isPassableTile(map.tiles[wall.cell]))) {
      const ray = raycastBulletWalls(map, b.x, b.y, b.x + b.vx * b.remainingRange / b.speed,
        b.y + b.vy * b.remainingRange / b.speed, b.radius);
      wall = ray.blocked ? { x: ray.hitX, y: ray.hitY, cell: ray.hitRow * map.cols + ray.hitCol } : null;
      plan.walls.set(b.id, wall);
    }
    const end = (wall ? distance(b, wall) : b.remainingRange) / b.speed;
    list.push({ b, end: Math.min(0.68, end), burst: end <= 0.68 && b.splashRadius ? wall : null });
  }
  return list;
}

// Score the closest approach in game pixels, clipped to wall contact and lifetime.
function danger(obs: TankObservation, threats: Hazard[], velocity: Vec2) {
  const s = obs.self;
  let cost = 0;
  for (const { b, end, burst } of threats) {
    const dx = b.x - s.x;
    const dy = b.y - s.y;
    const vx = b.vx - velocity.x;
    const vy = b.vy - velocity.y;
    const t = clamp(-(dx * vx + dy * vy) / (vx * vx + vy * vy + 0.001), 0, end);
    const gap = length(dx + t * vx, dy + t * vy) - s.radius - b.radius;
    if (gap < 12) {
      cost += (gap < 1 ? 2 : 0) * b.damage / (t + 0.14) +
        (12 - gap) * (t < 0.32 ? 5 : 1.4) / (0.25 + t);
    }
    if (burst) {
      const d = length(burst.x - s.x - velocity.x * end, burst.y - s.y - velocity.y * end);
      cost += Math.max(0, b.splashRadius + s.radius - d) * 1.6;
    }
  }
  return cost;
}

const directions = Array.from({ length: 16 }, (_, i) => direction(TAU * i / 16));
const zero = { x: 0, y: 0 };

function chooseMove(obs: TankObservation, wish: Vec2, last: Vec2, plan: Plan,
  threats: Hazard[], returning: boolean) {
  const { self: s, map } = obs;
  const speed = s.effectiveMoveSpeed * speedAt(obs, s);
  const z = map.safeZone;
  const future = radiusAfter(z, 0.32) - 12;
  // On a crowded return path, relax spacing but keep the close-contact penalty.
  const squeeze = plan.crowdedRing && returning;
  const nearby = obs.teammates.filter(t => distance(s, t) < 115);
  let best = -Infinity;
  let result = zero;
  const candidates = [wish, last, zero, ...directions];
  for (let dir of candidates) {
    let v = { x: dir.x * speed, y: dir.y * speed };
    let p = from(s, v, 0.28);
    let score = (dir.x * wish.x + dir.y * wish.y) * (squeeze ? 48 : 24) +
      (dir.x * last.x + dir.y * last.y) * 3;
    if (!isCircleWalkable(map, s.x + v.x * 0.08, s.y + v.y * 0.08, s.radius)) continue;
    if (!isCircleWalkable(map, p.x, p.y, s.radius)) {
      score -= 15;
      dir = from(zero, dir, 0.52);
      v = from(zero, v, 0.52);
      p = from(s, v, 0.28);
    }
    if (dir === zero && wish === zero) score += 12;
    score -= danger(obs, threats, v);
    // A return route may initially go outward to escape a cul-de-sac.
    score -= Math.max(0, length(p.x - z.cx, p.y - z.cy) - future) * (returning ? 0.12 : 1.45);
    for (const ally of nearby) {
      const futureAlly = plan.reservations.get(ally.id) ??
        { x: ally.x + ally.vx * 0.22, y: ally.y + ally.vy * 0.22 };
      const gap = distance(p, futureAlly) - s.radius - ally.radius;
      if (gap < 27) score -= (27 - gap) * (gap < 2 ? 1.5 : squeeze ? 0.12 : 0.45);
    }
    if (score > best) { best = score; result = dir; }
  }
  plan.reservations.set(s.id, from(s, result, speed * 0.25));
  return result;
}

export const astra63BotAlgorithm: TankAlgorithm = {
  meta: {
    id: ID, name: 'Astra 6.3', version: '6.3.0', shortLabel: 'A6.3', author: 'Codex',
    description: '共享任务与道具分配，预测移动风险，动态规划进圈路线。',
    badgeColor: '#14b8a6',
  },
  createController({ seed }) {
    const offset = direction((seed % 16) * TAU / 16);
    let route: Route | undefined;
    let escape: Route | undefined;
    let lastMove = zero;
    let lastTarget: string | undefined;
    let sample: Vec2 | undefined;
    let stuckUntil = 0;
    let returnUntil = 0;
    let side = seed % 2 ? 1 : -1;
    return {
      update(obs, memory) {
        const { self: s, tick, map } = obs;
        const plan = teamPlan(obs, memory);
        const { crowdedRing } = plan;
        const aim = selectAim(obs, plan, lastTarget);
        const target = aim?.enemy;
        lastTarget = target?.id;
        const threats = hazards(obs, plan);
        const z = map.safeZone;
        const c = center(z);
        const item = obs.powerUps.find(p => p.id === plan.items.get(s.id));
        const radial = distance(c, s);
        // Rejoin the moving safe area in stages instead of converging on one central tile.
        const inner = z.minRadius * 0.48;
        const shelter = crowdedRing ? Math.max(inner, radiusAfter(z, 5) - 155) : inner;
        const safeGoal = from(c, toward(c, s), Math.min(shelter, radial));
        if (z.enabled && radial > radiusAfter(z, 14) - 32) {
          escape = navigate(obs, safeGoal, escape, false);
          if (radial > radiusAfter(z, escape.seconds + 1) - (crowdedRing ? 24 : 32)) {
            returnUntil = tick + (crowdedRing ? 42 : 36);
          }
        }
        const returning = tick < returnUntil;
        const press = plan.groups === 1 || plan.trailing;
        const visible = aim && !aim.wall.blocked && aim.range < s.effectiveRange;
        const contested = visible && aim.range < 230;
        const collecting = item && (press || distance(item, s) < 135) && (!contested || distance(item, s) < 110);
        // Spread around one shared destination without sending everyone to the same tile.
        let goal = press ? plan.anchor : from(plan.anchor, offset, Math.min(65, z.currentRadius * 0.36));
        if (crowdedRing && !press && z.enabled) {
          // Constrain the actual slot, including its outward offset, to the future ring.
          const limit = Math.max(0, radiusAfter(z, 3) - 42);
          if (distance(goal, c) > limit) goal = from(c, toward(c, goal), limit);
        }
        let label = press ? '会合' : '游走';
        if (returning) {
          goal = safeGoal;
          label = '进圈';
        } else if (collecting) {
          goal = item;
          label = '拾取';
        } else if (press && target && (!plan.strong || visible)) {
          goal = target;
          label = '接近';
        }
        if (tick % 30 === 1) {
          if (sample && distance(s, sample) < 7 &&
              ((crowdedRing && returning) || length(lastMove.x, lastMove.y) > 0.5) &&
              distance(s, goal) > 60) {
            stuckUntil = tick + 16;
            side *= -1;
            route = undefined;
          }
          sample = { x: s.x, y: s.y };
        }
        const stuck = tick < stuckUntil;
        const engage = aim && target && visible && !returning && !collecting &&
          (press || aim.range < (crowdedRing ? 125 : plan.strong ? 290 : 196));
        let wish: Vec2;
        let breach: Vec2 | undefined;
        if (engage) {
          route = undefined;
          const axis = toward(s, target);
          const range = clamp(reactionDistance(obs, target) * 0.55, 31, 88) +
            clamp((s.fireCooldown - target.fireCooldown - 0.08) * 220, 0, 140);
          const push = clamp((aim.range - range) / 22, -1, 1);
          const drift = side * (Math.abs(push) > 0.8 ? 0.04 : 0.84);
          wish = normalize(axis.x * push - axis.y * drift, axis.y * push + axis.x * drift);
          label = '机动';
        } else if (!press && !returning && !collecting && distance(s, goal) < 32) {
          route = undefined;
          wish = zero;
          label = '守位';
        } else {
          route = navigate(obs, goal, returning ? escape : route, tick === stuckUntil - 16);
          const wp = route.path[0];
          if (wp) {
            const { col, row } = worldToTile(map, wp.x, wp.y);
            if (isDestructibleTile(map.tiles[row * map.cols + col]) && !contested) {
              breach = wp;
              label = '开路';
            }
          }
          wish = wp && distance(s, wp) > 5 ? toward(s, wp) : zero;
          if (!wp && route.partial) wish = toward(s, c);
        }
        if (stuck && !breach) {
          wish = { x: -wish.y * side, y: wish.x * side };
          label = '让行';
        }
        const move = chooseMove(obs, wish, lastMove, plan, threats, returning);
        const shot = action(obs, move, aim, breach);
        if (!press && aim?.wall.blocked && !breach) shot.fire = false;
        const dodging = threats.length > 0 && danger(obs, threats,
          from(zero, wish, s.effectiveMoveSpeed * speedAt(obs, s))) > 25;
        lastMove = move;
        return {
          moveX: move.x, moveY: move.y, fire: shot.fire, aimAngle: shot.angle,
          debug: {
            stateLabel: dodging ? '避让' : shot.blocked ? '停火' : label,
            path: route?.path, moveVector: move, aimPoint: shot.point, targetId: target?.id,
            dodgeVector: dodging ? move : undefined, friendlyFireBlocked: shot.blocked,
            threatBulletIds: threats.map(t => t.b.id),
          },
        };
      },
    };
  },
};
