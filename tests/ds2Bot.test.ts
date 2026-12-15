import { describe, expect, it } from 'vitest';
import { ds2BotAlgorithm } from '../src/algorithms/ds2Bot';
import { getAlgorithmById, getAllAlgorithms } from '../src/algorithms/registry';
import { DEFAULT_BALANCE_CONFIG, cloneBalanceConfig } from '../src/engine/balance';
import { TankBattleEngine } from '../src/engine/engine';
import type {
  GameSnapshot,
  MapPresetId,
  MatchConfig,
  TankClassId,
  TeamConfig,
} from '../src/engine/types';

const BASE_CLASSES: TankClassId[] = ['assault', 'heavy', 'sniper', 'scout', 'demolisher'];

interface TeamSpec {
  id: string;
  name: string;
  slots: Array<{ tankClass: TankClassId; algorithmId: string }>;
}

const COLORS = [
  { color: '#38bdf8', accentColor: '#0369a1' },
  { color: '#f43f5e', accentColor: '#9f1239' },
  { color: '#34d399', accentColor: '#047857' },
  { color: '#fbbf24', accentColor: '#b45309' },
  { color: '#a855f7', accentColor: '#6b21a8' },
  { color: '#fb923c', accentColor: '#c2410c' },
];

function makeTeams(specs: TeamSpec[]): TeamConfig[] {
  return specs.map((spec, i) => ({
    id: spec.id,
    name: spec.name,
    color: COLORS[i % COLORS.length].color,
    accentColor: COLORS[i % COLORS.length].accentColor,
    slots: spec.slots.map((slot, j) => ({
      id: `${spec.id}_s${j}`,
      tankClass: slot.tankClass,
      algorithmId: slot.algorithmId,
    })),
  }));
}

function makeConfig(opts: {
  mapId?: MapPresetId;
  seed?: number;
  teams: TeamSpec[];
  friendlyFire?: boolean;
  powerUpsEnabled?: boolean;
  suddenDeathStartTime?: number;
  spawnAnchorIndices?: number[];
}): MatchConfig {
  return {
    mapId: opts.mapId ?? 'crossfire-arena',
    mapSeed: opts.seed ?? 12345,
    matchSeed: opts.seed ?? 12345,
    spawnAnchorIndices: opts.spawnAnchorIndices,
    rules: {
      friendlyFire: opts.friendlyFire ?? true,
      powerUpsEnabled: opts.powerUpsEnabled ?? true,
      suddenDeathEnabled: true,
      suddenDeathStartTime: opts.suddenDeathStartTime ?? 90,
      suddenDeathShrinkDuration: 75,
    },
    balance: cloneBalanceConfig(DEFAULT_BALANCE_CONFIG),
    teams: makeTeams(opts.teams),
  };
}

function duelTeams(a: string, b: string, classes = BASE_CLASSES): TeamSpec[] {
  return [
    {
      id: 't1',
      name: 'DS2',
      slots: classes.map((tankClass) => ({ tankClass, algorithmId: a })),
    },
    {
      id: 't2',
      name: 'Opponent',
      slots: classes.map((tankClass) => ({ tankClass, algorithmId: b })),
    },
  ];
}

function runMatch(config: MatchConfig, maxSteps = 18010): { snapshot: GameSnapshot; steps: number } {
  const engine = new TankBattleEngine(config, (id) => getAlgorithmById(id));
  let steps = 0;
  while (engine.getPhase() === 'playing' && steps < maxSteps) {
    engine.step();
    steps++;
  }
  return { snapshot: engine.getSnapshot(), steps };
}

function ds2Stats(snapshot: GameSnapshot) {
  return snapshot.tankStats.filter((s) => s.algorithmId === ds2BotAlgorithm.meta.id);
}

function assertNoThinkErrorsAndNoFriendlyDamage(snapshot: GameSnapshot): void {
  const ours = ds2Stats(snapshot);
  expect(ours.length).toBeGreaterThan(0);
  for (const s of ours) {
    expect(s.thinkErrors).toBe(0);
    expect(s.shotsHitFriendly).toBe(0);
    expect(s.friendlyKills).toBe(0);
    expect(s.damageDealtFriendly).toBe(0);
  }
}

function avgThinkMs(snapshot: GameSnapshot): number {
  let calls = 0;
  let total = 0;
  for (const s of ds2Stats(snapshot)) {
    calls += s.thinkCalls;
    total += s.totalThinkMs;
  }
  return total / Math.max(1, calls);
}

function stableSnapshot(snapshot: GameSnapshot) {
  return {
    winnerTeamId: snapshot.winnerTeamId,
    winnerTeamName: snapshot.winnerTeamName,
    endReason: snapshot.endReason,
    elapsedTime: snapshot.elapsedTime,
    tick: snapshot.tick,
    teamStats: snapshot.teamStats,
    tankStats: snapshot.tankStats.map(({ totalThinkMs: _totalThinkMs, thinkCalls: _thinkCalls, ...rest }) => rest),
    tanks: snapshot.tanks.map((t) => ({
      id: t.id,
      x: t.x,
      y: t.y,
      vx: t.vx,
      vy: t.vy,
      hp: t.hp,
      shield: t.shield,
      alive: t.alive,
      tankClass: t.tankClass,
      algorithmId: t.algorithmId,
    })),
  };
}

describe('ds2Bot registration and contract', () => {
  it('is registered and exposes a valid TankAlgorithm', () => {
    expect(ds2BotAlgorithm.meta.id).toBe('ds2');
    expect(ds2BotAlgorithm.meta.name).toContain('DS2');
    expect(ds2BotAlgorithm.meta.isHuman).toBeFalsy();
    expect(getAllAlgorithms().some((a) => a.meta.id === 'ds2')).toBe(true);
    expect(getAlgorithmById('ds2')).toBe(ds2BotAlgorithm);
    const controller = ds2BotAlgorithm.createController({
      tankId: 't1_u1',
      teamId: 't1',
      tankClass: 'assault',
      seed: 7,
    });
    expect(typeof controller.update).toBe('function');
  });
});

describe('ds2Bot headless matches', () => {
  it('is deterministic for the same seed against the baseline bot', () => {
    const config = makeConfig({ seed: 4242, teams: duelTeams('ds2', 'basic-bot') });
    const a = runMatch(config);
    const b = runMatch(config);
    expect(a.snapshot.winnerTeamId).toBe('t1');
    expect(stableSnapshot(a.snapshot)).toEqual(stableSnapshot(b.snapshot));
    assertNoThinkErrorsAndNoFriendlyDamage(a.snapshot);
  });

  it('beats the baseline bot across all five preset maps with zero friendly fire', () => {
    const maps: MapPresetId[] = [
      'crossfire-arena',
      'shattered-district',
      'twin-canals',
      'foundry-labyrinth',
      'iron-core-ring',
    ];
    let wins = 0;
    for (let i = 0; i < maps.length; i++) {
      const config = makeConfig({
        mapId: maps[i],
        seed: 700 + i,
        teams: duelTeams('ds2', 'basic-bot'),
      });
      const { snapshot, steps } = runMatch(config);
      expect(steps).toBeLessThan(18010);
      if (snapshot.winnerTeamId === 't1') wins++;
      assertNoThinkErrorsAndNoFriendlyDamage(snapshot);
      const ours = ds2Stats(snapshot);
      expect(ours.some((s) => s.shotsFired > 0)).toBe(true);
      expect(avgThinkMs(snapshot)).toBeLessThan(0.75);
    }
    expect(wins).toBe(maps.length);
  });

  it('keeps strict friendly-fire safety in a pressure match against a strong bot', () => {
    const config = makeConfig({
      seed: 202,
      teams: duelTeams('ds2', 'astra-6.3'),
    });
    const { snapshot } = runMatch(config);
    assertNoThinkErrorsAndNoFriendlyDamage(snapshot);
    expect(snapshot.teamStats.some((t) => t.kills + t.friendlyKills > 0)).toBe(true);
  });

  it('avoids demo splash friendly fire in a wall-dense all-demolisher fight', () => {
    const classes: TankClassId[] = ['demolisher', 'demolisher', 'demolisher'];
    const config = makeConfig({
      mapId: 'shattered-district',
      seed: 909,
      teams: duelTeams('ds2', 'ds2', classes),
    });
    const { snapshot, steps } = runMatch(config, 7200);
    expect(steps).toBeLessThanOrEqual(7200);
    assertNoThinkErrorsAndNoFriendlyDamage(snapshot);
    const totalFriendly = snapshot.teamStats.reduce((n, t) => n + t.friendlyKills, 0);
    expect(totalFriendly).toBe(0);
  });

  it('handles mixed-algorithm teams without cross-algorithm plan assumptions', () => {
    const teams: TeamSpec[] = [
      {
        id: 't1',
        name: 'Mixed A',
        slots: [
          { tankClass: 'assault', algorithmId: 'ds2' },
          { tankClass: 'sniper', algorithmId: 'ds2' },
          { tankClass: 'scout', algorithmId: 'basic-bot' },
        ],
      },
      {
        id: 't2',
        name: 'Mixed B',
        slots: [
          { tankClass: 'heavy', algorithmId: 'basic-bot' },
          { tankClass: 'demolisher', algorithmId: 'ds2' },
          { tankClass: 'assault', algorithmId: 'basic-bot' },
        ],
      },
      {
        id: 't3',
        name: 'Mixed C',
        slots: [
          { tankClass: 'sniper', algorithmId: 'basic-bot' },
          { tankClass: 'scout', algorithmId: 'basic-bot' },
          { tankClass: 'heavy', algorithmId: 'ds2' },
        ],
      },
    ];
    const config = makeConfig({ seed: 5150, teams });
    const { snapshot, steps } = runMatch(config);
    expect(steps).toBeLessThanOrEqual(18010);
    assertNoThinkErrorsAndNoFriendlyDamage(snapshot);
    expect(snapshot.phase).toBe('finished');
  });
});
