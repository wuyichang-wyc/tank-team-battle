import { describe, expect, it } from 'vitest';
import { neonBotAlgorithm } from '../src/algorithms/neonBot';
import { getAlgorithmById, getAllAlgorithms, registerAlgorithm } from '../src/algorithms/registry';
import type { TankAlgorithm, TankObservation } from '../src/algorithms/sdk';
import { DEFAULT_BALANCE_CONFIG, FIXED_DT, cloneBalanceConfig } from '../src/engine/balance';
import { TankBattleEngine } from '../src/engine/engine';
import type { MatchConfig } from '../src/engine/types';

function runHeadlessMatch(config: MatchConfig, maxTicks = 60 * 140) {
  const engine = new TankBattleEngine(config, getAlgorithmById);
  for (let i = 0; i < maxTicks; i++) {
    engine.step(FIXED_DT);
    if (engine.getPhase() === 'finished') break;
  }
  return engine.getSnapshot();
}

describe('Pluggable Algorithm SDK & Neon vs Basic Bot', () => {
  it('supports dynamically registering a new third-party algorithm', () => {
    const customAlgo: TankAlgorithm = {
      meta: {
        id: 'future-model-v9',
        name: 'Future Model V9',
        shortLabel: 'V9',
        version: '0.1.0',
        author: 'FutureModel',
        description: 'Test dynamic registration',
        badgeColor: '#e879f9',
      },
      createController: () => ({
        update: (obs) => ({
          moveX: 0,
          moveY: 0,
          aimAngle: obs.self.turretAngle,
          fire: false,
        }),
      }),
    };

    registerAlgorithm(customAlgo);
    expect(getAlgorithmById('future-model-v9').meta.name).toBe('Future Model V9');
    expect(getAllAlgorithms().some((a) => a.meta.id === 'future-model-v9')).toBe(true);
  });

  it('Neon strictly holds fire and sidesteps when a teammate blocks line of fire', () => {
    const ctrl = neonBotAlgorithm.createController({
      tankId: 'n1',
      teamId: 't1',
      tankClass: 'assault',
      seed: 1,
    });
    const base = DEFAULT_BALANCE_CONFIG.classes.assault;
    const obs: TankObservation = {
      tick: 10,
      dt: FIXED_DT,
      elapsedTime: 1,
      self: {
        id: 'n1',
        teamId: 't1',
        teamIndex: 0,
        tankClass: 'assault',
        algorithmId: 'neon',
        x: 200,
        y: 300,
        vx: 0,
        vy: 0,
        hullAngle: 0,
        turretAngle: 0,
        radius: base.tankRadius,
        hp: 120,
        maxHp: 120,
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
        effectiveSplashRadius: 0,
        effectiveSplashDamage: 0,
        effectiveRange: base.bulletRange,
        effectiveBulletRadius: base.bulletRadius,
      },
      teammates: [
        {
          id: 'n2',
          teamId: 't1',
          teamIndex: 0,
          tankClass: 'heavy',
          algorithmId: 'neon',
          x: 310,
          y: 300,
          vx: 0,
          vy: 0,
          hullAngle: 0,
          turretAngle: 0,
          radius: 14,
          hp: 200,
          maxHp: 210,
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
          tankClass: 'assault',
          algorithmId: 'basic-bot',
          x: 450,
          y: 300,
          vx: 0,
          vy: 0,
          hullAngle: Math.PI,
          turretAngle: Math.PI,
          radius: 12.5,
          hp: 120,
          maxHp: 120,
          shield: 0,
          fireCooldown: 0,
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
          currentRadius: 950,
          initialRadius: 950,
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
    // Should sidestep vertically (non-zero Y) to open a clear firing lane
    expect(Math.abs(cmd.moveY)).toBeGreaterThan(0.2);
  });

  it('Neon team decisively beats Basic Bot team in 4v4 matches while keeping friendly fire near zero', () => {
    let neonWins = 0;
    let totalNeonFriendlyHits = 0;
    let totalNeonShots = 0;
    const seeds = [101, 202, 303, 404];
    const mapIds: Array<MatchConfig['mapId']> = [
      'crossfire-arena',
      'shattered-district',
      'twin-canals',
      'procedural',
    ];

    for (let i = 0; i < seeds.length; i++) {
      const snap = runHeadlessMatch({
        mapId: mapIds[i],
        mapSeed: seeds[i],
        matchSeed: seeds[i],
        rules: {
          friendlyFire: true,
          powerUpsEnabled: true,
          suddenDeathEnabled: true,
          suddenDeathStartTime: 90,
        },
        balance: cloneBalanceConfig(DEFAULT_BALANCE_CONFIG),
        teams: [
          {
            id: 'neon_team',
            name: 'Neon Squad',
            color: '#38bdf8',
            accentColor: '#0369a1',
            slots: [
              { id: 'n1', tankClass: 'assault', algorithmId: 'neon' },
              { id: 'n2', tankClass: 'heavy', algorithmId: 'neon' },
              { id: 'n3', tankClass: 'sniper', algorithmId: 'neon' },
              { id: 'n4', tankClass: 'scout', algorithmId: 'neon' },
            ],
          },
          {
            id: 'bot_team',
            name: 'Basic Squad',
            color: '#f43f5e',
            accentColor: '#9f1239',
            slots: [
              { id: 'b1', tankClass: 'assault', algorithmId: 'basic-bot' },
              { id: 'b2', tankClass: 'heavy', algorithmId: 'basic-bot' },
              { id: 'b3', tankClass: 'sniper', algorithmId: 'basic-bot' },
              { id: 'b4', tankClass: 'scout', algorithmId: 'basic-bot' },
            ],
          },
        ],
      });

      expect(snap.phase).toBe('finished');
      if (snap.winnerTeamId === 'neon_team') neonWins++;
      for (const st of snap.tankStats) {
        if (st.teamId === 'neon_team') {
          totalNeonFriendlyHits += st.shotsHitFriendly;
          totalNeonShots += st.shotsFired;
          expect(st.thinkErrors).toBe(0);
        }
      }
    }

    // Neon should dominate the baseline bot across diverse maps
    expect(neonWins).toBeGreaterThanOrEqual(3);
    // Friendly fire ratio for Neon must remain ultra-low (< 1.5% of shots even in intense 4v4)
    const ffRate = totalNeonShots > 0 ? totalNeonFriendlyHits / totalNeonShots : 0;
    expect(ffRate).toBeLessThan(0.015);
  });
});
