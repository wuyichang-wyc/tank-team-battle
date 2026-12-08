import type { TerrainBalanceConfig, TileKind, Vec2 } from './types';

export function isTileSolidForTank(kind: TileKind): boolean {
  return kind === 'brick' || kind === 'reinforced' || kind === 'steel' || kind === 'water';
}

export function isTileSolidForBullet(kind: TileKind): boolean {
  return kind === 'brick' || kind === 'reinforced' || kind === 'steel';
}

export function isTileDestructible(kind: TileKind): boolean {
  return kind === 'brick' || kind === 'reinforced';
}

export interface BulletWallHit {
  hit: boolean;
  col: number;
  row: number;
  x: number;
  y: number;
  tileKind: TileKind;
}

export class MapGrid {
  readonly cols: number;
  readonly rows: number;
  readonly tileSize: number;
  readonly width: number;
  readonly height: number;
  readonly tiles: TileKind[];
  readonly tileHp: number[];
  readonly terrain: TerrainBalanceConfig;
  private version = 0;

  constructor(
    cols: number,
    rows: number,
    tileSize: number,
    initialTiles: ReadonlyArray<TileKind>,
    terrain: TerrainBalanceConfig,
  ) {
    this.cols = cols;
    this.rows = rows;
    this.tileSize = tileSize;
    this.width = cols * tileSize;
    this.height = rows * tileSize;
    this.terrain = { ...terrain };
    this.tiles = [...initialTiles];
    this.tileHp = this.tiles.map((t) => {
      if (t === 'brick') return terrain.brickHp;
      if (t === 'reinforced') return terrain.reinforcedHp;
      if (t === 'steel') return Infinity;
      return 0;
    });
  }

  getVersion(): number {
    return this.version;
  }

  inBounds(col: number, row: number): boolean {
    return col >= 0 && col < this.cols && row >= 0 && row < this.rows;
  }

  index(col: number, row: number): number {
    return row * this.cols + col;
  }

  get(col: number, row: number): TileKind {
    if (!this.inBounds(col, row)) return 'steel';
    return this.tiles[row * this.cols + col];
  }

  getHp(col: number, row: number): number {
    if (!this.inBounds(col, row)) return Infinity;
    return this.tileHp[row * this.cols + col];
  }

  worldToTile(x: number, y: number): { col: number; row: number } {
    return {
      col: Math.floor(x / this.tileSize),
      row: Math.floor(y / this.tileSize),
    };
  }

  tileToWorldCenter(col: number, row: number): Vec2 {
    return {
      x: (col + 0.5) * this.tileSize,
      y: (row + 0.5) * this.tileSize,
    };
  }

  getSpeedMultiplierAt(x: number, y: number): number {
    const { col, row } = this.worldToTile(x, y);
    const kind = this.get(col, row);
    if (kind === 'road') return this.terrain.roadSpeedMult;
    if (kind === 'mud') return this.terrain.mudSpeedMult;
    return 1.0;
  }

  isCircleBlocked(x: number, y: number, radius: number): boolean {
    if (x - radius < 0 || x + radius > this.width || y - radius < 0 || y + radius > this.height) {
      return true;
    }
    const minCol = Math.max(0, Math.floor((x - radius) / this.tileSize));
    const maxCol = Math.min(this.cols - 1, Math.floor((x + radius) / this.tileSize));
    const minRow = Math.max(0, Math.floor((y - radius) / this.tileSize));
    const maxRow = Math.min(this.rows - 1, Math.floor((y + radius) / this.tileSize));

    const rSq = radius * radius;
    for (let row = minRow; row <= maxRow; row++) {
      for (let col = minCol; col <= maxCol; col++) {
        if (!isTileSolidForTank(this.tiles[row * this.cols + col])) continue;
        const rx0 = col * this.tileSize;
        const ry0 = row * this.tileSize;
        const cx = Math.max(rx0, Math.min(x, rx0 + this.tileSize));
        const cy = Math.max(ry0, Math.min(y, ry0 + this.tileSize));
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy < rSq - 1e-4) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Resolves circle vs world bounds and solid terrain AABBs with smooth corner sliding.
   */
  resolveCirclePosition(x: number, y: number, radius: number): { x: number; y: number; collided: boolean } {
    let px = Math.max(radius, Math.min(this.width - radius, x));
    let py = Math.max(radius, Math.min(this.height - radius, y));
    let collided = px !== x || py !== y;

    const rSq = radius * radius;
    for (let iter = 0; iter < 3; iter++) {
      let pushed = false;
      const minCol = Math.max(0, Math.floor((px - radius) / this.tileSize));
      const maxCol = Math.min(this.cols - 1, Math.floor((px + radius) / this.tileSize));
      const minRow = Math.max(0, Math.floor((py - radius) / this.tileSize));
      const maxRow = Math.min(this.rows - 1, Math.floor((py + radius) / this.tileSize));

      for (let row = minRow; row <= maxRow; row++) {
        for (let col = minCol; col <= maxCol; col++) {
          if (!isTileSolidForTank(this.tiles[row * this.cols + col])) continue;
          const rx0 = col * this.tileSize;
          const ry0 = row * this.tileSize;
          const rx1 = rx0 + this.tileSize;
          const ry1 = ry0 + this.tileSize;

          const cx = Math.max(rx0, Math.min(px, rx1));
          const cy = Math.max(ry0, Math.min(py, ry1));
          const dx = px - cx;
          const dy = py - cy;
          const distSq = dx * dx + dy * dy;

          if (distSq < rSq) {
            collided = true;
            pushed = true;
            if (distSq > 1e-6) {
              const dist = Math.sqrt(distSq);
              const overlap = radius - dist + 0.01;
              px += (dx / dist) * overlap;
              py += (dy / dist) * overlap;
            } else {
              // Circle center inside tile: eject via nearest edge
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
   * Sweeps a moving circular bullet from (x0, y0) to (x1, y1) against bullet-solid tiles.
   */
  traceBulletSegment(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    radius: number,
  ): BulletWallHit {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dist = Math.hypot(dx, dy);
    const stepSize = Math.max(2, Math.min(4, radius));
    const steps = Math.max(1, Math.ceil(dist / stepSize));

    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const sx = x0 + dx * t;
      const sy = y0 + dy * t;

      if (sx < 0 || sx >= this.width || sy < 0 || sy >= this.height) {
        return {
          hit: true,
          col: -1,
          row: -1,
          x: Math.max(0, Math.min(this.width, sx)),
          y: Math.max(0, Math.min(this.height, sy)),
          tileKind: 'steel',
        };
      }

      const minCol = Math.max(0, Math.floor((sx - radius) / this.tileSize));
      const maxCol = Math.min(this.cols - 1, Math.floor((sx + radius) / this.tileSize));
      const minRow = Math.max(0, Math.floor((sy - radius) / this.tileSize));
      const maxRow = Math.min(this.rows - 1, Math.floor((sy + radius) / this.tileSize));
      const rSq = radius * radius;

      for (let row = minRow; row <= maxRow; row++) {
        for (let col = minCol; col <= maxCol; col++) {
          const kind = this.tiles[row * this.cols + col];
          if (!isTileSolidForBullet(kind)) continue;
          const rx0 = col * this.tileSize;
          const ry0 = row * this.tileSize;
          const cx = Math.max(rx0, Math.min(sx, rx0 + this.tileSize));
          const cy = Math.max(ry0, Math.min(sy, ry0 + this.tileSize));
          const bdx = sx - cx;
          const bdy = sy - cy;
          if (bdx * bdx + bdy * bdy <= rSq) {
            return { hit: true, col, row, x: sx, y: sy, tileKind: kind };
          }
        }
      }
    }

    return { hit: false, col: -1, row: -1, x: x1, y: y1, tileKind: 'empty' };
  }

  /**
   * Damages a destructible tile; returns true if destroyed.
   */
  damageTile(col: number, row: number, wallDamage: number): { damaged: boolean; destroyed: boolean; kind: TileKind } {
    if (!this.inBounds(col, row)) {
      return { damaged: false, destroyed: false, kind: 'steel' };
    }
    const idx = row * this.cols + col;
    const kind = this.tiles[idx];
    if (!isTileDestructible(kind)) {
      return { damaged: false, destroyed: false, kind };
    }
    this.tileHp[idx] -= wallDamage;
    if (this.tileHp[idx] <= 0.001) {
      this.tiles[idx] = 'empty';
      this.tileHp[idx] = 0;
      this.version++;
      return { damaged: true, destroyed: true, kind };
    }
    return { damaged: true, destroyed: false, kind };
  }

  /**
   * Applies splash wall damage to all destructible tiles overlapping a blast circle.
   */
  damageTilesInRadius(
    cx: number,
    cy: number,
    radius: number,
    wallDamage: number,
  ): Array<{ col: number; row: number; kind: TileKind; destroyed: boolean }> {
    const results: Array<{ col: number; row: number; kind: TileKind; destroyed: boolean }> = [];
    const minCol = Math.max(0, Math.floor((cx - radius) / this.tileSize));
    const maxCol = Math.min(this.cols - 1, Math.floor((cx + radius) / this.tileSize));
    const minRow = Math.max(0, Math.floor((cy - radius) / this.tileSize));
    const maxRow = Math.min(this.rows - 1, Math.floor((cy + radius) / this.tileSize));

    for (let row = minRow; row <= maxRow; row++) {
      for (let col = minCol; col <= maxCol; col++) {
        const idx = row * this.cols + col;
        const kind = this.tiles[idx];
        if (!isTileDestructible(kind)) continue;
        const tx = (col + 0.5) * this.tileSize;
        const ty = (row + 0.5) * this.tileSize;
        const dist = Math.hypot(tx - cx, ty - cy);
        if (dist <= radius + this.tileSize * 0.45) {
          const falloff = Math.max(0.45, 1 - dist / (radius + this.tileSize));
          const res = this.damageTile(col, row, wallDamage * falloff);
          if (res.damaged) {
            results.push({ col, row, kind: res.kind, destroyed: res.destroyed });
          }
        }
      }
    }
    return results;
  }
}
