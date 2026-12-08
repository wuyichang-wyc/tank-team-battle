import type { MapView, TankView, TileKind, Vec2 } from './sdk';

export function wrapAngle(a: number): number {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

export function angleDiff(from: number, to: number): number {
  return wrapAngle(to - from);
}

export function dist(ax: number, ay: number, bx: number, by: number): number {
  return Math.hypot(bx - ax, by - ay);
}

export function normalize(x: number, y: number): Vec2 {
  const len = Math.hypot(x, y);
  if (len <= 1e-6) return { x: 0, y: 0 };
  return { x: x / len, y: y / len };
}

export function isPassableTile(kind: TileKind): boolean {
  return kind === 'empty' || kind === 'road' || kind === 'mud';
}

export function isDestructibleTile(kind: TileKind): boolean {
  return kind === 'brick' || kind === 'reinforced';
}

export function isBulletBlockingTile(kind: TileKind): boolean {
  return kind === 'brick' || kind === 'reinforced' || kind === 'steel';
}

export function getTileAt(map: MapView, col: number, row: number): TileKind {
  if (col < 0 || col >= map.cols || row < 0 || row >= map.rows) return 'steel';
  return map.tiles[row * map.cols + col];
}

export function getTileHpAt(map: MapView, col: number, row: number): number {
  if (col < 0 || col >= map.cols || row < 0 || row >= map.rows) return Infinity;
  return map.tileHp[row * map.cols + col];
}

export function worldToTile(map: MapView, x: number, y: number): { col: number; row: number } {
  return {
    col: Math.max(0, Math.min(map.cols - 1, Math.floor(x / map.tileSize))),
    row: Math.max(0, Math.min(map.rows - 1, Math.floor(y / map.tileSize))),
  };
}

export function tileCenter(map: MapView, col: number, row: number): Vec2 {
  return {
    x: (col + 0.5) * map.tileSize,
    y: (row + 0.5) * map.tileSize,
  };
}

export function isCircleWalkable(map: MapView, x: number, y: number, radius: number): boolean {
  if (x - radius < 0 || x + radius > map.width || y - radius < 0 || y + radius > map.height) {
    return false;
  }
  const minCol = Math.max(0, Math.floor((x - radius) / map.tileSize));
  const maxCol = Math.min(map.cols - 1, Math.floor((x + radius) / map.tileSize));
  const minRow = Math.max(0, Math.floor((y - radius) / map.tileSize));
  const maxRow = Math.min(map.rows - 1, Math.floor((y + radius) / map.tileSize));
  const rSq = radius * radius;

  for (let row = minRow; row <= maxRow; row++) {
    for (let col = minCol; col <= maxCol; col++) {
      if (isPassableTile(map.tiles[row * map.cols + col])) continue;
      const rx0 = col * map.tileSize;
      const ry0 = row * map.tileSize;
      const cx = Math.max(rx0, Math.min(x, rx0 + map.tileSize));
      const cy = Math.max(ry0, Math.min(y, ry0 + map.tileSize));
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy < rSq) return false;
    }
  }
  return true;
}

export interface WallRayResult {
  blocked: boolean;
  hitKind: TileKind;
  hitCol: number;
  hitRow: number;
  hitX: number;
  hitY: number;
  distance: number;
}

/**
 * Raycasts from (x0, y0) to (x1, y1) against bullet-blocking terrain (steel, brick, reinforced).
 * Water does NOT block bullets.
 */
export function raycastBulletWalls(
  map: MapView,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  bulletRadius = 3,
): WallRayResult {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const totalDist = Math.hypot(dx, dy);
  if (totalDist < 1) {
    return { blocked: false, hitKind: 'empty', hitCol: -1, hitRow: -1, hitX: x1, hitY: y1, distance: 0 };
  }

  const step = 6;
  const steps = Math.max(1, Math.ceil(totalDist / step));
  const rSq = bulletRadius * bulletRadius;

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const sx = x0 + dx * t;
    const sy = y0 + dy * t;
    if (sx < 0 || sx >= map.width || sy < 0 || sy >= map.height) {
      return {
        blocked: true,
        hitKind: 'steel',
        hitCol: -1,
        hitRow: -1,
        hitX: Math.max(0, Math.min(map.width, sx)),
        hitY: Math.max(0, Math.min(map.height, sy)),
        distance: totalDist * t,
      };
    }

    const minCol = Math.max(0, Math.floor((sx - bulletRadius) / map.tileSize));
    const maxCol = Math.min(map.cols - 1, Math.floor((sx + bulletRadius) / map.tileSize));
    const minRow = Math.max(0, Math.floor((sy - bulletRadius) / map.tileSize));
    const maxRow = Math.min(map.rows - 1, Math.floor((sy + bulletRadius) / map.tileSize));

    for (let row = minRow; row <= maxRow; row++) {
      for (let col = minCol; col <= maxCol; col++) {
        const kind = map.tiles[row * map.cols + col];
        if (!isBulletBlockingTile(kind)) continue;
        const rx0 = col * map.tileSize;
        const ry0 = row * map.tileSize;
        const cx = Math.max(rx0, Math.min(sx, rx0 + map.tileSize));
        const cy = Math.max(ry0, Math.min(sy, ry0 + map.tileSize));
        const ddx = sx - cx;
        const ddy = sy - cy;
        if (ddx * ddx + ddy * ddy <= rSq) {
          return {
            blocked: true,
            hitKind: kind,
            hitCol: col,
            hitRow: row,
            hitX: sx,
            hitY: sy,
            distance: totalDist * t,
          };
        }
      }
    }
  }

  return {
    blocked: false,
    hitKind: 'empty',
    hitCol: -1,
    hitRow: -1,
    hitX: x1,
    hitY: y1,
    distance: totalDist,
  };
}

/**
 * Analytically solves lead-target intercept point for a moving target.
 */
export function computeLeadAim(
  shooterX: number,
  shooterY: number,
  targetX: number,
  targetY: number,
  targetVx: number,
  targetVy: number,
  bulletSpeed: number,
  maxLeadTime = 1.4,
): { x: number; y: number; angle: number; timeToHit: number } {
  const rx = targetX - shooterX;
  const ry = targetY - shooterY;
  const a = targetVx * targetVx + targetVy * targetVy - bulletSpeed * bulletSpeed;
  const b = 2 * (rx * targetVx + ry * targetVy);
  const c = rx * rx + ry * ry;

  let t = 0;
  if (Math.abs(a) < 1e-4) {
    t = Math.abs(b) > 1e-4 ? Math.max(0, -c / b) : Math.hypot(rx, ry) / Math.max(1, bulletSpeed);
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const sqrtD = Math.sqrt(disc);
      const t1 = (-b - sqrtD) / (2 * a);
      const t2 = (-b + sqrtD) / (2 * a);
      if (t1 > 0 && t2 > 0) t = Math.min(t1, t2);
      else if (t1 > 0) t = t1;
      else if (t2 > 0) t = t2;
    } else {
      t = Math.hypot(rx, ry) / Math.max(1, bulletSpeed);
    }
  }

  t = Math.max(0, Math.min(maxLeadTime, t));
  const px = targetX + targetVx * t;
  const py = targetY + targetVy * t;
  return {
    x: px,
    y: py,
    angle: Math.atan2(py - shooterY, px - shooterX),
    timeToHit: t,
  };
}

export interface FriendlyFireCheckResult {
  unsafe: boolean;
  blockingAlly: TankView | null;
  impactX: number;
  impactY: number;
}

/**
 * Checks whether firing along `fireAngle` risks hitting or splashing any teammate
 * (evaluating current AND short-term predicted teammate positions).
 */
export function checkFriendlyFireRisk(
  shooterX: number,
  shooterY: number,
  fireAngle: number,
  bulletSpeed: number,
  bulletRadius: number,
  maxDist: number,
  splashRadius: number,
  teammates: ReadonlyArray<TankView>,
  map: MapView,
  safetyMargin = 9,
  predictMotion = true,
): FriendlyFireCheckResult {
  const dx = Math.cos(fireAngle);
  const dy = Math.sin(fireAngle);
  const endX = shooterX + dx * maxDist;
  const endY = shooterY + dy * maxDist;

  const wallRay = raycastBulletWalls(map, shooterX, shooterY, endX, endY, bulletRadius);
  const effectiveDist = wallRay.blocked ? wallRay.distance : maxDist;
  const impactX = shooterX + dx * effectiveDist;
  const impactY = shooterY + dy * effectiveDist;

  for (const ally of teammates) {
    if (!ally.alive) continue;

    // 1. Check ray corridor against ally at current position and predicted arrival time
    const toAllyX = ally.x - shooterX;
    const toAllyY = ally.y - shooterY;
    const alongNow = toAllyX * dx + toAllyY * dy;
    const approxTime = Math.max(0, Math.min(0.85, alongNow / Math.max(1, bulletSpeed)));

    const sampleTimes = predictMotion ? [0, approxTime * 0.5, approxTime, approxTime + 0.16] : [0];
    const corridorR = ally.radius + bulletRadius + safetyMargin;

    for (const st of sampleTimes) {
      const ax = ally.x + ally.vx * st;
      const ay = ally.y + ally.vy * st;
      const rx = ax - shooterX;
      const ry = ay - shooterY;
      const proj = rx * dx + ry * dy;

      if (proj >= -ally.radius && proj <= effectiveDist + ally.radius + safetyMargin) {
        const clampedProj = Math.max(0, Math.min(effectiveDist, proj));
        const cx = shooterX + dx * clampedProj;
        const cy = shooterY + dy * clampedProj;
        if (Math.hypot(ax - cx, ay - cy) <= corridorR) {
          return { unsafe: true, blockingAlly: ally, impactX, impactY };
        }
      }

      // 2. If weapon has splash explosion, verify impact blast zone won't touch ally
      if (splashRadius > 0) {
        if (Math.hypot(ax - impactX, ay - impactY) <= splashRadius + ally.radius + safetyMargin) {
          return { unsafe: true, blockingAlly: ally, impactX, impactY };
        }
      }
    }
  }

  return { unsafe: false, blockingAlly: null, impactX, impactY };
}

export interface AStarNodeCostFn {
  (kind: TileKind, col: number, row: number, hp: number): number;
}

/**
 * Fast 8-directional weighted A* on the map tile grid.
 * Prevents diagonal corner clipping when either orthogonal neighbor is impassable.
 */
export function findTacticalPath(
  map: MapView,
  startX: number,
  startY: number,
  goalX: number,
  goalY: number,
  tileCost: AStarNodeCostFn,
  maxExpanded = 900,
): Vec2[] {
  const s = worldToTile(map, startX, startY);
  const g = worldToTile(map, goalX, goalY);
  if (s.col === g.col && s.row === g.row) {
    return [{ x: goalX, y: goalY }];
  }

  const total = map.cols * map.rows;
  const gScore = new Float32Array(total);
  gScore.fill(Infinity);
  const cameFrom = new Int32Array(total);
  cameFrom.fill(-1);
  const closed = new Uint8Array(total);

  // Binary min-heap of [idx, fScore]
  const heapIdx: number[] = [];
  const heapF: number[] = [];

  const push = (idx: number, f: number) => {
    let i = heapIdx.length;
    heapIdx.push(idx);
    heapF.push(f);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapF[p] <= heapF[i]) break;
      [heapIdx[p], heapIdx[i]] = [heapIdx[i], heapIdx[p]];
      [heapF[p], heapF[i]] = [heapF[i], heapF[p]];
      i = p;
    }
  };

  const pop = (): number => {
    const top = heapIdx[0];
    const lastIdx = heapIdx.pop()!;
    const lastF = heapF.pop()!;
    if (heapIdx.length > 0) {
      heapIdx[0] = lastIdx;
      heapF[0] = lastF;
      let i = 0;
      const n = heapIdx.length;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let smallest = i;
        if (l < n && heapF[l] < heapF[smallest]) smallest = l;
        if (r < n && heapF[r] < heapF[smallest]) smallest = r;
        if (smallest === i) break;
        [heapIdx[i], heapIdx[smallest]] = [heapIdx[smallest], heapIdx[i]];
        [heapF[i], heapF[smallest]] = [heapF[smallest], heapF[i]];
        i = smallest;
      }
    }
    return top;
  };

  const startIdx = s.row * map.cols + s.col;
  const goalIdx = g.row * map.cols + g.col;
  gScore[startIdx] = 0;

  const heuristic = (c: number, r: number) => {
    const dc = Math.abs(c - g.col);
    const dr = Math.abs(r - g.row);
    return (dc + dr + (Math.SQRT2 - 2) * Math.min(dc, dr)) * 0.78;
  };

  push(startIdx, heuristic(s.col, s.row));

  const dirs = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
    [1, 1, Math.SQRT2],
    [1, -1, Math.SQRT2],
    [-1, 1, Math.SQRT2],
    [-1, -1, Math.SQRT2],
  ];

  let bestClosestIdx = startIdx;
  let bestClosestH = heuristic(s.col, s.row);
  let expanded = 0;

  while (heapIdx.length > 0 && expanded < maxExpanded) {
    const cur = pop();
    if (closed[cur]) continue;
    closed[cur] = 1;
    expanded++;

    if (cur === goalIdx) {
      bestClosestIdx = cur;
      break;
    }

    const cr = Math.floor(cur / map.cols);
    const cc = cur % map.cols;
    const ch = heuristic(cc, cr);
    if (ch < bestClosestH) {
      bestClosestH = ch;
      bestClosestIdx = cur;
    }

    const curG = gScore[cur];

    for (let d = 0; d < dirs.length; d++) {
      const dc = dirs[d][0];
      const dr = dirs[d][1];
      const stepScale = dirs[d][2];
      const nc = cc + dc;
      const nr = cr + dr;
      if (nc < 0 || nc >= map.cols || nr < 0 || nr >= map.rows) continue;

      const nIdx = nr * map.cols + nc;
      if (closed[nIdx]) continue;

      const nKind = map.tiles[nIdx];
      const nHp = map.tileHp[nIdx];
      const cCost = nIdx === goalIdx && isPassableTile(nKind) ? 1 : tileCost(nKind, nc, nr, nHp);
      if (!Number.isFinite(cCost)) continue;

      // Prevent diagonal corner clipping through solid or breakable corner tiles
      if (dc !== 0 && dr !== 0) {
        const adj1 = map.tiles[cr * map.cols + nc];
        const adj2 = map.tiles[nr * map.cols + cc];
        if (!isPassableTile(adj1) || !isPassableTile(adj2)) continue;
      }

      const tentative = curG + cCost * stepScale;
      if (tentative < gScore[nIdx]) {
        gScore[nIdx] = tentative;
        cameFrom[nIdx] = cur;
        push(nIdx, tentative + heuristic(nc, nr));
      }
    }
  }

  // Reconstruct path
  const rev: Vec2[] = [];
  let cur = bestClosestIdx;
  while (cur !== -1 && cur !== startIdx) {
    const r = Math.floor(cur / map.cols);
    const c = cur % map.cols;
    rev.push(tileCenter(map, c, r));
    cur = cameFrom[cur];
  }
  rev.reverse();
  if (bestClosestIdx === goalIdx && rev.length > 0) {
    rev[rev.length - 1] = { x: goalX, y: goalY };
  }
  return rev;
}
