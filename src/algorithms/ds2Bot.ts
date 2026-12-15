/**
 * DS2 Tank Algorithm — single-file implementation.
 *
 * Sections: math → shared types → map/world → A* pathing → perception → class
 * profiles/cover/zone → gunnery → MPC motion → team plan → controller → plugin entry.
 *
 * Public contract: TankAlgorithm from ./sdk. No DOM or engine-private imports.
 */

import type {
  AlgorithmContext,
  BalanceConfig,
  MapView,
  PowerUpKind,
  PowerUpView,
  SelfTankView,
  TankAlgorithm,
  TankClassId,
  TankCommand,
  TankController,
  TankDebugOverlay,
  TankObservation,
  TankView,
  TileKind,
  Vec2,
} from './sdk';

// ============================================================================
// math
// ============================================================================

/** Pure geometry and deterministic helpers used by DS2. */

const EPS = 1e-6;
const TWO_PI = Math.PI * 2;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function clamp01(v: number): number {
  return clamp(v, 0, 1);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function sigmoid(x: number): number {
  if (x > 30) return 1;
  if (x < -30) return 0;
  return 1 / (1 + Math.exp(-x));
}

function wrapAngle(a: number): number {
  let r = a;
  while (r > Math.PI) r -= TWO_PI;
  while (r < -Math.PI) r += TWO_PI;
  return r;
}

function angleDiff(from: number, to: number): number {
  return wrapAngle(to - from);
}

function rotateToward(current: number, target: number, maxStep: number): number {
  const diff = angleDiff(current, target);
  if (Math.abs(diff) <= maxStep) return wrapAngle(target);
  return wrapAngle(current + Math.sign(diff) * maxStep);
}

function distance(ax: number, ay: number, bx: number, by: number): number {
  return Math.hypot(bx - ax, by - ay);
}

function distanceSq(ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  return dx * dx + dy * dy;
}

function normalize(x: number, y: number): { x: number; y: number; len: number } {
  const len = Math.hypot(x, y);
  if (len <= EPS) return { x: 0, y: 0, len: 0 };
  return { x: x / len, y: y / len, len };
}

function dot(ax: number, ay: number, bx: number, by: number): number {
  return ax * bx + ay * by;
}

/**
 * Closest point on segment AB to P. Returns squared distance and parameter t in [0, 1].
 */
function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): { distSq: number; t: number } {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-9) {
    const dx = px - ax;
    const dy = py - ay;
    return { distSq: dx * dx + dy * dy, t: 0 };
  }
  const t = clamp01(((px - ax) * abx + (py - ay) * aby) / lenSq);
  const cx = ax + abx * t;
  const cy = ay + aby * t;
  const dx = px - cx;
  const dy = py - cy;
  return { distSq: dx * dx + dy * dy, t };
}

/**
 * Time at which a projectile starting at (sx, sy) at t=0 with direction (dx, dy) and speed
 * hits a circular target. The target starts at (tx, ty) and moves with constant velocity;
 * an optional launchDelay shifts the target by its velocity before flight time starts.
 */
function projectileHitMovingCircle(
  sx: number,
  sy: number,
  dx: number,
  dy: number,
  speed: number,
  tx: number,
  ty: number,
  tvx: number,
  tvy: number,
  hitRadius: number,
  maxT: number,
  launchDelay = 0,
): number | null {
  if (maxT < 0 || hitRadius <= 0) return null;
  const r0x = tx + tvx * launchDelay - sx;
  const r0y = ty + tvy * launchDelay - sy;
  const bvx = dx * speed;
  const bvy = dy * speed;
  const vx = tvx - bvx;
  const vy = tvy - bvy;
  const a = vx * vx + vy * vy;
  const c = r0x * r0x + r0y * r0y - hitRadius * hitRadius;
  if (c <= 0) return 0;
  if (a <= 1e-9) return null;
  const b = 2 * (r0x * vx + r0y * vy);
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const root = Math.sqrt(disc);
  const t1 = (-b - root) / (2 * a);
  const t2 = (-b + root) / (2 * a);
  if (t1 >= 0 && t1 <= maxT) return t1;
  if (t2 >= 0 && t2 <= maxT) return t2;
  return null;
}

// ============================================================================
// types
// ============================================================================

type Ds2Mode =
  | 'DODGE'
  | 'HOLD_ALLY'
  | 'BREACH'
  | 'ENGAGE'
  | 'FLANK'
  | 'OVERWATCH'
  | 'SIEGE'
  | 'LOOT'
  | 'RETREAT'
  | 'ROTATE'
  | 'REPOSITION';

type Ds2NavKind = 'target' | 'powerup' | 'zone' | 'cover' | 'point' | 'none';

interface Ds2Assignment {
  targetId: string | null;
  powerUpId: string | null;
  flankSide: -1 | 0 | 1;
  flankSlot: number;
}

interface Ds2LaneHint {
  tankId: string;
  targetId: string;
}

interface Ds2TeamPlan {
  version: 1;
  tick: number;
  time: number;
  memberKey: string;
  focusTargets: Map<string, string>;
  assignments: Map<string, Ds2Assignment>;
  laneHints: Ds2LaneHint[];
}

interface Ds2Intent {
  mode: Ds2Mode;
  navKind: Ds2NavKind;
  navGoal: Vec2 | null;
  targetId: string | null;
  powerUpId: string | null;
  combatWeight: number;
  navWeight: number;
  allowBreach: boolean;
  flankSide: -1 | 0 | 1;
  coverNeed: number;
}

interface ZoneInfo {
  enabled: boolean;
  activeNow: boolean;
  urgent: boolean;
  goal: Vec2 | null;
  radiusNow: number;
  radiusAtH: number;
  radiusSafeAtH: number;
  shrinkRate: number;
}

interface ThreatDetonation {
  x: number;
  y: number;
  t: number;
  kind: 'wall' | 'tank';
}

interface ThreatBullet {
  id: string;
  ownerId: string;
  teamId: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  speed: number;
  radius: number;
  damage: number;
  splashRadius: number;
  splashDamage: number;
  ttl: number;
  detonation: ThreatDetonation | null;
}

interface CombatParams {
  ready: boolean;
  fireCooldown: number;
  fireInterval: number;
  bulletSpeed: number;
  damage: number;
  splashRadius: number;
  splashDamage: number;
  wallDamage: number;
  range: number;
  bulletRadius: number;
  turretSpeed: number;
  moveSpeed: number;
  radius: number;
}

interface MotionResult {
  moveX: number;
  moveY: number;
  dirX: number;
  dirY: number;
  predictedDamage: number;
  stationaryDamage: number;
  threatBulletIds: string[];
  collidedSteps: number;
  usedFallback: boolean;
}

// ============================================================================
// world
// ============================================================================

type TerrainConfig = BalanceConfig['terrain'];

const TILE_CODES: Record<TileKind, number> = {
  empty: 1,
  road: 2,
  mud: 3,
  brick: 4,
  reinforced: 5,
  steel: 6,
  water: 7,
};

function isTankSolidKind(kind: TileKind): boolean {
  return kind === 'brick' || kind === 'reinforced' || kind === 'steel' || kind === 'water';
}

function isBulletSolidKind(kind: TileKind): boolean {
  return kind === 'brick' || kind === 'reinforced' || kind === 'steel';
}

function isDestructibleKind(kind: TileKind): boolean {
  return kind === 'brick' || kind === 'reinforced';
}

interface BulletTrace {
  hit: boolean;
  x: number;
  y: number;
  distance: number;
  tileKind: TileKind;
  col: number;
  row: number;
}

/**
 * Read-only geometric view over one observation. All queries use the live map arrays;
 * DS2 never mutates them.
 */
class Ds2World {
  readonly cols: number;
  readonly rows: number;
  readonly tileSize: number;
  readonly width: number;
  readonly height: number;
  readonly tiles: ReadonlyArray<TileKind>;
  readonly tileHp: ReadonlyArray<number>;
  readonly terrain: TerrainConfig;

  constructor(map: MapView, terrain: TerrainConfig) {
    this.cols = map.cols;
    this.rows = map.rows;
    this.tileSize = map.tileSize;
    this.width = map.width;
    this.height = map.height;
    this.tiles = map.tiles;
    this.tileHp = map.tileHp;
    this.terrain = terrain;
  }

  inBounds(col: number, row: number): boolean {
    return col >= 0 && col < this.cols && row >= 0 && row < this.rows;
  }

  index(col: number, row: number): number {
    return row * this.cols + col;
  }

  tileAt(col: number, row: number): TileKind {
    if (!this.inBounds(col, row)) return 'steel';
    return this.tiles[row * this.cols + col];
  }

  tileHpAt(col: number, row: number): number {
    if (!this.inBounds(col, row)) return Infinity;
    return this.tileHp[row * this.cols + col];
  }

  tileAtPoint(x: number, y: number): TileKind {
    const col = Math.floor(x / this.tileSize);
    const row = Math.floor(y / this.tileSize);
    if (!this.inBounds(col, row)) return 'steel';
    return this.tiles[row * this.cols + col];
  }

  cellCenter(col: number, row: number): Vec2 {
    return { x: (col + 0.5) * this.tileSize, y: (row + 0.5) * this.tileSize };
  }

  cellOf(x: number, y: number): { col: number; row: number } {
    return { col: Math.floor(x / this.tileSize), row: Math.floor(y / this.tileSize) };
  }

  speedMultiplierAt(x: number, y: number): number {
    const kind = this.tileAtPoint(x, y);
    if (kind === 'road') return this.terrain.roadSpeedMult;
    if (kind === 'mud') return this.terrain.mudSpeedMult;
    return 1;
  }

  isCircleBlocked(x: number, y: number, radius: number): boolean {
    if (x - radius < 0 || x + radius > this.width || y - radius < 0 || y + radius > this.height) {
      return true;
    }
    const ts = this.tileSize;
    const minCol = Math.max(0, Math.floor((x - radius) / ts));
    const maxCol = Math.min(this.cols - 1, Math.floor((x + radius) / ts));
    const minRow = Math.max(0, Math.floor((y - radius) / ts));
    const maxRow = Math.min(this.rows - 1, Math.floor((y + radius) / ts));
    const rSq = radius * radius;
    for (let row = minRow; row <= maxRow; row++) {
      for (let col = minCol; col <= maxCol; col++) {
        const kind = this.tiles[row * this.cols + col];
        if (!isTankSolidKind(kind)) continue;
        const rx0 = col * ts;
        const ry0 = row * ts;
        const cx = Math.max(rx0, Math.min(x, rx0 + ts));
        const cy = Math.max(ry0, Math.min(y, ry0 + ts));
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy < rSq - 1e-4) return true;
      }
    }
    return false;
  }

  /** Mirrors the engine's circle-vs-grid slide so predictions track real movement. */
  resolveCircle(x: number, y: number, radius: number): { x: number; y: number; collided: boolean } {
    let px = Math.max(radius, Math.min(this.width - radius, x));
    let py = Math.max(radius, Math.min(this.height - radius, y));
    let collided = px !== x || py !== y;
    const ts = this.tileSize;
    const rSq = radius * radius;

    for (let iter = 0; iter < 3; iter++) {
      let pushed = false;
      const minCol = Math.max(0, Math.floor((px - radius) / ts));
      const maxCol = Math.min(this.cols - 1, Math.floor((px + radius) / ts));
      const minRow = Math.max(0, Math.floor((py - radius) / ts));
      const maxRow = Math.min(this.rows - 1, Math.floor((py + radius) / ts));

      for (let row = minRow; row <= maxRow; row++) {
        for (let col = minCol; col <= maxCol; col++) {
          const kind = this.tiles[row * this.cols + col];
          if (!isTankSolidKind(kind)) continue;
          const rx0 = col * ts;
          const ry0 = row * ts;
          const rx1 = rx0 + ts;
          const ry1 = ry0 + ts;
          const cx = Math.max(rx0, Math.min(px, rx1));
          const cy = Math.max(ry0, Math.min(py, ry1));
          const dx = px - cx;
          const dy = py - cy;
          const distSq = dx * dx + dy * dy;
          if (distSq < rSq) {
            collided = true;
            pushed = true;
            if (distSq > 1e-6) {
              const d = Math.sqrt(distSq);
              const overlap = radius - d + 0.01;
              px += (dx / d) * overlap;
              py += (dy / d) * overlap;
            } else {
              const dLeft = Math.abs(px - rx0);
              const dRight = Math.abs(rx1 - px);
              const dTop = Math.abs(py - ry0);
              const dBottom = Math.abs(ry1 - py);
              const m = Math.min(dLeft, dRight, dTop, dBottom);
              if (m === dLeft) px = rx0 - radius - 0.01;
              else if (m === dRight) px = rx1 + radius + 0.01;
              else if (m === dTop) py = ry0 - radius - 0.01;
              else py = ry1 + radius + 0.01;
            }
          }
        }
      }

      const clampedX = Math.max(radius, Math.min(this.width - radius, px));
      const clampedY = Math.max(radius, Math.min(this.height - radius, py));
      if (clampedX !== px || clampedY !== py) {
        px = clampedX;
        py = clampedY;
        collided = true;
      }
      if (!pushed) break;
    }

    return { x: px, y: py, collided };
  }

  /**
   * Engine-like bullet sweep. Returns the first wall / boundary hit point.
   */
  traceBullet(x0: number, y0: number, x1: number, y1: number, radius: number): BulletTrace {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const total = Math.hypot(dx, dy);
    const stepSize = Math.max(2, Math.min(4, radius));
    const steps = Math.max(1, Math.ceil(total / stepSize));
    const ts = this.tileSize;
    const rSq = radius * radius;

    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const sx = x0 + dx * t;
      const sy = y0 + dy * t;
      if (sx < 0 || sx >= this.width || sy < 0 || sy >= this.height) {
        return {
          hit: true,
          x: Math.max(0, Math.min(this.width, sx)),
          y: Math.max(0, Math.min(this.height, sy)),
          distance: total * t,
          tileKind: 'steel',
          col: -1,
          row: -1,
        };
      }
      const minCol = Math.max(0, Math.floor((sx - radius) / ts));
      const maxCol = Math.min(this.cols - 1, Math.floor((sx + radius) / ts));
      const minRow = Math.max(0, Math.floor((sy - radius) / ts));
      const maxRow = Math.min(this.rows - 1, Math.floor((sy + radius) / ts));
      for (let row = minRow; row <= maxRow; row++) {
        for (let col = minCol; col <= maxCol; col++) {
          const kind = this.tiles[row * this.cols + col];
          if (!isBulletSolidKind(kind)) continue;
          const rx0 = col * ts;
          const ry0 = row * ts;
          const cx = Math.max(rx0, Math.min(sx, rx0 + ts));
          const cy = Math.max(ry0, Math.min(sy, ry0 + ts));
          const bdx = sx - cx;
          const bdy = sy - cy;
          if (bdx * bdx + bdy * bdy <= rSq) {
            return { hit: true, x: sx, y: sy, distance: total * t, tileKind: kind, col, row };
          }
        }
      }
    }

    return { hit: false, x: x1, y: y1, distance: total, tileKind: 'empty', col: -1, row: -1 };
  }

  /** Fast conservative ray check for tactical scoring (not used by the fire gate). */
  hasLineOfSightApprox(x0: number, y0: number, x1: number, y1: number, radius: number): boolean {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const total = Math.hypot(dx, dy);
    if (total <= 1e-3) return true;
    const inv = 1 / total;
    const ux = dx * inv;
    const uy = dy * inv;
    const step = 10;
    const r = radius + 1.5;
    for (let d = step; d < total; d += step) {
      if (this.isBulletPointBlocked(x0 + ux * d, y0 + uy * d, r)) return false;
    }
    return true;
  }

  isBulletPointBlocked(x: number, y: number, radius: number): boolean {
    if (x < 0 || x >= this.width || y < 0 || y >= this.height) return true;
    const ts = this.tileSize;
    const minCol = Math.max(0, Math.floor((x - radius) / ts));
    const maxCol = Math.min(this.cols - 1, Math.floor((x + radius) / ts));
    const minRow = Math.max(0, Math.floor((y - radius) / ts));
    const maxRow = Math.min(this.rows - 1, Math.floor((y + radius) / ts));
    const rSq = radius * radius;
    for (let row = minRow; row <= maxRow; row++) {
      for (let col = minCol; col <= maxCol; col++) {
        const kind = this.tiles[row * this.cols + col];
        if (!isBulletSolidKind(kind)) continue;
        const rx0 = col * ts;
        const ry0 = row * ts;
        const cx = Math.max(rx0, Math.min(x, rx0 + ts));
        const cy = Math.max(ry0, Math.min(y, ry0 + ts));
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy <= rSq) return true;
      }
    }
    return false;
  }

  /** True when a full tank-sized circle can traverse the straight segment. */
  lineClearForTank(x0: number, y0: number, x1: number, y1: number, radius: number): boolean {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const total = Math.hypot(dx, dy);
    if (total <= 1e-3) return !this.isCircleBlocked(x1, y1, radius);
    const steps = Math.max(1, Math.ceil(total / Math.max(6, radius * 0.45)));
    const r = radius + 1.2;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      if (this.isCircleBlocked(x0 + dx * t, y0 + dy * t, r)) return false;
    }
    return true;
  }

  /** Changes whenever any tile kind or destructible HP changes. */
  stamp(): number {
    let h = 2166136261;
    const n = this.cols * this.rows;
    for (let i = 0; i < n; i++) {
      const kind = this.tiles[i];
      let v = TILE_CODES[kind] ?? 0;
      if (kind === 'brick' || kind === 'reinforced') {
        v = (v * 131 + (Math.round((this.tileHp[i] || 0) * 8) & 0xffff)) | 0;
      }
      h ^= v;
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }
}

// ============================================================================
// path
// ============================================================================

interface PathOptions {
  moveSpeed: number;
  wallDamage: number;
  fireInterval: number;
  allowBreach: boolean;
  breachRisk: number;
  radius: number;
  maxExpanded?: number;
}

interface PathResult {
  path: Vec2[];
  goal: Vec2;
  goalCell: { col: number; row: number };
  expanded: number;
}

interface BreachInfo {
  index: number;
  col: number;
  row: number;
  tileKind: TileKind;
  cellCenter: Vec2;
  standoff: Vec2;
  prefix: Vec2[];
}

class MinHeap {
  private readonly ids: number[] = [];
  private readonly keys: number[] = [];

  get size(): number {
    return this.ids.length;
  }

  push(id: number, key: number): void {
    const ids = this.ids;
    const keys = this.keys;
    let i = ids.length;
    ids.push(id);
    keys.push(key);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      ids[i] = ids[p];
      keys[i] = keys[p];
      i = p;
    }
    ids[i] = id;
    keys[i] = key;
  }

  pop(): { id: number; key: number } | null {
    const ids = this.ids;
    const keys = this.keys;
    if (ids.length === 0) return null;
    const id = ids[0];
    const key = keys[0];
    const lastId = ids.pop() as number;
    const lastKey = keys.pop() as number;
    if (ids.length > 0) {
      let i = 0;
      const n = ids.length;
      while (true) {
        let c = i * 2 + 1;
        if (c >= n) break;
        if (c + 1 < n && keys[c + 1] < keys[c]) c++;
        if (keys[c] >= lastKey) break;
        ids[i] = ids[c];
        keys[i] = keys[c];
        i = c;
      }
      ids[i] = lastId;
      keys[i] = lastKey;
    }
    return { id, key };
  }
}

const DIRS: ReadonlyArray<{ dc: number; dr: number; dist: number }> = [
  { dc: 1, dr: 0, dist: 1 },
  { dc: -1, dr: 0, dist: 1 },
  { dc: 0, dr: 1, dist: 1 },
  { dc: 0, dr: -1, dist: 1 },
  { dc: 1, dr: 1, dist: Math.SQRT2 },
  { dc: 1, dr: -1, dist: Math.SQRT2 },
  { dc: -1, dr: 1, dist: Math.SQRT2 },
  { dc: -1, dr: -1, dist: Math.SQRT2 },
];

/** Finds the nearest cell that is not blocked for tanks. */
function snapWalkableCell(
  world: Ds2World,
  x: number,
  y: number,
  maxRing = 6,
): { col: number; row: number; center: Vec2 } | null {
  const ts = world.tileSize;
  const baseCol = Math.max(0, Math.min(world.cols - 1, Math.floor(x / ts)));
  const baseRow = Math.max(0, Math.min(world.rows - 1, Math.floor(y / ts)));
  let best: { col: number; row: number; center: Vec2 } | null = null;
  let bestD = Infinity;

  for (let ring = 0; ring <= maxRing; ring++) {
    for (let row = baseRow - ring; row <= baseRow + ring; row++) {
      for (let col = baseCol - ring; col <= baseCol + ring; col++) {
        if (!world.inBounds(col, row)) continue;
        if (ring > 0) {
          const onRing =
            Math.abs(col - baseCol) === ring || Math.abs(row - baseRow) === ring;
          if (!onRing) continue;
        }
        if (isTankSolidKind(world.tileAt(col, row))) continue;
        const center = world.cellCenter(col, row);
        const d = distanceSq(center.x, center.y, x, y);
        if (d < bestD) {
          bestD = d;
          best = { col, row, center };
        }
      }
    }
    if (best && ring >= 1) break;
  }
  return best;
}

function smoothPath(
  world: Ds2World,
  start: Vec2,
  points: Vec2[],
  radius: number,
): Vec2[] {
  if (points.length <= 1) return points;
  const out: Vec2[] = [];
  let cur = start;
  let i = 0;
  while (i < points.length) {
    let farthest = i;
    for (let j = points.length - 1; j > i; j--) {
      if (world.lineClearForTank(cur.x, cur.y, points[j].x, points[j].y, radius + 0.6)) {
        farthest = j;
        break;
      }
    }
    out.push(points[farthest]);
    cur = points[farthest];
    i = farthest + 1;
  }
  return out;
}

/**
 * Time-cost weighted A*. Destructible walls are modeled as costly traversable edges
 * when allowBreach is enabled.
 */
function findPath(
  world: Ds2World,
  start: Vec2,
  goal: Vec2,
  opts: PathOptions,
): PathResult | null {
  const snapped = snapWalkableCell(world, goal.x, goal.y, 6);
  if (!snapped) return null;
  const ts = world.tileSize;
  const startCol = Math.max(0, Math.min(world.cols - 1, Math.floor(start.x / ts)));
  const startRow = Math.max(0, Math.min(world.rows - 1, Math.floor(start.y / ts)));
  const startIdx = world.index(startCol, startRow);
  const goalIdx = world.index(snapped.col, snapped.row);
  const n = world.cols * world.rows;
  const maxExpanded = opts.maxExpanded ?? 2200;
  const speed = Math.max(1, opts.moveSpeed);
  const roadMult = world.terrain.roadSpeedMult;
  const maxSpeed = speed * Math.max(1, roadMult);
  const gScore = new Float64Array(n);
  gScore.fill(Infinity);
  const parent = new Int32Array(n);
  parent.fill(-1);
  const closed = new Uint8Array(n);
  const heap = new MinHeap();
  const goalCenter = snapped.center;
  const hScale = 1.08;
  const heuristic = (idx: number): number => {
    const c = idx % world.cols;
    const r = Math.floor(idx / world.cols);
    const cx = (c + 0.5) * ts;
    const cy = (r + 0.5) * ts;
    return (Math.hypot(cx - goalCenter.x, cy - goalCenter.y) / maxSpeed) * hScale;
  };

  gScore[startIdx] = 0;
  heap.push(startIdx, heuristic(startIdx));
  let expanded = 0;
  let found = false;

  while (heap.size > 0 && expanded < maxExpanded) {
    const item = heap.pop();
    if (!item) break;
    const idx = item.id;
    if (closed[idx]) continue;
    closed[idx] = 1;
    expanded++;
    if (idx === goalIdx) {
      found = true;
      break;
    }
    const c = idx % world.cols;
    const r = Math.floor(idx / world.cols);
    const baseG = gScore[idx];

    for (let d = 0; d < DIRS.length; d++) {
      const { dc, dr, dist } = DIRS[d];
      const nc = c + dc;
      const nr = r + dr;
      if (!world.inBounds(nc, nr)) continue;
      const nIdx = world.index(nc, nr);
      if (closed[nIdx]) continue;
      const kind = world.tileAt(nc, nr);
      const solid = isTankSolidKind(kind);
      if (solid) {
        if (!opts.allowBreach || !isDestructibleKind(kind)) continue;
        // Never cut a corner through a solid tile before it is opened.
        if (dc !== 0 && dr !== 0) {
          if (isTankSolidKind(world.tileAt(c + dc, r)) || isTankSolidKind(world.tileAt(c, r + dr))) {
            continue;
          }
        }
      } else if (dc !== 0 && dr !== 0) {
        // Strict no corner cutting around permanent or unopened cover.
        if (isTankSolidKind(world.tileAt(c + dc, r)) || isTankSolidKind(world.tileAt(c, r + dr))) {
          continue;
        }
      }

      let mult = 1;
      if (kind === 'road') mult = world.terrain.roadSpeedMult;
      else if (kind === 'mud') mult = world.terrain.mudSpeedMult;
      const stepTime = (dist * ts) / Math.max(1, speed * Math.max(0.25, mult));
      let edgeCost = stepTime;
      if (solid) {
        const hp = world.tileHpAt(nc, nr);
        const shots = Math.max(1, Math.ceil(hp / Math.max(0.01, opts.wallDamage) - 1e-6));
        const breachTime = 0.12 + shots * Math.max(0.05, opts.fireInterval);
        edgeCost += breachTime * Math.max(0.5, opts.breachRisk);
      }
      const tentative = baseG + edgeCost;
      if (tentative + 1e-9 < gScore[nIdx]) {
        gScore[nIdx] = tentative;
        parent[nIdx] = idx;
        heap.push(nIdx, tentative + heuristic(nIdx));
      }
    }
  }

  if (!found) return null;
  const cells: Vec2[] = [];
  let cur = goalIdx;
  while (cur !== startIdx && cur >= 0) {
    const c = cur % world.cols;
    const r = Math.floor(cur / world.cols);
    cells.push({ x: (c + 0.5) * ts, y: (r + 0.5) * ts });
    cur = parent[cur];
  }
  cells.reverse();
  const path = smoothPath(world, start, cells, opts.radius);
  return { path, goal: goalCenter, goalCell: { col: snapped.col, row: snapped.row }, expanded };
}

/**
 * Finds the first destructible wall cell in a planned path. The plan then drives to
 * `standoff`, fires at that cell, and recalculates after the wall opens.
 */
function findNextBreach(
  world: Ds2World,
  path: ReadonlyArray<Vec2>,
  start: Vec2,
): BreachInfo | null {
  for (let i = 0; i < path.length; i++) {
    const p = path[i];
    const cell = world.cellOf(p.x, p.y);
    if (!world.inBounds(cell.col, cell.row)) continue;
    const kind = world.tileAt(cell.col, cell.row);
    if (!isDestructibleKind(kind)) continue;
    return {
      index: i,
      col: cell.col,
      row: cell.row,
      tileKind: kind,
      cellCenter: world.cellCenter(cell.col, cell.row),
      standoff: i > 0 ? path[i - 1] : { x: start.x, y: start.y },
      prefix: path.slice(0, i),
    };
  }
  return null;
}

// ============================================================================
// perception
// ============================================================================

const THREAT_HORIZON = 0.56;

function buildCombatParams(self: SelfTankView): CombatParams {
  return {
    ready: self.fireCooldown <= 1e-9,
    fireCooldown: self.fireCooldown,
    fireInterval: Math.max(0.05, self.effectiveFireCooldown),
    bulletSpeed: self.effectiveBulletSpeed,
    damage: self.effectiveDamage,
    splashRadius: self.effectiveSplashRadius,
    splashDamage: self.effectiveSplashDamage,
    wallDamage: self.effectiveWallDamage,
    range: self.effectiveRange,
    bulletRadius: self.effectiveBulletRadius,
    turretSpeed: self.effectiveTurretTurnSpeed,
    moveSpeed: self.effectiveMoveSpeed,
    radius: self.radius,
  };
}

/**
 * Precomputes each harmful bullet's first wall / other-tank detonation point up to
 * `maxHorizon`. Self is excluded from other-tank interception, so blast risk stays
 * conservative for whatever path this tank chooses.
 */
function buildThreats(
  obs: TankObservation,
  world: Ds2World,
  maxHorizon = THREAT_HORIZON,
): ThreatBullet[] {
  const self = obs.self;
  const others: TankView[] = [...obs.teammates, ...obs.enemies];
  const out: ThreatBullet[] = [];

  for (const b of obs.bullets) {
    if (b.ownerId === self.id) continue;
    const enemyBullet = b.teamId !== self.teamId;
    if (!enemyBullet && !obs.rules.friendlyFire) continue;
    const speed = Math.hypot(b.vx, b.vy);
    if (speed <= 1e-6) continue;
    const ttl = Math.max(0, b.remainingRange / speed);
    const maxT = Math.min(maxHorizon, ttl);
    if (maxT <= 0) continue;
    const ux = b.vx / speed;
    const uy = b.vy / speed;
    const traceDist = speed * maxT;
    const trace = world.traceBullet(
      b.x,
      b.y,
      b.x + ux * traceDist,
      b.y + uy * traceDist,
      b.radius,
    );
    let earliest: ThreatDetonation | null = null;
    if (trace.hit) {
      const wallT = trace.distance / speed;
      if (wallT <= maxT + 1e-4) {
        earliest = { x: trace.x, y: trace.y, t: Math.min(wallT, maxT), kind: 'wall' };
      }
    }

    const limitT = earliest ? earliest.t : maxT;
    for (const tank of others) {
      if (tank.id === b.ownerId) continue;
      const t = projectileHitMovingCircle(
        b.x,
        b.y,
        ux,
        uy,
        speed,
        tank.x,
        tank.y,
        tank.vx,
        tank.vy,
        tank.radius + b.radius,
        limitT,
      );
      if (t === null || t < 0) continue;
      if (!earliest || t < earliest.t - 1e-6) {
        earliest = {
          x: b.x + b.vx * t,
          y: b.y + b.vy * t,
          t,
          kind: 'tank',
        };
      }
    }

    out.push({
      id: b.id,
      ownerId: b.ownerId,
      teamId: b.teamId,
      x: b.x,
      y: b.y,
      vx: b.vx,
      vy: b.vy,
      speed,
      radius: b.radius,
      damage: b.damage,
      splashRadius: b.splashRadius,
      splashDamage: b.splashDamage,
      ttl,
      detonation: earliest,
    });
  }

  return out;
}

/**
 * Keeps bullets that can geometrically reach this tank's reachable area within the
 * horizon (directly or through a possible blast).
 */
function filterRelevantThreats(
  threats: ReadonlyArray<ThreatBullet>,
  self: { x: number; y: number; radius: number },
  params: CombatParams,
  horizon: number,
): ThreatBullet[] {
  const out: ThreatBullet[] = [];
  const maxTravel = params.moveSpeed * 1.65 * horizon + self.radius + 16;
  for (const t of threats) {
    const tEnd = Math.min(horizon, t.ttl, t.detonation?.t ?? Infinity);
    let relevant = false;
    if (tEnd > 0) {
      const reach = self.radius + t.radius + maxTravel;
      const p = pointToSegmentDistSq(
        self.x,
        self.y,
        t.x,
        t.y,
        t.x + t.vx * tEnd,
        t.y + t.vy * tEnd,
      );
      if (p.distSq <= reach * reach) relevant = true;
    }
    if (!relevant && t.detonation && t.detonation.t <= horizon) {
      const d = distance(self.x, self.y, t.detonation.x, t.detonation.y);
      if (d <= maxTravel + self.radius + t.splashRadius + 10) relevant = true;
    }
    if (relevant) out.push(t);
  }
  return out;
}

// ============================================================================
// tactics
// ============================================================================

interface ClassProfile {
  rangeLo: number;
  rangeHi: number;
  coverNeed: number;
  escapeBias: number;
}

const CLASS_PROFILES: Record<TankClassId, ClassProfile> = {
  assault: { rangeLo: 0.3, rangeHi: 0.55, coverNeed: 0.45, escapeBias: 0.5 },
  heavy: { rangeLo: 0.32, rangeHi: 0.58, coverNeed: 0.4, escapeBias: 0.4 },
  sniper: { rangeLo: 0.6, rangeHi: 0.88, coverNeed: 0.85, escapeBias: 0.7 },
  scout: { rangeLo: 0.38, rangeHi: 0.62, coverNeed: 0.22, escapeBias: 0.9 },
  demolisher: { rangeLo: 0.28, rangeHi: 0.52, coverNeed: 0.55, escapeBias: 0.6 },
};

interface BuffView {
  overclockTimer?: number;
  turboTimer?: number;
  apTimer?: number;
  shieldTimer?: number;
}

const MIN_POWERUP_UTILITY = 3;

/**
 * HP-equivalent utility of a pickup. Called both for the shared plan (teammates have no
 * visible buff timers) and locally for self (real timers passed in).
 */
function powerUpUtility(
  kind: PowerUpKind,
  tankClass: TankClassId,
  hp: number,
  maxHp: number,
  shield: number,
  balance: BalanceConfig,
  buffs?: BuffView,
): number {
  const stats = balance.classes[tankClass];
  const p = balance.powerUps;
  const hpFrac = clamp01(hp / Math.max(1, maxHp));
  const cd = Math.max(0.05, stats.fireCooldown);
  let value = 0;

  switch (kind) {
    case 'repair': {
      const missing = Math.max(0, maxHp - hp);
      if (missing <= 1e-3) return 0;
      const gain = Math.min(missing, maxHp * p.repairPercent);
      value = gain * (1 + 0.5 * (1 - hpFrac));
      break;
    }
    case 'shield': {
      const activeShield = buffs?.shieldTimer ?? 0;
      let scale = 0.9 + 0.6 * (1 - hpFrac);
      if (shield >= p.shieldAmount * 0.75 && activeShield > p.shieldDuration * 0.5) scale *= 0.25;
      value = p.shieldAmount * scale;
      break;
    }
    case 'overclock': {
      const active = buffs?.overclockTimer ?? 0;
      let scale = 1;
      if (active > p.overclockDuration * 0.55) scale *= 0.25;
      const extraShots = (p.overclockDuration * (p.overclockFireRateMult - 1)) / cd;
      const extraDamage = extraShots * stats.bulletDamage;
      const accuracy = 0.32 + (stats.splashRadius > 0 ? 0.1 : 0);
      value = extraDamage * accuracy * scale;
      break;
    }
    case 'ap_rounds': {
      const active = buffs?.apTimer ?? 0;
      let scale = 1;
      if (active > p.apDuration * 0.55) scale *= 0.25;
      const shots = p.apDuration / cd;
      const extra = shots * stats.bulletDamage * (p.apDamageMult - 1) * 0.32;
      const wallBonus = stats.wallDamage >= 1 ? 8 : 3;
      value = (extra + wallBonus) * scale;
      break;
    }
    case 'turbo': {
      const active = buffs?.turboTimer ?? 0;
      let scale = 1;
      if (active > p.turboDuration * 0.55) scale *= 0.25;
      const base = (p.turboMoveSpeedMult - 1) * p.turboDuration * 12;
      const urgent = 14 * (1 - hpFrac);
      const slowBonus = tankClass === 'heavy' || tankClass === 'demolisher' ? 5 : 0;
      value = (base + urgent + slowBonus) * scale;
      break;
    }
  }
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function rangeBandFor(
  selfClass: TankClassId,
  selfRange: number,
  enemyClass: TankClassId,
  balance: BalanceConfig,
): [number, number] {
  const profile = CLASS_PROFILES[selfClass];
  const range = Math.max(80, selfRange);
  const enemyStats = balance.classes[enemyClass];
  const enemyRange = enemyStats.bulletRange;
  let lo = profile.rangeLo;
  let hi = profile.rangeHi;

  if (range > enemyRange * 1.12) {
    const outrange = enemyRange + 0.1 * range;
    const desiredHi = clamp(outrange / range + 0.05, lo + 0.08, profile.rangeHi + 0.1);
    hi = Math.min(0.9, Math.max(profile.rangeHi, desiredHi));
    lo = clamp(Math.min(lo, hi - 0.22), 0.25, hi - 0.08);
  } else if (enemyRange > range * 1.12) {
    lo = Math.max(0.26, lo - 0.04);
    hi = Math.min(hi, 0.85);
  }

  const minDist = lo * range;
  const maxDist = Math.max(minDist + 24, hi * range);
  return [minDist, Math.min(maxDist, range * 0.96)];
}

function findZoneAnchor(
  world: Ds2World,
  cx: number,
  cy: number,
  limitRadius: number,
  self: SelfTankView,
): Vec2 | null {
  const angle0 = Math.atan2(self.y - cy, self.x - cx);
  let best: Vec2 | null = null;
  let bestD = Infinity;
  const factors = [0.96, 0.86, 0.74, 0.62, 0.5, 0.38, 0.26, 0.14];
  const nAngles = 16;
  for (let fi = 0; fi < factors.length; fi++) {
    const r = limitRadius * factors[fi];
    for (let i = 0; i < nAngles; i++) {
      const a = angle0 + (i / nAngles) * Math.PI * 2;
      const x = cx + Math.cos(a) * r;
      const y = cy + Math.sin(a) * r;
      if (world.isCircleBlocked(x, y, self.radius + 2)) continue;
      const d = distanceSq(x, y, self.x, self.y);
      if (d < bestD) {
        bestD = d;
        best = { x, y };
      }
    }
  }
  if (best) return best;
  const snapped = snapWalkableCell(world, cx, cy, 6);
  return snapped ? snapped.center : null;
}

/**
 * Predicts upcoming zone pressure. Before activation, moving starts only when the
 * remaining countdown is tight relative to travel time; once active, the desired
 * anchor stays comfortably inside the predicted shrink radius.
 */
function computeZoneInfo(
  obs: TankObservation,
  world: Ds2World,
  horizon: number,
): ZoneInfo {
  const self = obs.self;
  const sz = obs.map.safeZone;
  const enabled = sz.enabled;
  if (!enabled) {
    return {
      enabled: false,
      activeNow: false,
      urgent: false,
      goal: null,
      radiusNow: sz.currentRadius,
      radiusAtH: sz.currentRadius,
      radiusSafeAtH: 0,
      shrinkRate: 0,
    };
  }

  const sd = obs.rules.balance.suddenDeath;
  const duration = Math.max(1, sz.shrinkDuration ?? sd.shrinkDuration);
  const speedMult = Math.max(0, sz.shrinkSpeedMult ?? 1);
  const shrinkRate = ((sz.initialRadius - sz.minRadius) / duration) * speedMult;
  const remaining = sz.remainingCountdown ?? 0;
  const activeNow = sz.active;
  const radiusNow = sz.currentRadius;

  let radiusAtH = radiusNow;
  if (activeNow) {
    radiusAtH = Math.max(sz.minRadius, radiusNow - shrinkRate * horizon);
  } else if (remaining <= horizon) {
    radiusAtH = Math.max(sz.minRadius, radiusNow - shrinkRate * Math.max(0, horizon - remaining));
  }

  const buffer = self.radius + 20;
  const safeNow = Math.max(10, radiusNow - buffer);
  const safeAtH = Math.max(10, radiusAtH - buffer);
  const d = distance(self.x, self.y, sz.cx, sz.cy);

  let urgent = false;
  let goal: Vec2 | null = null;

  if (activeNow) {
    if (d > safeNow) {
      urgent = true;
      const desired = Math.max(12, Math.min(safeNow, safeAtH) - Math.max(4, buffer * 0.25));
      goal = findZoneAnchor(world, sz.cx, sz.cy, desired, self);
    }
  } else if (Number.isFinite(remaining)) {
    if (d > safeNow) {
      const desired = Math.max(12, safeNow * 0.94);
      const anchor = findZoneAnchor(world, sz.cx, sz.cy, desired, self);
      if (anchor) {
        const eta = distance(self.x, self.y, anchor.x, anchor.y) / Math.max(20, self.effectiveMoveSpeed * 0.88);
        if (remaining <= eta + 2.4) {
          urgent = true;
          goal = anchor;
        }
      }
    }
  }

  return {
    enabled: true,
    activeNow,
    urgent,
    goal,
    radiusNow,
    radiusAtH,
    radiusSafeAtH: safeAtH,
    shrinkRate,
  };
}

interface CoverChoice {
  point: Vec2;
  travel: number;
  exposureGain: number;
  hiddenFromTarget: boolean;
}

/**
 * Picks a nearby position that breaks line of sight to the current target and, ideally,
 * other nearby threats. Used for reloading behind cover and for pressured low-HP tanks.
 */
function chooseCombatCoverPoint(
  obs: TankObservation,
  world: Ds2World,
  zone: ZoneInfo,
  target: TankView,
): CoverChoice | null {
  const self = obs.self;
  const sz = obs.map.safeZone;
  const nearEnemies = [...obs.enemies]
    .map((e) => ({ e, d: distance(self.x, self.y, e.x, e.y) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 4)
    .map((x) => x.e);
  if (nearEnemies.length === 0) return null;

  const enemyWeight = (e: TankView): number => {
    const s = obs.rules.balance.classes[e.tankClass];
    const dps = s.bulletDamage / Math.max(0.08, s.fireCooldown);
    return clamp(0.7 + dps / 55, 0.7, 1.8) * (e.id === target.id ? 1.25 : 1);
  };
  const exposureAt = (x: number, y: number): number => {
    let total = 0;
    for (const e of nearEnemies) {
      const s = obs.rules.balance.classes[e.tankClass];
      const d = distance(x, y, e.x, e.y);
      if (d > s.bulletRange * 1.05 + 30) continue;
      if (world.hasLineOfSightApprox(e.x, e.y, x, y, self.effectiveBulletRadius + 2.2)) {
        total += enemyWeight(e) * (1 - 0.35 * clamp01(d / Math.max(100, s.bulletRange)));
      }
    }
    return total;
  };

  const currentExposure = exposureAt(self.x, self.y);
  const targetWeight = enemyWeight(target) * 1.3;
  const selfVisible = world.hasLineOfSightApprox(
    target.x,
    target.y,
    self.x,
    self.y,
    self.effectiveBulletRadius + 2.2,
  );
  if (!selfVisible && currentExposure < 0.35) return null;

  let cx = self.x;
  let cy = self.y;
  for (const m of obs.teammates) {
    cx += m.x;
    cy += m.y;
  }
  const nTeam = obs.teammates.length + 1;
  const centroid = { x: cx / nTeam, y: cy / nTeam };
  const radius = self.radius + 2;
  const radii = [46, 70, 100, 140, 190, 245];
  const angles = 14;
  const baseAngle = Math.atan2(self.y - target.y, self.x - target.x);
  let best: CoverChoice | null = null;
  let bestScore = -Infinity;

  for (const r of radii) {
    for (let i = 0; i < angles; i++) {
      const a = baseAngle + (i / angles) * Math.PI * 2;
      const x = self.x + Math.cos(a) * r;
      const y = self.y + Math.sin(a) * r;
      if (x < radius || y < radius || x > world.width - radius || y > world.height - radius) continue;
      if (world.isCircleBlocked(x, y, radius)) continue;
      if (sz.enabled && (zone.activeNow || (sz.remainingCountdown ?? Infinity) < 4)) {
        if (distance(x, y, sz.cx, sz.cy) > sz.currentRadius - self.radius - 10) continue;
      }

      const dTarget = distance(x, y, target.x, target.y);
      if (dTarget < 55) continue;
      if (dTarget > self.effectiveRange * 1.15) continue;

      const exposure = exposureAt(x, y);
      const hiddenTarget =
        !world.hasLineOfSightApprox(target.x, target.y, x, y, self.effectiveBulletRadius + 2.2);
      const gain = currentExposure - exposure;
      const targetBonus = hiddenTarget ? targetWeight * (0.55 + 0.35 * (selfVisible ? 1 : 0)) : 0;

      let nearestEnemy = 900;
      for (const e of nearEnemies) nearestEnemy = Math.min(nearestEnemy, distance(x, y, e.x, e.y));
      const tooClose = nearestEnemy < 70 ? (70 - nearestEnemy) / 70 : 0;

      let openDirs = 0;
      for (let k = 0; k < 8; k++) {
        const ka = (k / 8) * Math.PI * 2;
        if (!world.isCircleBlocked(x + Math.cos(ka) * 24, y + Math.sin(ka) * 24, radius)) openDirs++;
      }
      const escape = openDirs / 8;

      const travel = r / Math.max(30, self.effectiveMoveSpeed);
      const tooFarFromTeam = Math.max(0, distance(x, y, centroid.x, centroid.y) - 300) / 300;
      const outOfBand =
        Math.max(0, dTarget - (self.effectiveRange * 0.62 + 70)) / Math.max(120, self.effectiveRange * 0.5);
      const score =
        gain * 0.78 +
        targetBonus * 0.55 +
        escape * 0.16 -
        travel * 0.22 -
        tooClose * 0.8 -
        tooFarFromTeam * 0.4 -
        outOfBand * 0.5 +
        (r <= 110 ? 0.08 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = { point: { x, y }, travel, exposureGain: gain, hiddenFromTarget: hiddenTarget };
      }
    }
  }
  if (!best) return null;
  if (best.exposureGain < 0.1 && !best.hiddenFromTarget) return null;
  return best;
}

interface TeamMember {
  id: string;
  teamId: string;
  tankClass: TankClassId;
  algorithmId: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  hp: number;
  maxHp: number;
  shield: number;
  fireCooldown: number;
  alive: boolean;
}

function memberFromSelf(self: SelfTankView): TeamMember {
  return {
    id: self.id,
    teamId: self.teamId,
    tankClass: self.tankClass,
    algorithmId: self.algorithmId,
    x: self.x,
    y: self.y,
    vx: self.vx,
    vy: self.vy,
    radius: self.radius,
    hp: self.hp,
    maxHp: self.maxHp,
    shield: self.shield,
    fireCooldown: self.fireCooldown,
    alive: self.alive,
  };
}

function memberFromTank(t: TankView): TeamMember {
  return {
    id: t.id,
    teamId: t.teamId,
    tankClass: t.tankClass,
    algorithmId: t.algorithmId,
    x: t.x,
    y: t.y,
    vx: t.vx,
    vy: t.vy,
    radius: t.radius,
    hp: t.hp,
    maxHp: t.maxHp,
    shield: t.shield,
    fireCooldown: t.fireCooldown,
    alive: t.alive,
  };
}

function teamCentroid(members: ReadonlyArray<TeamMember>): Vec2 {
  if (members.length === 0) return { x: 0, y: 0 };
  let sx = 0;
  let sy = 0;
  for (const m of members) {
    sx += m.x;
    sy += m.y;
  }
  return { x: sx / members.length, y: sy / members.length };
}

/** Cone / capsule distance helper for lane blocking. */
function laneBlockPenalty(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  clearance: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1) return 0;
  const t = clamp01(((px - ax) * abx + (py - ay) * aby) / lenSq);
  if (t < 0.08 || t > 0.92) return 0;
  const cx = ax + abx * t;
  const cy = ay + aby * t;
  const d = Math.hypot(px - cx, py - cy);
  if (d >= clearance) return 0;
  return 1 - d / clearance;
}

/** True when there is any enemy demo tank close enough to matter for spacing. */
function enemySplashRadiusNear(
  obs: TankObservation,
  self: SelfTankView,
  maxDistance: number,
): number {
  let radius = 0;
  for (const e of obs.enemies) {
    if (distance(self.x, self.y, e.x, e.y) > maxDistance) continue;
    const s = obs.rules.balance.classes[e.tankClass];
    if (s.splashRadius > radius) radius = s.splashRadius;
  }
  return radius;
}

// ============================================================================
// gunnery
// ============================================================================

interface TargetTrack {
  vx: number;
  vy: number;
  dirX: number;
  dirY: number;
  consistency: number;
  seenTick: number;
}

interface GunneryInput {
  obs: TankObservation;
  world: Ds2World;
  params: CombatParams;
  tankPos: Vec2;
  dt: number;
  tracks: Map<string, TargetTrack>;
  incoming: Map<string, number>;
  assignedTargetId: string | null;
  breach: BreachInfo | null;
}

interface ShotSolution {
  kind: 'direct' | 'splash';
  targetId: string;
  aimAngle: number;
  postTurnAngle: number;
  aimPoint: Vec2;
  aligned: boolean;
  hitProb: number;
  potentialDamage: number;
  expectedUseful: number;
  killBonus: number;
  value: number;
  flightTime: number;
  directVictimId: string | null;
  eventKind: 'wall' | 'enemy' | 'none';
  wallCol: number;
  wallRow: number;
  friendlySafe: boolean;
  friendlyBlockerId: string | null;
}

interface BreachShot {
  aimAngle: number;
  aimPoint: Vec2;
  aligned: boolean;
  hit: boolean;
  wallHp: number;
  col: number;
  row: number;
  friendlySafe: boolean;
  friendlyBlockerId: string | null;
}

interface GunneryResult {
  topAim: ShotSolution | null;
  fireSolution: ShotSolution | null;
  breachShot: BreachShot | null;
  aimAngle: number | null;
  fire: boolean;
  blockedFriendly: boolean;
  blockedBlockerId: string | null;
  blockedTargetId: string | null;
  preAimAngle: number | null;
  breachPreferred: boolean;
}

interface EnemyPrediction {
  view: TankView;
  shiftedX: number;
  shiftedY: number;
  pvx: number;
  pvy: number;
}

interface ImpactResult {
  eventKind: 'wall' | 'enemy' | 'none';
  time: number;
  x: number;
  y: number;
  victimId: string | null;
  dirX: number;
  dirY: number;
  wallCol: number;
  wallRow: number;
  damage: Map<string, number>;
}

interface FriendlyCheck {
  unsafe: boolean;
  blockerId: string | null;
}

const DIRECT_SAFETY_MARGIN = 10;
const SPLASH_SAFETY_MARGIN = 8;
const FRIENDLY_REACTION_DELAY = 0.12;
const FRIENDLY_DEVIATION_CAP = 60;
const FRIENDLY_DEVIATION_SPEED_FACTOR = 0.65;
const FRIENDLY_CHECK_STEP = 0.025;

function updateTargetTracks(tracks: Map<string, TargetTrack>, obs: TankObservation): void {
  const seen = new Set<string>();
  for (const e of obs.enemies) {
    seen.add(e.id);
    const rawSpeed = Math.hypot(e.vx, e.vy);
    const rawDirX = rawSpeed > 6 ? e.vx / rawSpeed : 0;
    const rawDirY = rawSpeed > 6 ? e.vy / rawSpeed : 0;
    const prev = tracks.get(e.id);
    if (!prev || obs.tick - prev.seenTick > 20) {
      tracks.set(e.id, {
        vx: e.vx,
        vy: e.vy,
        dirX: rawDirX,
        dirY: rawDirY,
        consistency: rawSpeed > 6 ? 0.65 : 0.4,
        seenTick: obs.tick,
      });
      continue;
    }
    const dotDir =
      rawSpeed > 6 && (prev.dirX !== 0 || prev.dirY !== 0)
        ? clamp(prev.dirX * rawDirX + prev.dirY * rawDirY, -1, 1)
        : 0.5;
    const consistency = clamp(prev.consistency * 0.72 + (0.5 + 0.5 * dotDir) * 0.28, 0.15, 1);
    const vx = prev.vx * 0.45 + e.vx * 0.55;
    const vy = prev.vy * 0.45 + e.vy * 0.55;
    const dir = normalize(vx, vy);
    tracks.set(e.id, {
      vx,
      vy,
      dirX: dir.x,
      dirY: dir.y,
      consistency,
      seenTick: obs.tick,
    });
  }
  for (const id of tracks.keys()) {
    if (!seen.has(id)) tracks.delete(id);
  }
}

function predictionFor(target: TankView, tracks: Map<string, TargetTrack>, dt: number): EnemyPrediction {
  const tr = tracks.get(target.id);
  const rawSpeed = Math.hypot(target.vx, target.vy);
  let pvx = 0;
  let pvy = 0;
  if (rawSpeed > 8) {
    const smoothVx = tr ? tr.vx : target.vx;
    const smoothVy = tr ? tr.vy : target.vy;
    // Strong bots strafe continuously; damping the lead by direction jitter made most
    // medium-range shots trail behind the target. Keep near-full lead from the smoothed
    // velocity and let the dodge/opportunity layer decide whether the window is worth it.
    const trust = tr ? clamp(0.05 + 0.1 * tr.consistency, 0.05, 0.15) : 0.1;
    pvx = smoothVx * trust;
    pvy = smoothVy * trust;
  }
  return {
    view: target,
    shiftedX: target.x + target.vx * dt,
    shiftedY: target.y + target.vy * dt,
    pvx,
    pvy,
  };
}

function maxFlightTime(params: CombatParams): number {
  return Math.max(0.01, (params.range - 1) / Math.max(1, params.bulletSpeed));
}

function toleranceForTarget(targetRadius: number, bulletRadius: number, dist: number): number {
  return Math.max(0.011, Math.atan2((targetRadius + bulletRadius) * 0.55, Math.max(45, dist)));
}

/** Simulates the first wall or enemy event along a bullet ray. */
function resolveImpact(
  world: Ds2World,
  params: CombatParams,
  tankPos: Vec2,
  dirX: number,
  dirY: number,
  preds: ReadonlyArray<EnemyPrediction>,
  primaryId: string | null,
  includeAllEnemies: boolean,
): ImpactResult {
  const speed = params.bulletSpeed;
  const maxT = maxFlightTime(params);
  const muzzleX = tankPos.x + dirX * params.radius * 0.55;
  const muzzleY = tankPos.y + dirY * params.radius * 0.55;
  const maxDist = speed * maxT;
  const trace = world.traceBullet(
    muzzleX,
    muzzleY,
    muzzleX + dirX * maxDist,
    muzzleY + dirY * maxDist,
    params.bulletRadius,
  );
  const wallT = trace.hit ? trace.distance / speed : Infinity;

  let bestEnemyT = Infinity;
  let bestEnemy: EnemyPrediction | null = null;
  for (const p of preds) {
    const hitT = projectileHitMovingCircle(
      muzzleX,
      muzzleY,
      dirX,
      dirY,
      speed,
      p.shiftedX,
      p.shiftedY,
      p.pvx,
      p.pvy,
      p.view.radius + params.bulletRadius,
      Math.min(maxT, wallT + 1e-6),
      0,
    );
    if (hitT !== null && hitT < bestEnemyT) {
      bestEnemyT = hitT;
      bestEnemy = p;
    }
  }

  const enemyWins = bestEnemy && bestEnemyT <= wallT + 1e-6 && bestEnemyT <= maxT;
  let eventKind: 'wall' | 'enemy' | 'none' = 'none';
  let time = Infinity;
  let ex = 0;
  let ey = 0;
  let victimId: string | null = null;
  let wallCol = -1;
  let wallRow = -1;

  if (enemyWins && bestEnemy) {
    eventKind = 'enemy';
    time = bestEnemyT;
    ex = muzzleX + dirX * speed * time;
    ey = muzzleY + dirY * speed * time;
    victimId = bestEnemy.view.id;
  } else if (trace.hit && Number.isFinite(wallT) && wallT <= maxT) {
    eventKind = 'wall';
    time = wallT;
    ex = trace.x;
    ey = trace.y;
    wallCol = trace.col;
    wallRow = trace.row;
  }

  const damage = new Map<string, number>();
  if (eventKind === 'none') {
    return {
      eventKind,
      time: maxT,
      x: muzzleX + dirX * speed * maxT,
      y: muzzleY + dirY * speed * maxT,
      victimId: null,
      dirX,
      dirY,
      wallCol,
      wallRow,
      damage,
    };
  }

  const splash = params.splashRadius > 0 && params.splashDamage > 0;
  if (eventKind === 'enemy' && victimId) {
    if (victimId === primaryId || includeAllEnemies) {
      damage.set(victimId, params.damage);
    }
    if (splash) {
      for (const p of preds) {
        if (p.view.id === victimId) continue;
        if (!includeAllEnemies && p.view.id !== primaryId) continue;
        const px = p.shiftedX + p.pvx * time;
        const py = p.shiftedY + p.pvy * time;
        const d = Math.hypot(px - ex, py - ey);
        if (d <= params.splashRadius + p.view.radius) {
          const falloff = Math.max(
            0.35,
            1 - d / (params.splashRadius + p.view.radius + 6),
          );
          const dmg = params.splashDamage * falloff;
          if (dmg > 0) damage.set(p.view.id, (damage.get(p.view.id) ?? 0) + dmg);
        }
      }
    }
  } else if (eventKind === 'wall' && splash) {
    for (const p of preds) {
      if (!includeAllEnemies && p.view.id !== primaryId) continue;
      const px = p.shiftedX + p.pvx * time;
      const py = p.shiftedY + p.pvy * time;
      const d = Math.hypot(px - ex, py - ey);
      if (d <= params.splashRadius + p.view.radius) {
        const falloff = Math.max(
          0.35,
          1 - d / (params.splashRadius + p.view.radius + 6),
        );
        const dmg = params.splashDamage * falloff;
        if (dmg > 0) damage.set(p.view.id, (damage.get(p.view.id) ?? 0) + dmg);
      }
    }
  }

  if (!includeAllEnemies && primaryId) {
    // A non-demo shot aimed past the primary victim still only counts damage to that victim.
    if (!splash) {
      for (const id of [...damage.keys()]) {
        if (id !== primaryId) damage.delete(id);
      }
    }
  }

  return {
    eventKind,
    time,
    x: ex,
    y: ey,
    victimId,
    dirX,
    dirY,
    wallCol,
    wallRow,
    damage,
  };
}

function freeLateral(
  world: Ds2World,
  x: number,
  y: number,
  tankRadius: number,
  perpX: number,
  perpY: number,
  maxNeed: number,
): { plus: number; minus: number } {
  let plus = 0;
  let minus = 0;
  const step = 6;
  for (let d = step; d <= maxNeed; d += step) {
    if (world.isCircleBlocked(x + perpX * d, y + perpY * d, tankRadius + 1.5)) break;
    plus = d;
  }
  for (let d = step; d <= maxNeed; d += step) {
    if (world.isCircleBlocked(x - perpX * d, y - perpY * d, tankRadius + 1.5)) break;
    minus = d;
  }
  return { plus, minus };
}

function dodgeProbability(
  world: Ds2World,
  target: TankView,
  dirX: number,
  dirY: number,
  flightT: number,
  needRadius: number,
  blast: boolean,
): number {
  const targetSpeed = Math.hypot(target.vx, target.vy);
  if (flightT <= 0.09 || targetSpeed <= 6) return 0.95;
  const reaction = blast ? 0.18 : 0.11;
  // Strong opponents strafe at full speed as soon as a shell is in the air. Treat any
  // free lateral lane as a likely dodge instead of assuming only 70% of that motion.
  const lateral = targetSpeed * Math.max(0, flightT - reaction);
  const need = needRadius * (blast ? 0.7 : 1.15);
  if (lateral < need * 0.3) return 0.92;
  const maxNeed = Math.min(140, Math.ceil(Math.max(need, Math.min(need * 1.4, lateral)) + 8));
  const perpX = -dirY;
  const perpY = dirX;
  const free = freeLateral(world, target.x, target.y, target.radius, perpX, perpY, maxNeed);
  const openSides =
    (free.plus >= Math.min(need, lateral) ? 1 : 0) +
    (free.minus >= Math.min(need, lateral) ? 1 : 0);

  let p: number;
  if (lateral >= need) {
    if (openSides >= 2) p = blast ? 0.24 : 0.08;
    else if (openSides === 1) p = blast ? 0.34 : 0.15;
    else p = 0.84;
  } else if (lateral >= need * 0.7) {
    p = openSides >= 2 ? 0.3 : 0.46;
  } else if (lateral >= need * 0.4) {
    p = openSides >= 2 ? 0.56 : 0.68;
  } else {
    p = 0.88;
  }
  if (openSides === 0) p = Math.max(p, 0.88);
  return clamp(p, 0.06, 0.96);
}

/**
 * Uncertainty allowance for a teammate who changes direction after noticing the shot.
 * It starts with their current-velocity path, then allows a bounded half-speed detour
 * after a short reaction delay. This catches teammates curving into a lane without
 * treating every nearby friendly as omnipresent for the full projectile flight.
 */
const STRICT_FRIENDLY_REACTION_DELAY = 0.08;

function strictFriendlyAllowance(elapsed: number, vmax: number): number {
  return vmax * Math.max(0, elapsed - STRICT_FRIENDLY_REACTION_DELAY);
}

function friendlyDeviationAllowance(elapsed: number, vmax: number): number {
  const t = Math.max(0, elapsed - FRIENDLY_REACTION_DELAY);
  return Math.min(FRIENDLY_DEVIATION_CAP, vmax * FRIENDLY_DEVIATION_SPEED_FACTOR * t);
}

/**
 * Friendly-fire guard.
 * - Scout shells use a worst-case reachable envelope (fast shells, high volume).
 * - Assault/heavy/sniper shells use a bounded turn-in envelope, which was observed to
 *   be friendly-safe in the benchmark while preserving most of their firing uptime.
 * - Demo shells sweep the whole future shell path: splash can trigger anywhere along it
 *   if a target reverses or a breakable wall vanishes.
 */
function checkFriendlyFire(
  obs: TankObservation,
  world: Ds2World,
  params: CombatParams,
  tankPos: Vec2,
  dirX: number,
  dirY: number,
): FriendlyCheck {
  if (!obs.rules.friendlyFire || obs.teammates.length === 0) {
    return { unsafe: false, blockerId: null };
  }
  const speed = params.bulletSpeed;
  const maxT = maxFlightTime(params);
  const muzzleX = tankPos.x + dirX * params.radius * 0.55;
  const muzzleY = tankPos.y + dirY * params.radius * 0.55;
  const maxDist = speed * maxT;
  const shooterClass = obs.self.tankClass;
  const turboMult = obs.rules.balance.powerUps.enabled
    ? Math.max(1, obs.rules.balance.powerUps.turboMoveSpeedMult)
    : 1;
  const roadMult = Math.max(1, obs.rules.balance.terrain.roadSpeedMult);

  if (params.splashRadius > 0 && params.splashDamage > 0) {
    // Enumerate every wall cell a demo shell could hit (brick/reinforced may vanish
    // before arrival) plus likely enemy detonation points under both the raw and the
    // damped aim-model velocity. This keeps splash usable without sweeping every
    // point of the future flight path.
    let permanentT = maxT;
    const wallEvents: Array<{ x: number; y: number; t: number }> = [];
    const scanStep = 4;
    const scanSteps = Math.ceil(maxDist / scanStep);
    const seenCells = new Set<string>();
    let lastCell = '';
    for (let i = 1; i <= scanSteps; i++) {
      const dist = i * scanStep;
      const sx = muzzleX + dirX * dist;
      const sy = muzzleY + dirY * dist;
      const t = dist / speed;
      if (sx < 0 || sx >= world.width || sy < 0 || sy >= world.height) {
        wallEvents.push({ x: sx, y: sy, t });
        permanentT = Math.min(permanentT, t);
        break;
      }
      let hitKey = '';
      let hitKind: TileKind = 'empty';
      const minCol = Math.max(0, Math.floor((sx - params.bulletRadius) / world.tileSize));
      const maxCol = Math.min(world.cols - 1, Math.floor((sx + params.bulletRadius) / world.tileSize));
      const minRow = Math.max(0, Math.floor((sy - params.bulletRadius) / world.tileSize));
      const maxRow = Math.min(world.rows - 1, Math.floor((sy + params.bulletRadius) / world.tileSize));
      for (let row = minRow; row <= maxRow && !hitKey; row++) {
        for (let col = minCol; col <= maxCol; col++) {
          const kind = world.tileAt(col, row);
          if (kind !== 'brick' && kind !== 'reinforced' && kind !== 'steel') continue;
          hitKey = `${col},${row}`;
          hitKind = kind;
          break;
        }
      }
      if (hitKey && hitKey !== lastCell && !seenCells.has(hitKey)) {
        seenCells.add(hitKey);
        wallEvents.push({ x: sx, y: sy, t });
        if (hitKind === 'steel') {
          permanentT = Math.min(permanentT, t);
          break;
        }
      }
      lastCell = hitKey;
    }

    const directEndT = Math.min(maxT, permanentT);
    const directSteps = Math.max(1, Math.ceil(directEndT / FRIENDLY_CHECK_STEP));
    for (const mate of obs.teammates) {
      const mateStats = obs.rules.balance.classes[mate.tankClass];
      const vmax = Math.max(
        Math.hypot(mate.vx, mate.vy),
        mateStats.moveSpeed * turboMult * roadMult,
      );
      const baseRadius = params.bulletRadius + mate.radius + DIRECT_SAFETY_MARGIN;
      for (let i = 0; i <= directSteps; i++) {
        const t = Math.min(directEndT, (i / directSteps) * directEndT);
        const bx = muzzleX + dirX * speed * t;
        const by = muzzleY + dirY * speed * t;
        const mx = mate.x + mate.vx * t;
        const my = mate.y + mate.vy * t;
        const reach = baseRadius + strictFriendlyAllowance(t, vmax);
        if ((bx - mx) * (bx - mx) + (by - my) * (by - my) <= reach * reach) {
          return { unsafe: true, blockerId: mate.id };
        }
      }
    }

    const events: Array<{ x: number; y: number; t: number }> = [...wallEvents];
    const limitT = Math.min(maxT, permanentT);
    for (const e of obs.enemies) {
      const rawT = projectileHitMovingCircle(
        muzzleX, muzzleY, dirX, dirY, speed,
        e.x, e.y, e.vx, e.vy,
        e.radius + params.bulletRadius,
        limitT,
        0,
      );
      if (rawT !== null) {
        events.push({ x: muzzleX + dirX * speed * rawT, y: muzzleY + dirY * speed * rawT, t: rawT });
      }
      const dampT = projectileHitMovingCircle(
        muzzleX, muzzleY, dirX, dirY, speed,
        e.x + e.vx / 60, e.y + e.vy / 60, e.vx * 0.1, e.vy * 0.1,
        e.radius + params.bulletRadius,
        limitT,
        0,
      );
      if (dampT !== null) {
        events.push({ x: muzzleX + dirX * speed * dampT, y: muzzleY + dirY * speed * dampT, t: dampT });
      }
    }
    for (const ev of events) {
      for (const mate of obs.teammates) {
        const px = mate.x + mate.vx * ev.t;
        const py = mate.y + mate.vy * ev.t;
        const d = Math.hypot(px - ev.x, py - ev.y);
        const mateStats = obs.rules.balance.classes[mate.tankClass];
        const vmax = Math.max(
          Math.hypot(mate.vx, mate.vy),
          mateStats.moveSpeed * turboMult * roadMult,
        );
        const safeRadius =
          params.splashRadius +
          mate.radius +
          SPLASH_SAFETY_MARGIN +
          strictFriendlyAllowance(ev.t, vmax);
        if (d <= safeRadius) {
          return { unsafe: true, blockerId: mate.id };
        }
      }
    }
    return { unsafe: false, blockerId: null };
  }

  const trace = world.traceBullet(
    muzzleX,
    muzzleY,
    muzzleX + dirX * maxDist,
    muzzleY + dirY * maxDist,
    params.bulletRadius,
  );
  const directEndT = Math.min(maxT, trace.hit ? trace.distance / speed : Infinity);
  const strict = shooterClass === 'scout';
  const directSteps = Math.max(1, Math.ceil(directEndT / FRIENDLY_CHECK_STEP));
  for (const mate of obs.teammates) {
    const baseRadius = params.bulletRadius + mate.radius + DIRECT_SAFETY_MARGIN;
    const mateStats = obs.rules.balance.classes[mate.tankClass];
    const vmax = Math.max(
      Math.hypot(mate.vx, mate.vy),
      mateStats.moveSpeed * turboMult * roadMult,
    );
    for (let i = 0; i <= directSteps; i++) {
      const t = Math.min(directEndT, (i / directSteps) * directEndT);
      const bx = muzzleX + dirX * speed * t;
      const by = muzzleY + dirY * speed * t;
      const mx = mate.x + mate.vx * t;
      const my = mate.y + mate.vy * t;
      const reach =
        baseRadius + (strict ? strictFriendlyAllowance(t, vmax) : friendlyDeviationAllowance(t, vmax));
      if ((bx - mx) * (bx - mx) + (by - my) * (by - my) <= reach * reach) {
        return { unsafe: true, blockerId: mate.id };
      }
    }
  }
  return { unsafe: false, blockerId: null };
}

/** Sum of friendly bullets already in flight that are likely to hit each enemy. */
function buildIncomingFriendlyDamage(
  obs: TankObservation,
  world: Ds2World,
  dt: number,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const b of obs.bullets) {
    if (b.teamId !== obs.self.teamId) continue;
    const speed = Math.hypot(b.vx, b.vy);
    if (speed <= 1) continue;
    const ux = b.vx / speed;
    const uy = b.vy / speed;
    const ttl = Math.max(0, b.remainingRange / speed);
    for (const e of obs.enemies) {
      const hitT = projectileHitMovingCircle(
        b.x,
        b.y,
        ux,
        uy,
        speed,
        e.x,
        e.y,
        e.vx,
        e.vy,
        e.radius + b.radius,
        Math.min(ttl, 1.2),
        dt,
      );
      if (hitT === null) continue;
      const wall = world.traceBullet(
        b.x,
        b.y,
        b.x + ux * speed * hitT,
        b.y + uy * speed * hitT,
        b.radius,
      );
      if (wall.hit) continue;
      out.set(e.id, (out.get(e.id) ?? 0) + b.damage);
    }
  }
  return out;
}

function scoreDamage(
  damage: Map<string, number>,
  enemiesById: Map<string, TankView>,
  incoming: Map<string, number>,
): { useful: number; potential: number; kills: number; mainId: string | null; remainingMain: number } {
  let useful = 0;
  let potential = 0;
  let kills = 0;
  let mainId: string | null = null;
  let maxDmg = -1;
  let remainingMain = 0;
  for (const [id, rawDmg] of damage) {
    if (rawDmg <= 0) continue;
    const e = enemiesById.get(id);
    if (!e) continue;
    const ehp = e.hp + e.shield;
    const remaining = Math.max(0, ehp - (incoming.get(id) ?? 0) * 0.6);
    useful += Math.min(rawDmg, remaining);
    potential += rawDmg;
    if (remaining > 1 && rawDmg >= remaining - 1e-6) kills++;
    if (rawDmg > maxDmg) {
      maxDmg = rawDmg;
      mainId = id;
      remainingMain = remaining;
    }
  }
  return { useful, potential, kills, mainId, remainingMain };
}

function fireThreshold(params: CombatParams): number {
  // Short-cooldown classes should keep suppressive fire on a target even when a single
  // shot's expected value is modest; long-cooldown classes hold for better windows.
  return 0.4 + 2.6 * clamp(params.fireInterval / 1.35, 0, 1);
}

function evaluateDirection(
  obs: TankObservation,
  world: Ds2World,
  params: CombatParams,
  tankPos: Vec2,
  dt: number,
  preds: ReadonlyArray<EnemyPrediction>,
  enemiesById: Map<string, TankView>,
  incoming: Map<string, number>,
  assignedTargetId: string | null,
  kind: 'direct' | 'splash',
  desiredAngle: number,
  aimPoint: Vec2,
  tolerance: number,
  primaryId: string | null,
  includeAll: boolean,
): ShotSolution | null {
  const self = obs.self;
  const postTurn = rotateToward(self.turretAngle, desiredAngle, params.turretSpeed * dt);
  const aligned = Math.abs(angleDiff(postTurn, desiredAngle)) <= tolerance;
  const dir = aligned ? postTurn : desiredAngle;
  const dirX = Math.cos(dir);
  const dirY = Math.sin(dir);

  const impact = resolveImpact(world, params, tankPos, dirX, dirY, preds, primaryId, includeAll);
  if (impact.damage.size === 0) return null;

  const scored = scoreDamage(impact.damage, enemiesById, incoming);
  if (!scored.mainId || scored.potential <= 0.05) return null;
  const mainId = scored.mainId;
  const mainEnemy = enemiesById.get(mainId);
  if (!mainEnemy) return null;

  const ff = aligned
    ? checkFriendlyFire(obs, world, params, tankPos, dirX, dirY)
    : { unsafe: false, blockerId: null };

  const mainDirect = impact.eventKind === 'enemy' && impact.victimId === mainId;
  const hitProb = mainDirect
    ? dodgeProbability(
        world,
        mainEnemy,
        dirX,
        dirY,
        impact.time,
        mainEnemy.radius + params.bulletRadius,
        false,
      )
    : dodgeProbability(
        world,
        mainEnemy,
        dirX,
        dirY,
        impact.time,
        params.splashRadius + mainEnemy.radius,
        true,
      );

  const killBonus = scored.kills * 18 + (mainId === assignedTargetId ? 14 : 0);
  const assignmentBonus = mainId === assignedTargetId ? 9 : 0;
  const alivePenalty = scored.remainingMain <= 1 ? 0.3 : 1;
  const expectedUseful = hitProb * scored.useful;
  const value = (expectedUseful + hitProb * killBonus) * alivePenalty + assignmentBonus;

  return {
    kind,
    targetId: mainId,
    aimAngle: desiredAngle,
    postTurnAngle: postTurn,
    aimPoint,
    aligned,
    hitProb,
    potentialDamage: scored.potential,
    expectedUseful,
    killBonus,
    value,
    flightTime: impact.time,
    directVictimId: impact.victimId,
    eventKind: impact.eventKind,
    wallCol: impact.wallCol,
    wallRow: impact.wallRow,
    friendlySafe: !ff.unsafe,
    friendlyBlockerId: ff.blockerId,
  };
}

function evaluateBreach(
  obs: TankObservation,
  world: Ds2World,
  params: CombatParams,
  tankPos: Vec2,
  dt: number,
  breach: BreachInfo | null,
): BreachShot | null {
  if (!breach) return null;
  const dist = distance(tankPos.x, tankPos.y, breach.cellCenter.x, breach.cellCenter.y);
  const aimAngle = Math.atan2(
    breach.cellCenter.y - tankPos.y,
    breach.cellCenter.x - tankPos.x,
  );
  const postTurn = rotateToward(obs.self.turretAngle, aimAngle, params.turretSpeed * dt);
  const tol = Math.max(0.015, Math.atan2(world.tileSize * 0.32, Math.max(36, dist)));
  const aligned = Math.abs(angleDiff(postTurn, aimAngle)) <= tol;
  const dir = aligned ? postTurn : aimAngle;
  const dirX = Math.cos(dir);
  const dirY = Math.sin(dir);
  const speed = params.bulletSpeed;
  const maxT = maxFlightTime(params);
  const muzzleX = tankPos.x + dirX * params.radius * 0.55;
  const muzzleY = tankPos.y + dirY * params.radius * 0.55;
  const trace = world.traceBullet(
    muzzleX,
    muzzleY,
    muzzleX + dirX * speed * maxT,
    muzzleY + dirY * speed * maxT,
    params.bulletRadius,
  );
  const hitCell =
    trace.hit &&
    trace.col === breach.col &&
    trace.row === breach.row &&
    isDestructibleKind(trace.tileKind);
  const ff = aligned
    ? checkFriendlyFire(obs, world, params, tankPos, dirX, dirY)
    : { unsafe: false, blockerId: null };
  return {
    aimAngle,
    aimPoint: breach.cellCenter,
    aligned,
    hit: Boolean(hitCell),
    wallHp: world.tileHpAt(breach.col, breach.row),
    col: breach.col,
    row: breach.row,
    friendlySafe: !ff.unsafe,
    friendlyBlockerId: ff.blockerId,
  };
}

function preAimAngle(
  tankPos: Vec2,
  params: CombatParams,
  obs: TankObservation,
  tracks: Map<string, TargetTrack>,
  dt: number,
  assignedTargetId: string | null,
): number | null {
  let target: TankView | null = null;
  if (assignedTargetId) {
    target = obs.enemies.find((e) => e.id === assignedTargetId) ?? null;
  }
  if (!target) {
    let bestD = Infinity;
    for (const e of obs.enemies) {
      const d = distance(tankPos.x, tankPos.y, e.x, e.y);
      if (d < bestD) {
        bestD = d;
        target = e;
      }
    }
  }
  if (!target) return null;
  const pred = predictionFor(target, tracks, dt);
  const maxT = maxFlightTime(params);
  let t = clamp(distance(tankPos.x, tankPos.y, target.x, target.y) / Math.max(1, params.bulletSpeed), 0, maxT);
  let px = target.x;
  let py = target.y;
  for (let i = 0; i < 4; i++) {
    px = pred.shiftedX + pred.pvx * t;
    py = pred.shiftedY + pred.pvy * t;
    t = clamp(distance(tankPos.x, tankPos.y, px, py) / Math.max(1, params.bulletSpeed), 0, maxT);
  }
  return Math.atan2(py - tankPos.y, px - tankPos.x);
}

/** Evaluates all credible shots, then selects aim / fire under safety gates. */
function evaluateGunnery(input: GunneryInput): GunneryResult {
  const { obs, world, params, tankPos, dt, tracks, incoming, assignedTargetId } = input;
  const enemiesById = new Map<string, TankView>();
  for (const e of obs.enemies) enemiesById.set(e.id, e);
  const preds: EnemyPrediction[] = [];
  for (const e of obs.enemies) {
    preds.push(predictionFor(e, tracks, dt));
  }
  const maxT = maxFlightTime(params);
  const solutions: ShotSolution[] = [];

  // 1) Direct aim at every reachable enemy.
  for (let i = 0; i < preds.length; i++) {
    const p = preds[i];
    const target = p.view;
    if (distance(tankPos.x, tankPos.y, target.x, target.y) > params.range + target.radius + 140) {
      continue;
    }
    let t = clamp(
      distance(tankPos.x, tankPos.y, target.x, target.y) / Math.max(1, params.bulletSpeed),
      0,
      maxT,
    );
    let aimX = p.shiftedX;
    let aimY = p.shiftedY;
    for (let k = 0; k < 5; k++) {
      aimX = p.shiftedX + p.pvx * t;
      aimY = p.shiftedY + p.pvy * t;
      t = clamp(
        distance(tankPos.x, tankPos.y, aimX, aimY) / Math.max(1, params.bulletSpeed),
        0,
        maxT,
      );
    }
    const aimAngle = Math.atan2(aimY - tankPos.y, aimX - tankPos.x);
    const aimPoint = { x: aimX, y: aimY };
    const tol = toleranceForTarget(
      target.radius,
      params.bulletRadius,
      distance(tankPos.x, tankPos.y, target.x, target.y),
    );
    const sol = evaluateDirection(
      obs,
      world,
      params,
      tankPos,
      dt,
      preds,
      enemiesById,
      incoming,
      assignedTargetId,
      'direct',
      aimAngle,
      aimPoint,
      tol,
      target.id,
      false,
    );
    if (sol) solutions.push(sol);
  }

  // 2) Demo wall-blast candidates around likely victims.
  if (params.splashRadius > 0 && params.splashDamage > 0) {
    const nearest = obs.enemies
      .filter((e) => distance(tankPos.x, tankPos.y, e.x, e.y) <= params.range + 80)
      .sort((a, b) => {
        const sa = 1 / (1 + distance(tankPos.x, tankPos.y, a.x, a.y) / 350) + 180 / (a.hp + a.shield + 60);
        const sb = 1 / (1 + distance(tankPos.x, tankPos.y, b.x, b.y) / 350) + 180 / (b.hp + b.shield + 60);
        return sb - sa;
      })
      .slice(0, 3);
    const ts = world.tileSize;
    const seenCells = new Set<string>();
    const wallCells: Array<{ col: number; row: number; cx: number; cy: number }> = [];
    for (const target of nearest) {
      const px = target.x + target.vx * 0.12;
      const py = target.y + target.vy * 0.12;
      const baseCol = Math.floor(px / ts);
      const baseRow = Math.floor(py / ts);
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const col = baseCol + dc;
          const row = baseRow + dr;
          if (!world.inBounds(col, row)) continue;
          const kind = world.tileAt(col, row);
          if (kind !== 'brick' && kind !== 'reinforced' && kind !== 'steel') continue;
          const key = `${col},${row}`;
          if (seenCells.has(key)) continue;
          seenCells.add(key);
          const c = world.cellCenter(col, row);
          wallCells.push({ col, row, cx: c.x, cy: c.y });
        }
      }
    }
    wallCells.sort(
      (a, b) =>
        distance(tankPos.x, tankPos.y, a.cx, a.cy) - distance(tankPos.x, tankPos.y, b.cx, b.cy),
    );
    const limit = Math.min(wallCells.length, 28);
    for (let i = 0; i < limit; i++) {
      const wc = wallCells[i];
      const aimAngle = Math.atan2(wc.cy - tankPos.y, wc.cx - tankPos.x);
      const dist = distance(tankPos.x, tankPos.y, wc.cx, wc.cy);
      const tol = Math.max(0.015, Math.atan2(ts * 0.32, Math.max(36, dist)));
      const sol = evaluateDirection(
        obs,
        world,
        params,
        tankPos,
        dt,
        preds,
        enemiesById,
        incoming,
        assignedTargetId,
        'splash',
        aimAngle,
        { x: wc.cx, y: wc.cy },
        tol,
        null,
        true,
      );
      if (sol) solutions.push(sol);
    }
  }

  const breachShot = evaluateBreach(obs, world, params, tankPos, dt, input.breach);
  const threshold = fireThreshold(params);
  const baseMinProb = 0.01 + 0.04 * clamp(params.fireInterval / 1.35, 0, 1);

  // Choose the highest tactical-value aim and the highest fireable shot.
  let topAim: ShotSolution | null = null;
  let bestFire: ShotSolution | null = null;
  for (const s of solutions) {
    if (!topAim || s.value > topAim.value + 1e-9) topAim = s;
    // Crossfire discount: if a friendly shell is already inbound, the victim has less
    // attention/space to dodge this one as well.
    const crossfire = (incoming.get(s.targetId) ?? 0) > 0.5;
    const minProb = Math.max(0.06, baseMinProb - (crossfire ? 0.14 : 0));
    if (
      s.aligned &&
      s.friendlySafe &&
      params.ready &&
      s.value >= threshold &&
      s.hitProb >= minProb &&
      s.potentialDamage > 0.05
    ) {
      if (!bestFire || s.value > bestFire.value + 1e-9) bestFire = s;
    }
  }

  let chosenFire: ShotSolution | null = null;
  if (bestFire) {
    if (
      !topAim ||
      topAim.aligned ||
      !topAim.friendlySafe ||
      bestFire.value >= topAim.value * 0.62
    ) {
      chosenFire = bestFire;
    }
  }

  let aimAngle: number | null = null;
  let fire = false;
  let blockedFriendly = false;
  let blockedBlockerId: string | null = null;
  let blockedTargetId: string | null = null;
  let breachPreferred = false;

  if (chosenFire) {
    aimAngle = chosenFire.aimAngle;
    fire = true;
  } else if (breachShot && !topAim) {
    aimAngle = breachShot.aimAngle;
    breachPreferred = true;
    if (
      params.ready &&
      breachShot.aligned &&
      breachShot.hit &&
      breachShot.friendlySafe
    ) {
      fire = true;
    } else if (breachShot.aligned && !breachShot.friendlySafe) {
      blockedFriendly = true;
      blockedBlockerId = breachShot.friendlyBlockerId;
      blockedTargetId = null;
    }
  } else if (topAim) {
    aimAngle = topAim.aimAngle;
    if (topAim.aligned && !topAim.friendlySafe && !chosenFire) {
      blockedFriendly = true;
      blockedBlockerId = topAim.friendlyBlockerId;
      blockedTargetId = topAim.targetId;
    }
  } else if (breachShot) {
    aimAngle = breachShot.aimAngle;
    breachPreferred = true;
    if (params.ready && breachShot.aligned && breachShot.hit && breachShot.friendlySafe) {
      fire = true;
    }
  }

  let preAim: number | null = null;
  if (aimAngle === null) {
    preAim = preAimAngle(tankPos, params, obs, tracks, dt, assignedTargetId);
  }

  return {
    topAim,
    fireSolution: chosenFire,
    breachShot,
    aimAngle,
    fire,
    blockedFriendly,
    blockedBlockerId,
    blockedTargetId,
    preAimAngle: preAim,
    breachPreferred,
  };
}

// ============================================================================
// motion
// ============================================================================

interface LaneSegment {
  ax: number;
  ay: number;
  avx: number;
  avy: number;
  bx: number;
  by: number;
  bvx: number;
  bvy: number;
  weight: number;
}

interface MotionInput {
  obs: TankObservation;
  world: Ds2World;
  params: CombatParams;
  intent: Ds2Intent;
  target: TankView | null;
  desiredRange: [number, number] | null;
  guidePoint: Vec2 | null;
  flankBaseBearing: number;
  flankOffset: number;
  zone: ZoneInfo;
  threats: ReadonlyArray<ThreatBullet>;
  powerUp: PowerUpView | null;
  laneSegments: ReadonlyArray<LaneSegment>;
  prevDirX: number;
  prevDirY: number;
  unstickDir: Vec2 | null;
  jinkDir: Vec2 | null;
  seed: number;
}

interface Candidate {
  dirX: number;
  dirY: number;
  scale: number;
}

interface RiskEval {
  damage: number;
  ids: string[];
}

const STEP_DT = 0.05;
const STEPS = 8;
const HORIZON = STEP_DT * STEPS;

function addCandidate(list: Candidate[], seen: Set<string>, dirX: number, dirY: number, scale: number): void {
  const len = Math.hypot(dirX, dirY);
  if (len < 1e-6) return;
  const ux = dirX / len;
  const uy = dirY / len;
  if (scale < 0.02) return;
  const angleQ = Math.round((Math.atan2(uy, ux) + Math.PI) / 0.06);
  const scaleQ = Math.round(scale * 8);
  const key = `${angleQ}:${scaleQ}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push({ dirX: ux, dirY: uy, scale });
}

function buildCandidates(input: MotionInput): Candidate[] {
  const list: Candidate[] = [];
  const seen = new Set<string>();
  const obs = input.obs;
  const self = obs.self;

  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    addCandidate(list, seen, Math.cos(a), Math.sin(a), 1);
    addCandidate(list, seen, Math.cos(a), Math.sin(a), 0.55);
  }
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
    addCandidate(list, seen, Math.cos(a), Math.sin(a), 0.3);
  }
  if (input.guidePoint) {
    const gx = input.guidePoint.x - self.x;
    const gy = input.guidePoint.y - self.y;
    addCandidate(list, seen, gx, gy, 1);
    addCandidate(list, seen, gx, gy, 0.55);
    addCandidate(list, seen, gx, gy, 0.3);
  }
  if (input.target) {
    const tx = input.target.x - self.x;
    const ty = input.target.y - self.y;
    const n = normalize(tx, ty);
    addCandidate(list, seen, -n.x, -n.y, 1);
    addCandidate(list, seen, -n.x, -n.y, 0.55);
    addCandidate(list, seen, n.x, n.y, 1);
    addCandidate(list, seen, -n.y, n.x, 1);
    addCandidate(list, seen, n.y, -n.x, 1);
    addCandidate(list, seen, -n.y, n.x, 0.55);
    addCandidate(list, seen, n.y, -n.x, 0.55);
  }
  if (Math.hypot(self.vx, self.vy) > 8) {
    addCandidate(list, seen, self.vx, self.vy, 1);
    addCandidate(list, seen, self.vx, self.vy, 0.55);
  }
  if (input.unstickDir) {
    addCandidate(list, seen, input.unstickDir.x, input.unstickDir.y, 1);
    addCandidate(list, seen, -input.unstickDir.x, -input.unstickDir.y, 1);
    addCandidate(list, seen, input.unstickDir.x, input.unstickDir.y, 0.5);
  }
  // Stop in place.
  list.push({ dirX: 0, dirY: 0, scale: 0 });
  return list;
}

function evaluateRisk(
  xs: Float64Array,
  ys: Float64Array,
  self: { x: number; y: number; radius: number; hp: number; shield: number },
  threats: ReadonlyArray<ThreatBullet>,
  selfTeamId: string,
): RiskEval {
  let damage = 0;
  const ids: string[] = [];
  const hitRadius = self.radius;
  for (const t of threats) {
    // Friendly bullets only exist in this list while friendly fire is enabled. Give
    // them extra weight so teammates actively step out of freshly opened lanes.
    const teamWeight = t.teamId === selfTeamId ? 1.9 : 1;
    const directEnd = Math.min(HORIZON, t.ttl, t.detonation?.t ?? Infinity);
    let direct = false;
    if (directEnd > 0) {
      for (let s = 0; s < STEPS; s++) {
        const t0 = s * STEP_DT;
        if (t0 >= directEnd) break;
        const dtSeg = Math.min(STEP_DT, directEnd - t0);
        const relX = xs[s] - (t.x + t.vx * t0);
        const relY = ys[s] - (t.y + t.vy * t0);
        const relVx = (xs[s + 1] - xs[s]) / STEP_DT - t.vx;
        const relVy = (ys[s + 1] - ys[s]) / STEP_DT - t.vy;
        const vv = relVx * relVx + relVy * relVy;
        const tc = vv > 1e-9 ? clamp(-(relX * relVx + relY * relVy) / vv, 0, dtSeg) : 0;
        const d = Math.hypot(relX + relVx * tc, relY + relVy * tc);
        // Simulation is sampled at 20 Hz; a small geometric margin catches boundary
        // grazes that the 60 Hz engine still resolves as hits.
        if (d <= hitRadius + t.radius + 4) {
          damage += t.damage * teamWeight;
          ids.push(t.id);
          direct = true;
          break;
        }
      }
    }
    if (direct) continue;
    if (
      t.detonation &&
      t.detonation.t <= HORIZON + 1e-6 &&
      t.splashRadius > 0 &&
      t.splashDamage > 0
    ) {
      const td = clamp(t.detonation.t, 0, HORIZON);
      const idx = Math.min(STEPS - 1, Math.floor(td / STEP_DT));
      const frac = clamp((td - idx * STEP_DT) / STEP_DT, 0, 1);
      const px = lerp(xs[idx], xs[idx + 1], frac);
      const py = lerp(ys[idx], ys[idx + 1], frac);
      const d = Math.hypot(px - t.detonation.x, py - t.detonation.y);
      if (d <= t.splashRadius + self.radius + 3) {
        const falloff = Math.max(0.35, 1 - d / (t.splashRadius + self.radius + 6));
        damage += t.splashDamage * falloff * teamWeight;
        ids.push(t.id);
      }
    }
  }
  return { damage, ids };
}

function simulateCandidate(
  xs: Float64Array,
  ys: Float64Array,
  world: Ds2World,
  obs: TankObservation,
  params: CombatParams,
  dirX: number,
  dirY: number,
  scale: number,
): number {
  let x = obs.self.x;
  let y = obs.self.y;
  xs[0] = x;
  ys[0] = y;
  let collidedSteps = 0;
  for (let s = 1; s <= STEPS; s++) {
    if (scale <= 1e-4) {
      xs[s] = x;
      ys[s] = y;
      continue;
    }
    const speed = params.moveSpeed * world.speedMultiplierAt(x, y) * scale;
    const res = world.resolveCircle(x + dirX * speed * STEP_DT, y + dirY * speed * STEP_DT, obs.self.radius);
    if (res.collided) collidedSteps++;
    x = res.x;
    y = res.y;
    xs[s] = x;
    ys[s] = y;
  }
  return collidedSteps;
}

function nearestEnemies(obs: TankObservation, count: number): TankView[] {
  return [...obs.enemies]
    .map((e) => ({ e, d: distance(obs.self.x, obs.self.y, e.x, e.y) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, count)
    .map((x) => x.e);
}

function predictView(v: { x: number; y: number; vx: number; vy: number }, t: number): Vec2 {
  const tt = Math.min(t, 0.35);
  return { x: v.x + v.vx * tt, y: v.y + v.vy * tt };
}

/**
 * Risk-budgeted model predictive movement:
 * simulate candidate velocity vectors through the same circle-vs-grid slide, then score
 * collision risk against bullets/blasts and tactical utility over the horizon.
 */
function chooseMotion(input: MotionInput): MotionResult {
  const { obs, world, params, intent, zone } = input;
  const self = obs.self;
  const profile = CLASS_PROFILES[self.tankClass];
  const ehp = Math.max(1, self.hp + self.shield);
  const ehpFrac = clamp01(ehp / Math.max(1, self.maxHp));
  const lowHp = ehpFrac < 0.4;
  const candidates = buildCandidates(input);
  const xs = new Float64Array(STEPS + 1);
  const ys = new Float64Array(STEPS + 1);
  const enemyNear = nearestEnemies(obs, 4);
  const enemyDemoSplash = enemySplashRadiusNear(obs, self, 650);
  const target = input.target;
  const targetPred = target ? predictView(target, 0.35) : null;
  const range = params.range;
  const desiredRange = input.desiredRange;
  const largeEnough = input.laneSegments.length > 0;
  const baseAngle = input.flankBaseBearing;
  const desiredBearing = baseAngle + input.flankOffset;
  const speedMax = Math.max(1, params.moveSpeed * HORIZON);

  // Stationary risk reference (for the DODGE debug label).
  simulateCandidate(xs, ys, world, obs, params, 0, 0, 0);
  const stationaryRisk = evaluateRisk(xs, ys, self, input.threats, self.teamId);
  const riskWeight = 4.6 + 4.4 * (1 - ehpFrac);

  let bestScore = -Infinity;
  let bestCand = candidates[0];
  let bestDamage = 0;
  let bestThreatIds: string[] = [];
  let bestCollided = 0;

  for (let ci = 0; ci < candidates.length; ci++) {
    const cand = candidates[ci];
    const collided = simulateCandidate(xs, ys, world, obs, params, cand.dirX, cand.dirY, cand.scale);
    const risk = evaluateRisk(xs, ys, self, input.threats, self.teamId);
    const endX = xs[STEPS];
    const endY = ys[STEPS];
    const fatal = risk.damage >= ehp - 1e-6 ? 70 : 0;
    const riskCost = (risk.damage / ehp) * riskWeight * 4.5 + fatal;

    let utility = 0;

    // 1) Navigation progress toward the current guide point.
    if (intent.navWeight > 0 && input.guidePoint) {
      const g = normalize(input.guidePoint.x - self.x, input.guidePoint.y - self.y);
      const proj = (endX - self.x) * g.x + (endY - self.y) * g.y;
      const progress = clamp(proj / speedMax, -1, 1);
      utility += intent.navWeight * 1.05 * progress;
    }

    // 2) Combat spacing / line of fire / flank slot.
    let los = false;
    let rangeScore = 0;
    if (target && targetPred && desiredRange) {
      const d = distance(endX, endY, targetPred.x, targetPred.y);
      const lo = desiredRange[0];
      const hi = desiredRange[1];
      let tooClose = 0;
      if (d < lo) {
        tooClose = clamp((lo - d) / Math.max(lo, 1), 0, 1);
        rangeScore = 1 - 0.82 * tooClose;
      } else if (d > hi) {
        rangeScore = 1 - 0.82 * clamp((d - hi) / Math.max((range - hi) * 0.7, 50), 0, 1);
      } else {
        rangeScore = 1;
      }
      if (d > range * 1.02) rangeScore = Math.max(0, rangeScore - 0.2);
      utility += 1.05 * intent.combatWeight * rangeScore;
      // Being caught inside the minimum band is much worse than a slightly long shot:
      // fragile classes get focused quickly once enemies are on top of them.
      utility -= 1.7 * intent.combatWeight * tooClose * tooClose;

      los =
        d <= range + target.radius + 8 &&
        world.hasLineOfSightApprox(endX, endY, targetPred.x, targetPred.y, params.bulletRadius + 1.8);
      utility += los ? 0.8 * intent.combatWeight : 0;

      if (los || d < range * 0.95) {
        const bearing = Math.atan2(endY - targetPred.y, endX - targetPred.x);
        const flankScore = 0.5 + 0.5 * Math.cos(angleDiff(bearing, desiredBearing));
        utility += 0.35 * intent.combatWeight * flankScore;
      }

      if (input.jinkDir) {
        utility += 0.3 * cand.scale * (cand.dirX * input.jinkDir.x + cand.dirY * input.jinkDir.y);
      }

      // Avoid overlapping enemy bodies if a candidate stops inside one.
      const dSelf = distance(endX, endY, targetPred.x, targetPred.y);
      const bodyGap = self.radius + target.radius + 18;
      if (dSelf < bodyGap) {
        utility -= 0.55 + 0.7 * clamp((bodyGap - dSelf) / Math.max(bodyGap, 1), 0, 1);
      }
    }

    // 3) Teammate spacing + enemy splash spacing.
    if (obs.teammates.length > 0) {
      let spacingPenalty = 0;
      for (const mate of obs.teammates) {
        const mp = predictView(mate, 0.35);
        const minSepBase = self.radius + mate.radius + 24;
        const minSep =
          enemyDemoSplash > 0
            ? Math.max(minSepBase, enemyDemoSplash + Math.max(self.radius, mate.radius) + 12)
            : minSepBase;
        const d = distance(endX, endY, mp.x, mp.y);
        if (d < minSep) {
          const overlap = d < self.radius + mate.radius + 3 ? 0.8 : 0;
          spacingPenalty += (minSep - d) / minSep + overlap;
        }
      }
      utility -= Math.min(2.2, spacingPenalty) * 0.85;
    }

    for (let i = 0; i < enemyNear.length; i++) {
      const ep = predictView(enemyNear[i], 0.28);
      const d = distance(endX, endY, ep.x, ep.y);
      const bodyGap = self.radius + enemyNear[i].radius + 14;
      if (d < bodyGap) utility -= 0.55 * clamp((bodyGap - d) / Math.max(bodyGap, 1), 0, 1);
    }

    // 4) Do not sit in a teammate's firing lane.
    if (largeEnough) {
      let lanePenalty = 0;
      for (const seg of input.laneSegments) {
        const t = Math.min(0.35, HORIZON * 0.8);
        const ax = seg.ax + seg.avx * t;
        const ay = seg.ay + seg.avy * t;
        const bx = seg.bx + seg.bvx * t;
        const by = seg.by + seg.bvy * t;
        const p = laneBlockPenalty(endX, endY, ax, ay, bx, by, self.radius + 18);
        if (p > 0) lanePenalty += p * seg.weight;
      }
      utility -= Math.min(1.6, lanePenalty) * 0.7;
    }

    // 5) Cover / exposure. Only the four nearest enemies are sampled for cost.
    if (enemyNear.length > 0 && intent.coverNeed > 0.01) {
      let exposure = 0;
      for (const e of enemyNear) {
        const s = obs.rules.balance.classes[e.tankClass];
        const d = distance(endX, endY, e.x, e.y);
        if (d > s.bulletRange * 1.12 + 40) continue;
        if (world.hasLineOfSightApprox(e.x, e.y, endX, endY, 4.5)) {
          const threat = clamp(s.bulletDamage / Math.max(0.1, s.fireCooldown) / 46, 0.5, 1.5);
          exposure += threat / (0.6 + d / 520);
        }
      }
      const exposureScore = clamp01(exposure / 3.2);
      utility -= 1.35 * intent.coverNeed * exposureScore;
    }

    // 6) Zone pressure: predict the shrink over the horizon, not just the current radius.
    if (zone.enabled && (zone.activeNow || zone.radiusAtH < zone.radiusNow - 1e-4)) {
      const dCenter = distance(endX, endY, obs.map.safeZone.cx, obs.map.safeZone.cy);
      if (dCenter > zone.radiusSafeAtH) {
        let zc = 2.4 + (dCenter - zone.radiusSafeAtH) * 0.03;
        if (dCenter > zone.radiusAtH - 1) zc += 2.2;
        utility -= zc;
      }
    }

    // 7) Assigned power-up progress.
    if (intent.powerUpId && input.powerUp) {
      const before = distance(self.x, self.y, input.powerUp.x, input.powerUp.y);
      const after = distance(endX, endY, input.powerUp.x, input.powerUp.y);
      utility += 0.72 * clamp((before - after) / speedMax, -1, 1);
    }

    // 8) Escape lanes + wall sliding penalty.
    let openDirs = 0;
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      if (!world.isCircleBlocked(endX + Math.cos(a) * 26, endY + Math.sin(a) * 26, self.radius + 1)) {
        openDirs++;
      }
    }
    utility += (0.3 + 0.28 * profile.escapeBias) * (openDirs / 8) * (lowHp ? 1.2 : 1);
    utility -= (collided / STEPS) * 0.35;

    // 9) Smoothness / hysteresis and unstick steering.
    if (Math.hypot(input.prevDirX, input.prevDirY) > 0.2 && cand.scale > 0.05) {
      const cos = cand.dirX * input.prevDirX + cand.dirY * input.prevDirY;
      utility += cos * 0.1;
    }
    if (input.unstickDir) {
      const d = dot(cand.dirX, cand.dirY, input.unstickDir.x, input.unstickDir.y) * cand.scale;
      utility += d * 0.9;
    }

    // Tiny deterministic tie-break.
    const jitter = Math.sin(input.seed * 0.0001 + ci * 12.9898) * 0.0015;
    const score = utility - riskCost + jitter;
    if (score > bestScore) {
      bestScore = score;
      bestCand = cand;
      bestDamage = risk.damage;
      bestThreatIds = risk.ids;
      bestCollided = collided;
    }
  }

  const dirX = bestCand.dirX;
  const dirY = bestCand.dirY;
  return {
    moveX: dirX * bestCand.scale,
    moveY: dirY * bestCand.scale,
    dirX,
    dirY,
    predictedDamage: bestDamage,
    stationaryDamage: stationaryRisk.damage,
    threatBulletIds: bestThreatIds,
    collidedSteps: bestCollided,
    usedFallback: false,
  };
}

function motionHorizon(): number {
  return HORIZON;
}

// ============================================================================
// team
// ============================================================================

const TEAM_PLAN_KEY = 'ds2.teamPlan';
const PLAN_TTL_TICKS = 12;

interface EnemyInfo {
  view: TankView;
  teamId: string;
  ehp: number;
  dps: number;
  threat: number;
  teamPriority: number;
}

function enemyDps(tank: TankView, obs: TankObservation): number {
  const s = obs.rules.balance.classes[tank.tankClass];
  const cd = Math.max(0.05, s.fireCooldown);
  const direct = s.bulletDamage / cd;
  const splash = s.splashRadius > 0 ? (s.splashDamage * 0.42) / cd : 0;
  return direct + splash;
}

function memberDps(member: TeamMember, obs: TankObservation): number {
  const s = obs.rules.balance.classes[member.tankClass];
  const cd = Math.max(0.05, s.fireCooldown);
  return s.bulletDamage / cd + (s.splashRadius > 0 ? (s.splashDamage * 0.25) / cd : 0);
}

function collectMembers(obs: TankObservation): TeamMember[] {
  const self = obs.self;
  const members: TeamMember[] = [memberFromSelf(self)];
  for (const t of obs.teammates) {
    if (t.algorithmId === self.algorithmId) members.push(memberFromTank(t));
  }
  return members;
}

function memberKeyOf(members: ReadonlyArray<TeamMember>): string {
  return members
    .map((m) => m.id)
    .sort()
    .join('|');
}

function planValid(
  plan: Ds2TeamPlan | undefined,
  obs: TankObservation,
  members: ReadonlyArray<TeamMember>,
  key: string,
): plan is Ds2TeamPlan {
  if (!plan || plan.version !== 1) return false;
  if (plan.tick > obs.tick || obs.tick - plan.tick >= PLAN_TTL_TICKS) return false;
  if (plan.memberKey !== key) return false;
  const enemyIds = new Set<string>();
  for (const e of obs.enemies) enemyIds.add(e.id);
  const powerIds = new Set<string>();
  for (const p of obs.powerUps) powerIds.add(p.id);
  for (const m of members) {
    const a = plan.assignments.get(m.id);
    if (!a) return false;
    if (a.targetId && !enemyIds.has(a.targetId)) return false;
    if (a.powerUpId && !powerIds.has(a.powerUpId)) return false;
  }
  return true;
}

const CLASS_ORDER: Record<TeamMember['tankClass'], number> = {
  sniper: 0,
  scout: 1,
  demolisher: 2,
  assault: 3,
  heavy: 4,
};

function buildEnemyInfos(obs: TankObservation): EnemyInfo[] {
  const teamAlive = new Map<string, number>();
  const teamEhp = new Map<string, number>();
  for (const e of obs.enemies) {
    teamAlive.set(e.teamId, (teamAlive.get(e.teamId) ?? 0) + 1);
    teamEhp.set(e.teamId, (teamEhp.get(e.teamId) ?? 0) + e.hp + e.shield);
  }
  const infos: EnemyInfo[] = obs.enemies.map((e) => {
    const dps = enemyDps(e, obs);
    const ehp = e.hp + e.shield;
    // Value removal of damage output, not just raw paper DPS. Short-range classes
    // (especially the scout) are still fully threatening once the fight starts, and
    // their low EHP makes them the fastest way to reduce incoming team damage.
    const threat = dps;
    const efficiency = clamp(dps / Math.max(45, ehp), 0, 0.8);
    const alive = teamAlive.get(e.teamId) ?? 1;
    const elim = alive <= 1 ? 0.4 : alive === 2 ? 0.16 : 0;
    const teamPriority =
      0.45 * clamp(threat / 55, 0, 1.35) + 0.55 * efficiency + elim + (ehp <= 55 ? 0.12 : 0);
    return { view: e, teamId: e.teamId, ehp, dps, threat, teamPriority };
  });
  return infos;
}

function pickPowerups(
  obs: TankObservation,
  members: ReadonlyArray<TeamMember>,
): Map<string, string | null> {
  const claims = new Map<string, string | null>();
  for (const m of members) claims.set(m.id, null);
  if (obs.powerUps.length === 0 || !obs.rules.balance.powerUps.enabled) return claims;

  const pairs: Array<{ tankId: string; powerUpId: string; score: number }> = [];
  for (const m of members) {
    const stats = obs.rules.balance.classes[m.tankClass];
    for (const p of obs.powerUps) {
      if (p.ttl <= 0) continue;
      if (!p.ready && p.spawnEta > 30) continue;
      const utility = powerUpUtility(p.kind, m.tankClass, m.hp, m.maxHp, m.shield, obs.rules.balance);
      if (utility < MIN_POWERUP_UTILITY) continue;

      const sz = obs.map.safeZone;
      if (sz.enabled && sz.active && distance(p.x, p.y, sz.cx, sz.cy) > sz.currentRadius - 24) {
        continue;
      }
      const dist = Math.max(0, distance(m.x, m.y, p.x, p.y) - 18);
      const eta = dist / Math.max(24, stats.moveSpeed * 0.94);
      const available = p.ttl + (p.ready ? 0 : p.spawnEta);
      if (eta > available + 0.5) continue;

      let contest = 1;
      let enemyEta = Infinity;
      for (const e of obs.enemies) {
        const es = obs.rules.balance.classes[e.tankClass];
        const eEta = Math.max(0, distance(e.x, e.y, p.x, p.y) - 18) / Math.max(24, es.moveSpeed);
        if (eEta < enemyEta) enemyEta = eEta;
      }
      if (enemyEta !== Infinity) {
        if (enemyEta < eta - 1.2) contest = 0.55;
        else if (enemyEta < eta + 0.4) contest = 0.88;
      }

      const timingPenalty = 1 + 0.04 * eta + 0.008 * Math.max(0, eta - (p.ready ? 0 : p.spawnEta));
      const score = (utility * contest) / timingPenalty;
      if (score > 0.6) pairs.push({ tankId: m.id, powerUpId: p.id, score });
    }
  }

  pairs.sort((a, b) => b.score - a.score || a.tankId.localeCompare(b.tankId) || a.powerUpId.localeCompare(b.powerUpId));
  const takenPowers = new Set<string>();
  const satisfiedTanks = new Set<string>();
  for (const pair of pairs) {
    if (satisfiedTanks.has(pair.tankId) || takenPowers.has(pair.powerUpId)) continue;
    satisfiedTanks.add(pair.tankId);
    takenPowers.add(pair.powerUpId);
    claims.set(pair.tankId, pair.powerUpId);
  }
  return claims;
}

function buildPlan(obs: TankObservation, previous?: Ds2TeamPlan): Ds2TeamPlan {
  const members = collectMembers(obs);
  const key = memberKeyOf(members);
  const enemies = buildEnemyInfos(obs);
  const assignments = new Map<string, Ds2Assignment>();
  const focusTargets = new Map<string, string>();

  for (const info of enemies) {
    const prev = focusTargets.get(info.teamId);
    if (!prev) {
      focusTargets.set(info.teamId, info.view.id);
    } else {
      let prevScore = -Infinity;
      for (const e of enemies) {
        if (e.teamId === info.teamId && e.view.id === prev) {
          prevScore = e.teamPriority;
          break;
        }
      }
      if (info.teamPriority > prevScore + 1e-9) focusTargets.set(info.teamId, info.view.id);
    }
  }

  // A scout in close range is the dominant damage threat: focus it immediately.
  const enemyTeams = new Set(enemies.map((e) => e.teamId));
  for (const teamId of enemyTeams) {
    let target: EnemyInfo | null = null;
    let bestProximity = Infinity;
    for (const info of enemies) {
      if (info.teamId !== teamId || info.view.tankClass !== 'scout') continue;
      let nearestAlly = Infinity;
      for (const m of members) {
        nearestAlly = Math.min(nearestAlly, distance(m.x, m.y, info.view.x, info.view.y));
      }
      if (nearestAlly < 240 && nearestAlly < bestProximity) {
        bestProximity = nearestAlly;
        target = info;
      }
    }
    if (target) focusTargets.set(teamId, target.view.id);
  }

  const ordered = [...members].sort(
    (a, b) => CLASS_ORDER[a.tankClass] - CLASS_ORDER[b.tankClass] || a.id.localeCompare(b.id),
  );
  const assignedDps = new Map<string, number>();

  for (const m of ordered) {
    const mStats = obs.rules.balance.classes[m.tankClass];
    const myDps = Math.max(1, memberDps(m, obs));
    const myEhp = Math.max(1, m.hp + m.shield);
    const prevTarget = previous?.assignments.get(m.id)?.targetId ?? null;
    let bestEnemy: EnemyInfo | null = null;
    let bestScore = -Infinity;

    for (const e of enemies) {
      const ttkMine = e.ehp / myDps;
      const ttkTheirs = myEhp / Math.max(0.1, e.dps);
      const edge = sigmoid(
        (ttkTheirs - ttkMine) / (0.5 * (ttkTheirs + ttkMine) + 0.25),
      );
      const dist = distance(m.x, m.y, e.view.x, e.view.y);
      const reach = 1 / (1 + Math.max(0, dist - mStats.bulletRange * 0.85) / 320);
      const focus = focusTargets.get(e.teamId) === e.view.id ? 1 : 0;
      const sticky = prevTarget === e.view.id ? 1 : 0;

      const already = assignedDps.get(e.view.id) ?? 0;
      const projected = already * 1.15;
      const threshold = e.ehp * 0.72;
      let overkillFactor = 1;
      if (projected > threshold) {
        const excess = projected - threshold;
        overkillFactor = clamp(1 - (excess / (e.ehp + 1)) * 0.9, 0.16, 1);
      }

      const score =
        (e.teamPriority * 0.28 +
          edge * 0.18 +
          reach * 0.09 +
          focus * 0.52 +
          sticky * 0.14) *
        overkillFactor;
      if (score > bestScore) {
        bestScore = score;
        bestEnemy = e;
      }
    }

    if (bestEnemy) {
      assignedDps.set(bestEnemy.view.id, (assignedDps.get(bestEnemy.view.id) ?? 0) + myDps);
    }
    assignments.set(m.id, {
      targetId: bestEnemy ? bestEnemy.view.id : null,
      powerUpId: null,
      flankSide: 0,
      flankSlot: 0,
    });
  }

  const powerClaims = pickPowerups(obs, members);
  for (const m of members) {
    const a = assignments.get(m.id);
    if (!a) continue;
    a.powerUpId = powerClaims.get(m.id) ?? null;
  }

  // Center-out arc slots: heavies anchor the middle, assault/demo sit next to them,
  // sniper and scout take the widest shoulders. Even angular spacing gives every
  // shooter a distinct bearing to the focus target (crossfire + fewer blocked lanes).
  const flankRank: Record<TeamMember['tankClass'], number> = {
    heavy: 0,
    assault: 1,
    sniper: 2,
    demolisher: 3,
    scout: 4,
  };
  const flankMembers = [...members].sort(
    (a, b) => flankRank[a.tankClass] - flankRank[b.tankClass] || a.id.localeCompare(b.id),
  );
  const flankN = flankMembers.length;
  const flankCenter = (flankN - 1) / 2;
  const slotOrder = Array.from({ length: flankN }, (_, i) => i).sort(
    (a, b) => Math.abs(a - flankCenter) - Math.abs(b - flankCenter) || a - b,
  );
  for (let k = 0; k < flankN; k++) {
    const m = flankMembers[k];
    const a = assignments.get(m.id);
    if (!a) continue;
    const slot = slotOrder[k];
    a.flankSlot = slot;
    a.flankSide = slot < flankCenter ? -1 : slot > flankCenter ? 1 : 0;
  }

  const laneHints: Ds2TeamPlan['laneHints'] = [];
  for (const m of members) {
    const a = assignments.get(m.id);
    if (a?.targetId) laneHints.push({ tankId: m.id, targetId: a.targetId });
  }

  return {
    version: 1,
    tick: obs.tick,
    time: obs.elapsedTime,
    memberKey: key,
    focusTargets,
    assignments,
    laneHints,
  };
}

function getOrBuildTeamPlan(
  obs: TankObservation,
  teamMemory: Map<string, unknown>,
): Ds2TeamPlan {
  const existing = teamMemory.get(TEAM_PLAN_KEY) as Ds2TeamPlan | undefined;
  const members = collectMembers(obs);
  const key = memberKeyOf(members);
  if (planValid(existing, obs, members, key)) return existing as Ds2TeamPlan;
  const plan = buildPlan(obs, existing);
  teamMemory.set(TEAM_PLAN_KEY, plan);
  return plan;
}

function findAssignedPowerUp(obs: TankObservation, plan: Ds2TeamPlan, tankId: string) {
  const id = plan.assignments.get(tankId)?.powerUpId;
  if (!id) return null;
  return obs.powerUps.find((p) => p.id === id) ?? null;
}

// ============================================================================
// controller
// ============================================================================

interface PathCacheEntry {
  key: string;
  stamp: number;
  expires: number;
  result: PathResult | null;
}

const STUCK_INTERVAL = 0.72;

function firstGuidePoint(points: ReadonlyArray<Vec2>, self: { x: number; y: number }): Vec2 | null {
  for (const p of points) {
    if (distance(self.x, self.y, p.x, p.y) > 18) return p;
  }
  return points.length > 0 ? points[points.length - 1] : null;
}

function pickFallbackTarget(obs: TankObservation): TankView | null {
  let best: TankView | null = null;
  let bestScore = Infinity;
  for (const e of obs.enemies) {
    const d = distance(obs.self.x, obs.self.y, e.x, e.y);
    const ehp = e.hp + e.shield;
    const score = d + ehp * 0.35;
    if (score < bestScore) {
      bestScore = score;
      best = e;
    }
  }
  return best;
}

function teamViewList(obs: TankObservation): TeamMember[] {
  const self = obs.self;
  const out: TeamMember[] = [memberFromSelf(self)];
  for (const t of obs.teammates) out.push(memberFromTank(t));
  return out;
}

function clampToMap(world: Ds2World, x: number, y: number, margin: number): Vec2 {
  return {
    x: clamp(x, margin, world.width - margin),
    y: clamp(y, margin, world.height - margin),
  };
}

function labelForClass(tankClass: TankObservation['self']['tankClass']): Ds2Mode {
  if (tankClass === 'scout') return 'FLANK';
  if (tankClass === 'sniper') return 'OVERWATCH';
  if (tankClass === 'demolisher') return 'SIEGE';
  return 'ENGAGE';
}


class Ds2Controller implements TankController {
  private readonly ctx: AlgorithmContext;
  private readonly tracks = new Map<string, TargetTrack>();
  private pathCache: PathCacheEntry | null = null;
  private prevDirX = 0;
  private prevDirY = 0;
  private forcePath = false;

  private stuckAnchor: Vec2 | null = null;
  private stuckCheckTime = 0;
  private stuckStrikes = 0;
  private unstickDir: Vec2 | null = null;
  private unstickUntil = 0;
  private coverActive = false;
  private coverGoal: Vec2 | null = null;
  private coverUntil = 0;
  private jinkSide: 1 | -1;
  private jinkNextFlip: number;
  private readonly jinkPeriod: number;

  constructor(ctx: AlgorithmContext) {
    this.ctx = ctx;
    this.jinkSide = (ctx.seed & 1) === 0 ? 1 : -1;
    this.jinkPeriod = 0.36 + (((ctx.seed >>> 4) % 100) / 100) * 0.26;
    this.jinkNextFlip = this.jinkPeriod;
  }

  private getPath(
    world: Ds2World,
    start: Vec2,
    goal: Vec2,
    opts: PathOptions,
    kindKey: string,
    stamp: number,
    now: number,
  ): PathResult | null {
    const cellX = Math.floor(goal.x / world.tileSize);
    const cellY = Math.floor(goal.y / world.tileSize);
    const key = `${kindKey}:${cellX},${cellY}:${opts.allowBreach ? 1 : 0}:${Math.round(opts.breachRisk * 4)}`;
    const force = this.forcePath;
    this.forcePath = false;
    if (
      !force &&
      this.pathCache &&
      this.pathCache.key === key &&
      this.pathCache.stamp === stamp &&
      now <= this.pathCache.expires
    ) {
      return this.pathCache.result;
    }
    const result = findPath(world, start, goal, opts);
    this.pathCache = {
      key,
      stamp,
      expires: now + 0.24,
      result,
    };
    return result;
  }

  private breachRiskFor(
    obs: TankObservation,
    params: CombatParams,
    threatsCount: number,
    lowHp: boolean,
    mode: Ds2Mode,
  ): number {
    let risk = 1.55;
    let nearest = Infinity;
    for (const e of obs.enemies) {
      const d = distance(obs.self.x, obs.self.y, e.x, e.y);
      if (d < nearest) nearest = d;
    }
    if (nearest < params.range * 0.82) risk += 1.15;
    if (threatsCount > 0) risk += 1.3;
    if (lowHp) risk += 0.85;
    if (mode === 'RETREAT' || mode === 'ROTATE') risk *= 0.85;
    return risk;
  }

  private addLaneSegment(
    segments: LaneSegment[],
    mates: ReadonlyArray<TankView>,
    enemies: ReadonlyArray<TankView>,
    mateId: string | null,
    targetId: string | null,
    weight: number,
  ): void {
    if (!mateId || !targetId) return;
    const mate = mates.find((m) => m.id === mateId);
    const target = enemies.find((e) => e.id === targetId);
    if (!mate || !target) return;
    segments.push({
      ax: mate.x,
      ay: mate.y,
      avx: mate.vx,
      avy: mate.vy,
      bx: target.x,
      by: target.y,
      bvx: target.vx,
      bvy: target.vy,
      weight,
    });
  }

  update(obs: TankObservation, teamMemory: Map<string, unknown>): TankCommand {
    const self = obs.self;
    const dt = obs.dt;
    const balance = obs.rules.balance;
    const world = new Ds2World(obs.map, balance.terrain);
    const params = buildCombatParams(self);
    const profile = CLASS_PROFILES[self.tankClass];
    const stamp = world.stamp();
    const now = obs.elapsedTime;
    const horizon = motionHorizon();

    updateTargetTracks(this.tracks, obs);
    const plan = getOrBuildTeamPlan(obs, teamMemory);
    const assignment = plan.assignments.get(self.id);
    let target = assignment?.targetId
      ? obs.enemies.find((e) => e.id === assignment.targetId) ?? null
      : null;
    if (!target) target = pickFallbackTarget(obs);

    const zone = computeZoneInfo(obs, world, horizon);
    const ehp = self.hp + self.shield;
    const lowHp = ehp < self.maxHp * 0.32;
    const allThreats = buildThreats(obs, world, THREAT_HORIZON);
    const relevantThreats = filterRelevantThreats(allThreats, self, params, horizon);
    const incoming = buildIncomingFriendlyDamage(obs, world, dt);

    // Local usefulness check for the power-up assigned by the team plan.
    let assignedPower = findAssignedPowerUp(obs, plan, self.id);
    if (assignedPower && !balance.powerUps.enabled) assignedPower = null;
    if (assignedPower) {
      const utility = powerUpUtility(
        assignedPower.kind,
        self.tankClass,
        self.hp,
        self.maxHp,
        self.shield,
        balance,
        {
          overclockTimer: self.overclockTimer,
          turboTimer: self.turboTimer,
          apTimer: self.apTimer,
          shieldTimer: self.shieldTimer,
        },
      );
      let feasible = utility >= MIN_POWERUP_UTILITY && assignedPower.ttl > 0;
      const eta = Math.max(0, distance(self.x, self.y, assignedPower.x, assignedPower.y) - 18) /
        Math.max(24, params.moveSpeed * 0.94);
      if (assignedPower.ready && eta > assignedPower.ttl + 1.1) feasible = false;
      if (!assignedPower.ready && eta > assignedPower.ttl + assignedPower.spawnEta + 1.4) feasible = false;
      const sz = obs.map.safeZone;
      if (sz.enabled && sz.active) {
        if (distance(assignedPower.x, assignedPower.y, sz.cx, sz.cy) > sz.currentRadius - 24) {
          feasible = false;
        }
      }
      if (!feasible) assignedPower = null;
    }

    const assignedTargetId = target?.id ?? null;
    const flankN = Math.max(1, plan.assignments.size);
    const flankSlot = clamp(assignment?.flankSlot ?? 0, 0, flankN - 1);
    const flankStep = flankN <= 1 ? 0 : flankN === 2 ? 1.8 : Math.min(0.85, 3.4 / (flankN - 1));
    const slotFlankOffset = (flankSlot - (flankN - 1) / 2) * flankStep;
    let desiredRange: [number, number] | null = null;
    let orbitPoint: Vec2 | null = null;
    let targetVisible = false;
    let targetInBand = false;
    if (target) {
      desiredRange = rangeBandFor(self.tankClass, params.range, target.tankClass, balance);
      const teamCentroidPoint = teamCentroid(teamViewList(obs));
      let baseBearing: number;
      if (distance(teamCentroidPoint.x, teamCentroidPoint.y, target.x, target.y) > 2) {
        baseBearing = Math.atan2(teamCentroidPoint.y - target.y, teamCentroidPoint.x - target.x);
      } else {
        baseBearing = Math.atan2(self.y - target.y, self.x - target.x);
      }
      const orbitAngle = baseBearing + slotFlankOffset;
      const orRadius = (desiredRange[0] + desiredRange[1]) * 0.5;
      orbitPoint = clampToMap(
        world,
        target.x + Math.cos(orbitAngle) * orRadius,
        target.y + Math.sin(orbitAngle) * orRadius,
        self.radius + 4,
      );
      targetVisible =
        !world.traceBullet(self.x, self.y, target.x, target.y, params.bulletRadius + 1.2).hit;
      targetInBand = distance(self.x, self.y, target.x, target.y) <= desiredRange[1] * 1.02;
    }

    // Count how many enemies currently have a firing line to us.
    let visibleThreats = 0;
    for (const e of obs.enemies) {
      const es = balance.classes[e.tankClass];
      if (distance(self.x, self.y, e.x, e.y) > es.bulletRange * 1.12 + 45) continue;
      if (world.hasLineOfSightApprox(e.x, e.y, self.x, self.y, params.bulletRadius + 2)) {
        visibleThreats++;
      }
    }

    // Reload / pressure cover cycle. Cover is only entered when the reachable point is
    // close enough to reach before the next shot is ready; when the gun is ready again
    // the tank leaves cover to reacquire a firing line.
    if (this.coverActive && (!this.coverGoal || params.ready || now >= this.coverUntil || !target)) {
      this.coverActive = false;
      this.coverGoal = null;
    }
    let useCover = this.coverActive && this.coverGoal !== null;
    if (
      target &&
      !useCover &&
      !zone.urgent &&
      !assignedPower &&
      !params.ready &&
      params.fireCooldown > 0.1
    ) {
      const underPressure = lowHp && visibleThreats >= 2;
      if (underPressure) {
        const choice = chooseCombatCoverPoint(obs, world, zone, target);
        if (choice && choice.travel <= params.fireCooldown * 0.82 + 0.05) {
          this.coverActive = true;
          this.coverGoal = choice.point;
          this.coverUntil = now + params.fireCooldown + 0.03;
          useCover = true;
        }
      }
    }

    // Squad support check: do not feed a locally outnumbered fight.
    //  - scouts wait until several teammates are in support range;
    //  - anyone in a 2v4/3v5 style local mismatch falls back toward the rest of the squad.
    let regroupGoal: Vec2 | null = null;
    if (target && !zone.urgent && !assignedPower) {
      const mates = obs.teammates.filter((t) => t.algorithmId === self.algorithmId);
      if (mates.length > 0) {
        let nearestMate: TankView | null = null;
        let nearestMateDist = Infinity;
        let support = 0;
        let localAllies = 1;
        let farMates = 0;
        let cx = 0;
        let cy = 0;
        for (const m of mates) {
          const d = distance(self.x, self.y, m.x, m.y);
          if (d < nearestMateDist) {
            nearestMateDist = d;
            nearestMate = m;
          }
          if (d <= 300) support++;
          if (d <= 360) localAllies++;
          else farMates++;
          cx += m.x + m.vx * 0.12;
          cy += m.y + m.vy * 0.12;
        }
        let localEnemies = 0;
        for (const e of obs.enemies) {
          if (distance(self.x, self.y, e.x, e.y) < 520) localEnemies++;
        }
        const required = Math.min(mates.length, self.tankClass === 'scout' ? 3 : 1);
        const scoutIsolated = localEnemies > 0 && support < required;
        const outnumbered =
          farMates > 0 && localAllies <= 3 && localEnemies >= localAllies + 2;
        if (outnumbered) {
          const inv = 1 / mates.length;
          regroupGoal = clampToMap(world, cx * inv, cy * inv, self.radius + 4);
        } else if (scoutIsolated && nearestMate) {
          const leadT = Math.min(0.25, nearestMateDist / 700);
          regroupGoal = clampToMap(
            world,
            nearestMate.x + nearestMate.vx * leadT,
            nearestMate.y + nearestMate.vy * leadT,
            self.radius + 4,
          );
        }
      }
    }

    // 1) Choose the high-level intent.
    let mode: Ds2Mode;
    let navKind: Ds2NavKind;
    let navGoal: Vec2 | null = null;
    let powerUpTarget: PowerUpView | null = null;
    let combatWeight = 1;
    let navWeight = 0.85;
    let allowBreach = false;

    if (zone.urgent && zone.goal) {
      mode = 'ROTATE';
      navKind = 'zone';
      navGoal = zone.goal;
      combatWeight = 0.55;
      navWeight = 1.2;
      allowBreach = true;
      this.coverActive = false;
      this.coverGoal = null;
    } else if (assignedPower) {
      mode = 'LOOT';
      navKind = 'powerup';
      powerUpTarget = assignedPower;
      navGoal = { x: assignedPower.x, y: assignedPower.y };
      combatWeight = 0.55;
      navWeight = 1.22;
      allowBreach = true;
      this.coverActive = false;
      this.coverGoal = null;
    } else if (regroupGoal) {
      mode = 'REPOSITION';
      navKind = 'point';
      navGoal = regroupGoal;
      combatWeight = 0.58;
      navWeight = 1.2;
      allowBreach = false;
      this.coverActive = false;
      this.coverGoal = null;
    } else if (useCover && this.coverGoal) {
      mode = 'REPOSITION';
      navKind = 'cover';
      navGoal = this.coverGoal;
      combatWeight = 0.42;
      navWeight = 1.12;
      allowBreach = false;
    } else {
      mode = target ? labelForClass(self.tankClass) : 'ENGAGE';
      navKind = target ? 'target' : 'none';
      navGoal = orbitPoint;
      combatWeight = 1;
      navWeight = target ? 0.85 : 0;
      allowBreach = Boolean(target);
      if (!target && zone.goal) {
        navGoal = zone.goal;
        navKind = 'zone';
        navWeight = 0.6;
      }
    }

    let navFixedGoal: Vec2 | null = navGoal;
    let plannedPath: Vec2[] | null = null;
    let guidePoint: Vec2 | null = null;
    let breach: BreachInfo | null = null;
    let activeBreach = false;
    let pathGoalKind = navKind;

    // 2) Plan navigation only when the direct route is insufficient.
    let needPath = false;
    let pathGoal: Vec2 | null = null;
    const directOrbitClear =
      Boolean(orbitPoint) &&
      Boolean(target) &&
      targetVisible &&
      targetInBand &&
      world.lineClearForTank(self.x, self.y, orbitPoint!.x, orbitPoint!.y, self.radius + 2);

    if (navKind === 'target' && target) {
      if (targetVisible && targetInBand && directOrbitClear) {
        guidePoint = orbitPoint;
        needPath = false;
      } else {
        needPath = true;
        pathGoal = targetVisible && orbitPoint ? orbitPoint : { x: target.x, y: target.y };
        pathGoalKind = 'target';
      }
    } else if (
      (navKind === 'powerup' || navKind === 'zone' || navKind === 'cover' || navKind === 'point') &&
      navGoal
    ) {
      needPath = true;
      pathGoal = navGoal;
    }

    if (needPath && pathGoal) {
      const nearestEnemy = (() => {
        let nd = Infinity;
        for (const e of obs.enemies) nd = Math.min(nd, distance(self.x, self.y, e.x, e.y));
        return nd;
      })();
      const breachRisk = this.breachRiskFor(obs, params, relevantThreats.length, lowHp, mode);
      const opts: PathOptions = {
        moveSpeed: params.moveSpeed,
        wallDamage: params.wallDamage,
        fireInterval: params.fireInterval,
        allowBreach: allowBreach && nearestEnemy > 30,
        breachRisk,
        radius: self.radius,
        maxExpanded: 2200,
      };
      const result = this.getPath(world, { x: self.x, y: self.y }, pathGoal, opts, pathGoalKind, stamp, now);
      if (result) {
        plannedPath = result.path;
        navFixedGoal = result.goal;
      }
    }

    if (plannedPath && plannedPath.length > 0) {
      breach = findNextBreach(world, plannedPath, { x: self.x, y: self.y });
      if (breach) {
        activeBreach = distance(self.x, self.y, breach.standoff.x, breach.standoff.y) <= 19;
        const guidePath = activeBreach ? [breach.standoff] : [...breach.prefix, breach.standoff];
        guidePoint = firstGuidePoint(guidePath, self) ?? breach.standoff;
      } else {
        guidePoint = firstGuidePoint(plannedPath, self);
      }
    } else if (navKind === 'powerup' || navKind === 'zone' || navKind === 'cover') {
      guidePoint = navGoal;
    }
    if (!guidePoint && mode === 'RETREAT') {
      guidePoint = null;
    }

    const intent: Ds2Intent = {
      mode,
      navKind,
      navGoal: nextNavGoal(navKind, navFixedGoal, orbitPoint, plannedPath),
      targetId: target?.id ?? null,
      powerUpId: powerUpTarget?.id ?? null,
      combatWeight,
      navWeight,
      allowBreach,
      flankSide: assignment?.flankSide ?? 0,
      coverNeed: 0,
    };

    // Cover need scales with class, reload/visibility, how many enemies can see us, and
    // low HP. Multi-team fights are decided by focus fire, so standing exposed to several
    // enemies is heavily discounted even for brawlers.
    let coverNeed = profile.coverNeed;
    if (params.ready && targetVisible) coverNeed *= 0.78;
    if (!params.ready) coverNeed += 0.2;
    coverNeed += Math.min(0.42, Math.max(0, visibleThreats - 1) * 0.14);
    if (lowHp) coverNeed += 0.4;
    if (mode === 'REPOSITION') coverNeed = Math.max(coverNeed, 0.9);
    if (mode === 'ROTATE') coverNeed = Math.min(1.2, coverNeed + 0.12);
    intent.coverNeed = clamp(coverNeed, 0, 1.3);

    const motionIntent: Ds2Intent = { ...intent };
    if (activeBreach && guidePoint && distance(self.x, self.y, guidePoint.x, guidePoint.y) < 28) {
      motionIntent.navWeight = Math.min(motionIntent.navWeight, 0.16);
    }

    // 3) Provisional gunnery at the current position (for lane conflicts).
    const initialGunnery = evaluateGunnery({
      obs,
      world,
      params,
      tankPos: { x: self.x, y: self.y },
      dt,
      tracks: this.tracks,
      incoming,
      assignedTargetId,
      breach: activeBreach ? breach : null,
    });

    // 4) Shared lane segments + explicit blocked-lane clearing.
    const laneSegments: LaneSegment[] = [];
    for (const hint of plan.laneHints) {
      if (hint.tankId === self.id) continue;
      if (!hint.targetId) continue;
      this.addLaneSegment(laneSegments, obs.teammates, obs.enemies, hint.tankId, hint.targetId, 1);
    }
    if (initialGunnery.blockedFriendly && initialGunnery.blockedTargetId) {
      this.addLaneSegment(
        laneSegments,
        obs.teammates,
        obs.enemies,
        initialGunnery.blockedBlockerId,
        initialGunnery.blockedTargetId,
        2.2,
      );
    }

    // 5) Flank bearing and movement optimization.
    let flankBaseBearing = 0;
    if (target) {
      const centroid = teamCentroid(teamViewList(obs));
      if (distance(centroid.x, centroid.y, target.x, target.y) > 2) {
        flankBaseBearing = Math.atan2(centroid.y - target.y, centroid.x - target.x);
      } else {
        flankBaseBearing = Math.atan2(self.y - target.y, self.x - target.x);
      }
    }
    const flankOffset = slotFlankOffset;
    let jinkDir: Vec2 | null = null;
    if (target) {
      if (now >= this.jinkNextFlip) {
        this.jinkSide = this.jinkSide === 1 ? -1 : 1;
        this.jinkNextFlip = now + this.jinkPeriod;
      }
      const combatMode =
        mode === 'ENGAGE' || mode === 'FLANK' || mode === 'OVERWATCH' || mode === 'SIEGE';
      if (combatMode && distance(self.x, self.y, target.x, target.y) < params.range * 1.18) {
        const dx = target.x - self.x;
        const dy = target.y - self.y;
        const len = Math.hypot(dx, dy) || 1;
        jinkDir = { x: (-dy / len) * this.jinkSide, y: (dx / len) * this.jinkSide };
      }
    }

    const motion = chooseMotion({
      obs,
      world,
      params,
      intent: motionIntent,
      target,
      desiredRange,
      guidePoint,
      flankBaseBearing,
      flankOffset,
      zone,
      threats: relevantThreats,
      powerUp: powerUpTarget,
      laneSegments,
      prevDirX: this.prevDirX,
      prevDirY: this.prevDirY,
      unstickDir: this.unstickDir,
      jinkDir,
      seed: this.ctx.seed,
    });

    // 6) Final gunnery uses the engine's post-move origin and post-turn muzzle.
    const terrainMult = world.speedMultiplierAt(self.x, self.y);
    const moveSpeed = params.moveSpeed * terrainMult;
    const resolvedNext = world.resolveCircle(
      self.x + motion.moveX * moveSpeed * dt,
      self.y + motion.moveY * moveSpeed * dt,
      self.radius,
    );
    const finalGunnery = evaluateGunnery({
      obs,
      world,
      params,
      tankPos: { x: resolvedNext.x, y: resolvedNext.y },
      dt,
      tracks: this.tracks,
      incoming,
      assignedTargetId,
      breach: activeBreach ? breach : null,
    });

    const aimAngle = finalGunnery.aimAngle ?? finalGunnery.preAimAngle ?? self.turretAngle;
    const fire = Boolean(finalGunnery.fire);
    const safeAim = Number.isFinite(aimAngle) ? aimAngle : self.turretAngle;
    const moveX = Number.isFinite(motion.moveX) ? motion.moveX : 0;
    const moveY = Number.isFinite(motion.moveY) ? motion.moveY : 0;

    this.prevDirX = motion.dirX;
    this.prevDirY = motion.dirY;
    this.updateStuck(obs, guidePoint, motion, intent, now);

    // 7) Debug overlay reflects the real chosen command.
    const evaded =
      motion.stationaryDamage > 0.5 &&
      motion.predictedDamage < motion.stationaryDamage * 0.55;
    let label: Ds2Mode = mode;
    if (evaded) label = 'DODGE';
    else if (finalGunnery.blockedFriendly) label = 'HOLD_ALLY';
    else if (finalGunnery.breachPreferred) label = 'BREACH';

    const aimPoint =
      finalGunnery.fireSolution?.aimPoint ??
      finalGunnery.topAim?.aimPoint ??
      finalGunnery.breachShot?.aimPoint ??
      {
        x: self.x + Math.cos(safeAim) * Math.min(params.range * 0.7, 280),
        y: self.y + Math.sin(safeAim) * Math.min(params.range * 0.7, 280),
      };

    let nominalX = 0;
    let nominalY = 0;
    if (guidePoint && motionIntent.navWeight > 0.05) {
      const n = normalize(guidePoint.x - self.x, guidePoint.y - self.y);
      nominalX = n.x;
      nominalY = n.y;
    }
    const debug: TankDebugOverlay = {
      stateLabel: label,
      targetId: finalGunnery.fireSolution?.targetId ?? finalGunnery.topAim?.targetId ?? target?.id,
      aimPoint,
      path: plannedPath ? plannedPath.slice(0, 14).map((p) => ({ x: p.x, y: p.y })) : undefined,
      moveVector: { x: moveX, y: moveY },
      dodgeVector: { x: motion.dirX * Math.min(1, Math.hypot(moveX, moveY)) - nominalX, y: motion.dirY * Math.min(1, Math.hypot(moveX, moveY)) - nominalY },
      friendlyFireBlocked: finalGunnery.blockedFriendly,
      threatBulletIds: motion.threatBulletIds,
    };

    return {
      moveX,
      moveY,
      aimAngle: safeAim,
      fire,
      debug,
    };
  }

  private updateStuck(
    obs: TankObservation,
    guidePoint: Vec2 | null,
    motion: { predictedDamage: number },
    intent: Ds2Intent,
    now: number,
  ): void {
    const self = obs.self;
    if (now >= this.unstickUntil) this.unstickDir = null;
    if (!this.stuckAnchor) {
      this.stuckAnchor = { x: self.x, y: self.y };
      this.stuckCheckTime = now;
      return;
    }
    if (now - this.stuckCheckTime < STUCK_INTERVAL) return;
    const moved = distance(self.x, self.y, this.stuckAnchor.x, this.stuckAnchor.y);
    const wantsMove =
      guidePoint !== null &&
      distance(self.x, self.y, guidePoint.x, guidePoint.y) > 48 &&
      intent.navWeight > 0.5 &&
      motion.predictedDamage < 0.2;
    if (wantsMove && moved < 14) {
      this.stuckStrikes++;
      const dir = normalize(guidePoint!.x - self.x, guidePoint!.y - self.y);
      const side = this.stuckStrikes % 2 === 0 ? 1 : -1;
      this.unstickDir = { x: -dir.y * side, y: dir.x * side };
      this.unstickUntil = now + 0.38;
      this.forcePath = true;
    } else if (moved > 24 || !guidePoint) {
      this.stuckStrikes = 0;
    }
    this.stuckAnchor = { x: self.x, y: self.y };
    this.stuckCheckTime = now;
  }
}

function nextNavGoal(
  navKind: Ds2NavKind,
  fixedGoal: Vec2 | null,
  orbitPoint: Vec2 | null,
  plannedPath: Vec2[] | null,
): Vec2 | null {
  if (navKind === 'target') return orbitPoint ?? fixedGoal;
  if (fixedGoal) return fixedGoal;
  if (plannedPath && plannedPath.length > 0) return plannedPath[plannedPath.length - 1];
  return null;
}

/**
 * DS2: 时空避弹 + 机会窗口火控 + 团队任务拍卖。
 */
export const ds2BotAlgorithm: TankAlgorithm = {
  meta: {
    id: 'ds2',
    name: 'DS2 坦克',
    shortLabel: 'DS2',
    version: '1.0.0',
    author: 'DS2',
    description:
      '连续时间弹道与溅射规避、本帧真实火控、严格友伤闸门，以及共享黑板驱动的团队目标/道具/侧翼分配。',
    badgeColor: '#f472b6',
  },
  createController(ctx) {
    return new Ds2Controller(ctx);
  },
};
