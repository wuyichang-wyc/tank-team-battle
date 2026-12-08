import { describe, expect, it } from 'vitest';
import { DEFAULT_BALANCE_CONFIG, MAP_COLS, MAP_ROWS } from '../src/engine/balance';
import { isTileSolidForTank, MapGrid } from '../src/engine/mapGrid';
import { MAP_PRESETS, generateMap } from '../src/engine/maps';

function allSpawnsConnected(tiles: ReadonlyArray<string>, anchors: ReadonlyArray<{ col: number; row: number }>): boolean {
  const start = anchors[0];
  const visited = new Uint8Array(MAP_COLS * MAP_ROWS);
  const q: number[] = [start.row * MAP_COLS + start.col];
  visited[q[0]] = 1;
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  let head = 0;
  while (head < q.length) {
    const idx = q[head++];
    const r = Math.floor(idx / MAP_COLS);
    const c = idx % MAP_COLS;
    for (const [dc, dr] of dirs) {
      const nc = c + dc;
      const nr = r + dr;
      if (nc < 0 || nc >= MAP_COLS || nr < 0 || nr >= MAP_ROWS) continue;
      const nIdx = nr * MAP_COLS + nc;
      if (visited[nIdx]) continue;
      if (isTileSolidForTank(tiles[nIdx] as never)) continue;
      visited[nIdx] = 1;
      q.push(nIdx);
    }
  }
  return anchors.every((a) => visited[a.row * MAP_COLS + a.col] === 1);
}

describe('Map generation & connectivity', () => {
  it('all handcrafted preset maps have valid dimensions, clear spawns, and full connectivity', () => {
    for (const preset of MAP_PRESETS) {
      if (preset.id === 'procedural') continue;
      const map = generateMap(preset.id, 100);
      expect(map.cols).toBe(MAP_COLS);
      expect(map.rows).toBe(MAP_ROWS);
      expect(map.tiles.length).toBe(MAP_COLS * MAP_ROWS);
      expect(map.spawnAnchors.length).toBe(6);

      for (const a of map.spawnAnchors) {
        expect(isTileSolidForTank(map.tiles[a.row * map.cols + a.col])).toBe(false);
      }
      expect(allSpawnsConnected(map.tiles, map.spawnAnchors)).toBe(true);
    }
  });

  it('keeps a permanent steel core and a drivable circuit inside the final circle on Iron Core Ring', () => {
    expect(MAP_PRESETS.some((preset) => preset.id === 'iron-core-ring')).toBe(true);
    const map = generateMap('iron-core-ring', 1);
    const balance = DEFAULT_BALANCE_CONFIG;
    const grid = new MapGrid(map.cols, map.rows, map.tileSize, map.tiles, balance.terrain);
    for (const col of [map.cols / 2 - 1, map.cols / 2]) {
      for (const row of [map.rows / 2 - 1, map.rows / 2]) {
        expect(grid.damageTile(col, row, 10000)).toEqual({ kind: 'steel', damaged: false, destroyed: false });
      }
    }

    const tankRadius = Math.max(...Object.values(balance.classes).map((stats) => stats.tankRadius));
    const drivingRadius = Math.hypot(map.tileSize, map.tileSize) + tankRadius + 0.5;
    expect(drivingRadius).toBeLessThan(balance.suddenDeath.minRadius);
    for (let degrees = 0; degrees < 360; degrees++) {
      const angle = degrees * Math.PI / 180;
      const x = grid.width / 2 + drivingRadius * Math.cos(angle);
      const y = grid.height / 2 + drivingRadius * Math.sin(angle);
      expect(grid.isCircleBlocked(x, y, tankRadius)).toBe(false);
    }
    expect(allSpawnsConnected(map.tiles, [...map.spawnAnchors, ...map.powerUpHotspots])).toBe(true);
  });

  it('reproduces seeded terrain and keeps every spawn pocket and supply point accessible', () => {
    const a = generateMap('procedural', 424242);
    expect(generateMap('procedural', 424242)).toEqual(a);

    for (let seed = 1001; seed <= 1064; seed++) {
      const map = generateMap('procedural', seed);
      expect(map.tiles.length).toBe(MAP_COLS * MAP_ROWS);
      for (const anchor of map.spawnAnchors) {
        const clearRows = Array.from({ length: 7 }, (_, offset) => {
          const start = (anchor.row - 3 + offset) * map.cols + anchor.col - 3;
          return map.tiles.slice(start, start + 7).every((kind) => kind === 'empty');
        });
        expect(clearRows.every(Boolean)).toBe(true);
      }
      expect(map.powerUpHotspots.length).toBeGreaterThan(1);
      expect(allSpawnsConnected(map.tiles, [...map.spawnAnchors, ...map.powerUpHotspots])).toBe(true);
    }
  });

  it('varies the road network, water and cover instead of mirroring the same quarter', () => {
    const layouts = new Set<string>();
    for (let seed = 1; seed <= 24; seed++) {
      const map = generateMap('procedural', seed);
      layouts.add(map.subtitle);
      const differences = map.tiles.filter((tile, i) => {
        const row = Math.floor(i / map.cols);
        return tile !== map.tiles[(map.rows - 1 - row) * map.cols + (i % map.cols)];
      });
      expect(differences.length).toBeGreaterThan(map.tiles.length / 10);
    }
    expect(layouts.size).toBeGreaterThanOrEqual(3);
  });
});
