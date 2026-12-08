import { describe, expect, it } from 'vitest';
import { opusBotAlgorithm } from '../src/algorithms/opusBot';
import { getAlgorithmById, getAllAlgorithms } from '../src/algorithms/registry';
import type { TankClassId, TankObservation, TileKind } from '../src/algorithms/sdk';
import {
  DEFAULT_BALANCE_CONFIG,
  FIXED_DT,
  MAP_COLS,
  MAP_ROWS,
  TANK_CLASS_ORDER,
  TILE_SIZE,
  cloneBalanceConfig,
} from '../src/engine/balance';
import { TankBattleEngine } from '../src/engine/engine';
import type { MatchConfig } from '../src/engine/types';

function makeEmptyMap(overrideTiles?: Array<{ col: number; row: number; kind: TileKind; hp?: number }>) {
  const tiles = new Array<TileKind>(MAP_COLS * MAP_ROWS).fill('empty');
  const tileHp = new Array<number>(MAP_COLS * MAP_ROWS).fill(0);
  if (overrideTiles) {
    for (const o of overrideTiles) {
      const idx = o.row * MAP_COLS + o.col;
      tiles[idx] = o.kind;
      tileHp[idx] = o.hp ?? (o.kind === 'brick' ? 2 : o.kind === 'reinforced' ? 5 : o.kind === 'steel' ? Infinity : 0);
    }
  }
  return {
    cols: MAP_COLS,
    rows: MAP_ROWS,
    tileSize: TILE_SIZE,
    width: MAP_COLS * TILE_SIZE,
    height: MAP_ROWS * TILE_SIZE,
    tiles,
    tileHp,
    safeZone: {
      enabled: false,
      active: false,
      cx: (MAP_COLS * TILE_SIZE) / 2,
      cy: (MAP_ROWS * TILE_SIZE) / 2,
      currentRadius: 900,
      initialRadius: 900,
      minRadius: 120,
      startTime: 120,
      damagePerSec: 16,
    },
  };
}

function makeShotObs(opts: {
  tankClass: TankClassId;
  friendlyFire?: boolean;
  allyOffset?: { x: number; y: number };
  enemyOffset?: { x: number; y: number };
  overrideTiles?: Array<{ col: number; row: number; kind: TileKind; hp?: number }>;
  bullets?: TankObservation['bullets'];
}): TankObservation {
  const balance = cloneBalanceConfig(DEFAULT_BALANCE_CONFIG);
  const st = balance.classes[opts.tankClass];
  const sx = 400;
  const sy = 400;
  const ex = sx + (opts.enemyOffset?.x ?? 200);
  const ey = sy + (opts.enemyOffset?.y ?? 0);
  const aimToEnemy = Math.atan2(ey - sy, ex - sx);

  return {
    tick: 60,
    dt: FIXED_DT,
    elapsedTime: 1.0,
    self: {
      id: 't1_u1',
      teamId: 't1',
      teamIndex: 0,
      tankClass: opts.tankClass,
      algorithmId: 'opus',
      x: sx,
      y: sy,
      vx: 0,
      vy: 0,
      hullAngle: aimToEnemy,
      turretAngle: aimToEnemy,
      radius: st.tankRadius,
      hp: st.maxHp,
      maxHp: st.maxHp,
      shield: 0,
      fireCooldown: 0,
      maxFireCooldown: st.fireCooldown,
      alive: true,
      overclockTimer: 0,
      turboTimer: 0,
      apTimer: 0,
      shieldTimer: 0,
      baseStats: st,
      effectiveMoveSpeed: st.moveSpeed,
      effectiveTurretTurnSpeed: st.turretTurnSpeed,
      effectiveFireCooldown: st.fireCooldown,
      effectiveBulletSpeed: st.bulletSpeed,
      effectiveDamage: st.bulletDamage,
      effectiveWallDamage: st.wallDamage,
      effectiveSplashRadius: st.splashRadius,
      effectiveSplashDamage: st.splashDamage,
      effectiveRange: st.bulletRange,
      effectiveBulletRadius: st.bulletRadius,
    },
    teammates: opts.allyOffset
      ? [
          {
            id: 't1_u2',
            teamId: 't1',
            teamIndex: 0,
            tankClass: 'assault',
            algorithmId: 'opus',
            x: sx + opts.allyOffset.x,
            y: sy + opts.allyOffset.y,
            vx: 0,
            vy: 0,
            hullAngle: 0,
            turretAngle: 0,
            radius: balance.classes.assault.tankRadius,
            hp: 120,
            maxHp: 120,
            shield: 0,
            fireCooldown: 0,
            alive: true,
          },
        ]
      : [],
    enemies: [
      {
        id: 't2_u1',
        teamId: 't2',
        teamIndex: 1,
        tankClass: 'assault',
        algorithmId: 'basic-bot',
        x: ex,
        y: ey,
        vx: 0,
        vy: 0,
        hullAngle: Math.PI,
        turretAngle: Math.PI,
        radius: balance.classes.assault.tankRadius,
        hp: 120,
        maxHp: 120,
        shield: 0,
        fireCooldown: 0.5,
        alive: true,
      },
    ],
    bullets: opts.bullets ?? [],
    powerUps: [],
    map: makeEmptyMap(opts.overrideTiles),
    rules: {
      friendlyFire: opts.friendlyFire ?? true,
      balance,
    },
  };
}

function runMatch(config: MatchConfig, maxTicks = 60 * 160) {
  const eng = new TankBattleEngine(config, getAlgorithmById);
  for (let i = 0; i < maxTicks; i++) {
    eng.step(FIXED_DT);
    if (eng.getPhase() === 'finished') break;
  }
  return eng.getSnapshot();
}

describe('Opus Bot Algorithm', () => {
  it('is registered in the central algorithm registry', () => {
    const algo = getAlgorithmById('opus');
    expect(algo.meta.id).toBe('opus');
    expect(getAllAlgorithms().some((a) => a.meta.id === 'opus')).toBe(true);
  });

  it('fires when aligned on an unobstructed enemy in range', () => {
    const ctrl = opusBotAlgorithm.createController({
      tankId: 't1_u1',
      teamId: 't1',
      tankClass: 'assault',
      seed: 42,
    });
    const cmd = ctrl.update(makeShotObs({ tankClass: 'assault' }), new Map());
    expect(cmd.fire).toBe(true);
  });

  it('holds fire and sidesteps when a teammate blocks the firing lane', () => {
    const ctrl = opusBotAlgorithm.createController({
      tankId: 't1_u1',
      teamId: 't1',
      tankClass: 'assault',
      seed: 42,
    });
    const cmd = ctrl.update(
      makeShotObs({ tankClass: 'assault', allyOffset: { x: 100, y: 0 }, enemyOffset: { x: 220, y: 0 } }),
      new Map(),
    );
    expect(cmd.fire).toBe(false);
    expect(Math.abs(cmd.moveY)).toBeGreaterThan(0.2);
  });

  it('holds fire when a teammate stands directly behind the target in bullet range', () => {
    const ctrl = opusBotAlgorithm.createController({
      tankId: 't1_u1',
      teamId: 't1',
      tankClass: 'assault',
      seed: 42,
    });
    const cmd = ctrl.update(
      makeShotObs({ tankClass: 'assault', allyOffset: { x: 320, y: 0 }, enemyOffset: { x: 200, y: 0 } }),
      new Map(),
    );
    expect(cmd.fire).toBe(false);
  });

  it('demolisher holds fire when a teammate is inside blast splash radius of the target', () => {
    const ctrl = opusBotAlgorithm.createController({
      tankId: 't1_u1',
      teamId: 't1',
      tankClass: 'demolisher',
      seed: 42,
    });
    const cmd = ctrl.update(
      makeShotObs({ tankClass: 'demolisher', allyOffset: { x: 195, y: 36 }, enemyOffset: { x: 200, y: 0 } }),
      new Map(),
    );
    expect(cmd.fire).toBe(false);
  });

  it('fires freely when friendlyFire is disabled even with a teammate in line', () => {
    const ctrl = opusBotAlgorithm.createController({
      tankId: 't1_u1',
      teamId: 't1',
      tankClass: 'assault',
      seed: 42,
    });
    const cmd = ctrl.update(
      makeShotObs({
        tankClass: 'assault',
        friendlyFire: false,
        allyOffset: { x: 100, y: 0 },
        enemyOffset: { x: 220, y: 0 },
      }),
      new Map(),
    );
    expect(cmd.fire).toBe(true);
  });

  it('actively dodges perpendicular to an incoming lethal bullet', () => {
    const ctrl = opusBotAlgorithm.createController({
      tankId: 't1_u1',
      teamId: 't1',
      tankClass: 'assault',
      seed: 7,
    });
    const obs = makeShotObs({
      tankClass: 'assault',
      enemyOffset: { x: 400, y: 0 },
      bullets: [
        {
          id: 'b_threat',
          ownerId: 't2_u1',
          teamId: 't2',
          tankClass: 'sniper',
          x: 560,
          y: 400,
          vx: -760,
          vy: 0,
          speed: 760,
          radius: 3.5,
          damage: 56,
          splashRadius: 0,
          splashDamage: 0,
          wallDamage: 1,
          remainingRange: 600,
        },
      ],
    });
    const cmd = ctrl.update(obs, new Map());
    expect(Math.abs(cmd.moveY)).toBeGreaterThan(0.5);
  });

  it('demolisher uses indirect wall-splash against an enemy hiding behind a steel wall', () => {
    const ctrl = opusBotAlgorithm.createController({
      tankId: 't1_u1',
      teamId: 't1',
      tankClass: 'demolisher',
      seed: 19,
    });
    // Self at (400,400), steel wall at col=17 (x=544..576), enemy right behind it at (592,400)
    const obs = makeShotObs({
      tankClass: 'demolisher',
      enemyOffset: { x: 192, y: 0 },
      overrideTiles: [
        { col: 17, row: 11, kind: 'steel' },
        { col: 17, row: 12, kind: 'steel' },
        { col: 17, row: 13, kind: 'steel' },
      ],
    });
    const cmd = ctrl.update(obs, new Map());
    expect(cmd.fire).toBe(true);
  });

  it('is deterministic with identical seeds and dominates basic-bot across diverse maps with near-zero FF', () => {
    const mapIds: Array<MatchConfig['mapId']> = [
      'crossfire-arena',
      'shattered-district',
      'twin-canals',
      'procedural',
    ];
    let opusWins = 0;
    let totalShots = 0;
    let totalFFHits = 0;
    let totalThinkMs = 0;
    let totalThinkCalls = 0;

    for (let i = 0; i < mapIds.length; i++) {
      const cfg: MatchConfig = {
        mapId: mapIds[i],
        mapSeed: 700 + i * 37,
        matchSeed: 700 + i * 37,
        rules: {
          friendlyFire: true,
          powerUpsEnabled: true,
          suddenDeathEnabled: true,
          suddenDeathStartTime: 90,
        },
        balance: cloneBalanceConfig(DEFAULT_BALANCE_CONFIG),
        teams: [
          {
            id: 'opus_team',
            name: 'Opus Squad',
            color: '#e11d48',
            accentColor: '#9f1239',
            slots: TANK_CLASS_ORDER.map((c, j) => ({ id: `o${j}`, tankClass: c, algorithmId: 'opus' })),
          },
          {
            id: 'basic_team',
            name: 'Basic Squad',
            color: '#38bdf8',
            accentColor: '#0369a1',
            slots: TANK_CLASS_ORDER.map((c, j) => ({ id: `b${j}`, tankClass: c, algorithmId: 'basic-bot' })),
          },
        ],
      };

      const snap = runMatch(cfg);
      expect(snap.phase).toBe('finished');
      if (snap.winnerTeamId === 'opus_team') opusWins++;

      // Verify determinism on first map
      if (i === 0) {
        const snap2 = runMatch(cfg);
        expect(snap2.tick).toBe(snap.tick);
        expect(snap2.winnerTeamId).toBe(snap.winnerTeamId);
      }

      for (const st of snap.tankStats) {
        if (st.teamId === 'opus_team') {
          expect(st.thinkErrors).toBe(0);
          totalShots += st.shotsFired;
          totalFFHits += st.shotsHitFriendly;
          totalThinkMs += st.totalThinkMs;
          totalThinkCalls += st.thinkCalls;
        }
      }
    }

    expect(opusWins).toBe(4);
    expect(totalFFHits / Math.max(1, totalShots)).toBeLessThan(0.015);
    expect(totalThinkMs / Math.max(1, totalThinkCalls)).toBeLessThan(0.5);
  });

  it('works cleanly on mixed-algorithm teams and with custom balance / disabled rules', () => {
    const customBalance = cloneBalanceConfig(DEFAULT_BALANCE_CONFIG);
    customBalance.classes.sniper.bulletRange = 1000;
    customBalance.classes.scout.moveSpeed = 180;

    const snap = runMatch(
      {
        mapId: 'foundry-labyrinth',
        mapSeed: 901,
        matchSeed: 901,
        rules: {
          friendlyFire: true,
          powerUpsEnabled: false,
          suddenDeathEnabled: false,
          suddenDeathStartTime: 120,
        },
        balance: customBalance,
        teams: [
          {
            id: 'mixed_team',
            name: 'Mixed Squad',
            color: '#e11d48',
            accentColor: '#9f1239',
            slots: [
              { id: 'm1', tankClass: 'assault', algorithmId: 'opus' },
              { id: 'm2', tankClass: 'sniper', algorithmId: 'opus' },
              { id: 'm3', tankClass: 'heavy', algorithmId: 'basic-bot' },
              { id: 'm4', tankClass: 'scout', algorithmId: 'basic-bot' },
            ],
          },
          {
            id: 'enemy_team',
            name: 'Enemy Squad',
            color: '#38bdf8',
            accentColor: '#0369a1',
            slots: [
              { id: 'e1', tankClass: 'assault', algorithmId: 'basic-bot' },
              { id: 'e2', tankClass: 'sniper', algorithmId: 'basic-bot' },
              { id: 'e3', tankClass: 'heavy', algorithmId: 'basic-bot' },
              { id: 'e4', tankClass: 'scout', algorithmId: 'basic-bot' },
            ],
          },
        ],
      },
      60 * 90,
    );

    const opusStats = snap.tankStats.filter((s) => s.algorithmId === 'opus');
    expect(opusStats.length).toBe(2);
    for (const st of opusStats) {
      expect(st.thinkErrors).toBe(0);
    }

    // Empty enemies edge case
    const ctrl = opusBotAlgorithm.createController({
      tankId: 't1_u1',
      teamId: 't1',
      tankClass: 'assault',
      seed: 1,
    });
    const emptyObs = { ...makeShotObs({ tankClass: 'assault' }), enemies: [] };
    const cmd = ctrl.update(emptyObs, new Map());
    expect(cmd.fire).toBe(false);
    expect(Number.isFinite(cmd.aimAngle)).toBe(true);
  });
});
