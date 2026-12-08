import type {
  AlgorithmContext,
  BulletView,
  MapView,
  PowerUpView,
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
// 1. Utilities, PRNG & Exact Geometry
// ============================================================================

const TWO_PI = Math.PI * 2;

class FastRng {
  private s: number;
  constructor(seed: number) {
    this.s = seed | 0 || 0x9e3779b9;
  }
  next(): number {
    let t = (this.s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(min: number, max: number): number {
    return min + (max - min) * this.next();
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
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
  const diff = wrapAngle(target - current);
  if (Math.abs(diff) <= maxStep) return wrapAngle(target);
  return wrapAngle(current + Math.sign(diff) * maxStep);
}

function isPassable(kind: TileKind): boolean {
  return kind === 'empty' || kind === 'road' || kind === 'mud';
}

function isBulletSolid(kind: TileKind): boolean {
  return kind === 'brick' || kind === 'reinforced' || kind === 'steel';
}

function isDestructible(kind: TileKind): boolean {
  return kind === 'brick' || kind === 'reinforced';
}

function getTile(map: MapView, col: number, row: number): TileKind {
  if (col < 0 || col >= map.cols || row < 0 || row >= map.rows) return 'steel';
  return map.tiles[row * map.cols + col];
}

function getTerrainSpeedMult(map: MapView, x: number, y: number, roadMult: number, mudMult: number): number {
  const col = clamp(Math.floor(x / map.tileSize), 0, map.cols - 1);
  const row = clamp(Math.floor(y / map.tileSize), 0, map.rows - 1);
  const k = map.tiles[row * map.cols + col];
  if (k === 'road') return roadMult;
  if (k === 'mud') return mudMult;
  return 1.0;
}

function pointToSegDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-8) {
    const dx = px - ax;
    const dy = py - ay;
    return dx * dx + dy * dy;
  }
  const t = clamp(((px - ax) * abx + (py - ay) * aby) / lenSq, 0, 1);
  const cx = ax + abx * t;
  const cy = ay + aby * t;
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy;
}

/**
 * Mirrors engine MapGrid.resolveCirclePosition so dodge & movement predictions
 * match real wall-sliding physics accurately.
 */
function resolveCircleSlide(
  map: MapView,
  x: number,
  y: number,
  radius: number,
): { x: number; y: number; collided: boolean } {
  let px = clamp(x, radius, map.width - radius);
  let py = clamp(y, radius, map.height - radius);
  let collided = px !== x || py !== y;

  const ts = map.tileSize;
  const cols = map.cols;
  const rows = map.rows;
  const tiles = map.tiles;
  const rSq = radius * radius;

  for (let iter = 0; iter < 2; iter++) {
    let pushed = false;
    const minCol = Math.max(0, Math.floor((px - radius) / ts));
    const maxCol = Math.min(cols - 1, Math.floor((px + radius) / ts));
    const minRow = Math.max(0, Math.floor((py - radius) / ts));
    const maxRow = Math.min(rows - 1, Math.floor((py + radius) / ts));

    for (let row = minRow; row <= maxRow; row++) {
      const rowOff = row * cols;
      const ry0 = row * ts;
      const ry1 = ry0 + ts;
      for (let col = minCol; col <= maxCol; col++) {
        if (isPassable(tiles[rowOff + col])) continue;
        const rx0 = col * ts;
        const rx1 = rx0 + ts;
        const cx = px < rx0 ? rx0 : px > rx1 ? rx1 : px;
        const cy = py < ry0 ? ry0 : py > ry1 ? ry1 : py;
        const dx = px - cx;
        const dy = py - cy;
        const dSq = dx * dx + dy * dy;
        if (dSq < rSq) {
          collided = true;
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

  return { x: px, y: py, collided };
}

function isCirclePassable(map: MapView, x: number, y: number, radius: number): boolean {
  if (x - radius < 0 || x + radius > map.width || y - radius < 0 || y + radius > map.height) {
    return false;
  }
  const ts = map.tileSize;
  const cols = map.cols;
  const tiles = map.tiles;
  const minCol = Math.max(0, Math.floor((x - radius) / ts));
  const maxCol = Math.min(cols - 1, Math.floor((x + radius) / ts));
  const minRow = Math.max(0, Math.floor((y - radius) / ts));
  const maxRow = Math.min(map.rows - 1, Math.floor((y + radius) / ts));
  const rSq = radius * radius - 1e-3;

  for (let row = minRow; row <= maxRow; row++) {
    const rowOff = row * cols;
    const ry0 = row * ts;
    const ry1 = ry0 + ts;
    for (let col = minCol; col <= maxCol; col++) {
      if (isPassable(tiles[rowOff + col])) continue;
      const rx0 = col * ts;
      const rx1 = rx0 + ts;
      const cx = x < rx0 ? rx0 : x > rx1 ? rx1 : x;
      const cy = y < ry0 ? ry0 : y > ry1 ? ry1 : y;
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy < rSq) return false;
    }
  }
  return true;
}

/** Checks if a tank circle can walk in a straight line from A to B without hitting walls/water. */
function isStraightWalkable(
  map: MapView,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radius: number,
): boolean {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const d = Math.hypot(dx, dy);
  if (d < 4) return isCirclePassable(map, x1, y1, radius);
  const steps = Math.max(1, Math.ceil(d / 14));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    if (!isCirclePassable(map, x0 + dx * t, y0 + dy * t, radius)) return false;
  }
  return true;
}

interface RayHit {
  blocked: boolean;
  distance: number;
  hitX: number;
  hitY: number;
  hitCol: number;
  hitRow: number;
  hitKind: TileKind;
}

/**
 * Fast ray vs inflated-AABB slab test for a single tile, returning entry distance along ray
 * or Infinity if no intersection in [0, maxDist].
 */
function rayTileHitDist(
  x0: number,
  y0: number,
  ux: number,
  uy: number,
  maxDist: number,
  rx0: number,
  ry0: number,
  rx1: number,
  ry1: number,
  radius: number,
): number {
  const bx0 = rx0 - radius;
  const by0 = ry0 - radius;
  const bx1 = rx1 + radius;
  const by1 = ry1 + radius;

  let tMin = 0;
  let tMax = maxDist;

  if (Math.abs(ux) < 1e-8) {
    if (x0 < bx0 || x0 > bx1) return Infinity;
  } else {
    const invX = 1 / ux;
    let tx1 = (bx0 - x0) * invX;
    let tx2 = (bx1 - x0) * invX;
    if (tx1 > tx2) {
      const tmp = tx1;
      tx1 = tx2;
      tx2 = tmp;
    }
    if (tx1 > tMin) tMin = tx1;
    if (tx2 < tMax) tMax = tx2;
    if (tMin > tMax) return Infinity;
  }

  if (Math.abs(uy) < 1e-8) {
    if (y0 < by0 || y0 > by1) return Infinity;
  } else {
    const invY = 1 / uy;
    let ty1 = (by0 - y0) * invY;
    let ty2 = (by1 - y0) * invY;
    if (ty1 > ty2) {
      const tmp = ty1;
      ty1 = ty2;
      ty2 = tmp;
    }
    if (ty1 > tMin) tMin = ty1;
    if (ty2 < tMax) tMax = ty2;
    if (tMin > tMax) return Infinity;
  }

  if (tMax < 0 || tMin > maxDist) return Infinity;
  return tMin >= 0 ? tMin : 0;
}

/**
 * Fast Amanatides-Woo DDA bullet raycast against bullet-solid tiles (brick, reinforced, steel).
 * Water does NOT block bullets. Checks adjacent tiles when bullet radius can graze tile edges.
 */
function traceBulletRay(
  map: MapView,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  bulletRadius = 3.5,
): RayHit {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const totalDist = Math.hypot(dx, dy);
  if (totalDist < 0.5) {
    return { blocked: false, distance: 0, hitX: x1, hitY: y1, hitCol: -1, hitRow: -1, hitKind: 'empty' };
  }

  const ux = dx / totalDist;
  const uy = dy / totalDist;
  const ts = map.tileSize;
  const cols = map.cols;
  const rows = map.rows;
  const tiles = map.tiles;

  // Clip maxDist to world bounds
  let boundDist = totalDist;
  let hitBounds = false;
  if (ux > 1e-8) {
    const d = (map.width - x0) / ux;
    if (d < boundDist) {
      boundDist = Math.max(0, d);
      hitBounds = true;
    }
  } else if (ux < -1e-8) {
    const d = -x0 / ux;
    if (d < boundDist) {
      boundDist = Math.max(0, d);
      hitBounds = true;
    }
  }
  if (uy > 1e-8) {
    const d = (map.height - y0) / uy;
    if (d < boundDist) {
      boundDist = Math.max(0, d);
      hitBounds = true;
    }
  } else if (uy < -1e-8) {
    const d = -y0 / uy;
    if (d < boundDist) {
      boundDist = Math.max(0, d);
      hitBounds = true;
    }
  }

  let col = clamp(Math.floor(x0 / ts), 0, cols - 1);
  let row = clamp(Math.floor(y0 / ts), 0, rows - 1);

  const stepC = ux >= 0 ? 1 : -1;
  const stepR = uy >= 0 ? 1 : -1;
  const tDeltaX = Math.abs(ux) > 1e-8 ? ts / Math.abs(ux) : 1e9;
  const tDeltaY = Math.abs(uy) > 1e-8 ? ts / Math.abs(uy) : 1e9;
  let tMaxX =
    Math.abs(ux) > 1e-8
      ? ((stepC > 0 ? (col + 1) * ts : col * ts) - x0) / ux
      : 1e9;
  let tMaxY =
    Math.abs(uy) > 1e-8
      ? ((stepR > 0 ? (row + 1) * ts : row * ts) - y0) / uy
      : 1e9;

  let bestDist = boundDist;
  let bestCol = -1;
  let bestRow = -1;
  let bestKind: TileKind = 'empty';
  let foundWall = false;

  const checkTile = (c: number, r: number) => {
    if (c < 0 || c >= cols || r < 0 || r >= rows) return;
    const kind = tiles[r * cols + c];
    if (!isBulletSolid(kind)) return;
    const d = rayTileHitDist(x0, y0, ux, uy, bestDist, c * ts, r * ts, (c + 1) * ts, (r + 1) * ts, bulletRadius);
    if (d < bestDist) {
      bestDist = d;
      bestCol = c;
      bestRow = r;
      bestKind = kind;
      foundWall = true;
    }
  };

  let tCur = 0;
  const maxSteps = cols + rows + 4;
  for (let iter = 0; iter < maxSteps; iter++) {
    // Check current tile and any neighbor within bulletRadius of entry/exit
    checkTile(col, row);
    if (bulletRadius > 0.5) {
      const cx = x0 + ux * tCur;
      const cy = y0 + uy * tCur;
      const rx0 = col * ts;
      const ry0 = row * ts;
      const nearL = cx - rx0 <= bulletRadius + 1;
      const nearR = rx0 + ts - cx <= bulletRadius + 1;
      const nearT = cy - ry0 <= bulletRadius + 1;
      const nearB = ry0 + ts - cy <= bulletRadius + 1;
      if (nearL) checkTile(col - 1, row);
      if (nearR) checkTile(col + 1, row);
      if (nearT) checkTile(col, row - 1);
      if (nearB) checkTile(col, row + 1);
      if (nearL && nearT) checkTile(col - 1, row - 1);
      if (nearR && nearT) checkTile(col + 1, row - 1);
      if (nearL && nearB) checkTile(col - 1, row + 1);
      if (nearR && nearB) checkTile(col + 1, row + 1);
    }

    const nextT = tMaxX < tMaxY ? tMaxX : tMaxY;
    if (foundWall && bestDist <= nextT + 1e-4) break;
    if (nextT >= bestDist) {
      // Also check near endpoint of ray inside final cell
      if (bulletRadius > 0.5) {
        const ex = x0 + ux * bestDist;
        const ey = y0 + uy * bestDist;
        const rx0 = col * ts;
        const ry0 = row * ts;
        if (ex - rx0 <= bulletRadius + 1) checkTile(col - 1, row);
        if (rx0 + ts - ex <= bulletRadius + 1) checkTile(col + 1, row);
        if (ey - ry0 <= bulletRadius + 1) checkTile(col, row - 1);
        if (ry0 + ts - ey <= bulletRadius + 1) checkTile(col, row + 1);
      }
      break;
    }

    tCur = nextT;
    if (tMaxX < tMaxY) {
      tMaxX += tDeltaX;
      col += stepC;
    } else {
      tMaxY += tDeltaY;
      row += stepR;
    }
    if (col < 0 || col >= cols || row < 0 || row >= rows) break;
  }

  if (foundWall) {
    return {
      blocked: true,
      distance: bestDist,
      hitX: x0 + ux * bestDist,
      hitY: y0 + uy * bestDist,
      hitCol: bestCol,
      hitRow: bestRow,
      hitKind: bestKind,
    };
  }
  if (hitBounds) {
    return {
      blocked: true,
      distance: boundDist,
      hitX: clamp(x0 + ux * boundDist, 0, map.width),
      hitY: clamp(y0 + uy * boundDist, 0, map.height),
      hitCol: -1,
      hitRow: -1,
      hitKind: 'steel',
    };
  }
  return {
    blocked: false,
    distance: totalDist,
    hitX: x1,
    hitY: y1,
    hitCol: -1,
    hitRow: -1,
    hitKind: 'empty',
  };
}

/** Probes maximum passable distance from (x,y) along unit vector (ux,uy) up to maxDist. */
function probePassableDist(
  map: MapView,
  x: number,
  y: number,
  ux: number,
  uy: number,
  radius: number,
  maxDist: number,
  safeZone?: MapView['safeZone'],
): number {
  if (maxDist <= 1) return 0;
  const step = 10;
  let d = 0;
  while (d < maxDist) {
    const nextD = Math.min(maxDist, d + step);
    const px = x + ux * nextD;
    const py = y + uy * nextD;
    if (!isCirclePassable(map, px, py, radius)) {
      // Binary refine once
      const midD = (d + nextD) * 0.5;
      return isCirclePassable(map, x + ux * midD, y + uy * midD, radius) ? midD : d;
    }
    if (safeZone && safeZone.active) {
      const zDist = Math.hypot(px - safeZone.cx, py - safeZone.cy);
      if (zDist > safeZone.currentRadius - radius * 0.5) {
        return d;
      }
    }
    d = nextD;
  }
  return maxDist;
}

/** Solves analytic quadratic intercept time for a moving target. */
function solveLeadTime(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  tvx: number,
  tvy: number,
  bulletSpeed: number,
  maxTime: number,
): number {
  const rx = tx - sx;
  const ry = ty - sy;
  const bs = Math.max(1, bulletSpeed);
  const a = tvx * tvx + tvy * tvy - bs * bs;
  const b = 2 * (rx * tvx + ry * tvy);
  const c = rx * rx + ry * ry;

  let t = Math.hypot(rx, ry) / bs;
  if (Math.abs(a) < 1e-4) {
    if (Math.abs(b) > 1e-4) t = Math.max(0, -c / b);
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const sq = Math.sqrt(disc);
      const t1 = (-b - sq) / (2 * a);
      const t2 = (-b + sq) / (2 * a);
      if (t1 > 0 && t2 > 0) t = Math.min(t1, t2);
      else if (t1 > 0) t = t1;
      else if (t2 > 0) t = t2;
    }
  }
  return clamp(t, 0, maxTime);
}

// ============================================================================
// 2. Fast Allocation-Free Weighted A* Pathfinding
// ============================================================================

const MAX_GRID = 64 * 48; // 48x32 = 1536, generous headroom
const astarG = new Float32Array(MAX_GRID);
const astarParent = new Int32Array(MAX_GRID);
const astarClosed = new Uint32Array(MAX_GRID);
const astarHeapIdx = new Int32Array(MAX_GRID * 2);
const astarHeapF = new Float32Array(MAX_GRID * 2);
let astarStamp = 1;

const DIRS_8 = [
  1, 0, 1.0,
  -1, 0, 1.0,
  0, 1, 1.0,
  0, -1, 1.0,
  1, 1, Math.SQRT2,
  1, -1, Math.SQRT2,
  -1, 1, Math.SQRT2,
  -1, -1, Math.SQRT2,
];

function findWeightedPath(
  map: MapView,
  startX: number,
  startY: number,
  goalX: number,
  goalY: number,
  wallDmg: number,
  fireCd: number,
  allowBreach: boolean,
  dangerCenters: ReadonlyArray<{ x: number; y: number; weight: number }>,
  maxExpanded = 650,
): Vec2[] {
  const cols = map.cols;
  const rows = map.rows;
  const total = cols * rows;
  if (total > MAX_GRID) return [{ x: goalX, y: goalY }];

  const ts = map.tileSize;
  const sc = clamp(Math.floor(startX / ts), 0, cols - 1);
  const sr = clamp(Math.floor(startY / ts), 0, rows - 1);
  const gc = clamp(Math.floor(goalX / ts), 0, cols - 1);
  const gr = clamp(Math.floor(goalY / ts), 0, rows - 1);
  if (sc === gc && sr === gr) return [{ x: goalX, y: goalY }];

  astarStamp++;
  if (astarStamp >= 0x7ffffff0) {
    astarClosed.fill(0);
    astarStamp = 1;
  }
  const stamp = astarStamp;

  const startIdx = sr * cols + sc;
  const goalIdx = gr * cols + gc;

  for (let i = 0; i < total; i++) {
    astarG[i] = 1e9;
    astarParent[i] = -1;
  }
  astarG[startIdx] = 0;

  let heapSize = 0;
  const push = (idx: number, f: number) => {
    let i = heapSize++;
    astarHeapIdx[i] = idx;
    astarHeapF[i] = f;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (astarHeapF[p] <= astarHeapF[i]) break;
      const ti = astarHeapIdx[p];
      const tf = astarHeapF[p];
      astarHeapIdx[p] = astarHeapIdx[i];
      astarHeapF[p] = astarHeapF[i];
      astarHeapIdx[i] = ti;
      astarHeapF[i] = tf;
      i = p;
    }
  };
  const pop = (): number => {
    const top = astarHeapIdx[0];
    heapSize--;
    if (heapSize > 0) {
      astarHeapIdx[0] = astarHeapIdx[heapSize];
      astarHeapF[0] = astarHeapF[heapSize];
      let i = 0;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let sm = i;
        if (l < heapSize && astarHeapF[l] < astarHeapF[sm]) sm = l;
        if (r < heapSize && astarHeapF[r] < astarHeapF[sm]) sm = r;
        if (sm === i) break;
        const ti = astarHeapIdx[i];
        const tf = astarHeapF[i];
        astarHeapIdx[i] = astarHeapIdx[sm];
        astarHeapF[i] = astarHeapF[sm];
        astarHeapIdx[sm] = ti;
        astarHeapF[sm] = tf;
        i = sm;
      }
    }
    return top;
  };

  const heur = (c: number, r: number): number => {
    const dc = Math.abs(c - gc);
    const dr = Math.abs(r - gr);
    return (dc + dr + (Math.SQRT2 - 2) * Math.min(dc, dr)) * 0.8;
  };

  push(startIdx, heur(sc, sr));
  const tiles = map.tiles;
  const tileHp = map.tileHp;
  const invWallDmg = 1 / Math.max(0.25, wallDmg);
  const sz = map.safeZone;

  let bestIdx = startIdx;
  let bestH = heur(sc, sr);
  let expanded = 0;

  while (heapSize > 0 && expanded < maxExpanded) {
    const cur = pop();
    if (astarClosed[cur] === stamp) continue;
    astarClosed[cur] = stamp;
    expanded++;

    if (cur === goalIdx) {
      bestIdx = cur;
      break;
    }

    const cr = (cur / cols) | 0;
    const cc = cur - cr * cols;
    const ch = heur(cc, cr);
    if (ch < bestH) {
      bestH = ch;
      bestIdx = cur;
    }

    const curG = astarG[cur];

    for (let d = 0; d < 24; d += 3) {
      const dc = DIRS_8[d];
      const dr = DIRS_8[d + 1];
      const scale = DIRS_8[d + 2];
      const nc = cc + dc;
      const nr = cr + dr;
      if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
      const nIdx = nr * cols + nc;
      if (astarClosed[nIdx] === stamp) continue;

      const kind = tiles[nIdx];
      let cost = 1.0;
      if (kind === 'road') {
        cost = 0.78;
      } else if (kind === 'empty') {
        cost = 1.0;
      } else if (kind === 'mud') {
        cost = 1.68;
      } else if (allowBreach && isDestructible(kind)) {
        const shots = Math.ceil(tileHp[nIdx] * invWallDmg);
        const breachTime = shots * fireCd;
        if (breachTime > 3.2) continue;
        cost = 1.5 + breachTime * 3.4;
      } else {
        continue;
      }

      // Prevent diagonal corner clipping through solid or breakable corner tiles
      if (dc !== 0 && dr !== 0) {
        if (!isPassable(tiles[cr * cols + nc]) || !isPassable(tiles[nr * cols + cc])) continue;
      }

      const wx = (nc + 0.5) * ts;
      const wy = (nr + 0.5) * ts;

      // Zone penalty if actively shrinking
      if (sz.active) {
        const zd = Math.hypot(wx - sz.cx, wy - sz.cy);
        if (zd > sz.currentRadius - 12) {
          cost += 4.5 + (zd - sz.currentRadius) * 0.03;
        }
      }

      // Danger penalty around enemy clusters when routing
      for (let k = 0; k < dangerCenters.length; k++) {
        const dcObj = dangerCenters[k];
        const ddx = wx - dcObj.x;
        const ddy = wy - dcObj.y;
        const dSq = ddx * ddx + ddy * ddy;
        if (dSq < 220 * 220) {
          cost += dcObj.weight * (1 - Math.sqrt(dSq) / 220);
        }
      }

      const tentative = curG + cost * scale;
      if (tentative < astarG[nIdx]) {
        astarG[nIdx] = tentative;
        astarParent[nIdx] = cur;
        push(nIdx, tentative + heur(nc, nr));
      }
    }
  }

  const rev: Vec2[] = [];
  let cur = bestIdx;
  while (cur !== -1 && cur !== startIdx) {
    const r = (cur / cols) | 0;
    const c = cur - r * cols;
    rev.push({ x: (c + 0.5) * ts, y: (r + 0.5) * ts });
    cur = astarParent[cur];
  }
  rev.reverse();
  if (bestIdx === goalIdx && rev.length > 0) {
    rev[rev.length - 1] = { x: goalX, y: goalY };
  }
  return rev;
}

// ============================================================================
// 3. Shared Team Blackboard & World Model
// ============================================================================

type TeamStrategyMode = 'HOLD_FFA' | 'VULTURE' | 'PUSH' | 'KITE' | 'ZONE' | 'SECURE';

interface EnemyPredSample {
  tick: number;
  zeroX: number;
  zeroY: number;
  halfX: number;
  halfY: number;
  fullX: number;
  fullY: number;
}

interface EnemyTrack {
  id: string;
  teamId: string;
  lastTick: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  smoothVx: number;
  smoothVy: number;
  prevHp: number;
  prevShield: number;
  recentDmgTaken: number;
  dirFlipRate: number;
  inThirdPartyFight: number; // 0..1
  errZero: number;
  errHalf: number;
  errFull: number;
  samples: EnemyPredSample[];
  sampleHead: number;
  sampleCount: number;
}

interface BulletInfo {
  bullet: BulletView;
  ux: number;
  uy: number;
  maxDist: number;
  maxTime: number;
  impactX: number;
  impactY: number;
  hitsWall: boolean;
  isFriendly: boolean;
}

interface EnemyTeamSummary {
  teamId: string;
  alive: number;
  totalHp: number;
  cx: number;
  cy: number;
  fightingScore: number;
  minDistToUs: number;
}

interface PlannedShot {
  shooterId: string;
  targetId: string;
  startX: number;
  startY: number;
  ux: number;
  uy: number;
  bulletSpeed: number;
  bulletRadius: number;
  damage: number;
  impactDist: number;
  aimOffsetPerp: number; // along target's perp axis
  eta: number;
  hitProb: number;
}

interface TeamBlackboard {
  lastTick: number;
  mapHash: number;
  mapVersion: number;
  enemyTracks: Map<string, EnemyTrack>;
  bullets: BulletInfo[];
  enemyTeams: EnemyTeamSummary[];
  isFFA: boolean;
  mode: TeamStrategyMode;
  squadAnchor: Vec2;
  focusTargetId: string | null;
  secondaryTargetId: string | null;
  lastStratTick: number;
  powerUpAssign: Map<string, string>; // tankId -> powerUpId
  lastPuTick: number;
  plannedShots: PlannedShot[];
  plannedMoves: Map<string, Vec2>; // tankId -> nextPos
  allyCentroid: Vec2;
  myTotalHp: number;
  myAliveCount: number;
}

const BB_KEY = 'opus_bb_v1';
const PRED_RING = 18; // 0.30s lookback for adaptive aim model

function computeMapWallHash(map: MapView): number {
  let h = 2166136261;
  const tiles = map.tiles;
  for (let i = 0; i < tiles.length; i += 3) {
    const t = tiles[i];
    if (t === 'brick' || t === 'reinforced') {
      h = Math.imul(h ^ (i + (t === 'brick' ? 1 : 2)), 16777619);
    }
  }
  return h >>> 0;
}

function getOrUpdateBlackboard(
  obs: TankObservation,
  teamMemory: Map<string, unknown>,
): TeamBlackboard {
  let bb = teamMemory.get(BB_KEY) as TeamBlackboard | undefined;
  if (!bb) {
    bb = {
      lastTick: -1,
      mapHash: 0,
      mapVersion: 0,
      enemyTracks: new Map(),
      bullets: [],
      enemyTeams: [],
      isFFA: false,
      mode: 'PUSH',
      squadAnchor: { x: obs.self.x, y: obs.self.y },
      focusTargetId: null,
      secondaryTargetId: null,
      lastStratTick: -999,
      powerUpAssign: new Map(),
      lastPuTick: -999,
      plannedShots: [],
      plannedMoves: new Map(),
      allyCentroid: { x: obs.self.x, y: obs.self.y },
      myTotalHp: obs.self.hp + obs.self.shield,
      myAliveCount: 1 + obs.teammates.length,
    };
    teamMemory.set(BB_KEY, bb);
  }

  if (bb.lastTick === obs.tick) {
    return bb;
  }

  bb.lastTick = obs.tick;
  bb.plannedShots.length = 0;
  bb.plannedMoves.clear();

  const { self, teammates, enemies, bullets, map, dt } = obs;

  // 1. Check wall destruction every 12 ticks
  if (obs.tick % 12 === 0 || bb.mapHash === 0) {
    const nextHash = computeMapWallHash(map);
    if (nextHash !== bb.mapHash) {
      bb.mapHash = nextHash;
      bb.mapVersion++;
    }
  }

  // 2. Ally squad centroid & strength (includes ALL teammates, even non-opus!)
  let sumAx = self.x;
  let sumAy = self.y;
  let myHp = self.hp + self.shield;
  for (let i = 0; i < teammates.length; i++) {
    const tm = teammates[i];
    sumAx += tm.x;
    sumAy += tm.y;
    myHp += tm.hp + tm.shield;
  }
  bb.myAliveCount = 1 + teammates.length;
  bb.allyCentroid = { x: sumAx / bb.myAliveCount, y: sumAy / bb.myAliveCount };
  bb.myTotalHp = myHp;

  // 3. Pre-compute bullet wall impacts ONCE per tick
  const bInfos: BulletInfo[] = [];
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i];
    const spd = Math.max(1, b.speed);
    const ux = b.vx / spd;
    const uy = b.vy / spd;
    const endX = b.x + ux * b.remainingRange;
    const endY = b.y + uy * b.remainingRange;
    const ray = traceBulletRay(map, b.x, b.y, endX, endY, b.radius);
    const maxDist = Math.min(b.remainingRange, ray.distance);
    bInfos.push({
      bullet: b,
      ux,
      uy,
      maxDist,
      maxTime: maxDist / spd,
      impactX: b.x + ux * maxDist,
      impactY: b.y + uy * maxDist,
      hitsWall: ray.blocked && ray.distance <= b.remainingRange,
      isFriendly: b.teamId === self.teamId,
    });
  }
  bb.bullets = bInfos;

  // 4. Update enemy tracks & adaptive aim model errors
  const aliveIds = new Set<string>();
  const teamMap = new Map<string, { alive: number; hp: number; sx: number; sy: number; fight: number; minD: number }>();

  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i];
    aliveIds.add(e.id);
    let tr = bb.enemyTracks.get(e.id);
    if (!tr) {
      tr = {
        id: e.id,
        teamId: e.teamId,
        lastTick: obs.tick,
        x: e.x,
        y: e.y,
        vx: e.vx,
        vy: e.vy,
        smoothVx: e.vx,
        smoothVy: e.vy,
        prevHp: e.hp,
        prevShield: e.shield,
        recentDmgTaken: 0,
        dirFlipRate: 0.25,
        inThirdPartyFight: 0,
        errZero: 24,
        errHalf: 18,
        errFull: 20,
        samples: new Array<EnemyPredSample>(PRED_RING),
        sampleHead: 0,
        sampleCount: 0,
      };
      bb.enemyTracks.set(e.id, tr);
    } else {
      const prevSpd = Math.hypot(tr.vx, tr.vy);
      const curSpd = Math.hypot(e.vx, e.vy);
      if (prevSpd > 20 && curSpd > 20) {
        const cosA = (tr.vx * e.vx + tr.vy * e.vy) / (prevSpd * curSpd);
        const flip = cosA < 0.35 ? 1 : 0;
        tr.dirFlipRate = tr.dirFlipRate * 0.92 + flip * 0.08;
      } else {
        tr.dirFlipRate *= 0.96;
      }

      const hpDrop = Math.max(0, tr.prevHp + tr.prevShield - (e.hp + e.shield));
      tr.recentDmgTaken = tr.recentDmgTaken * Math.exp(-dt * 0.65) + hpDrop;
      tr.inThirdPartyFight *= Math.exp(-dt * 0.55);

      // Evaluate prediction stored PRED_RING ticks ago (~0.40s)
      if (tr.sampleCount >= PRED_RING) {
        const old = tr.samples[tr.sampleHead];
        if (old && obs.tick - old.tick >= PRED_RING - 2 && obs.tick - old.tick <= PRED_RING + 4) {
          const ez = Math.hypot(e.x - old.zeroX, e.y - old.zeroY);
          const eh = Math.hypot(e.x - old.halfX, e.y - old.halfY);
          const ef = Math.hypot(e.x - old.fullX, e.y - old.fullY);
          tr.errZero = tr.errZero * 0.88 + ez * 0.12;
          tr.errHalf = tr.errHalf * 0.88 + eh * 0.12;
          tr.errFull = tr.errFull * 0.88 + ef * 0.12;
        }
      }

      tr.smoothVx = tr.smoothVx * 0.68 + e.vx * 0.32;
      tr.smoothVy = tr.smoothVy * 0.68 + e.vy * 0.32;
      tr.x = e.x;
      tr.y = e.y;
      tr.vx = e.vx;
      tr.vy = e.vy;
      tr.prevHp = e.hp;
      tr.prevShield = e.shield;
      tr.lastTick = obs.tick;
    }

    // Store new prediction for 0.40s ahead
    const horizon = PRED_RING * dt;
    tr.samples[tr.sampleHead] = {
      tick: obs.tick,
      zeroX: e.x,
      zeroY: e.y,
      halfX: clamp(e.x + tr.smoothVx * horizon * 0.5, 16, map.width - 16),
      halfY: clamp(e.y + tr.smoothVy * horizon * 0.5, 16, map.height - 16),
      fullX: clamp(e.x + e.vx * horizon, 16, map.width - 16),
      fullY: clamp(e.y + e.vy * horizon, 16, map.height - 16),
    };
    tr.sampleHead = (tr.sampleHead + 1) % PRED_RING;
    if (tr.sampleCount < PRED_RING) tr.sampleCount++;

    // Accumulate enemy team summary
    let ts = teamMap.get(e.teamId);
    if (!ts) {
      ts = { alive: 0, hp: 0, sx: 0, sy: 0, fight: 0, minD: Infinity };
      teamMap.set(e.teamId, ts);
    }
    ts.alive++;
    ts.hp += e.hp + e.shield;
    ts.sx += e.x;
    ts.sy += e.y;
    const dToUs = Math.hypot(e.x - bb.allyCentroid.x, e.y - bb.allyCentroid.y);
    if (dToUs < ts.minD) ts.minD = dToUs;
  }

  // Prune dead enemy tracks
  for (const id of bb.enemyTracks.keys()) {
    if (!aliveIds.has(id)) bb.enemyTracks.delete(id);
  }

  // Detect 3rd-party fighting between enemy teams from bullet flight paths
  if (teamMap.size >= 2) {
    for (let i = 0; i < bInfos.length; i++) {
      const bi = bInfos[i];
      if (bi.isFriendly) continue;
      const bTeam = bi.bullet.teamId;
      for (let j = 0; j < enemies.length; j++) {
        const e = enemies[j];
        if (e.teamId === bTeam) continue;
        const dSq = pointToSegDistSq(e.x, e.y, bi.bullet.x, bi.bullet.y, bi.impactX, bi.impactY);
        if (dSq < 65 * 65) {
          const tr = bb.enemyTracks.get(e.id);
          if (tr) tr.inThirdPartyFight = Math.min(1, tr.inThirdPartyFight + 0.35);
          const tsTarget = teamMap.get(e.teamId);
          const tsShooter = teamMap.get(bTeam);
          if (tsTarget) tsTarget.fight += 0.35;
          if (tsShooter) tsShooter.fight += 0.25;
        }
      }
    }
  }

  const summaries: EnemyTeamSummary[] = [];
  for (const [tid, s] of teamMap.entries()) {
    summaries.push({
      teamId: tid,
      alive: s.alive,
      totalHp: s.hp,
      cx: s.sx / s.alive,
      cy: s.sy / s.alive,
      fightingScore: Math.min(3, s.fight),
      minDistToUs: s.minD,
    });
  }
  bb.enemyTeams = summaries;
  bb.isFFA = summaries.length >= 2;

  // 5. Recompute team macro strategy & focus target every 10 ticks
  if (obs.tick - bb.lastStratTick >= 10 || bb.lastStratTick < 0) {
    bb.lastStratTick = obs.tick;
    updateTeamStrategy(obs, bb);
  }

  // 6. Assign safe power-ups to team members every 6 ticks
  if (obs.tick - bb.lastPuTick >= 6 || bb.lastPuTick < 0) {
    bb.lastPuTick = obs.tick;
    updatePowerUpAssignments(obs, bb);
  }

  return bb;
}

function getPlannedSafeRadius(map: MapView, elapsedTime: number): number {
  const sz = map.safeZone;
  if (!sz.enabled) return Infinity;
  if (sz.active) {
    const dur = Math.max(1, sz.shrinkDuration ?? 75);
    const mult = Math.max(0.5, sz.shrinkSpeedMult ?? 1);
    const shrinkRate = ((sz.initialRadius - sz.minRadius) / dur) * mult;
    return Math.max(sz.minRadius * 0.72, sz.currentRadius - shrinkRate * 8 - 45);
  }
  const rem = sz.remainingCountdown ?? Math.max(0, sz.startTime - elapsedTime);
  if (rem <= 18) {
    const frac = clamp(1 - rem / 18, 0, 1);
    return sz.initialRadius * (1 - 0.26 * frac) - 40;
  }
  return Infinity;
}

function countCoverNear(map: MapView, x: number, y: number, tileRadius: number): number {
  const c0 = Math.floor(x / map.tileSize);
  const r0 = Math.floor(y / map.tileSize);
  let score = 0;
  for (let dr = -tileRadius; dr <= tileRadius; dr++) {
    for (let dc = -tileRadius; dc <= tileRadius; dc++) {
      if (dc === 0 && dr === 0) continue;
      const k = getTile(map, c0 + dc, r0 + dr);
      if (k === 'steel') score += 1.4;
      else if (k === 'reinforced') score += 1.1;
      else if (k === 'brick') score += 0.65;
      else if (k === 'water') score += 0.5;
    }
  }
  return score;
}

function updateTeamStrategy(obs: TankObservation, bb: TeamBlackboard): void {
  const { map, enemies, elapsedTime } = obs;
  const teams = bb.enemyTeams;
  if (teams.length === 0 || enemies.length === 0) {
    bb.focusTargetId = null;
    bb.secondaryTargetId = null;
    return;
  }

  const sz = map.safeZone;
  const plannedR = getPlannedSafeRadius(map, elapsedTime);
  const myDistFromCenter = Math.hypot(bb.allyCentroid.x - sz.cx, bb.allyCentroid.y - sz.cy);

  let maxEnemyAlive = 0;
  let maxEnemyHp = 0;
  let totalAllEnemyHp = 0;
  let weakestFightingTeam: EnemyTeamSummary | null = null;
  let bestVultureVal = 0;

  // Measure whether our current squad position is pinched between 2+ enemy teams
  let currentPinch = 0;
  {
    const cDx: number[] = [];
    const cDy: number[] = [];
    for (let i = 0; i < teams.length; i++) {
      const dx = teams[i].cx - bb.allyCentroid.x;
      const dy = teams[i].cy - bb.allyCentroid.y;
      const d = Math.hypot(dx, dy);
      if (d < 680 && d > 1) {
        cDx.push(dx / d);
        cDy.push(dy / d);
      }
    }
    for (let a = 0; a < cDx.length; a++) {
      for (let b = a + 1; b < cDx.length; b++) {
        const dot = cDx[a] * cDx[b] + cDy[a] * cDy[b];
        if (dot < -0.15) currentPinch += -dot;
      }
    }
  }

  for (let i = 0; i < teams.length; i++) {
    const t = teams[i];
    if (t.alive > maxEnemyAlive) maxEnemyAlive = t.alive;
    if (t.totalHp > maxEnemyHp) maxEnemyHp = t.totalHp;
    totalAllEnemyHp += t.totalHp;

    // Vulture score in FFA: ONLY target genuinely weakened or heavily-engaged NEARBY teams
    if (bb.isFFA && t.minDistToUs < 620) {
      const crippled = t.alive <= 2 && t.totalHp < bb.myTotalHp * 0.55;
      const heavyFight = t.fightingScore >= 0.95 && t.totalHp < bb.myTotalHp * 0.92;
      if (crippled || heavyFight || (teams.length === 2 && t.totalHp < bb.myTotalHp * 0.78)) {
        const weakBonus = crippled ? 2.2 : 1.35;
        const fightBonus = 1 + Math.min(2, t.fightingScore) * 0.7;
        const distBonus = clamp(1.35 - t.minDistToUs / 820, 0.4, 1.25);
        const vVal = weakBonus * fightBonus * distBonus;
        if (vVal > bestVultureVal) {
          bestVultureVal = vVal;
          weakestFightingTeam = t;
        }
      }
    }
  }

  // Decide Team Mode
  const leadingTimeout =
    elapsedTime > 235 &&
    (bb.myAliveCount > maxEnemyAlive ||
      (bb.myAliveCount === maxEnemyAlive && bb.myTotalHp > maxEnemyHp * 1.12));

  if (leadingTimeout) {
    bb.mode = 'SECURE';
  } else if (sz.enabled && myDistFromCenter > plannedR + 30) {
    bb.mode = 'ZONE';
  } else if (bb.isFFA) {
    if (bb.myTotalHp > totalAllEnemyHp * 1.12 && teams.length <= 2) {
      bb.mode = 'PUSH';
    } else if (
      weakestFightingTeam &&
      currentPinch < 0.45 &&
      elapsedTime > 22 &&
      (teams.length === 2 ? bestVultureVal > 1.7 : bestVultureVal > 2.4)
    ) {
      bb.mode = 'VULTURE';
    } else {
      bb.mode = 'HOLD_FFA';
    }
  } else {
    // 2-team duel (or final 2 teams in FFA): play disciplined cover-trades when behind!
    const opp = teams[0];
    if (bb.myTotalHp >= opp.totalHp * 0.82 || bb.myAliveCount > opp.alive) {
      bb.mode = 'PUSH';
    } else {
      bb.mode = 'KITE';
    }
  }

  // Choose Squad Anchor by scoring candidate points across the map
  const candidates: Vec2[] = [
    bb.squadAnchor,
    bb.allyCentroid,
    // 4 quadrant defensive pockets
    { x: map.width * 0.17, y: map.height * 0.20 },
    { x: map.width * 0.83, y: map.height * 0.20 },
    { x: map.width * 0.17, y: map.height * 0.80 },
    { x: map.width * 0.83, y: map.height * 0.80 },
    // Mid-quadrant staging zones
    { x: map.width * 0.30, y: map.height * 0.30 },
    { x: map.width * 0.70, y: map.height * 0.30 },
    { x: map.width * 0.30, y: map.height * 0.70 },
    { x: map.width * 0.70, y: map.height * 0.70 },
  ];

  // Add ring points inside planned safe zone
  const ringR = Number.isFinite(plannedR) ? Math.min(plannedR * 0.68, 360) : 280;
  for (let k = 0; k < 8; k++) {
    const ang = (k / 8) * TWO_PI;
    candidates.push({
      x: clamp(sz.cx + Math.cos(ang) * ringR, 96, map.width - 96),
      y: clamp(sz.cy + Math.sin(ang) * ringR, 96, map.height - 96),
    });
  }

  // Find most isolated / overextended enemy in duel so our squad collapses on them!
  let collapseTarget: TankView | null = null;
  if (!bb.isFFA && enemies.length > 0) {
    let bestIso = -1e9;
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      let nearestAllyD = 600;
      for (let j = 0; j < enemies.length; j++) {
        if (i === j) continue;
        const d = Math.hypot(e.x - enemies[j].x, e.y - enemies[j].y);
        if (d < nearestAllyD) nearestAllyD = d;
      }
      const dToUs = Math.hypot(e.x - bb.allyCentroid.x, e.y - bb.allyCentroid.y);
      const isoScore = nearestAllyD * 0.9 - dToUs * 0.45 + (1 - (e.hp + e.shield) / Math.max(1, e.maxHp)) * 120;
      if (isoScore > bestIso) {
        bestIso = isoScore;
        collapseTarget = e;
      }
    }
  }

  // Add flank positions around vulture/push target
  const primaryTeam = bb.mode === 'VULTURE' && weakestFightingTeam ? weakestFightingTeam : teams[0];
  if (primaryTeam) {
    const refX = !bb.isFFA && collapseTarget ? collapseTarget.x * 0.65 + primaryTeam.cx * 0.35 : primaryTeam.cx;
    const refY = !bb.isFFA && collapseTarget ? collapseTarget.y * 0.65 + primaryTeam.cy * 0.35 : primaryTeam.cy;
    const toUs = Math.atan2(bb.allyCentroid.y - refY, bb.allyCentroid.x - refX);
    const desiredStandOff = bb.mode === 'PUSH' ? 295 : bb.mode === 'VULTURE' ? 360 : 420;
    for (const dAng of [0, 0.55, -0.55]) {
      candidates.push({
        x: clamp(refX + Math.cos(toUs + dAng) * desiredStandOff, 80, map.width - 80),
        y: clamp(refY + Math.sin(toUs + dAng) * desiredStandOff, 80, map.height - 80),
      });
    }
  }

  let bestAnchor = bb.squadAnchor;
  let bestScore = -1e9;

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (!isCirclePassable(map, c.x, c.y, 15)) continue;

    let score = 0;
    const zDist = Math.hypot(c.x - sz.cx, c.y - sz.cy);
    if (Number.isFinite(plannedR)) {
      if (zDist > plannedR) {
        score -= 400 + (zDist - plannedR) * 1.6;
      } else {
        score += 40;
      }
    }

    // Cover quality (sweet spot 4..14 cover score)
    const cov = countCoverNear(map, c.x, c.y, 3);
    score += Math.min(cov, 12) * 5.5 - Math.max(0, cov - 18) * 3;

    // Continuity & travel cost (reduced when pinched so mid-edge spawns rotate out immediately!)
    const dFromUs = Math.hypot(c.x - bb.allyCentroid.x, c.y - bb.allyCentroid.y);
    const dFromPrev = Math.hypot(c.x - bb.squadAnchor.x, c.y - bb.squadAnchor.y);
    const travelW = currentPinch > 0.3 ? 0.035 : 0.08;
    score -= dFromUs * travelW;
    score -= dFromPrev * 0.035;

    // Enemy geometry
    let minEnemyD = Infinity;
    let closeTeams = 0;
    const dirXs: number[] = [];
    const dirYs: number[] = [];

    for (let j = 0; j < teams.length; j++) {
      const t = teams[j];
      const dx = t.cx - c.x;
      const dy = t.cy - c.y;
      const d = Math.hypot(dx, dy);
      if (d < minEnemyD) minEnemyD = d;
      if (d < 640) {
        closeTeams++;
        if (d > 1) {
          dirXs.push(dx / d);
          dirYs.push(dy / d);
        }
      }
    }

    // Anti-pinch penalty (being sandwiched between 2+ enemy teams on opposite sides!)
    let pinchPenalty = 0;
    for (let a = 0; a < dirXs.length; a++) {
      for (let b = a + 1; b < dirXs.length; b++) {
        const dot = dirXs[a] * dirXs[b] + dirYs[a] * dirYs[b];
        if (dot < -0.15) {
          pinchPenalty += (-dot) * 175;
        }
      }
    }
    score -= pinchPenalty;

    if (bb.mode === 'HOLD_FFA' || bb.mode === 'SECURE' || bb.mode === 'ZONE') {
      // Stay comfortably outside multi-team meatgrinder, avoid dead center early
      score += Math.min(minEnemyD, 640) * 0.42;
      score -= closeTeams * 62;
      if (bb.mode === 'HOLD_FFA' && !sz.active) {
        const centerD = Math.hypot(c.x - sz.cx, c.y - sz.cy);
        score += Math.min(centerD, 460) * 0.16;
      }
    } else if (bb.mode === 'VULTURE' && weakestFightingTeam) {
      const dTarget = Math.hypot(c.x - weakestFightingTeam.cx, c.y - weakestFightingTeam.cy);
      score -= Math.abs(dTarget - 355) * 0.34;
      for (let j = 0; j < teams.length; j++) {
        const t = teams[j];
        if (t.teamId === weakestFightingTeam.teamId) continue;
        const dOther = Math.hypot(c.x - t.cx, c.y - t.cy);
        if (dOther < 500) score -= (500 - dOther) * 0.50;
      }
    } else if (bb.mode === 'PUSH' && primaryTeam) {
      const refX = !bb.isFFA && collapseTarget ? collapseTarget.x * 0.55 + primaryTeam.cx * 0.45 : primaryTeam.cx;
      const refY = !bb.isFFA && collapseTarget ? collapseTarget.y * 0.55 + primaryTeam.cy * 0.45 : primaryTeam.cy;
      const dTarget = Math.hypot(c.x - refX, c.y - refY);
      score -= Math.abs(dTarget - 295) * 0.40;
      const centerD = Math.hypot(c.x - sz.cx, c.y - sz.cy);
      score -= centerD * 0.08;
    } else if (bb.mode === 'KITE' && primaryTeam) {
      const dTarget = Math.hypot(c.x - primaryTeam.cx, c.y - primaryTeam.cy);
      score -= Math.abs(dTarget - 420) * 0.35;
      score += Math.min(cov, 14) * 6.5;
    }

    // Bonus for nearby safe power-ups
    for (let p = 0; p < obs.powerUps.length; p++) {
      const pu = obs.powerUps[p];
      const dPu = Math.hypot(c.x - pu.x, c.y - pu.y);
      if (dPu < 280) score += 36 * (1 - dPu / 280);
    }

    if (score > bestScore) {
      bestScore = score;
      bestAnchor = c;
    }
  }

  bb.squadAnchor = bestAnchor;

  // Choose Team Focus Target & Secondary Focus Target
  let bestFocus: string | null = null;
  let bestFocusScore = -1e9;
  let secondFocus: string | null = null;
  let secondFocusScore = -1e9;

  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i];
    const tr = bb.enemyTracks.get(e.id);
    const dCentroid = Math.hypot(e.x - bb.allyCentroid.x, e.y - bb.allyCentroid.y);
    const effHp = e.hp + e.shield;
    const hpRatio = effHp / Math.max(1, e.maxHp);

    // Measure isolation (overextended enemy away from its teammates -> prime collapse target!)
    let nearestSameTeam = 420;
    for (let j = 0; j < enemies.length; j++) {
      if (i === j || enemies[j].teamId !== e.teamId) continue;
      const d = Math.hypot(e.x - enemies[j].x, e.y - enemies[j].y);
      if (d < nearestSameTeam) nearestSameTeam = d;
    }
    const isoBonus = clamp((nearestSameTeam - 120) * 0.25, 0, 65);
    const closeFocusBonus = !bb.isFFA && dCentroid < 420 ? (420 - dCentroid) * 0.24 : 0;

    let sc = 180 - dCentroid * 0.19 + isoBonus + closeFocusBonus;
    sc += (1 - clamp(hpRatio, 0, 1.3)) * 135;
    if (effHp <= 60) sc += 75;
    if (e.tankClass === 'sniper') sc += 48;
    else if (e.tankClass === 'demolisher') sc += 38;
    else if (e.tankClass === 'scout') sc += 28;
    else if (e.tankClass === 'assault') sc += 18;

    if (bb.isFFA) {
      if (tr) sc += tr.inThirdPartyFight * 68 + Math.min(45, tr.recentDmgTaken * 0.8);
      if (weakestFightingTeam && e.teamId === weakestFightingTeam.teamId) sc += 55;
      if (dCentroid > 650 && hpRatio > 0.85 && (!tr || tr.inThirdPartyFight < 0.2)) sc -= 75;
    }

    if (e.id === bb.focusTargetId) sc += 28;

    if (sc > bestFocusScore) {
      secondFocusScore = bestFocusScore;
      secondFocus = bestFocus;
      bestFocusScore = sc;
      bestFocus = e.id;
    } else if (sc > secondFocusScore) {
      secondFocusScore = sc;
      secondFocus = e.id;
    }
  }

  bb.focusTargetId = bestFocus;
  bb.secondaryTargetId = secondFocus;
}

function updatePowerUpAssignments(obs: TankObservation, bb: TeamBlackboard): void {
  bb.powerUpAssign.clear();
  const { self, teammates, enemies, powerUps, map, rules } = obs;
  if (powerUps.length === 0) return;

  const myOpusTanks: TankView[] = [self];
  for (let i = 0; i < teammates.length; i++) {
    if (teammates[i].algorithmId === self.algorithmId) {
      myOpusTanks.push(teammates[i]);
    }
  }

  const sz = map.safeZone;
  const claimedPu = new Set<string>();
  const claimedTank = new Set<string>();
  const pairs: Array<{ tankId: string; puId: string; score: number }> = [];

  for (let p = 0; p < powerUps.length; p++) {
    const pu = powerUps[p];
    if (sz.active && Math.hypot(pu.x - sz.cx, pu.y - sz.cy) > sz.currentRadius - 25) continue;

    // Compare by ARRIVAL TIME so Scout (148 px/s) beats slower enemies!
    let enemiesNear = 0;
    let fastestEnemyEta = Infinity;
    for (let eIdx = 0; eIdx < enemies.length; eIdx++) {
      const e = enemies[eIdx];
      const ed = Math.hypot(e.x - pu.x, e.y - pu.y);
      const eSpd = rules.balance.classes[e.tankClass].moveSpeed;
      const eEta = ed / Math.max(40, eSpd);
      if (eEta < fastestEnemyEta) fastestEnemyEta = eEta;
      if (ed < 270) enemiesNear++;
    }
    let alliesNear = 0;
    for (let tIdx = 0; tIdx < myOpusTanks.length; tIdx++) {
      if (Math.hypot(myOpusTanks[tIdx].x - pu.x, myOpusTanks[tIdx].y - pu.y) < 300) alliesNear++;
    }

    for (let tIdx = 0; tIdx < myOpusTanks.length; tIdx++) {
      const tk = myOpusTanks[tIdx];
      const td = Math.hypot(tk.x - pu.x, tk.y - pu.y);
      const maxSearchDist =
        tk.tankClass === 'scout'
          ? bb.isFFA ? 640 : 860
          : bb.isFFA ? 500 : 680;
      if (td > maxSearchDist) continue;

      const spd = rules.balance.classes[tk.tankClass].moveSpeed;
      const eta = td / Math.max(40, spd);

      // In FFA stay cautious; in 2-team duel CONTEST center power-ups when we have support or speed advantage!
      if (bb.isFFA) {
        if (enemiesNear >= 2 && td > 130) continue;
        if (enemiesNear >= 1 && fastestEnemyEta + 0.55 < eta) continue;
      } else {
        if (enemiesNear >= alliesNear + 2 && td > 140) continue;
        if (enemiesNear >= 1 && fastestEnemyEta + 0.35 < eta && tk.tankClass !== 'scout') continue;
      }
      if (pu.ready && pu.ttl < eta + 0.35) continue;

      const hpRatio = tk.hp / Math.max(1, tk.maxHp);
      let kindVal = 65;
      switch (pu.kind) {
        case 'repair':
          if (hpRatio > 0.92) {
            // Only pick up full-HP repair if an enemy would otherwise steal it nearby!
            if (fastestEnemyEta > 2.2) continue;
            kindVal = 42;
          } else {
            kindVal = (1 - hpRatio) * 210 + (tk.tankClass === 'heavy' ? 28 : 10);
          }
          break;
        case 'shield':
          kindVal = 96 + (1 - hpRatio) * 48 + (tk.tankClass === 'scout' || tk.tankClass === 'sniper' ? 22 : 10);
          break;
        case 'overclock':
          kindVal = 94 + (tk.tankClass === 'sniper' || tk.tankClass === 'assault' || tk.tankClass === 'scout' ? 26 : 12);
          break;
        case 'ap_rounds':
          kindVal = 88 + (tk.tankClass === 'sniper' || tk.tankClass === 'demolisher' || tk.tankClass === 'heavy' ? 24 : 10);
          break;
        case 'turbo':
          kindVal = 78 + (tk.tankClass === 'heavy' || tk.tankClass === 'demolisher' ? 26 : tk.tankClass === 'scout' ? 22 : 10);
          break;
      }

      const scoutBonus = tk.tankClass === 'scout' ? 24 : 0;
      const waitPenalty = pu.ready ? 0 : Math.max(0, pu.spawnEta - eta) * 14;
      const score = kindVal + scoutBonus - eta * 22 - enemiesNear * 38 - waitPenalty;
      if (score > 16) {
        pairs.push({ tankId: tk.id, puId: pu.id, score });
      }
    }
  }

  pairs.sort((a, b) => b.score - a.score);
  for (let i = 0; i < pairs.length; i++) {
    const pr = pairs[i];
    if (claimedPu.has(pr.puId) || claimedTank.has(pr.tankId)) continue;
    claimedPu.add(pr.puId);
    claimedTank.add(pr.tankId);
    bb.powerUpAssign.set(pr.tankId, pr.puId);
  }
}

// ============================================================================
// 4. Fire Control: Escape-Interval, Adaptive Aim, Bracketing, Wall-Splash & Zero-FF
// ============================================================================

interface ShotEvaluation {
  target: TankView | null;
  aimX: number;
  aimY: number;
  aimAngle: number;
  hitProb: number;
  score: number;
  dist: number;
  eta: number;
  aimOffsetPerp: number;
  isWallSplash: boolean;
  ffBlocked: boolean;
  blockingAlly: TankView | null;
  shouldFire: boolean;
}

/**
 * Strict Friendly-Fire Check along actual post-rotation bullet path from (startX, startY),
 * evaluating the ENTIRE ray up to wall hit or max range (so missed shots never hit allies behind!),
 * plus blast-zone splash checks at both target impact and wall impact.
 */
function checkStrictFF(
  obs: TankObservation,
  bb: TeamBlackboard,
  startX: number,
  startY: number,
  fireAngle: number,
  targetDist: number,
  isWallSplash: boolean,
): { unsafe: boolean; blockingAlly: TankView | null; impactDist: number } {
  const { self, teammates, map, rules } = obs;
  const dx = Math.cos(fireAngle);
  const dy = Math.sin(fireAngle);
  const maxRange = self.effectiveRange;
  const bRad = self.effectiveBulletRadius;
  const bSpd = Math.max(1, self.effectiveBulletSpeed);
  const splashR = self.effectiveSplashRadius;

  const endX = startX + dx * maxRange;
  const endY = startY + dy * maxRange;
  const wallRay = traceBulletRay(map, startX, startY, endX, endY, bRad);
  const rayDist = Math.min(maxRange, wallRay.distance);

  if (!rules.friendlyFire || teammates.length === 0) {
    return { unsafe: false, blockingAlly: null, impactDist: rayDist };
  }

  const wallImpX = startX + dx * rayDist;
  const wallImpY = startY + dy * rayDist;
  const tImpDist = Math.min(rayDist, targetDist);
  const tImpX = startX + dx * tImpDist;
  const tImpY = startY + dy * tImpDist;
  const rayTime = rayDist / bSpd;
  const perpX = -dy;
  const perpY = dx;

  // If splash weapon, also collect any closer enemy along the ray that could detonate shell early
  const splashPoints: Array<{ x: number; y: number }> = [];
  if (splashR > 0) {
    splashPoints.push({ x: tImpX, y: tImpY });
    if (wallRay.blocked || isWallSplash) {
      splashPoints.push({ x: wallImpX, y: wallImpY });
    }
    for (let eIdx = 0; eIdx < obs.enemies.length; eIdx++) {
      const en = obs.enemies[eIdx];
      const ex = en.x - startX;
      const ey = en.y - startY;
      const eProj = ex * dx + ey * dy;
      if (eProj > 0 && eProj < rayDist) {
        const ePerp = Math.abs(ex * perpX + ey * perpY);
        if (ePerp <= en.radius + bRad + 16) {
          splashPoints.push({ x: startX + dx * eProj, y: startY + dy * eProj });
        }
      }
    }
  }

  for (let i = 0; i < teammates.length; i++) {
    const ally = teammates[i];
    if (!ally.alive) continue;

    const planned = bb.plannedMoves.get(ally.id);
    const baseAx = planned ? planned.x : ally.x;
    const baseAy = planned ? planned.y : ally.y;

    const toAx = baseAx - startX;
    const toAy = baseAy - startY;
    const along = toAx * dx + toAy * dy;
    const tReach = clamp(along / bSpd, 0, Math.min(1.05, rayTime));

    const latNow = toAx * perpX + toAy * perpY;
    const latVel = ally.vx * perpX + ally.vy * perpY;
    const closingLat = latNow * latVel < 0 ? Math.abs(latVel) : 0;

    const tSamples = [0, tReach * 0.5, tReach, Math.min(rayTime + 0.10, tReach + 0.14)];

    for (let s = 0; s < 4; s++) {
      const ts = tSamples[s];
      const ax = baseAx + ally.vx * ts;
      const ay = baseAy + ally.vy * ts;
      const rx = ax - startX;
      const ry = ay - startY;
      const proj = rx * dx + ry * dy;

      // Smart corridor margin: tighter when ally is well behind our target, wider if crossing into muzzle
      const behindTarget = proj > targetDist + 65;
      const margin = behindTarget
        ? 6 + Math.min(8, closingLat * 0.06)
        : 6.5 + Math.min(10, ts * 14) + Math.min(9, closingLat * 0.07);
      const corridorR = ally.radius + bRad + margin;

      if (proj >= -ally.radius - 2 && proj <= rayDist + ally.radius + margin) {
        const clampedProj = clamp(proj, 0, rayDist);
        const cx = startX + dx * clampedProj;
        const cy = startY + dy * clampedProj;
        if (Math.hypot(ax - cx, ay - cy) <= corridorR) {
          return { unsafe: true, blockingAlly: ally, impactDist: rayDist };
        }
      }

      // Splash blast check against ALL potential detonation points
      if (splashR > 0) {
        const splashSafe = splashR + ally.radius + 14;
        for (let sp = 0; sp < splashPoints.length; sp++) {
          if (Math.hypot(ax - splashPoints[sp].x, ay - splashPoints[sp].y) <= splashSafe) {
            return { unsafe: true, blockingAlly: ally, impactDist: rayDist };
          }
        }
      }
    }
  }

  return { unsafe: false, blockingAlly: null, impactDist: rayDist };
}

/**
 * Computes Escape-Interval + Adaptive-Lead + Bracket-Fire aim point for a direct shot at enemy `e`.
 */
function computeSmartAim(
  obs: TankObservation,
  bb: TeamBlackboard,
  shootX: number,
  shootY: number,
  e: TankView,
): { aimX: number; aimY: number; hitProb: number; eta: number; offsetPerp: number } {
  const { self, map, rules } = obs;
  const tr = bb.enemyTracks.get(e.id);
  const bSpd = Math.max(1, self.effectiveBulletSpeed);
  const maxTime = self.effectiveRange / bSpd;

  // 1. Flight time estimate
  const eta = solveLeadTime(shootX, shootY, e.x, e.y, e.vx, e.vy, bSpd, maxTime);

  // 2. Adaptive lead prediction based on online error tracking (avoids overshooting agile dodgers!)
  let predX = e.x;
  let predY = e.y;
  const eCurSpd = Math.hypot(e.vx, e.vy);

  if (eCurSpd > 10 && eta > 0.02) {
    let leadFactor = 0.54;
    if (tr) {
      const w0 = 1 / ((tr.errZero + 7) * (tr.errZero + 7));
      const w1 = 1 / ((tr.errHalf + 7) * (tr.errHalf + 7));
      const w2 = 1 / ((tr.errFull + 7) * (tr.errFull + 7));
      leadFactor = (0.0 * w0 + 0.5 * w1 + 1.0 * w2) / (w0 + w1 + w2);
      if (tr.dirFlipRate > 0.30) {
        leadFactor *= clamp(1 - (tr.dirFlipRate - 0.30) * 1.4, 0.25, 1);
      }
    }

    // Boost lead if enemy is clearly beelining toward a power-up!
    for (let p = 0; p < obs.powerUps.length; p++) {
      const pu = obs.powerUps[p];
      const dPu = Math.hypot(pu.x - e.x, pu.y - e.y);
      if (dPu > 18 && dPu < 280) {
        const dot = ((pu.x - e.x) * e.vx + (pu.y - e.y) * e.vy) / (dPu * eCurSpd);
        if (dot > 0.88) {
          leadFactor = Math.max(leadFactor, 0.90);
          break;
        }
      }
    }

    const useVx = tr ? tr.smoothVx * 0.45 + e.vx * 0.55 : e.vx;
    const useVy = tr ? tr.smoothVy * 0.45 + e.vy * 0.55 : e.vy;
    const rawX = e.x + useVx * eta * leadFactor;
    const rawY = e.y + useVy * eta * leadFactor;

    const clamped = resolveCircleSlide(map, rawX, rawY, e.radius);
    predX = clamped.x;
    predY = clamped.y;
  }

  // 3. Escape-Interval computation along perpendicular axis
  const toX = predX - shootX;
  const toY = predY - shootY;
  const distToPred = Math.max(1, Math.hypot(toX, toY));
  const ux = toX / distToPred;
  const uy = toY / distToPred;
  const perpX = -uy;
  const perpY = ux;

  const baseEnemyStats = rules.balance.classes[e.tankClass];
  const terrainMult = getTerrainSpeedMult(
    map,
    e.x,
    e.y,
    rules.balance.terrain.roadSpeedMult,
    rules.balance.terrain.mudSpeedMult,
  );
  // Detect if enemy appears to have turbo active from observed velocity
  const turboMult = eCurSpd > baseEnemyStats.moveSpeed * terrainMult * 1.15 ? 1.32 : 1.0;
  const estEnemySpeed = baseEnemyStats.moveSpeed * terrainMult * turboMult;

  const reactDelay = 0.045;
  const maxEscape = estEnemySpeed * Math.max(0, eta - reactDelay);
  const w = e.radius + self.effectiveBulletRadius;

  const lPlus = probePassableDist(map, predX, predY, perpX, perpY, e.radius, maxEscape, map.safeZone);
  const lMinus = probePassableDist(map, predX, predY, -perpX, -perpY, e.radius, maxEscape, map.safeZone);

  // 4. Clean Interval Bracketing & Wall-Pin Shift (never randomly throw shots off-target!)
  const covered: Array<[number, number]> = [];
  let centerCovered = false;

  for (let i = 0; i < bb.bullets.length; i++) {
    const bi = bb.bullets[i];
    if (!bi.isFriendly) continue;
    const b = bi.bullet;
    const toEx = e.x - b.x;
    const toEy = e.y - b.y;
    const proj = toEx * bi.ux + toEy * bi.uy;
    if (proj < 0 || proj > bi.maxDist + e.radius) continue;
    const bEta = proj / Math.max(1, b.speed);
    if (Math.abs(bEta - eta) > 0.24) continue;
    const bxAtT = b.x + bi.ux * proj;
    const byAtT = b.y + bi.uy * proj;
    const offPerp = (bxAtT - predX) * perpX + (byAtT - predY) * perpY;
    const offAlong = Math.abs((bxAtT - predX) * ux + (byAtT - predY) * uy);
    if (offAlong < 60 && Math.abs(offPerp) < maxEscape + w * 1.6) {
      const covW = e.radius + b.radius + 3;
      covered.push([offPerp - covW, offPerp + covW]);
      if (Math.abs(offPerp) < covW * 0.85) centerCovered = true;
    }
  }
  for (let i = 0; i < bb.plannedShots.length; i++) {
    const ps = bb.plannedShots[i];
    if (ps.targetId !== e.id) continue;
    if (Math.abs(ps.eta - eta) > 0.26) continue;
    const covW = e.radius + ps.bulletRadius + 3;
    covered.push([ps.aimOffsetPerp - covW, ps.aimOffsetPerp + covW]);
    if (Math.abs(ps.aimOffsetPerp) < covW * 0.85) centerCovered = true;
  }

  let offsetPerp = 0;
  let bracketBoost = 1.0;

  if (centerCovered && covered.length > 0 && maxEscape > w * 0.85) {
    // Only bracket-shift when our direct center is ALREADY covered by an ally bullet arriving at the same time!
    let bestGapLen = 0;
    let bestCenter = 0;
    covered.sort((a, b) => a[0] - b[0]);
    let cur = -lMinus;
    for (let i = 0; i < covered.length; i++) {
      const [lo, hi] = covered[i];
      if (lo > cur) {
        const gapEnd = Math.min(lo, lPlus);
        if (gapEnd > cur) {
          const gapLen = gapEnd - cur;
          if (gapLen > bestGapLen) {
            bestGapLen = gapLen;
            bestCenter = (cur + gapEnd) * 0.5;
          }
        }
      }
      if (hi > cur) cur = hi;
      if (cur >= lPlus) break;
    }
    if (lPlus > cur) {
      const gapLen = lPlus - cur;
      if (gapLen > bestGapLen) {
        bestGapLen = gapLen;
        bestCenter = (cur + lPlus) * 0.5;
      }
    }

    if (bestGapLen > 4) {
      offsetPerp = clamp(bestCenter, -lMinus, lPlus);
      // Keep shift tight (at most 1.35 * w) so we bracket the immediate dodge lane without whiffing!
      offsetPerp = clamp(offsetPerp, -w * 1.35, w * 1.35);
      bracketBoost = 1.30;
    }
  } else {
    // Wall-Pin Shift: if a wall pins one side closer than `w`, shift toward the open side
    if (lMinus < w && lPlus > lMinus) {
      offsetPerp = Math.min(lPlus, w - lMinus) * 0.80;
    } else if (lPlus < w && lMinus > lPlus) {
      offsetPerp = -Math.min(lMinus, w - lPlus) * 0.80;
    }
  }

  let aimX = clamp(predX + perpX * offsetPerp, 8, map.width - 8);
  let aimY = clamp(predY + perpY * offsetPerp, 8, map.height - 8);

  // Verify LOS to offset aim point; if wall blocks the offset point, fall back to (predX, predY) or (e.x, e.y)
  const rayCheck = traceBulletRay(map, shootX, shootY, aimX, aimY, self.effectiveBulletRadius);
  if (rayCheck.blocked && rayCheck.distance < distToPred - e.radius) {
    aimX = predX;
    aimY = predY;
    offsetPerp = 0;
    const rayPred = traceBulletRay(map, shootX, shootY, predX, predY, self.effectiveBulletRadius);
    if (rayPred.blocked && rayPred.distance < distToPred - e.radius) {
      aimX = e.x;
      aimY = e.y;
    }
  }

  // 5. Hit Probability calculation
  let effectiveEscape = lMinus + lPlus;
  if (lMinus < w || lPlus < w) {
    effectiveEscape = Math.max(0, effectiveEscape - w * 0.75);
  }
  let hitProb = clamp((2 * w) / (Math.max(0, effectiveEscape - 0.35 * w) + 2 * w), 0.06, 0.98);
  hitProb = clamp(hitProb * bracketBoost, 0.06, 0.98);

  if (tr && tr.inThirdPartyFight > 0.25) hitProb = Math.min(0.96, hitProb * 1.25);
  if (terrainMult < 0.85) hitProb = Math.min(0.96, hitProb * 1.18);
  if (self.effectiveSplashRadius > 0) {
    // Demolisher: check if a wall sits RIGHT BEHIND the enemy along our shot line!
    // Even if direct shot misses, hitting that wall splashes the enemy!
    const splashW = self.effectiveSplashRadius + e.radius;
    const behindRay = traceBulletRay(
      map,
      aimX,
      aimY,
      aimX + ux * (splashW - 6),
      aimY + uy * (splashW - 6),
      self.effectiveBulletRadius,
    );
    if (behindRay.blocked && distToPred + behindRay.distance <= self.effectiveRange) {
      hitProb = Math.max(hitProb, clamp(splashW / (effectiveEscape * 0.75 + splashW * 0.55), 0.40, 0.94));
    } else if (lMinus < 32 || lPlus < 32) {
      hitProb = Math.max(hitProb, clamp(splashW / (effectiveEscape + splashW * 0.6), 0.34, 0.90));
    }
  }

  return { aimX, aimY, hitProb, eta, offsetPerp };
}

/**
 * Demolisher Indirect Wall-Splash Solver:
 * Finds a bullet-solid wall tile near enemy `e` that we have LOS to, such that
 * impacting that wall splashes enemy `e` (even THROUGH the wall!) with zero friendly fire.
 */
function findDemolisherWallSplash(
  obs: TankObservation,
  bb: TeamBlackboard,
  shootX: number,
  shootY: number,
  e: TankView,
): { aimX: number; aimY: number; expectedDmg: number; hitProb: number; dist: number } | null {
  const { self, enemies, map } = obs;
  const splashR = self.effectiveSplashRadius;
  if (splashR <= 0) return null;

  const ts = map.tileSize;
  const reach = splashR + e.radius - 5;
  const tileRange = Math.ceil(reach / ts) + 1;
  const ec = clamp(Math.floor(e.x / ts), 0, map.cols - 1);
  const er = clamp(Math.floor(e.y / ts), 0, map.rows - 1);
  const maxRange = self.effectiveRange;
  const bSpd = Math.max(1, self.effectiveBulletSpeed);

  let bestScore = 0;
  let bestRes: { aimX: number; aimY: number; expectedDmg: number; hitProb: number; dist: number } | null = null;

  for (let dr = -tileRange; dr <= tileRange; dr++) {
    const r = er + dr;
    if (r < 0 || r >= map.rows) continue;
    for (let dc = -tileRange; dc <= tileRange; dc++) {
      const c = ec + dc;
      if (c < 0 || c >= map.cols) continue;
      const kind = map.tiles[r * map.cols + c];
      if (!isBulletSolid(kind)) continue;

      const tcx = (c + 0.5) * ts;
      const tcy = (r + 0.5) * ts;
      const dToSelf = Math.hypot(tcx - shootX, tcy - shootY);
      if (dToSelf > maxRange + ts * 0.5 || dToSelf < 24) continue;
      if (Math.hypot(tcx - e.x, tcy - e.y) > reach + ts * 0.8) continue;

      // Raycast toward tile center to find exact front-face wall hit
      const ray = traceBulletRay(map, shootX, shootY, tcx, tcy, self.effectiveBulletRadius);
      if (!ray.blocked || ray.distance > maxRange) continue;

      const eta = ray.distance / bSpd;
      const predEx = e.x + e.vx * eta * 0.4;
      const predEy = e.y + e.vy * eta * 0.4;
      const impDistToE = Math.hypot(ray.hitX - predEx, ray.hitY - predEy);
      if (impDistToE > reach) continue;

      // Verify FF safety
      const ang = Math.atan2(tcy - shootY, tcx - shootX);
      const ff = checkStrictFF(obs, bb, shootX, shootY, ang, ray.distance, true);
      if (ff.unsafe) continue;

      // Sum splash damage across ALL enemies caught in blast circle!
      let totalDmg = 0;
      for (let k = 0; k < enemies.length; k++) {
        const ek = enemies[k];
        const dk = Math.hypot(ray.hitX - (ek.x + ek.vx * eta * 0.4), ray.hitY - (ek.y + ek.vy * eta * 0.4));
        if (dk <= splashR + ek.radius) {
          const falloff = Math.max(0.35, 1 - dk / (splashR + ek.radius + 6));
          totalDmg += self.effectiveSplashDamage * falloff;
        }
      }

      // High hit probability because enemy must clear (splashR + r) away from wall!
      const eSpd = obs.rules.balance.classes[e.tankClass].moveSpeed;
      const clearDist = Math.max(4, splashR + e.radius - impDistToE);
      const escapeDist = eSpd * Math.max(0, eta - 0.05);
      const hitProb = clamp(clearDist / (clearDist + escapeDist * 0.65), 0.25, 0.95);
      const sc = totalDmg * hitProb;

      if (sc > bestScore) {
        bestScore = sc;
        bestRes = {
          aimX: ray.hitX,
          aimY: ray.hitY,
          expectedDmg: totalDmg,
          hitProb,
          dist: ray.distance,
        };
      }
    }
  }

  return bestRes;
}

function getMinHitProbThreshold(
  tankClass: TankClassId,
  dist: number,
  killableInOne: boolean,
  hasOverclock: boolean,
  isFFA: boolean,
  readyIdleTicks: number,
  isHoldFFA: boolean,
): number {
  if (dist < 220) return 0.08;
  let base: number;
  switch (tankClass) {
    case 'scout':
      base = 0.14;
      break;
    case 'assault':
      base = 0.16;
      break;
    case 'heavy':
      base = 0.19;
      break;
    case 'demolisher':
      base = dist > 400 ? 0.28 : 0.21;
      break;
    case 'sniper':
      base = 0.18;
      break;
  }
  if (killableInOne) base *= 0.70;
  if (hasOverclock) base *= 0.78;
  if (isHoldFFA && dist > 500) return base + 0.06;
  if (isFFA && dist > 540) base += 0.03;

  // Anti-hesitation decay: keep high hit discipline first, then gently open up if held too long
  if (readyIdleTicks > 14 && !(tankClass === 'demolisher' && dist > 400)) {
    const decay = clamp((readyIdleTicks - 14) / 14, 0, 1);
    base = base * (1 - decay * 0.36);
  }
  return base;
}

function evaluateFireControl(
  obs: TankObservation,
  bb: TeamBlackboard,
  nextX: number,
  nextY: number,
  readyIdleTicks: number,
): ShotEvaluation {
  const { self, enemies, map, dt } = obs;
  const maxRange = self.effectiveRange;
  const bRad = self.effectiveBulletRadius;
  const turnStep = self.effectiveTurretTurnSpeed * dt;

  // Track incoming expected friendly damage per enemy to avoid wasteful overkill
  const incomingDmgByEnemy = new Map<string, number>();
  for (let i = 0; i < bb.plannedShots.length; i++) {
    const ps = bb.plannedShots[i];
    incomingDmgByEnemy.set(ps.targetId, (incomingDmgByEnemy.get(ps.targetId) ?? 0) + ps.damage * ps.hitProb);
  }

  let best: ShotEvaluation = {
    target: null,
    aimX: self.x + Math.cos(self.turretAngle) * 120,
    aimY: self.y + Math.sin(self.turretAngle) * 120,
    aimAngle: self.turretAngle,
    hitProb: 0,
    score: -1e9,
    dist: Infinity,
    eta: 0,
    aimOffsetPerp: 0,
    isWallSplash: false,
    ffBlocked: false,
    blockingAlly: null,
    shouldFire: false,
  };

  // Pre-aim fallback (best visible or nearest enemy even if out of range / behind wall)
  let preAimTarget: TankView | null = null;
  let preAimScore = -1e9;

  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i];
    const dRaw = Math.hypot(e.x - nextX, e.y - nextY);
    const effHp = e.hp + e.shield;
    const tr = bb.enemyTracks.get(e.id);

    // Track pre-aim candidate regardless of range/LOS
    const paScore =
      1000 -
      dRaw +
      (e.id === bb.focusTargetId ? 220 : 0) +
      (1 - clamp(effHp / Math.max(1, e.maxHp), 0, 1)) * 180;
    if (paScore > preAimScore) {
      preAimScore = paScore;
      preAimTarget = e;
    }

    const effectiveReach = maxRange + e.radius + self.radius * 0.45;
    if (dRaw > effectiveReach + 24) continue;

    // Class & situation priority weights
    const killInOne = effHp <= self.effectiveDamage * 1.02;
    const killBonus = killInOne ? 2.45 : effHp <= self.effectiveDamage * 2.05 ? 1.55 : 1.0;
    let classW = 1.05;
    if (e.tankClass === 'sniper') classW = 1.38;
    else if (e.tankClass === 'demolisher') classW = 1.26;
    else if (e.tankClass === 'scout') classW = 1.18;
    else if (e.tankClass === 'heavy') classW = 0.92;

    const focusW = e.id === bb.focusTargetId ? 1.38 : e.id === bb.secondaryTargetId ? 1.15 : 1.0;
    const distW = clamp(1.38 - 0.55 * (dRaw / Math.max(1, maxRange)), 0.6, 1.4);
    let ffaW = 1.0;
    if (bb.isFFA) {
      const hpRat = effHp / Math.max(1, e.maxHp);
      if (tr && tr.inThirdPartyFight > 0.25) ffaW *= 1.35;
      if (hpRat < 0.55) ffaW *= 1.25;
      if (bb.mode === 'HOLD_FFA' && dRaw > 500 && hpRat > 0.85 && (!tr || tr.inThirdPartyFight < 0.2)) {
        ffaW *= 0.65;
      }
    }

    const incDmg = incomingDmgByEnemy.get(e.id) ?? 0;
    const overkillW = incDmg >= effHp ? 0.35 : 1.0;

    // 1. Evaluate Direct Shot
    const directLos = traceBulletRay(map, nextX, nextY, e.x, e.y, bRad);
    if (!directLos.blocked && dRaw <= effectiveReach) {
      const smart = computeSmartAim(obs, bb, nextX, nextY, e);
      const aimAngle = Math.atan2(smart.aimY - nextY, smart.aimX - nextX);
      const nextTurret = rotateToward(self.turretAngle, aimAngle, turnStep);
      const remAngleErr = Math.abs(angleDiff(nextTurret, aimAngle));

      // Angular tolerance: must be able to hit target radius without micro-jitter hesitation
      const angularHalfSize = Math.atan2(e.radius + bRad * 0.75, Math.max(36, dRaw));
      const alignTol = clamp(angularHalfSize * 0.92, 0.045, 0.15);
      const aligned = remAngleErr <= alignTol;

      const ff = checkStrictFF(obs, bb, nextX, nextY, nextTurret, dRaw, false);
      const turnPenalty = 1 / (1 + Math.abs(angleDiff(self.turretAngle, aimAngle)) * 0.55);

      const expectedDmg = self.effectiveDamage * smart.hitProb;
      const score =
        expectedDmg *
        (100 / Math.max(25, effHp)) *
        killBonus *
        classW *
        focusW *
        distW *
        ffaW *
        overkillW *
        turnPenalty *
        (ff.unsafe ? 0.35 : 1.0);

      const minP = getMinHitProbThreshold(
        self.tankClass,
        dRaw,
        killInOne,
        self.overclockTimer > 0,
        bb.isFFA,
        readyIdleTicks,
        bb.mode === 'HOLD_FFA' || bb.mode === 'SECURE',
      );
      const shouldFire =
        self.fireCooldown <= 0 && aligned && !ff.unsafe && smart.hitProb >= minP;

      if (score > best.score) {
        best = {
          target: e,
          aimX: smart.aimX,
          aimY: smart.aimY,
          aimAngle,
          hitProb: smart.hitProb,
          score,
          dist: dRaw,
          eta: smart.eta,
          aimOffsetPerp: smart.offsetPerp,
          isWallSplash: false,
          ffBlocked: ff.unsafe,
          blockingAlly: ff.blockingAlly,
          shouldFire,
        };
      }
    }

    // 2. Evaluate Demolisher Indirect Wall-Splash Shot (works even with NO direct LOS!)
    if (self.effectiveSplashRadius > 0 && dRaw <= maxRange + self.effectiveSplashRadius) {
      const ws = findDemolisherWallSplash(obs, bb, nextX, nextY, e);
      if (ws) {
        const aimAngle = Math.atan2(ws.aimY - nextY, ws.aimX - nextX);
        const nextTurret = rotateToward(self.turretAngle, aimAngle, turnStep);
        const aligned = Math.abs(angleDiff(nextTurret, aimAngle)) <= 0.075;
        const wsFF = checkStrictFF(obs, bb, nextX, nextY, nextTurret, ws.dist, true);
        const turnPenalty = 1 / (1 + Math.abs(angleDiff(self.turretAngle, aimAngle)) * 0.45);
        // Bonus because wall-splash bypasses cover AND is super hard to dodge!
        const coverBypassBonus = directLos.blocked ? 1.55 : 1.25;
        const score =
          ws.expectedDmg *
          ws.hitProb *
          (100 / Math.max(25, effHp)) *
          killBonus *
          classW *
          focusW *
          ffaW *
          overkillW *
          turnPenalty *
          coverBypassBonus *
          (wsFF.unsafe ? 0.25 : 1.0);

        const shouldFire = self.fireCooldown <= 0 && aligned && !wsFF.unsafe && ws.hitProb >= 0.24;
        if (score > best.score) {
          best = {
            target: e,
            aimX: ws.aimX,
            aimY: ws.aimY,
            aimAngle,
            hitProb: ws.hitProb,
            score,
            dist: ws.dist,
            eta: ws.dist / Math.max(1, self.effectiveBulletSpeed),
            aimOffsetPerp: 0,
            isWallSplash: true,
            ffBlocked: wsFF.unsafe,
            blockingAlly: wsFF.blockingAlly,
            shouldFire,
          };
        }
      }
    }
  }

  // If no target in shootable range/LOS, pre-aim turret toward highest-priority enemy
  if (!best.target && preAimTarget) {
    best.target = preAimTarget;
    best.aimX = preAimTarget.x;
    best.aimY = preAimTarget.y;
    best.aimAngle = Math.atan2(preAimTarget.y - nextY, preAimTarget.x - nextX);
    best.dist = Math.hypot(preAimTarget.x - nextX, preAimTarget.y - nextY);
  }

  return best;
}

// ============================================================================
// 5. Trajectory-Sampling Micro-Dodge Engine (Exact Tick Alignment)
// ============================================================================

interface ThreatBullet {
  x: number;
  y: number;
  vx: number;
  vy: number;
  ux: number;
  uy: number;
  radius: number;
  damage: number;
  splashRadius: number;
  splashDamage: number;
  maxTime: number;
  impactX: number;
  impactY: number;
  hitsWall: boolean;
  isVirtual: boolean;
  id: string;
}

const DODGE_CHECK_TICKS = [1, 2, 4, 7, 11, 16, 23, 32, 44];
const NUM_DIRS = 16;
const DIR_COS = new Float64Array(NUM_DIRS);
const DIR_SIN = new Float64Array(NUM_DIRS);
for (let i = 0; i < NUM_DIRS; i++) {
  const a = (i / NUM_DIRS) * TWO_PI;
  DIR_COS[i] = Math.cos(a);
  DIR_SIN[i] = Math.sin(a);
}

function collectThreats(
  obs: TankObservation,
  bb: TeamBlackboard,
): ThreatBullet[] {
  const { self, enemies, map, rules } = obs;
  const threats: ThreatBullet[] = [];
  const horizon = 0.72;
  const maxMove = self.effectiveMoveSpeed * rules.balance.terrain.roadSpeedMult * horizon + 55;

  // 1. Real bullets (enemy bullets + friendly bullets when FF is on)
  for (let i = 0; i < bb.bullets.length; i++) {
    const bi = bb.bullets[i];
    const b = bi.bullet;
    if (b.ownerId === self.id) continue;
    if (bi.isFriendly && !rules.friendlyFire) continue;

    const effHorizon = b.damage >= 40 || b.splashRadius > 0 ? 0.92 : horizon;
    const tCap = Math.min(bi.maxTime, effHorizon);
    if (tCap <= 0) continue;

    const endX = b.x + b.vx * tCap;
    const endY = b.y + b.vy * tCap;
    const reachR = self.radius + b.radius + b.splashRadius + maxMove;
    const dSq = pointToSegDistSq(self.x, self.y, b.x, b.y, endX, endY);
    if (dSq > reachR * reachR) continue;

    // Must not already have passed completely behind us (unless splash impact nearby)
    const toSelfProj = (self.x - b.x) * bi.ux + (self.y - b.y) * bi.uy;
    if (toSelfProj < -(self.radius + b.radius + b.splashRadius + 24)) continue;

    threats.push({
      x: b.x,
      y: b.y,
      vx: b.vx,
      vy: b.vy,
      ux: bi.ux,
      uy: bi.uy,
      radius: b.radius,
      damage: b.damage,
      splashRadius: b.splashRadius,
      splashDamage: b.splashDamage,
      maxTime: bi.maxTime,
      impactX: bi.impactX,
      impactY: bi.impactY,
      hitsWall: bi.hitsWall,
      isVirtual: false,
      id: b.id,
    });
  }

  // 2. Virtual imminent shots (enemies ready to fire with barrel pointed near us!)
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i];
    if (e.fireCooldown > 0.14) continue;
    const stats = rules.balance.classes[e.tankClass];
    const d = Math.hypot(self.x - e.x, self.y - e.y);
    if (d > stats.bulletRange + 20 || d < 20) continue;

    const angToMe = Math.atan2(self.y - e.y, self.x - e.x);
    if (Math.abs(angleDiff(e.turretAngle, angToMe)) > 0.34) continue;

    const los = traceBulletRay(map, e.x, e.y, self.x, self.y, stats.bulletRadius);
    if (los.blocked) continue;

    const ux = Math.cos(e.turretAngle);
    const uy = Math.sin(e.turretAngle);
    const bSpd = stats.bulletSpeed;
    threats.push({
      x: e.x + ux * e.radius * 0.55,
      y: e.y + uy * e.radius * 0.55,
      vx: ux * bSpd,
      vy: uy * bSpd,
      ux,
      uy,
      radius: stats.bulletRadius,
      damage: stats.bulletDamage * 0.35, // softer weight than real bullets!
      splashRadius: stats.splashRadius,
      splashDamage: stats.splashDamage * 0.35,
      maxTime: Math.min(0.65, stats.bulletRange / bSpd),
      impactX: e.x + ux * stats.bulletRange,
      impactY: e.y + uy * stats.bulletRange,
      hitsWall: false,
      isVirtual: true,
      id: `v_${e.id}`,
    });
  }

  return threats;
}

function evaluateCandidateTrajectory(
  obs: TankObservation,
  threats: ReadonlyArray<ThreatBullet>,
  mx: number,
  my: number,
  desX: number,
  desY: number,
  prevDirX: number,
  prevDirY: number,
  jukeX: number,
  jukeY: number,
): number {
  const { self, teammates, map, rules, dt } = obs;
  const roadMult = rules.balance.terrain.roadSpeedMult;
  const mudMult = rules.balance.terrain.mudSpeedMult;
  const baseSpd = self.effectiveMoveSpeed;
  const r = self.radius;
  const sz = map.safeZone;

  let px = self.x;
  let py = self.y;
  let prevTick = 0;
  let cost = 0;

  for (let s = 0; s < DODGE_CHECK_TICKS.length; s++) {
    const k = DODGE_CHECK_TICKS[s];
    const stepDt = (k - prevTick) * dt;
    const t0 = prevTick * dt;
    const tEnd = k * dt;
    prevTick = k;

    const px0 = px;
    const py0 = py;

    // Advance tank with terrain modifier & exact wall sliding
    const tMult = getTerrainSpeedMult(map, px0, py0, roadMult, mudMult);
    const spd = baseSpd * tMult;
    const res = resolveCircleSlide(map, px0 + mx * spd * stepDt, py0 + my * spd * stepDt, r);
    px = res.x;
    py = res.y;

    // Effective tank velocity across this sub-step (already includes wall-slide!)
    const invStep = 1 / Math.max(1e-6, stepDt);
    const tvx = (px - px0) * invStep;
    const tvy = (py - py0) * invStep;

    // Exact continuous-time swept circle-circle collision against all threats!
    for (let i = 0; i < threats.length; i++) {
      const th = threats[i];
      const vWeight = th.isVirtual ? 0.12 : 1.0;

      if (t0 < th.maxTime) {
        const dur = Math.min(stepDt, th.maxTime - t0);
        const rx = px0 - (th.x + th.vx * t0);
        const ry = py0 - (th.y + th.vy * t0);
        const rvx = tvx - th.vx;
        const rvy = tvy - th.vy;
        const rvSq = rvx * rvx + rvy * rvy;
        const u = rvSq > 1e-6 ? clamp(-(rx * rvx + ry * rvy) / rvSq, 0, dur) : 0;
        const dx = rx + rvx * u;
        const dy = ry + rvy * u;
        const dSq = dx * dx + dy * dy;

        const hitR = r + th.radius;
        const safeR = hitR + (th.isVirtual ? 12 : 15);

        if (dSq <= (hitR + 2.5) * (hitR + 2.5)) {
          const tHit = t0 + u;
          // Steep hyperbolic urgency: NEVER eat an imminent 0.08s bullet to avoid a 0.60s bullet!
          const urgency = 1 / (0.14 + tHit * 2.1);
          cost += (14000 + th.damage * 240) * urgency * vWeight;
        } else if (dSq < safeR * safeR) {
          const d = Math.sqrt(dSq);
          const frac = (safeR - d) / (safeR - hitR);
          const urgency = 1 / (0.25 + (t0 + u) * 1.4);
          cost += (420 + th.damage * 14) * frac * frac * urgency * vWeight;
        }
      }

      // Exact detonation-time splash check for wall impacts AND teammate direct hits
      if (th.splashRadius > 0) {
        if (th.hitsWall && th.maxTime >= t0 && th.maxTime <= tEnd + 0.02) {
          const uDet = clamp(th.maxTime - t0, 0, stepDt);
          const detX = px0 + tvx * uDet;
          const detY = py0 + tvy * uDet;
          const sDist = Math.hypot(detX - th.impactX, detY - th.impactY);
          const blastR = th.splashRadius + r + 8;
          if (sDist <= blastR) {
            const frac = 1 - sDist / (blastR + 10);
            cost += (8000 + th.splashDamage * 200) * (0.45 + 0.55 * frac) * vWeight;
          }
        }
        // Check if this Demolisher shell is about to detonate on a nearby teammate!
        if (s <= 5 && t0 < th.maxTime) {
          const bMidX = th.x + th.vx * tEnd;
          const bMidY = th.y + th.vy * tEnd;
          for (let ti = 0; ti < teammates.length; ti++) {
            const tm = teammates[ti];
            const tmx = tm.x + tm.vx * tEnd * 0.6;
            const tmy = tm.y + tm.vy * tEnd * 0.6;
            if (Math.hypot(bMidX - tmx, bMidY - tmy) <= tm.radius + th.radius + 10) {
              const sDist = Math.hypot(px - tmx, py - tmy);
              const blastR = th.splashRadius + r + 6;
              if (sDist <= blastR) {
                cost += (5000 + th.splashDamage * 140) * vWeight;
              }
            }
          }
        }
      }
    }

    // Avoid colliding into teammates (overlap resolver would shove us back into bullets!)
    if (s <= 3) {
      for (let i = 0; i < teammates.length; i++) {
        const tm = teammates[i];
        const tmx = tm.x + tm.vx * tEnd * 0.7;
        const tmy = tm.y + tm.vy * tEnd * 0.7;
        const minD = r + tm.radius + 5;
        const td = Math.hypot(px - tmx, py - tmy);
        if (td < minD) {
          cost += (minD - td) * 48;
        }
      }
    }
  }

  // Safe zone soft/hard penalty (stronger when outside so we never linger in poison!)
  if (sz.active) {
    const startZd = Math.hypot(self.x - sz.cx, self.y - sz.cy);
    const endZd = Math.hypot(px - sz.cx, py - sz.cy);
    if (endZd > sz.currentRadius - r - 6 && endZd > startZd - 4) {
      cost += 1600 + (endZd - sz.currentRadius) * 45;
    } else if (startZd > sz.currentRadius - r && endZd < startZd) {
      cost -= (startZd - endZd) * 18;
    }
  }

  // Penalize wall-ramming (actually moving much less than intended)
  const actualTravel = Math.hypot(px - self.x, py - self.y);
  const mag = Math.hypot(mx, my);
  if (mag > 0.5 && actualTravel < baseSpd * 0.22) {
    cost += 120;
  }

  // Mud penalty during dodging
  const endMult = getTerrainSpeedMult(map, px, py, roadMult, mudMult);
  if (endMult < 0.85) cost += 40;
  else if (endMult > 1.1) cost -= 16;

  // Alignment with desired tactical vector (soft preference)
  const desMag = Math.hypot(desX, desY);
  if (desMag > 0.05) {
    const ux = desX / desMag;
    const uy = desY / desMag;
    const dot = mx * ux + my * uy;
    cost -= dot * 135 * Math.min(1, desMag);
  } else if (mag < 0.05) {
    cost -= 30;
  }

  // Subtle anti-lead juke & momentum smoothness
  cost -= (mx * jukeX + my * jukeY) * 28;
  cost -= (mx * prevDirX + my * prevDirY) * 18;

  return cost;
}

function computeDodgeMove(
  obs: TankObservation,
  bb: TeamBlackboard,
  desX: number,
  desY: number,
  prevDirX: number,
  prevDirY: number,
  jukeX: number,
  jukeY: number,
): { moveX: number; moveY: number; dodging: boolean; threatIds: string[] } {
  const threats = collectThreats(obs, bb);
  const realThreats = threats.filter((t) => !t.isVirtual);

  if (threats.length === 0) {
    return {
      moveX: desX + jukeX * 0.15,
      moveY: desY + jukeY * 0.15,
      dodging: false,
      threatIds: [],
    };
  }

  let bestMx = desX;
  let bestMy = desY;
  let bestCost = evaluateCandidateTrajectory(
    obs,
    threats,
    desX,
    desY,
    desX,
    desY,
    prevDirX,
    prevDirY,
    jukeX,
    jukeY,
  );
  const baseDesCost = bestCost;

  // Test STOP (0, 0) — often dodges lead-aimed shots effortlessly!
  const stopCost = evaluateCandidateTrajectory(
    obs,
    threats,
    0,
    0,
    desX,
    desY,
    prevDirX,
    prevDirY,
    jukeX,
    jukeY,
  );
  if (stopCost < bestCost) {
    bestCost = stopCost;
    bestMx = 0;
    bestMy = 0;
  }

  // Test 16 directions
  for (let i = 0; i < NUM_DIRS; i++) {
    const cx = DIR_COS[i];
    const cy = DIR_SIN[i];
    const c = evaluateCandidateTrajectory(
      obs,
      threats,
      cx,
      cy,
      desX,
      desY,
      prevDirX,
      prevDirY,
      jukeX,
      jukeY,
    );
    if (c < bestCost) {
      bestCost = c;
      bestMx = cx;
      bestMy = cy;
    }
  }

  // Also test exact perpendiculars to the single most urgent real bullet
  if (realThreats.length > 0) {
    let urgent = realThreats[0];
    let bestT = Infinity;
    for (let i = 0; i < realThreats.length; i++) {
      const th = realThreats[i];
      const d = Math.hypot(obs.self.x - th.x, obs.self.y - th.y);
      const t = d / Math.max(1, Math.hypot(th.vx, th.vy));
      if (t < bestT) {
        bestT = t;
        urgent = th;
      }
    }
    const perpDirs = [
      [-urgent.uy, urgent.ux],
      [urgent.uy, -urgent.ux],
      [(-urgent.uy - urgent.ux) * 0.7071, (urgent.ux - urgent.uy) * 0.7071],
      [(urgent.uy - urgent.ux) * 0.7071, (-urgent.ux - urgent.uy) * 0.7071],
    ];
    for (let i = 0; i < perpDirs.length; i++) {
      const cx = perpDirs[i][0];
      const cy = perpDirs[i][1];
      const c = evaluateCandidateTrajectory(
        obs,
        threats,
        cx,
        cy,
        desX,
        desY,
        prevDirX,
        prevDirY,
        jukeX,
        jukeY,
      );
      if (c < bestCost) {
        bestCost = c;
        bestMx = cx;
        bestMy = cy;
      }
    }
  }

  const dodging = realThreats.length > 0 && baseDesCost - bestCost > 180;
  return {
    moveX: bestMx,
    moveY: bestMy,
    dodging,
    threatIds: realThreats.map((t) => t.id),
  };
}

// ============================================================================
// 6. Tactical Positioning & Peek-Cycle Controller
// ============================================================================

function getClassPreferredRange(
  tankClass: TankClassId,
  effRange: number,
  isFFA: boolean,
): { min: number; ideal: number; max: number } {
  if (!isFFA) {
    switch (tankClass) {
      case 'sniper':
        return { min: effRange * 0.46, ideal: effRange * 0.68, max: effRange * 0.90 };
      case 'heavy':
        return { min: effRange * 0.36, ideal: effRange * 0.56, max: effRange * 0.78 };
      case 'demolisher':
        return { min: effRange * 0.36, ideal: effRange * 0.58, max: effRange * 0.82 };
      case 'scout':
        return { min: effRange * 0.32, ideal: effRange * 0.54, max: effRange * 0.80 };
      case 'assault':
      default:
        return { min: effRange * 0.36, ideal: effRange * 0.56, max: effRange * 0.80 };
    }
  }
  switch (tankClass) {
    case 'sniper':
      return { min: effRange * 0.50, ideal: effRange * 0.72, max: effRange * 0.92 };
    case 'heavy':
      return { min: effRange * 0.40, ideal: effRange * 0.60, max: effRange * 0.82 };
    case 'demolisher':
      return { min: effRange * 0.38, ideal: effRange * 0.60, max: effRange * 0.82 };
    case 'scout':
      return { min: effRange * 0.34, ideal: effRange * 0.56, max: effRange * 0.82 };
    case 'assault':
    default:
      return { min: effRange * 0.36, ideal: effRange * 0.56, max: effRange * 0.80 };
  }
}

function hasWaterBetween(map: MapView, x0: number, y0: number, x1: number, y1: number): boolean {
  const steps = 8;
  const dx = (x1 - x0) / steps;
  const dy = (y1 - y0) / steps;
  for (let i = 1; i < steps; i++) {
    const c = clamp(Math.floor((x0 + dx * i) / map.tileSize), 0, map.cols - 1);
    const r = clamp(Math.floor((y0 + dy * i) / map.tileSize), 0, map.rows - 1);
    if (map.tiles[r * map.cols + c] === 'water') return true;
  }
  return false;
}

class OpusTankController implements TankController {
  private readonly rng: FastRng;
  private path: Vec2[] = [];
  private pathMapVersion = -1;
  private lastPathTick = -999;
  private lastGoalTick = -999;
  private goalX = 0;
  private goalY = 0;
  private hasGoal = false;
  private prevMoveX = 0;
  private prevMoveY = 0;
  private jukeSign = 1;
  private nextJukeTick = 0;
  private lastProgressTick = 0;
  private lastProgressX = 0;
  private lastProgressY = 0;
  private unstickTicks = 0;
  private unstickX = 0;
  private unstickY = 0;
  private readyIdleTicks = 0;
  private stateLabel = 'INIT';

  constructor(ctx: AlgorithmContext) {
    this.rng = new FastRng(ctx.seed);
    this.jukeSign = this.rng.next() < 0.5 ? 1 : -1;
    this.nextJukeTick = Math.floor(this.rng.range(16, 36));
  }

  update(obs: TankObservation, teamMemory: Map<string, unknown>): TankCommand {
    try {
      return this.updateInternal(obs, teamMemory);
    } catch {
      return this.safeFallback(obs);
    }
  }

  private safeFallback(obs: TankObservation): TankCommand {
    const { self, enemies } = obs;
    if (enemies.length === 0) {
      return { moveX: 0, moveY: 0, aimAngle: self.turretAngle, fire: false };
    }
    const e = enemies[0];
    const ang = Math.atan2(e.y - self.y, e.x - self.x);
    return { moveX: 0, moveY: 0, aimAngle: ang, fire: false };
  }

  private updateInternal(obs: TankObservation, teamMemory: Map<string, unknown>): TankCommand {
    const { self, enemies, map, dt } = obs;
    if (enemies.length === 0) {
      return {
        moveX: 0,
        moveY: 0,
        aimAngle: self.turretAngle,
        fire: false,
        debug: { stateLabel: 'VICTORY' },
      };
    }

    const bb = getOrUpdateBlackboard(obs, teamMemory);
    const sz = map.safeZone;

    // 1. Update periodic anti-lead juke sign
    if (obs.tick >= this.nextJukeTick) {
      this.jukeSign = -this.jukeSign;
      this.nextJukeTick = obs.tick + Math.floor(this.rng.range(18, 38));
    }

    // 2. Check stuck detector
    if (obs.tick - this.lastProgressTick >= 22) {
      const moved = Math.hypot(self.x - this.lastProgressX, self.y - this.lastProgressY);
      const triedMoving = Math.hypot(this.prevMoveX, this.prevMoveY) > 0.4;
      if (triedMoving && moved < 14) {
        this.path = [];
        this.lastPathTick = -999;
        this.unstickTicks = 16;
        const randAng = this.rng.range(-Math.PI, Math.PI);
        this.unstickX = Math.cos(randAng);
        this.unstickY = Math.sin(randAng);
      }
      this.lastProgressTick = obs.tick;
      this.lastProgressX = self.x;
      this.lastProgressY = self.y;
    }

    // 3. Preliminary Fire Control check (at current pos) to know if FF blocks us & who primary target is
    const prelimShot = evaluateFireControl(obs, bb, self.x, self.y, this.readyIdleTicks);

    // 4. Tactical Goal Selection (every 6 ticks, or when needed)
    const ffBlockingReady = prelimShot.ffBlocked && self.fireCooldown <= 0.20;
    const needGoalRefresh =
      !this.hasGoal ||
      obs.tick - this.lastGoalTick >= 6 ||
      Math.hypot(self.x - this.goalX, self.y - this.goalY) < 22 ||
      ffBlockingReady;

    if (needGoalRefresh) {
      this.lastGoalTick = obs.tick;
      this.selectTacticalGoal(obs, bb, prelimShot);
    }

    // 5. Compute desired movement vector via direct walk or weighted A*
    let desX = 0;
    let desY = 0;
    let breachWall: { x: number; y: number; dist: number } | null = null;

    if (this.unstickTicks > 0) {
      this.unstickTicks--;
      desX = this.unstickX;
      desY = this.unstickY;
    } else {
      const distToGoal = Math.hypot(this.goalX - self.x, this.goalY - self.y);
      if (distToGoal > 12) {
        if (isStraightWalkable(map, self.x, self.y, this.goalX, this.goalY, self.radius + 1)) {
          desX = (this.goalX - self.x) / distToGoal;
          desY = (this.goalY - self.y) / distToGoal;
          this.path = [{ x: this.goalX, y: this.goalY }];
        } else {
          // Use / refresh A* path
          const goalMoved =
            this.path.length === 0 ||
            Math.hypot(
              this.path[this.path.length - 1].x - this.goalX,
              this.path[this.path.length - 1].y - this.goalY,
            ) > 48;
          if (
            goalMoved ||
            this.pathMapVersion !== bb.mapVersion ||
            obs.tick - this.lastPathTick >= 20
          ) {
            this.lastPathTick = obs.tick;
            this.pathMapVersion = bb.mapVersion;
            const dangerCenters =
              bb.mode === 'HOLD_FFA' || bb.mode === 'ZONE' || bb.mode === 'SECURE'
                ? bb.enemyTeams.map((t) => ({ x: t.cx, y: t.cy, weight: 3.5 }))
                : [];
            const allowBreach = self.effectiveWallDamage >= 0.9 || self.tankClass === 'heavy' || self.tankClass === 'demolisher';
            this.path = findWeightedPath(
              map,
              self.x,
              self.y,
              this.goalX,
              this.goalY,
              self.effectiveWallDamage,
              self.effectiveFireCooldown,
              allowBreach,
              dangerCenters,
              680,
            );
          }

          // Advance & smooth waypoint following
          while (this.path.length > 1 && Math.hypot(this.path[0].x - self.x, this.path[0].y - self.y) < 24) {
            this.path.shift();
          }

          let targetWp = this.path[0] ?? { x: this.goalX, y: this.goalY };
          // Look ahead up to 3 waypoints for straight walkable shortcut
          const lookMax = Math.min(this.path.length - 1, 3);
          for (let k = lookMax; k >= 1; k--) {
            const wp = this.path[k];
            const wCol = clamp(Math.floor(wp.x / map.tileSize), 0, map.cols - 1);
            const wRow = clamp(Math.floor(wp.y / map.tileSize), 0, map.rows - 1);
            if (
              isPassable(map.tiles[wRow * map.cols + wCol]) &&
              isStraightWalkable(map, self.x, self.y, wp.x, wp.y, self.radius + 1)
            ) {
              targetWp = wp;
              break;
            }
          }

          // Check if an upcoming waypoint is a destructible wall we need to breach
          for (let k = 0; k < Math.min(this.path.length, 3); k++) {
            const wp = this.path[k];
            const wc = clamp(Math.floor(wp.x / map.tileSize), 0, map.cols - 1);
            const wr = clamp(Math.floor(wp.y / map.tileSize), 0, map.rows - 1);
            if (isDestructible(map.tiles[wr * map.cols + wc])) {
              const wd = Math.hypot(wp.x - self.x, wp.y - self.y);
              if (wd < Math.min(220, self.effectiveRange)) {
                breachWall = { x: wp.x, y: wp.y, dist: wd };
                break;
              }
            }
          }

          const wd = Math.hypot(targetWp.x - self.x, targetWp.y - self.y);
          if (wd > 1) {
            desX = (targetWp.x - self.x) / wd;
            desY = (targetWp.y - self.y) / wd;
          }
        }
      }
    }

    // If FF is blocking our ready shot, strongly bias movement perpendicular to open a firing lane!
    if (ffBlockingReady && prelimShot.blockingAlly) {
      const fx = Math.cos(prelimShot.aimAngle);
      const fy = Math.sin(prelimShot.aimAngle);
      const px = -fy;
      const py = fx;
      const allySide = (prelimShot.blockingAlly.x - self.x) * px + (prelimShot.blockingAlly.y - self.y) * py;
      const sideSign = allySide >= 0 ? -1 : 1;
      desX = desX * 0.25 + px * sideSign * 0.95;
      desY = desY * 0.25 + py * sideSign * 0.95;
      const len = Math.hypot(desX, desY);
      if (len > 1e-4) {
        desX /= len;
        desY /= len;
      }
      this.stateLabel = 'SIDESTEP_FF';
    }

    // Anti-lead juke perpendicular to nearest visible enemy
    let jukeX = 0;
    let jukeY = 0;
    if (prelimShot.target && prelimShot.dist < 620) {
      const toX = prelimShot.target.x - self.x;
      const toY = prelimShot.target.y - self.y;
      const d = Math.max(1, Math.hypot(toX, toY));
      jukeX = (-toY / d) * this.jukeSign;
      jukeY = (toX / d) * this.jukeSign;
    }

    // 6. Reaction Layer: Trajectory-Sampling Micro-Dodge
    const dodge = computeDodgeMove(
      obs,
      bb,
      desX,
      desY,
      this.prevMoveX,
      this.prevMoveY,
      jukeX,
      jukeY,
    );

    const moveX = dodge.moveX;
    const moveY = dodge.moveY;
    this.prevMoveX = moveX;
    this.prevMoveY = moveY;
    if (dodge.dodging) this.stateLabel = 'DODGE';

    // 7. Predict our EXACT post-move position on THIS tick (engine moves tank before spawning bullet!)
    const mag = Math.hypot(moveX, moveY);
    const nmx = mag > 1 ? moveX / mag : moveX;
    const nmy = mag > 1 ? moveY / mag : moveY;
    const tMult = getTerrainSpeedMult(
      map,
      self.x,
      self.y,
      obs.rules.balance.terrain.roadSpeedMult,
      obs.rules.balance.terrain.mudSpeedMult,
    );
    const nextPos = resolveCircleSlide(
      map,
      self.x + nmx * self.effectiveMoveSpeed * tMult * dt,
      self.y + nmy * self.effectiveMoveSpeed * tMult * dt,
      self.radius,
    );
    bb.plannedMoves.set(self.id, { x: nextPos.x, y: nextPos.y });

    // 8. Final Fire Control at exact post-move position
    const shot = evaluateFireControl(obs, bb, nextPos.x, nextPos.y, this.readyIdleTicks);
    let aimAngle = shot.aimAngle;
    let fire = shot.shouldFire;
    let aimPoint: Vec2 = { x: shot.aimX, y: shot.aimY };

    if (fire || self.fireCooldown > 0 || !shot.target || shot.dist > self.effectiveRange + 20) {
      this.readyIdleTicks = 0;
    } else if (!shot.ffBlocked) {
      this.readyIdleTicks++;
    }

    // Handle Wall Breach ONLY when immediately blocking our path (< 95px) and no good enemy shot
    let finalIsSplash = shot.isWallSplash;
    let finalShotDist = shot.dist;
    if (!fire && breachWall && breachWall.dist < 95 && (!shot.target || shot.dist > self.effectiveRange || shot.hitProb < 0.20)) {
      const bAng = Math.atan2(breachWall.y - nextPos.y, breachWall.x - nextPos.x);
      const nextTurret = rotateToward(self.turretAngle, bAng, self.effectiveTurretTurnSpeed * dt);
      const ff = checkStrictFF(obs, bb, nextPos.x, nextPos.y, nextTurret, breachWall.dist, true);
      aimAngle = bAng;
      aimPoint = { x: breachWall.x, y: breachWall.y };
      if (self.fireCooldown <= 0 && !ff.unsafe && Math.abs(angleDiff(nextTurret, bAng)) <= 0.14) {
        fire = true;
        finalIsSplash = self.effectiveSplashRadius > 0;
        finalShotDist = breachWall.dist;
        this.stateLabel = 'BREACH';
      }
    }

    // Final airtight FF safety gate along the EXACT firing angle the engine will execute this tick
    if (fire && obs.rules.friendlyFire) {
      const actualAngle = rotateToward(self.turretAngle, aimAngle, self.effectiveTurretTurnSpeed * dt);
      const finalFF = checkStrictFF(obs, bb, nextPos.x, nextPos.y, actualAngle, finalShotDist, finalIsSplash);
      if (finalFF.unsafe) {
        fire = false;
      }
    }

    // Register planned shot in TeamBlackboard for same-tick teammate bracketing & anti-overkill!
    if (fire && shot.target) {
      const actualAngle = rotateToward(self.turretAngle, aimAngle, self.effectiveTurretTurnSpeed * dt);
      bb.plannedShots.push({
        shooterId: self.id,
        targetId: shot.target.id,
        startX: nextPos.x,
        startY: nextPos.y,
        ux: Math.cos(actualAngle),
        uy: Math.sin(actualAngle),
        bulletSpeed: self.effectiveBulletSpeed,
        bulletRadius: self.effectiveBulletRadius,
        damage: shot.isWallSplash ? self.effectiveSplashDamage : self.effectiveDamage,
        impactDist: shot.dist,
        aimOffsetPerp: shot.aimOffsetPerp,
        eta: shot.eta,
        hitProb: shot.hitProb,
      });
    }

    // Urgent zone warning label
    if (sz.active && Math.hypot(self.x - sz.cx, self.y - sz.cy) > sz.currentRadius - 30) {
      this.stateLabel = 'ZONE_IN';
    }

    const debug: TankDebugOverlay = {
      stateLabel: `${bb.mode}:${this.stateLabel}`,
      path: this.path.length > 0 ? this.path : undefined,
      aimPoint,
      targetId: shot.target?.id,
      dodgeVector: dodge.dodging ? { x: moveX, y: moveY } : undefined,
      moveVector: { x: moveX, y: moveY },
      friendlyFireBlocked: shot.ffBlocked,
      threatBulletIds: dodge.threatIds.length > 0 ? dodge.threatIds : undefined,
    };

    return {
      moveX,
      moveY,
      aimAngle,
      fire,
      debug,
    };
  }

  private selectTacticalGoal(
    obs: TankObservation,
    bb: TeamBlackboard,
    prelimShot: ShotEvaluation,
  ): void {
    const { self, teammates, enemies, powerUps, map, rules } = obs;
    const sz = map.safeZone;
    const plannedR = getPlannedSafeRadius(map, obs.elapsedTime);

    // 1. Emergency Safe Zone Return
    if (sz.active && Math.hypot(self.x - sz.cx, self.y - sz.cy) > sz.currentRadius - 36) {
      const ang = Math.atan2(self.y - sz.cy, self.x - sz.cx);
      const targetR = Math.max(40, sz.currentRadius - 110);
      this.goalX = clamp(sz.cx + Math.cos(ang) * targetR, 64, map.width - 64);
      this.goalY = clamp(sz.cy + Math.sin(ang) * targetR, 64, map.height - 64);
      if (!isCirclePassable(map, this.goalX, this.goalY, self.radius + 2)) {
        this.goalX = bb.squadAnchor.x;
        this.goalY = bb.squadAnchor.y;
      }
      this.hasGoal = true;
      this.stateLabel = 'ZONE_IN';
      return;
    }

    // 2. Assigned Power-Up Claim
    const assignedPuId = bb.powerUpAssign.get(self.id);
    if (assignedPuId) {
      let pu: PowerUpView | null = null;
      for (let i = 0; i < powerUps.length; i++) {
        if (powerUps[i].id === assignedPuId) {
          pu = powerUps[i];
          break;
        }
      }
      if (pu) {
        const dPu = Math.hypot(pu.x - self.x, pu.y - self.y);
        const travelEta = dPu / Math.max(40, self.effectiveMoveSpeed);
        if (pu.ready || pu.spawnEta <= travelEta + 0.5) {
          this.goalX = pu.x;
          this.goalY = pu.y;
          this.hasGoal = true;
          this.stateLabel = 'POWERUP';
          return;
        }
      }
    }

    // 3. Identify primary combat reference enemy (focus target or nearest)
    let refEnemy: TankView | null = prelimShot.target;
    if (!refEnemy) {
      let minD = Infinity;
      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i];
        const d = Math.hypot(e.x - self.x, e.y - self.y);
        if (e.id === bb.focusTargetId && d < 780) {
          refEnemy = e;
          break;
        }
        if (d < minD) {
          minD = d;
          refEnemy = e;
        }
      }
    }

    const hpRatio = (self.hp + self.shield * 0.7) / Math.max(1, self.maxHp);
    const lowHp = hpRatio < (self.tankClass === 'heavy' ? 0.32 : 0.42);
    const reloadingHide =
      (self.tankClass === 'sniper' && self.fireCooldown > 0.38) ||
      (self.tankClass === 'demolisher' && self.fireCooldown > 0.38) ||
      (self.tankClass === 'heavy' && self.fireCooldown > 0.48 && hpRatio < 0.65);

    const rawRangeBand = getClassPreferredRange(self.tankClass, self.effectiveRange, bb.isFFA);
    // In small sudden-death circles, cap preferred standoff so we never back onto the poison rim!
    const zoneCap = sz.active && sz.currentRadius < 340 ? sz.currentRadius : Infinity;
    const rangeBand = {
      min: Math.min(rawRangeBand.min, zoneCap * 0.42),
      ideal: Math.min(rawRangeBand.ideal, zoneCap * 0.72),
      max: Math.min(rawRangeBand.max, zoneCap * 1.15),
    };

    // 4. Build local + tactical candidate positions
    const cands: Vec2[] = [
      { x: self.x, y: self.y },
      bb.squadAnchor,
    ];
    if (this.hasGoal) cands.push({ x: this.goalX, y: this.goalY });

    // Intermediate step candidates toward squadAnchor (prevents stalling behind distant walls)
    const dToAnchorNow = Math.hypot(bb.squadAnchor.x - self.x, bb.squadAnchor.y - self.y);
    if (dToAnchorNow > 160) {
      const aux = (bb.squadAnchor.x - self.x) / dToAnchorNow;
      const auy = (bb.squadAnchor.y - self.y) / dToAnchorNow;
      cands.push({ x: self.x + aux * 150, y: self.y + auy * 150 });
      if (dToAnchorNow > 300) {
        cands.push({ x: self.x + aux * 290, y: self.y + auy * 290 });
      }
    }

    // Local rings at 72px (peek/cover micro) and 175px (tactical reposition)
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * TWO_PI;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      cands.push({ x: self.x + ca * 72, y: self.y + sa * 72 });
      cands.push({ x: self.x + ca * 175, y: self.y + sa * 175 });
    }

    // Crossfire angular formation slots around refEnemy (spreads teammates across distinct angles!)
    if (refEnemy) {
      const baseAxis = Math.atan2(bb.allyCentroid.y - refEnemy.y, bb.allyCentroid.x - refEnemy.x);
      let slotAngles: number[];
      switch (self.tankClass) {
        case 'scout':
          slotAngles = [1.15, -1.15, 0.72, -0.72];
          break;
        case 'assault':
          slotAngles = [0.46, -0.25, 0.78];
          break;
        case 'demolisher':
          slotAngles = [-0.46, 0.25, -0.78];
          break;
        case 'heavy':
          slotAngles = [0.12, -0.12, 0.38];
          break;
        case 'sniper':
        default:
          slotAngles = [0, 0.35, -0.35];
          break;
      }
      for (let i = 0; i < slotAngles.length; i++) {
        const a = baseAxis + slotAngles[i];
        cands.push({
          x: refEnemy.x + Math.cos(a) * rangeBand.ideal,
          y: refEnemy.y + Math.sin(a) * rangeBand.ideal,
        });
      }
    }

    // Pre-filter nearby enemies (within 1000px) for fast candidate scoring
    const nearEnemies: Array<{ e: TankView; range: number; dps: number }> = [];
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      if (Math.hypot(e.x - self.x, e.y - self.y) < 1020) {
        const st = rules.balance.classes[e.tankClass];
        nearEnemies.push({
          e,
          range: st.bulletRange,
          dps: st.bulletDamage / Math.max(0.15, st.fireCooldown),
        });
      }
    }

    let bestX = bb.squadAnchor.x;
    let bestY = bb.squadAnchor.y;
    let bestScore = -1e9;
    const wantPeek = !lowHp && !reloadingHide && bb.mode !== 'SECURE';

    for (let i = 0; i < cands.length; i++) {
      const px = clamp(cands[i].x, 42, map.width - 42);
      const py = clamp(cands[i].y, 42, map.height - 42);
      if (!isCirclePassable(map, px, py, self.radius + 1.5)) continue;

      let sc = 0;

      // Safe zone adherence
      if (Number.isFinite(plannedR)) {
        const zd = Math.hypot(px - sz.cx, py - sz.cy);
        if (zd > plannedR) sc -= 350 + (zd - plannedR) * 2.2;
      }

      // Terrain speed quality
      const col = clamp(Math.floor(px / map.tileSize), 0, map.cols - 1);
      const row = clamp(Math.floor(py / map.tileSize), 0, map.rows - 1);
      const tk = map.tiles[row * map.cols + col];
      if (tk === 'road') sc += 18;
      else if (tk === 'mud') sc -= 46;

      // Exposure & Line-of-Sight scoring (fixed Sniper out-range bug!)
      let exposure = 0;
      let enemiesSeeingMe = 0;
      let canHitRef = false;
      let minEnemyD = Infinity;

      for (let j = 0; j < nearEnemies.length; j++) {
        const ne = nearEnemies[j];
        const d = Math.hypot(ne.e.x - px, ne.e.y - py);
        if (d < minEnemyD) minEnemyD = d;
        const enemyCanReach = d <= ne.range + 45;
        const iCanHitRef = refEnemy !== null && ne.e.id === refEnemy.id && d <= self.effectiveRange + 10;
        if (enemyCanReach || iCanHitRef) {
          const los = traceBulletRay(map, px, py, ne.e.x, ne.e.y, 3.5);
          if (!los.blocked) {
            if (enemyCanReach) {
              enemiesSeeingMe++;
              const readyW = ne.e.fireCooldown <= 0.35 ? 1.45 : 0.55;
              const closeW = d < 240 ? 1.55 : 1.0;
              exposure += ne.dps * readyW * closeW;
            }
            if (iCanHitRef) {
              canHitRef = true;
            }
          }
        }
      }

      // Heavy & Demolisher are slow -> extra penalty for standing in 2+ enemy crossfire!
      const multiExposurePenalty = self.tankClass === 'heavy' || self.tankClass === 'demolisher' ? 115 : 75;

      if (lowHp || reloadingHide || bb.mode === 'SECURE') {
        sc -= exposure * 3.4;
        if (enemiesSeeingMe === 0) sc += 95;
        if (minEnemyD < 260) sc -= (260 - minEnemyD) * 0.85;
      } else {
        sc -= exposure * (bb.mode === 'HOLD_FFA' ? 2.4 : 1.30);
        if (enemiesSeeingMe >= 2) sc -= (enemiesSeeingMe - 1) * multiExposurePenalty;
        if (wantPeek && canHitRef) {
          // Huge bonus when WE can shoot target while target CANNOT even reach us (Sniper out-range)!
          sc += bb.mode === 'HOLD_FFA' ? 56 : enemiesSeeingMe === 0 ? 155 : 102;
        }
      }

      // Preferred range to primary target
      if (refEnemy && bb.mode !== 'HOLD_FFA' && bb.mode !== 'ZONE' && bb.mode !== 'SECURE') {
        const dRef = Math.hypot(refEnemy.x - px, refEnemy.y - py);
        if (dRef < rangeBand.min) {
          sc -= (rangeBand.min - dRef) * (self.tankClass === 'sniper' ? 1.0 : self.tankClass === 'heavy' ? 0.65 : 0.45);
        } else if (dRef > rangeBand.max) {
          sc -= (dRef - rangeBand.max) * 0.38;
        } else {
          sc += 38;
        }

        // Sniper loves shooting across water!
        if (self.tankClass === 'sniper' && canHitRef && hasWaterBetween(map, px, py, refEnemy.x, refEnemy.y)) {
          sc += 72;
        }

        // Crossfire flanking bonus for Scout / Assault / Demolisher
        if ((self.tankClass === 'scout' || self.tankClass === 'assault') && dRef < self.effectiveRange + 90) {
          const ax = bb.allyCentroid.x - refEnemy.x;
          const ay = bb.allyCentroid.y - refEnemy.y;
          const bx = px - refEnemy.x;
          const by = py - refEnemy.y;
          const la = Math.hypot(ax, ay);
          const lb = Math.hypot(bx, by);
          if (la > 20 && lb > 20) {
            const cosFlank = (ax * bx + ay * by) / (la * lb);
            sc += (1 - Math.abs(cosFlank)) * (self.tankClass === 'scout' ? 58 : 26);
          }
        }
      }

      // Demolisher likes nearby walls for peek/splash play
      if (self.tankClass === 'demolisher') {
        const cov = countCoverNear(map, px, py, 2);
        sc += Math.min(cov, 6) * 7;
      }

      // Squad cohesion (balanced: cohesive enough to support, spaced enough to dodge & avoid splash!)
      const dAnchor = Math.hypot(px - bb.squadAnchor.x, py - bb.squadAnchor.y);
      const leash = !bb.isFFA
        ? self.tankClass === 'scout'
          ? 275
          : self.tankClass === 'sniper'
            ? 290
            : 205
        : bb.mode === 'HOLD_FFA' || bb.mode === 'ZONE' || bb.mode === 'SECURE'
          ? 205
          : self.tankClass === 'scout'
            ? 340
            : self.tankClass === 'sniper'
              ? 320
              : 235;
      if (dAnchor > leash) {
        const pullW = !bb.isFFA ? 0.34 : bb.mode === 'HOLD_FFA' || bb.mode === 'ZONE' ? 0.45 : 0.25;
        sc -= (dAnchor - leash) * pullW;
      }

      // Anti-Isolation: prevent solo 1v3+ feeding without causing teammate clumping!
      if (teammates.length > 0) {
        let localEnemies = 0;
        for (let j = 0; j < nearEnemies.length; j++) {
          if (Math.hypot(nearEnemies[j].e.x - px, nearEnemies[j].e.y - py) < 320) localEnemies++;
        }
        let localAllies = 1;
        for (let t = 0; t < teammates.length; t++) {
          if (Math.hypot(teammates[t].x - px, teammates[t].y - py) < 260) localAllies++;
        }
        if (localEnemies >= localAllies + 1) {
          sc -= (localEnemies - localAllies) * (bb.isFFA ? 115 : 120);
        }
      }

      // Sniper stays behind squad center in PUSH
      if (refEnemy && teammates.length > 0 && bb.mode === 'PUSH') {
        const dTeamToE = Math.hypot(bb.allyCentroid.x - refEnemy.x, bb.allyCentroid.y - refEnemy.y);
        const dMeToE = Math.hypot(px - refEnemy.x, py - refEnemy.y);
        if (self.tankClass === 'sniper' && dMeToE > dTeamToE + 45) sc += 32;
      }

      // Anti-clumping (86px prevents multi-splash & preserves wide dodge corridors!)
      for (let t = 0; t < teammates.length; t++) {
        const tm = teammates[t];
        const dTm = Math.hypot(px - tm.x, py - tm.y);
        if (dTm < 86) {
          sc -= (86 - dTm) * 1.55;
        }
        if (obs.rules.friendlyFire && dTm < 220) {
          const tx = Math.cos(tm.turretAngle);
          const ty = Math.sin(tm.turretAngle);
          const proj = (px - tm.x) * tx + (py - tm.y) * ty;
          if (proj > 8 && proj < 210) {
            const perpD = Math.abs((px - tm.x) * -ty + (py - tm.y) * tx);
            if (perpD < self.radius + 20) {
              sc -= 85;
            }
          }
        }
      }

      // Mobility / escape-exit quality (avoid cramped 3-wall dead ends!)
      let exits = 0;
      if (isPassable(getTile(map, col + 1, row))) exits++;
      if (isPassable(getTile(map, col - 1, row))) exits++;
      if (isPassable(getTile(map, col, row + 1))) exits++;
      if (isPassable(getTile(map, col, row - 1))) exits++;
      if (exits <= 1) sc -= 55;
      else if (exits === 2) sc -= 12;

      // Travel distance & continuity hysteresis
      const dSelf = Math.hypot(px - self.x, py - self.y);
      sc -= dSelf * 0.08;
      if (this.hasGoal && Math.hypot(px - this.goalX, py - this.goalY) < 40) {
        sc += 22;
      }

      if (sc > bestScore) {
        bestScore = sc;
        bestX = px;
        bestY = py;
      }
    }

    this.goalX = bestX;
    this.goalY = bestY;
    this.hasGoal = true;
    this.stateLabel = lowHp ? 'RETREAT' : reloadingHide ? 'PEEK_HIDE' : wantPeek ? 'ENGAGE' : 'HOLD';
  }
}

// ============================================================================
// 7. Exported Algorithm Plugin
// ============================================================================

export const opusBotAlgorithm: TankAlgorithm = {
  meta: {
    id: 'opus',
    name: 'Opus 坦克',
    shortLabel: 'OPUS',
    version: '1.0.0',
    author: 'Opus Tactical AI',
    description:
      '逃逸区间瞄准与协同夹叉火力、爆破穿墙溅射、逐帧轨迹躲弹、混战秃鹫策略与严格零误伤火控。',
    badgeColor: '#e11d48',
  },
  createController(ctx) {
    return new OpusTankController(ctx);
  },
};
