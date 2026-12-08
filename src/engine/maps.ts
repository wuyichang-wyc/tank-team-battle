import { MAP_COLS, MAP_ROWS, TILE_SIZE } from './balance';
import { isTileSolidForTank } from './mapGrid';
import { SeededRng } from './rng';
import type { MapPresetId, TileKind, Vec2 } from './types';

export interface MapDefinition {
  id: MapPresetId;
  name: string;
  subtitle: string;
  description: string;
  cols: number;
  rows: number;
  tileSize: number;
  tiles: TileKind[];
  /** Six canonical team spawn centers (in tile coordinates) */
  spawnAnchors: ReadonlyArray<{ col: number; row: number }>;
  /** Preferred hotspot coordinates (in tile coords) for power-up spawns */
  powerUpHotspots: ReadonlyArray<{ col: number; row: number }>;
}

export interface MapPresetInfo {
  id: MapPresetId;
  name: string;
  subtitle: string;
  description: string;
}

const IRON_CORE_RING: MapPresetInfo = {
  id: 'iron-core-ring',
  name: '铁芯环场',
  subtitle: '中央铁芯 + 环形快道',
  description: '四条进场道汇入环形快道。圈缩到最后，中央铁芯仍能挡住炮火，坦克可以贴着铁芯绕到侧面。',
};

export const MAP_PRESETS: ReadonlyArray<MapPresetInfo> = [
  {
    id: 'crossfire-arena',
    name: '十字演武场',
    subtitle: '开阔中庭 + 四象限掩体',
    description: '中央超大开阔广场搭配环城高速路与四角多层砖钢掩体，正面对决与包抄并重。',
  },
  {
    id: 'shattered-district',
    name: '破碎街区',
    subtitle: '密集砖墙巷战 + 破墙奇袭',
    description: '高密度可破坏红砖街区与纵横大道交织，极度考验拆墙开辟捷径与近战防误伤。',
  },
  {
    id: 'twin-canals',
    name: '双河要塞',
    subtitle: '双运河桥梁 + 隔水对射',
    description: '两条宽阔运河穿城而过，炮弹可自由飞越水面，坦克围绕多座桥梁与河岸狙击点博弈。',
  },
  {
    id: 'foundry-labyrinth',
    name: '工业迷城',
    subtitle: '重工迷阵 + 加固工事',
    description: '钢柱阵列、加固堡垒与庭院走廊错综复杂，全面检验 A* 绕障与拐角预判躲弹。',
  },
  IRON_CORE_RING,
  {
    id: 'procedural',
    name: '随机战区',
    subtitle: '种子化程序生成',
    description: '根据随机种子生成兼具开阔战区、可破坏掩体与水域的连通战场，相同种子可复现。',
  },
];

/**
 * Six evenly distributed team spawn anchors on a 48x32 map.
 */
const CANONICAL_SPAWNS: ReadonlyArray<{ col: number; row: number }> = [
  { col: 4, row: 4 }, // 0: Top-Left
  { col: 43, row: 27 }, // 1: Bottom-Right
  { col: 43, row: 4 }, // 2: Top-Right
  { col: 4, row: 27 }, // 3: Bottom-Left
  { col: 24, row: 4 }, // 4: Top-Center
  { col: 24, row: 27 }, // 5: Bottom-Center
];

const SPAWN_ORDER_BY_TEAM_COUNT: Record<number, ReadonlyArray<number>> = {
  2: [0, 1],
  3: [0, 2, 5],
  4: [0, 1, 2, 3],
  5: [0, 2, 3, 1, 4],
  6: [0, 1, 2, 3, 4, 5],
};

export function getSpawnAnchorIndices(
  teamCount: number,
  assigned?: ReadonlyArray<number>,
): ReadonlyArray<number> {
  const clamped = Math.max(2, Math.min(6, teamCount));
  if (
    Array.isArray(assigned) &&
    assigned.length === clamped &&
    new Set(assigned).size === clamped &&
    Array.from(assigned).every((i) => Number.isInteger(i) && i >= 0 && i < CANONICAL_SPAWNS.length)
  ) {
    return assigned;
  }
  return SPAWN_ORDER_BY_TEAM_COUNT[clamped];
}

export function shuffleSpawnAnchors(teamCount: number, previous: ReadonlyArray<number>): number[] {
  const base = getSpawnAnchorIndices(teamCount);
  // Both diagonals, both triangles, or either top/bottom middle slot keep teams spread out.
  const alternateGroups: Partial<Record<number, number[]>> = {
    2: [2, 3],
    3: [1, 3, 4],
    5: [0, 1, 2, 3, 5],
  };
  const alternate = alternateGroups[base.length];
  const groups = alternate ? [base, alternate] : [base];
  const fresh = groups.filter((group) => group.some((anchor) => !previous.includes(anchor)));
  const choices = fresh.length ? fresh : groups;
  const anchors = [...choices[Math.floor(Math.random() * choices.length)]];
  for (let i = anchors.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [anchors[i], anchors[j]] = [anchors[j], anchors[i]];
  }
  // Previous anchors are unique. Swapping a team still at its old anchor moves both safely.
  for (let i = 0; i < anchors.length; i++) {
    if (anchors[i] === previous[i]) {
      const j = (i + 1 + Math.floor(Math.random() * (anchors.length - 1))) % anchors.length;
      [anchors[i], anchors[j]] = [anchors[j], anchors[i]];
    }
  }
  return anchors;
}

class MapCanvas {
  readonly cols = MAP_COLS;
  readonly rows = MAP_ROWS;
  readonly tiles: TileKind[];

  constructor(fill: TileKind = 'empty') {
    this.tiles = new Array<TileKind>(this.cols * this.rows).fill(fill);
  }

  set(col: number, row: number, kind: TileKind): void {
    if (col < 0 || col >= this.cols || row < 0 || row >= this.rows) return;
    this.tiles[row * this.cols + col] = kind;
  }

  get(col: number, row: number): TileKind {
    if (col < 0 || col >= this.cols || row < 0 || row >= this.rows) return 'steel';
    return this.tiles[row * this.cols + col];
  }

  rect(c0: number, r0: number, w: number, h: number, kind: TileKind): void {
    for (let r = r0; r < r0 + h; r++) {
      for (let c = c0; c < c0 + w; c++) {
        this.set(c, r, kind);
      }
    }
  }

  /** Mirrors a tile across both horizontal and vertical axes (4-way symmetry) */
  setSym4(col: number, row: number, kind: TileKind): void {
    this.set(col, row, kind);
    this.set(this.cols - 1 - col, row, kind);
    this.set(col, this.rows - 1 - row, kind);
    this.set(this.cols - 1 - col, this.rows - 1 - row, kind);
  }

  rectSym4(c0: number, r0: number, w: number, h: number, kind: TileKind): void {
    for (let r = r0; r < r0 + h; r++) {
      for (let c = c0; c < c0 + w; c++) {
        this.setSym4(c, r, kind);
      }
    }
  }

  clearSpawnPockets(anchors: ReadonlyArray<{ col: number; row: number }>): void {
    for (const a of anchors) {
      this.rect(a.col - 3, a.row - 3, 7, 7, 'empty');
    }
  }

  carvePath(from: { col: number; row: number }, to: { col: number; row: number }, kind: TileKind = 'empty'): void {
    let c = from.col;
    let r = from.row;
    while (c !== to.col) {
      this.rect(c, r, 2, 2, kind);
      c += c < to.col ? 1 : -1;
    }
    while (r !== to.row) {
      this.rect(c, r, 2, 2, kind);
      r += r < to.row ? 1 : -1;
    }
  }
}

function buildCrossfireArena(): MapDefinition {
  const m = new MapCanvas('empty');

  // Ring road framing the wide central open battlefield
  m.rect(14, 9, 20, 2, 'road');
  m.rect(14, 21, 20, 2, 'road');
  m.rect(14, 9, 2, 14, 'road');
  m.rect(32, 9, 2, 14, 'road');

  // Four main highway spurs heading outward
  m.rect(23, 0, 2, 9, 'road');
  m.rect(23, 23, 2, 9, 'road');
  m.rect(0, 15, 14, 2, 'road');
  m.rect(34, 15, 14, 2, 'road');

  // Four symmetric steel bunkers flanking the open plaza (leaves huge open middle!)
  m.rectSym4(18, 12, 2, 1, 'steel');
  m.rectSym4(18, 12, 1, 2, 'steel');
  // Small destructible cover lips around the central plaza
  m.rectSym4(20, 12, 2, 1, 'brick');
  m.rectSym4(18, 14, 1, 1, 'brick');

  // Quadrant tactical brick cover complexes (breachable or flankable)
  m.rectSym4(9, 6, 4, 1, 'brick');
  m.rectSym4(9, 6, 1, 4, 'brick');
  m.rectSym4(11, 9, 2, 2, 'reinforced');
  m.rectSym4(6, 11, 5, 1, 'brick');
  m.rectSym4(12, 3, 2, 3, 'brick');

  // Side steel cover pillars & brick shields
  m.rectSym4(16, 4, 2, 2, 'steel');
  m.rectSym4(18, 5, 2, 1, 'brick');
  m.rectSym4(5, 13, 2, 1, 'steel');

  // Water pools on outer mid-flanks (bullets fly across!)
  m.rectSym4(9, 13, 3, 2, 'water');

  // Mud slow patches near corners to reward pathing around
  m.rectSym4(13, 12, 1, 2, 'mud');
  m.rectSym4(19, 7, 3, 1, 'mud');

  m.clearSpawnPockets(CANONICAL_SPAWNS);

  return {
    id: 'crossfire-arena',
    name: '十字演武场',
    subtitle: '开阔中庭 + 四象限掩体',
    description: '中央超大开阔广场搭配环城高速路与四角多层砖钢掩体，正面对决与包抄并重。',
    cols: MAP_COLS,
    rows: MAP_ROWS,
    tileSize: TILE_SIZE,
    tiles: m.tiles,
    spawnAnchors: CANONICAL_SPAWNS,
    powerUpHotspots: [
      { col: 24, row: 16 },
      { col: 24, row: 10 },
      { col: 24, row: 21 },
      { col: 15, row: 16 },
      { col: 32, row: 16 },
      { col: 11, row: 8 },
      { col: 36, row: 23 },
      { col: 36, row: 8 },
      { col: 11, row: 23 },
    ],
  };
}

function buildShatteredDistrict(): MapDefinition {
  const m = new MapCanvas('empty');

  // City grid avenues
  m.rect(0, 15, MAP_COLS, 2, 'road');
  m.rect(23, 0, 2, MAP_ROWS, 'road');
  m.rect(11, 0, 2, MAP_ROWS, 'road');
  m.rect(35, 0, 2, MAP_ROWS, 'road');

  // Destructible urban brick blocks (hollow buildings with doorways)
  const blockSpecs = [
    { c: 4, r: 9, w: 5, h: 4 },
    { c: 15, r: 4, w: 6, h: 4 },
    { c: 15, r: 10, w: 6, h: 3 },
    { c: 8, r: 2, w: 2, h: 5 },
  ];
  for (const b of blockSpecs) {
    // Perimeter brick walls
    m.rectSym4(b.c, b.r, b.w, 1, 'brick');
    m.rectSym4(b.c, b.r + b.h - 1, b.w, 1, 'brick');
    m.rectSym4(b.c, b.r, 1, b.h, 'brick');
    m.rectSym4(b.c + b.w - 1, b.r, 1, b.h, 'brick');
    // Doorway openings
    m.setSym4(b.c + Math.floor(b.w / 2), b.r, 'empty');
    m.setSym4(b.c + Math.floor(b.w / 2), b.r + b.h - 1, 'empty');
  }

  // Reinforced concrete pillars at major intersections
  m.rectSym4(14, 13, 2, 1, 'reinforced');
  m.rectSym4(20, 12, 2, 2, 'reinforced');
  m.rectSym4(18, 6, 1, 2, 'steel');
  m.rectSym4(8, 12, 2, 1, 'steel');

  // Rubble mud patches in alleys
  m.rectSym4(6, 10, 2, 2, 'mud');
  m.rectSym4(17, 11, 2, 1, 'mud');

  // Central roundabout open battle zone with 4 small brick corner covers
  m.rect(21, 13, 6, 6, 'empty');
  m.setSym4(21, 13, 'steel');

  m.clearSpawnPockets(CANONICAL_SPAWNS);

  return {
    id: 'shattered-district',
    name: '破碎街区',
    subtitle: '密集砖墙巷战 + 破墙奇袭',
    description: '高密度可破坏红砖街区与纵横大道交织，极度考验拆墙开辟捷径与近战防误伤。',
    cols: MAP_COLS,
    rows: MAP_ROWS,
    tileSize: TILE_SIZE,
    tiles: m.tiles,
    spawnAnchors: CANONICAL_SPAWNS,
    powerUpHotspots: [
      { col: 24, row: 16 },
      { col: 12, row: 15 },
      { col: 36, row: 16 },
      { col: 17, row: 6 },
      { col: 30, row: 25 },
      { col: 30, row: 6 },
      { col: 17, row: 25 },
      { col: 24, row: 9 },
      { col: 24, row: 22 },
    ],
  };
}

function buildTwinCanals(): MapDefinition {
  const m = new MapCanvas('empty');

  // Two vertical water canals at x = 13..15 and x = 32..34
  m.rect(13, 1, 3, MAP_ROWS - 2, 'water');
  m.rect(32, 1, 3, MAP_ROWS - 2, 'water');

  // Three wide bridges across each canal (top, center, bottom)
  for (const bridgeRow of [5, 14, 24]) {
    const h = bridgeRow === 14 ? 4 : 3;
    m.rect(12, bridgeRow, 5, h, 'road');
    m.rect(31, bridgeRow, 5, h, 'road');
  }

  // Central island highway & open combat plaza
  m.rect(23, 2, 2, MAP_ROWS - 4, 'road');
  m.rect(16, 15, 16, 2, 'road');

  // Bridgehead bunkers (reinforced + brick)
  m.rectSym4(11, 12, 1, 2, 'reinforced');
  m.rectSym4(17, 12, 1, 2, 'brick');
  m.rectSym4(17, 8, 2, 2, 'steel');
  m.rectSym4(20, 10, 2, 1, 'brick');

  // Outer bank cover behind which snipers & brawlers duel across canals
  m.rectSym4(7, 9, 2, 4, 'brick');
  m.rectSym4(9, 10, 1, 2, 'steel');
  m.rectSym4(6, 15, 4, 1, 'brick');

  // Central island diamond cover
  m.rectSym4(21, 13, 1, 1, 'reinforced');
  m.rectSym4(21, 6, 2, 1, 'brick');

  // Wet mud along canal banks
  m.rectSym4(16, 10, 1, 2, 'mud');
  m.rectSym4(12, 9, 1, 2, 'mud');

  m.clearSpawnPockets(CANONICAL_SPAWNS);

  return {
    id: 'twin-canals',
    name: '双河要塞',
    subtitle: '双运河桥梁 + 隔水对射',
    description: '两条宽阔运河穿城而过，炮弹可自由飞越水面，坦克围绕多座桥梁与河岸狙击点博弈。',
    cols: MAP_COLS,
    rows: MAP_ROWS,
    tileSize: TILE_SIZE,
    tiles: m.tiles,
    spawnAnchors: CANONICAL_SPAWNS,
    powerUpHotspots: [
      { col: 24, row: 16 },
      { col: 14, row: 15 },
      { col: 33, row: 16 },
      { col: 20, row: 7 },
      { col: 27, row: 24 },
      { col: 24, row: 10 },
      { col: 24, row: 21 },
      { col: 8, row: 16 },
      { col: 39, row: 15 },
    ],
  };
}

function buildIronCoreRing(): MapDefinition {
  const m = new MapCanvas();

  // Four approaches feed a stepped oval track around the final circle.
  m.rect(0, 15, MAP_COLS, 2, 'road');
  m.rect(23, 0, 2, MAP_ROWS, 'road');
  m.rectSym4(20, 9, 4, 2, 'road');
  m.rectSym4(18, 10, 3, 3, 'road');
  m.rectSym4(16, 12, 3, 3, 'road');
  m.rectSym4(15, 14, 2, 2, 'road');

  // Outer yards alternate breakable screens and cooling ponds at the entrances.
  m.rectSym4(9, 5, 1, 5, 'brick');
  m.rectSym4(9, 9, 4, 1, 'brick');
  m.rectSym4(14, 4, 4, 2, 'water');
  m.rectSym4(17, 7, 3, 1, 'reinforced');
  m.rectSym4(5, 12, 4, 1, 'reinforced');
  m.rectSym4(12, 12, 2, 2, 'mud');

  // On the even-sized grid four adjoining tiles form one centered 64 × 64 block.
  m.rect(MAP_COLS / 2 - 1, MAP_ROWS / 2 - 1, 2, 2, 'steel');
  m.clearSpawnPockets(CANONICAL_SPAWNS);

  return {
    ...IRON_CORE_RING,
    cols: MAP_COLS,
    rows: MAP_ROWS,
    tileSize: TILE_SIZE,
    tiles: m.tiles,
    spawnAnchors: CANONICAL_SPAWNS,
    powerUpHotspots: [
      { col: 23, row: 14 }, { col: 24, row: 17 },
      { col: 15, row: 15 }, { col: 32, row: 16 },
      { col: 20, row: 9 }, { col: 27, row: 22 },
      { col: 27, row: 9 }, { col: 20, row: 22 },
    ],
  };
}

function buildFoundryLabyrinth(): MapDefinition {
  const m = new MapCanvas('empty');

  // Outer conveyor belt roads
  m.rect(2, 15, 44, 2, 'road');
  m.rect(23, 2, 2, 28, 'road');

  // Steel foundry columns arranged in tactical stagger
  const pillars = [
    { c: 9, r: 6 },
    { c: 15, r: 4 },
    { c: 15, r: 10 },
    { c: 20, r: 7 },
    { c: 11, r: 12 },
    { c: 19, r: 13 },
  ];
  for (const p of pillars) {
    m.rectSym4(p.c, p.r, 2, 2, 'steel');
  }

  // Brick & reinforced furnace partitions between columns
  m.rectSym4(11, 6, 4, 1, 'brick');
  m.rectSym4(17, 5, 3, 1, 'reinforced');
  m.rectSym4(13, 11, 2, 1, 'brick');
  m.rectSym4(17, 10, 2, 2, 'brick');
  m.rectSym4(6, 10, 3, 1, 'brick');
  m.rectSym4(6, 11, 1, 3, 'reinforced');

  // Cooling water trenches near mid-vertical corridor
  m.rectSym4(21, 9, 1, 3, 'water');

  // Oil slick / slag mud zones
  m.rectSym4(13, 8, 2, 2, 'mud');
  m.rectSym4(8, 14, 2, 1, 'mud');

  // Open central furnace hall
  m.rect(21, 14, 6, 4, 'empty');

  m.clearSpawnPockets(CANONICAL_SPAWNS);

  return {
    id: 'foundry-labyrinth',
    name: '工业迷城',
    subtitle: '重工迷阵 + 加固工事',
    description: '钢柱阵列、加固堡垒与庭院走廊错综复杂，全面检验 A* 绕障与拐角预判躲弹。',
    cols: MAP_COLS,
    rows: MAP_ROWS,
    tileSize: TILE_SIZE,
    tiles: m.tiles,
    spawnAnchors: CANONICAL_SPAWNS,
    powerUpHotspots: [
      { col: 24, row: 16 },
      { col: 18, row: 8 },
      { col: 29, row: 23 },
      { col: 29, row: 8 },
      { col: 18, row: 23 },
      { col: 12, row: 15 },
      { col: 35, row: 16 },
      { col: 24, row: 9 },
      { col: 24, row: 22 },
    ],
  };
}

function ensureConnectivity(m: MapCanvas, destinations: ReadonlyArray<{ col: number; row: number }>): void {
  const start = destinations[0];
  const visited = new Uint8Array(m.cols * m.rows);
  const queue: number[] = [start.row * m.cols + start.col];
  visited[queue[0]] = 1;

  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  let head = 0;
  while (head < queue.length) {
    const idx = queue[head++];
    const r = Math.floor(idx / m.cols);
    const c = idx % m.cols;
    for (const [dc, dr] of dirs) {
      const nc = c + dc;
      const nr = r + dr;
      if (nc < 0 || nc >= m.cols || nr < 0 || nr >= m.rows) continue;
      const nIdx = nr * m.cols + nc;
      if (visited[nIdx]) continue;
      if (isTileSolidForTank(m.tiles[nIdx])) continue;
      visited[nIdx] = 1;
      queue.push(nIdx);
    }
  }

  for (const destination of destinations) {
    if (visited[destination.row * m.cols + destination.col]) continue;
    // Join the nearest accessible bank or street, preserving the rest of the terrain.
    let distance = Infinity;
    let nearest = start;
    for (const idx of queue) {
      const col = idx % m.cols;
      const row = Math.floor(idx / m.cols);
      const steps = Math.abs(col - destination.col) + Math.abs(row - destination.row);
      if (steps < distance) {
        distance = steps;
        nearest = { col, row };
      }
    }
    m.carvePath(destination, nearest, 'empty');
  }
}

/** Give each quarter its own cover, with similar budgets for the four sides. */
function scatterProceduralTerrain(m: MapCanvas, rng: SeededRng): void {
  const halfCols = m.cols / 2;
  const halfRows = m.rows / 2;
  const wallCount = rng.int(8, 13);
  for (const left of [0, halfCols]) {
    for (const top of [0, halfRows]) {
      const col = () => left + rng.int(2, halfCols - 5);
      const row = () => top + rng.int(2, halfRows - 5);

      for (let i = 0; i < 3; i++) {
        m.rect(col(), row(), rng.int(2, 5), rng.int(2, 4), 'mud');
        m.rect(col(), row(), rng.int(2, 5), rng.int(2, 3), 'water');
        m.rect(col(), row(), rng.int(1, 2), rng.int(1, 3), 'steel');
      }
      for (let i = 0; i < wallCount; i++) {
        const c = col();
        const r = row();
        const length = rng.int(2, 5);
        const horizontal = rng.next() < 0.5;
        const kind = rng.next() < 0.25 ? 'reinforced' : 'brick';
        m.rect(c, r, horizontal ? length : 1, horizontal ? 1 : length, kind);
        if (rng.next() < 0.4) m.rect(c, r, horizontal ? 1 : 2, horizontal ? 2 : 1, kind);
      }
    }
  }
}

function drawCanal(m: MapCanvas, rng: SeededRng): void {
  const horizontal = rng.next() < 0.5;
  const length = horizontal ? m.cols : m.rows;
  const depth = horizontal ? m.rows : m.cols;
  const rect = (along: number, across: number, w: number, h: number, kind: TileKind) => {
    if (horizontal) m.rect(along, across, w, h, kind);
    else m.rect(across, along, h, w, kind);
  };

  let bank = rng.int(Math.floor(depth / 3), Math.floor(2 * depth / 3));
  const width = rng.int(3, 5);
  for (let start = 0; start < length;) {
    const run = rng.int(5, 10);
    const next = Math.max(6, Math.min(depth - width - 6, bank + rng.int(-3, 3)));
    rect(start, Math.min(bank, next), 2, width + Math.abs(bank - next), 'water');
    rect(start + 2, next, run - 2, width, 'water');
    bank = next;
    start += run;
  }

  // Three separate crossings, including the approaches on both banks.
  for (let i = 0; i < 3; i++) {
    const bridge = Math.floor(length * (i + 0.5) / 3) + rng.int(-2, 2);
    rect(bridge, 3, 2, depth - 6, 'road');
  }
}

function buildProceduralMap(seed: number): MapDefinition {
  const rng = new SeededRng(seed);
  const m = new MapCanvas('empty');
  const layout = rng.pick(['曲河桥区', '环线庭院', '错层街巷'] as const);
  scatterProceduralTerrain(m, rng);

  if (layout === '曲河桥区') {
    drawCanal(m, rng);
  } else if (layout === '环线庭院') {
    const left = rng.int(7, 14);
    const right = m.cols - rng.int(9, 16);
    const top = rng.int(6, 10);
    const bottom = m.rows - rng.int(8, 12);
    m.rect(left, top, right - left + 2, 2, 'road');
    m.rect(left, bottom, right - left + 2, 2, 'road');
    m.rect(left, top, 2, bottom - top, 'road');
    m.rect(right, top, 2, bottom - top, 'road');
    const courtyardWidth = rng.int(6, 10);
    const courtyardHeight = rng.int(4, 7);
    m.rect(rng.int(left + 2, right - courtyardWidth), rng.int(top + 2, bottom - courtyardHeight),
      courtyardWidth, courtyardHeight, 'empty');
  } else {
    // The two staggered avenues turn in different sections of the city.
    for (const top of [0, m.rows / 2]) {
      const corner = { col: rng.int(12, m.cols - 14), row: top + rng.int(9, 13) };
      m.carvePath({ col: 0, row: top + rng.int(2, 6) }, corner, 'road');
      m.rect(corner.col, corner.row, m.cols - corner.col, 2, 'road');
    }
    m.rect(rng.int(6, 17), 0, 2, m.rows, 'road');
    m.rect(m.cols - rng.int(8, 19), 0, 2, m.rows, 'road');
  }

  m.clearSpawnPockets(CANONICAL_SPAWNS);
  const center = { col: m.cols / 2, row: m.rows / 2 };
  if (isTileSolidForTank(m.get(center.col, center.row))) m.set(center.col, center.row, 'empty');
  const hotspots = [center];
  for (const top of [8, m.rows - 14]) {
    for (let band = 0; band < 4; band++) {
      const candidates = [];
      const left = 3 + band * 11;
      for (let row = top; row < top + 5; row++) {
        for (let col = left; col < left + 8; col++) {
          if (!isTileSolidForTank(m.get(col, row))) candidates.push({ col, row });
        }
      }
      if (candidates.length) hotspots.push(rng.pick(candidates));
    }
  }
  ensureConnectivity(m, [...CANONICAL_SPAWNS, ...hotspots]);

  return {
    id: 'procedural',
    name: `随机战区 #${seed}`,
    subtitle: layout,
    description: `本次战区采用${layout}布局，同一种子可复现地形。`,
    cols: m.cols,
    rows: m.rows,
    tileSize: TILE_SIZE,
    tiles: m.tiles,
    spawnAnchors: CANONICAL_SPAWNS,
    powerUpHotspots: hotspots,
  };
}

export function generateMap(mapId: MapPresetId, seed: number): MapDefinition {
  switch (mapId) {
    case 'crossfire-arena':
      return buildCrossfireArena();
    case 'shattered-district':
      return buildShatteredDistrict();
    case 'twin-canals':
      return buildTwinCanals();
    case 'foundry-labyrinth':
      return buildFoundryLabyrinth();
    case 'iron-core-ring':
      return buildIronCoreRing();
    case 'procedural':
      return buildProceduralMap(seed);
  }
}

/**
 * Computes non-overlapping world spawn positions for N tanks around a team's spawn anchor.
 */
export function computeTeamSpawnPositions(
  map: MapDefinition,
  anchor: { col: number; row: number },
  count: number,
): Vec2[] {
  const cx = (anchor.col + 0.5) * map.tileSize;
  const cy = (anchor.row + 0.5) * map.tileSize;
  if (count <= 1) return [{ x: cx, y: cy }];

  const offsets: Vec2[] = [
    { x: 0, y: 0 },
    { x: -38, y: 0 },
    { x: 38, y: 0 },
    { x: 0, y: -38 },
    { x: 0, y: 38 },
    { x: -38, y: -38 },
    { x: 38, y: 38 },
    { x: -38, y: 38 },
    { x: 38, y: -38 },
  ];

  const positions: Vec2[] = [];
  for (let i = 0; i < count; i++) {
    const off = offsets[i % offsets.length];
    const px = Math.max(map.tileSize, Math.min(map.cols * map.tileSize - map.tileSize, cx + off.x));
    const py = Math.max(map.tileSize, Math.min(map.rows * map.tileSize - map.tileSize, cy + off.y));
    positions.push({ x: px, y: py });
  }
  return positions;
}
