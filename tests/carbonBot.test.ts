import { describe, expect, it } from 'vitest';
import { carbonBotAlgorithm } from '../src/algorithms/carbonBot';
import { getAiAlgorithms, getAlgorithmById, getAllAlgorithms } from '../src/algorithms/registry';
import type { TankObservation } from '../src/algorithms/sdk';
import {
  DEFAULT_BALANCE_CONFIG,
  FIXED_DT,
  TEAM_PALETTES,
  cloneBalanceConfig,
} from '../src/engine/balance';
import { TankBattleEngine } from '../src/engine/engine';
import type { MapPresetId, MatchConfig, TeamConfig } from '../src/engine/types';

function runMatch(
  mapId: MapPresetId,
  seed: number,
  team1Algo: string,
  team2Algo: string,
  maxSeconds = 180,
) {
  const cfg: MatchConfig = {
    mapId,
    mapSeed: seed,
    matchSeed: seed,
    rules: {
      friendlyFire: true,
      powerUpsEnabled: true,
      suddenDeathEnabled: true,
      suddenDeathStartTime: 100,
    },
    balance: cloneBalanceConfig(DEFAULT_BALANCE_CONFIG),
    teams: [
      {
        id: 't1',
        name: `Team1_${team1Algo}`,
        color: '#f59e0b',
        accentColor: '#b45309',
        slots: [
          { id: '1', tankClass: 'assault', algorithmId: team1Algo },
          { id: '2', tankClass: 'heavy', algorithmId: team1Algo },
          { id: '3', tankClass: 'sniper', algorithmId: team1Algo },
          { id: '4', tankClass: 'scout', algorithmId: team1Algo },
          { id: '5', tankClass: 'demolisher', algorithmId: team1Algo },
        ],
      },
      {
        id: 't2',
        name: `Team2_${team2Algo}`,
        color: '#38bdf8',
        accentColor: '#0369a1',
        slots: [
          { id: '6', tankClass: 'assault', algorithmId: team2Algo },
          { id: '7', tankClass: 'heavy', algorithmId: team2Algo },
          { id: '8', tankClass: 'sniper', algorithmId: team2Algo },
          { id: '9', tankClass: 'scout', algorithmId: team2Algo },
          { id: '10', tankClass: 'demolisher', algorithmId: team2Algo },
        ],
      },
    ],
  };

  const engine = new TankBattleEngine(cfg, getAlgorithmById);
  const maxTicks = Math.round(maxSeconds / FIXED_DT);
  for (let i = 0; i < maxTicks; i++) {
    engine.step(FIXED_DT);
    if (engine.getPhase() === 'finished') break;
  }
  return engine.getSnapshot();
}

describe('Carbon Tank Algorithm v2 (carbonBot)', () => {
  it('is registered in the central algorithm registry with v2 metadata', () => {
    const algo = getAlgorithmById('carbon');
    expect(algo.meta.id).toBe('carbon');
    expect(algo.meta.version).toBe('2.0.0');
    expect(getAllAlgorithms().some((a) => a.meta.id === 'carbon')).toBe(true);
  });

  it('holds fire and sidesteps when a teammate is in the line of fire or splash zone', () => {
    const ctrl = carbonBotAlgorithm.createController({
      tankId: 'c1',
      teamId: 't1',
      tankClass: 'demolisher',
      seed: 7,
    });
    const base = DEFAULT_BALANCE_CONFIG.classes.demolisher;
    const obs: TankObservation = {
      tick: 20,
      dt: FIXED_DT,
      elapsedTime: 1,
      self: {
        id: 'c1',
        teamId: 't1',
        teamIndex: 0,
        tankClass: 'demolisher',
        algorithmId: 'carbon',
        x: 200,
        y: 300,
        vx: 0,
        vy: 0,
        hullAngle: 0,
        turretAngle: 0,
        radius: base.tankRadius,
        hp: base.maxHp,
        maxHp: base.maxHp,
        shield: 0,
        fireCooldown: 0,
        maxFireCooldown: base.fireCooldown,
        alive: true,
        overclockTimer: 0,
        turboTimer: 0,
        apTimer: 0,
        shieldTimer: 0,
        baseStats: base,
        effectiveMoveSpeed: base.moveSpeed,
        effectiveTurretTurnSpeed: base.turretTurnSpeed,
        effectiveFireCooldown: base.fireCooldown,
        effectiveBulletSpeed: base.bulletSpeed,
        effectiveDamage: base.bulletDamage,
        effectiveWallDamage: base.wallDamage,
        effectiveSplashRadius: base.splashRadius,
        effectiveSplashDamage: base.splashDamage,
        effectiveRange: base.bulletRange,
        effectiveBulletRadius: base.bulletRadius,
      },
      teammates: [
        {
          id: 'c2',
          teamId: 't1',
          teamIndex: 0,
          tankClass: 'scout',
          algorithmId: 'carbon',
          x: 410,
          y: 332,
          vx: 0,
          vy: 0,
          hullAngle: 0,
          turretAngle: 0,
          radius: 11,
          hp: 90,
          maxHp: 90,
          shield: 0,
          fireCooldown: 0,
          alive: true,
        },
      ],
      enemies: [
        {
          id: 'e1',
          teamId: 't2',
          teamIndex: 1,
          tankClass: 'heavy',
          algorithmId: 'basic-bot',
          x: 420,
          y: 300,
          vx: 0,
          vy: 0,
          hullAngle: Math.PI,
          turretAngle: Math.PI,
          radius: 14,
          hp: 210,
          maxHp: 210,
          shield: 0,
          fireCooldown: 0.5,
          alive: true,
        },
      ],
      bullets: [],
      powerUps: [],
      map: {
        cols: 48,
        rows: 32,
        tileSize: 32,
        width: 1536,
        height: 1024,
        tiles: new Array(48 * 32).fill('empty'),
        tileHp: new Array(48 * 32).fill(0),
        safeZone: {
          enabled: false,
          active: false,
          cx: 768,
          cy: 512,
          currentRadius: 960,
          initialRadius: 960,
          minRadius: 120,
          startTime: 120,
          damagePerSec: 16,
        },
      },
      rules: {
        friendlyFire: true,
        balance: DEFAULT_BALANCE_CONFIG,
      },
    };

    const cmd = ctrl.update(obs, new Map());
    expect(cmd.fire).toBe(false);
    expect(cmd.debug?.friendlyFireBlocked).toBe(true);
  });

  it('sweeps Basic Bot across all 5 arena presets including iron-core-ring with zero think errors', () => {
    const maps: MapPresetId[] = [
      'crossfire-arena',
      'shattered-district',
      'twin-canals',
      'foundry-labyrinth',
      'iron-core-ring',
    ];
    let wins = 0;
    let friendlyHits = 0;
    let totalShots = 0;

    for (let i = 0; i < maps.length; i++) {
      const snap = runMatch(maps[i], 500 + i * 37, 'carbon', 'basic-bot');
      expect(snap.phase).toBe('finished');
      if (snap.winnerTeamId === 't1') wins++;
      for (const s of snap.tankStats) {
        if (s.teamId === 't1') {
          expect(s.thinkErrors).toBe(0);
          expect(s.friendlyKills).toBe(0);
          friendlyHits += s.shotsHitFriendly;
          totalShots += s.shotsFired;
        }
      }
    }

    expect(wins).toBe(maps.length);
    const ffRate = totalShots > 0 ? friendlyHits / totalShots : 0;
    expect(ffRate).toBeLessThan(0.015);
  });

  it('maintains sub-millisecond think time and zero friendly kills in multi-team elite royale', () => {
    const aiIds = getAiAlgorithms()
      .map((a) => a.meta.id)
      .filter((id) => id !== 'carbon' && id !== 'basic-bot');
    const roster = ['carbon', ...aiIds].slice(0, 6);

    const teams: TeamConfig[] = roster.map((algoId, idx) => ({
      id: `team_${algoId}`,
      name: algoId,
      color: TEAM_PALETTES[idx % TEAM_PALETTES.length].primary,
      accentColor: TEAM_PALETTES[idx % TEAM_PALETTES.length].secondary,
      slots: [
        { id: `${algoId}_1`, tankClass: 'assault', algorithmId: algoId },
        { id: `${algoId}_2`, tankClass: 'heavy', algorithmId: algoId },
        { id: `${algoId}_3`, tankClass: 'sniper', algorithmId: algoId },
        { id: `${algoId}_4`, tankClass: 'demolisher', algorithmId: algoId },
      ],
    }));

    const engine = new TankBattleEngine(
      {
        mapId: 'crossfire-arena',
        mapSeed: 7083,
        matchSeed: 7083,
        rules: {
          friendlyFire: true,
          powerUpsEnabled: true,
          suddenDeathEnabled: true,
          suddenDeathStartTime: 95,
        },
        balance: cloneBalanceConfig(DEFAULT_BALANCE_CONFIG),
        teams,
      },
      getAlgorithmById,
    );

    const maxTicks = Math.round(180 / FIXED_DT);
    for (let i = 0; i < maxTicks; i++) {
      engine.step(FIXED_DT);
      if (engine.getPhase() === 'finished') break;
    }

    const snap = engine.getSnapshot();
    let maxAvgThinkMs = 0;
    let carbonFriendlyKills = 0;
    for (const s of snap.tankStats) {
      if (s.algorithmId === 'carbon') {
        expect(s.thinkErrors).toBe(0);
        carbonFriendlyKills += s.friendlyKills;
        const avgMs = s.thinkCalls > 0 ? s.totalThinkMs / s.thinkCalls : 0;
        if (avgMs > maxAvgThinkMs) maxAvgThinkMs = avgMs;
      }
    }

    expect(carbonFriendlyKills).toBe(0);
    expect(maxAvgThinkMs).toBeLessThan(1.0);
  }, 25000);
});
