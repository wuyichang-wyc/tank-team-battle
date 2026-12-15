import { describe, expect, it } from 'vitest';
import type { TankAlgorithm, TankCommand } from '../src/algorithms/sdk';
import { DEFAULT_BALANCE_CONFIG, FIXED_DT, MAX_TEAMS, MAX_TOTAL_TANKS, cloneBalanceConfig } from '../src/engine/balance';
import { TankBattleEngine } from '../src/engine/engine';
import { getSpawnAnchorIndices, shuffleSpawnAnchors } from '../src/engine/maps';
import type { MatchConfig } from '../src/engine/types';
import { createPresetTeams, detectActivePreset, getPresetDefinitions } from '../src/ui/storage';

function makeStaticAlgo(id: string, fn: (obs: Parameters<ReturnType<TankAlgorithm['createController']>['update']>[0]) => TankCommand): TankAlgorithm {
  return {
    meta: {
      id,
      name: id,
      shortLabel: id.slice(0, 4).toUpperCase(),
      version: '1.0.0',
      author: 'Test',
      description: 'Test helper',
      badgeColor: '#fff',
    },
    createController: () => ({
      update: (obs) => fn(obs),
    }),
  };
}

function createBaseConfig(overrides?: Partial<MatchConfig>): MatchConfig {
  return {
    mapId: 'crossfire-arena',
    mapSeed: 100,
    matchSeed: 100,
    rules: {
      friendlyFire: true,
      powerUpsEnabled: false,
      suddenDeathEnabled: false,
      suddenDeathStartTime: 120,
    },
    balance: cloneBalanceConfig(DEFAULT_BALANCE_CONFIG),
    teams: [
      {
        id: 't1',
        name: 'Alpha',
        color: '#38bdf8',
        accentColor: '#0369a1',
        slots: [{ id: 's1', tankClass: 'assault', algorithmId: 'algo_a' }],
      },
      {
        id: 't2',
        name: 'Bravo',
        color: '#f43f5e',
        accentColor: '#9f1239',
        slots: [{ id: 's2', tankClass: 'assault', algorithmId: 'algo_b' }],
      },
    ],
    ...overrides,
  };
}

describe('TankBattleEngine core mechanics', () => {
  it('redistributes each team on roster edits while keeping duelists on opposite diagonals', () => {
    for (let count = 2; count <= MAX_TEAMS; count++) {
      let previous = getSpawnAnchorIndices(count);
      for (let edit = 0; edit < 30; edit++) {
        const next = shuffleSpawnAnchors(count, previous);
        expect(new Set(next).size).toBe(count);
        expect(next.every((anchor, i) => anchor !== previous[i])).toBe(true);
        if (count === 2) {
          expect([[0, 1], [2, 3]]).toContainEqual([...next].sort());
          expect(next.some((anchor) => previous.includes(anchor))).toBe(false);
        }
        previous = next;
      }
    }
  });

  it('starts teams at the saved preview positions and falls back for older or invalid layouts', () => {
    const idle = makeStaticAlgo('idle', () => ({ moveX: 0, moveY: 0, aimAngle: 0, fire: false }));
    for (const [assigned, expected] of [
      [[3, 2], [3, 2]],
      [undefined, [0, 1]],
      [[5, 5], [0, 1]],
      [[7, 2], [0, 1]],
      [[3], [0, 1]],
    ] as const) {
      const engine = new TankBattleEngine(createBaseConfig({ spawnAnchorIndices: assigned }), () => idle);
      const { spawnAnchors, tileSize } = engine.mapDef;
      const tanks = engine.getSnapshot().tanks;
      expected.forEach((idx, i) => {
        expect(tanks[i].x).toBe((spawnAnchors[idx].col + 0.5) * tileSize);
        expect(tanks[i].y).toBe((spawnAnchors[idx].row + 0.5) * tileSize);
      });
    }
  });

  it('supports smooth 360-degree diagonal movement and independent turret aiming', () => {
    const diagMover = makeStaticAlgo('algo_a', () => ({
      moveX: 1,
      moveY: 1,
      aimAngle: -Math.PI / 2,
      fire: false,
    }));
    const idle = makeStaticAlgo('algo_b', () => ({
      moveX: 0,
      moveY: 0,
      aimAngle: 0,
      fire: false,
    }));

    const engine = new TankBattleEngine(createBaseConfig(), (id) =>
      id === 'algo_a' ? diagMover : idle,
    );
    const before = engine.getSnapshot().tanks[0];
    const startX = before.x;
    const startY = before.y;

    for (let i = 0; i < 60; i++) {
      engine.step(FIXED_DT);
    }

    const after = engine.getSnapshot().tanks[0];
    expect(after.x).toBeGreaterThan(startX + 40);
    expect(after.y).toBeGreaterThan(startY + 40);
    // Turret independently rotated to -PI/2 while hull moved diagonally (+PI/4)
    expect(Math.abs(after.turretAngle - -Math.PI / 2)).toBeLessThan(0.15);
  });

  it('enforces friendlyFire ON vs OFF accurately in physics and stats', () => {
    // Two teammates spawn side-by-side in t1; slot 0 shoots directly at slot 1
    const friendlyShooter = makeStaticAlgo('shoot_ally', (obs) => {
      const ally = obs.teammates[0];
      const aimAngle = ally ? Math.atan2(ally.y - obs.self.y, ally.x - obs.self.x) : 0;
      return { moveX: 0, moveY: 0, aimAngle, fire: true };
    });
    const idle = makeStaticAlgo('idle', () => ({
      moveX: 0,
      moveY: 0,
      aimAngle: 0,
      fire: false,
    }));

    const makeCfg = (ff: boolean) =>
      createBaseConfig({
        rules: {
          friendlyFire: ff,
          powerUpsEnabled: false,
          suddenDeathEnabled: false,
          suddenDeathStartTime: 120,
        },
        teams: [
          {
            id: 't1',
            name: 'Alpha',
            color: '#38bdf8',
            accentColor: '#0369a1',
            slots: [
              { id: 's1', tankClass: 'heavy', algorithmId: 'shoot_ally' },
              { id: 's2', tankClass: 'scout', algorithmId: 'idle' },
            ],
          },
          {
            id: 't2',
            name: 'Bravo',
            color: '#f43f5e',
            accentColor: '#9f1239',
            slots: [{ id: 's3', tankClass: 'assault', algorithmId: 'idle' }],
          },
        ],
      });

    const resolver = (id: string) => (id === 'shoot_ally' ? friendlyShooter : idle);

    const engOn = new TankBattleEngine(makeCfg(true), resolver);
    for (let i = 0; i < 120; i++) engOn.step(FIXED_DT);
    const snapOn = engOn.getSnapshot();
    const allyOn = snapOn.tanks.find((t) => t.id === 't1_u2')!;
    const shooterStatOn = snapOn.tankStats.find((s) => s.tankId === 't1_u1')!;
    expect(allyOn.hp).toBeLessThan(allyOn.maxHp);
    expect(shooterStatOn.damageDealtFriendly).toBeGreaterThan(0);

    const engOff = new TankBattleEngine(makeCfg(false), resolver);
    for (let i = 0; i < 120; i++) engOff.step(FIXED_DT);
    const snapOff = engOff.getSnapshot();
    const allyOff = snapOff.tanks.find((t) => t.id === 't1_u2')!;
    const shooterStatOff = snapOff.tankStats.find((s) => s.tankId === 't1_u1')!;
    expect(allyOff.hp).toBe(allyOff.maxHp);
    expect(shooterStatOff.damageDealtFriendly).toBe(0);
  });

  it('applies custom BalanceConfig values and isolates throwing algorithms safely', () => {
    const balance = cloneBalanceConfig(DEFAULT_BALANCE_CONFIG);
    balance.classes.sniper.maxHp = 333;

    const buggy = makeStaticAlgo('buggy', () => {
      throw new Error('simulated AI crash');
    });
    const idle = makeStaticAlgo('idle', () => ({ moveX: 0, moveY: 0, aimAngle: 0, fire: false }));

    const cfg = createBaseConfig({
      balance,
      teams: [
        {
          id: 't1',
          name: 'Alpha',
          color: '#38bdf8',
          accentColor: '#0369a1',
          slots: [{ id: 's1', tankClass: 'sniper', algorithmId: 'buggy' }],
        },
        {
          id: 't2',
          name: 'Bravo',
          color: '#f43f5e',
          accentColor: '#9f1239',
          slots: [{ id: 's2', tankClass: 'assault', algorithmId: 'idle' }],
        },
      ],
    });

    const engine = new TankBattleEngine(cfg, (id) => (id === 'buggy' ? buggy : idle));
    expect(engine.getSnapshot().tanks[0].maxHp).toBe(333);

    expect(() => {
      for (let i = 0; i < 10; i++) engine.step(FIXED_DT);
    }).not.toThrow();

    const st = engine.getSnapshot().tankStats[0];
    expect(st.thinkErrors).toBe(10);
  });

  it('allows bullets to break destructible brick tiles and clear passage', () => {
    const brickBreaker = makeStaticAlgo('breaker', () => ({
      moveX: 0,
      moveY: 0,
      aimAngle: 0, // shoot East
      fire: true,
    }));
    const idle = makeStaticAlgo('idle', () => ({ moveX: 0, moveY: 0, aimAngle: 0, fire: false }));

    const engine = new TankBattleEngine(createBaseConfig(), (id) =>
      id === 'algo_a' ? brickBreaker : idle,
    );
    const shooter = engine.getSnapshot().tanks[0];
    // Place a brick tile directly east of the shooter
    const col = Math.floor(shooter.x / 32) + 2;
    const row = Math.floor(shooter.y / 32);
    const idx = row * engine.grid.cols + col;
    engine.grid.tiles[idx] = 'brick';
    engine.grid.tileHp[idx] = 2;

    for (let i = 0; i < 150; i++) {
      engine.step(FIXED_DT);
    }

    expect(engine.grid.tiles[idx]).toBe('empty');
    expect(engine.getSnapshot().tankStats[0].wallsDestroyed).toBeGreaterThanOrEqual(1);
  });

  it('respects custom shrink start time and shrink duration', () => {
    const idle = makeStaticAlgo('idle', () => ({ moveX: 0, moveY: 0, aimAngle: 0, fire: false }));
    const cfg = createBaseConfig({
      rules: {
        friendlyFire: true,
        powerUpsEnabled: false,
        suddenDeathEnabled: true,
        suddenDeathStartTime: 5,
        suddenDeathShrinkDuration: 10,
        suddenDeathNoKillAccelEnabled: false,
      },
    });
    const engine = new TankBattleEngine(cfg, () => idle);

    // After 4s: still counting down
    for (let i = 0; i < 4 * 60; i++) engine.step(FIXED_DT);
    const snap4 = engine.getSnapshot();
    expect(snap4.safeZone.active).toBe(false);
    expect(snap4.safeZone.currentRadius).toBeCloseTo(snap4.safeZone.initialRadius, 1);

    // After 10s total (5s of 10s shrink duration): halfway shrunk
    for (let i = 0; i < 6 * 60; i++) engine.step(FIXED_DT);
    const snap10 = engine.getSnapshot();
    expect(snap10.safeZone.active).toBe(true);
    const midRadius = (snap10.safeZone.initialRadius + snap10.safeZone.minRadius) / 2;
    expect(snap10.safeZone.currentRadius).toBeCloseTo(midRadius, 0);

    // After 16s total (> 5 + 10s): reached minRadius
    for (let i = 0; i < 6 * 60; i++) engine.step(FIXED_DT);
    const snap16 = engine.getSnapshot();
    expect(snap16.safeZone.currentRadius).toBeCloseTo(snap16.safeZone.minRadius, 1);
  });

  it('reduces shrink countdown when no tank dies within interval and resets on kill', () => {
    const idle = makeStaticAlgo('idle', () => ({ moveX: 0, moveY: 0, aimAngle: 0, fire: false }));
    const cfg = createBaseConfig({
      rules: {
        friendlyFire: true,
        powerUpsEnabled: false,
        suddenDeathEnabled: true,
        suddenDeathStartTime: 60,
        suddenDeathShrinkDuration: 40,
        suddenDeathNoKillAccelEnabled: true,
        suddenDeathNoKillInterval: 5,
        suddenDeathNoKillReduction: 12,
      },
    });

    const engine = new TankBattleEngine(cfg, () => idle);
    let accelEvents = 0;
    // Step 5.1s with zero kills -> countdown should drop by ~5.1s + 12s reduction
    for (let i = 0; i < Math.ceil(5.1 * 60); i++) {
      const evs = engine.step(FIXED_DT);
      accelEvents += evs.filter((e) => e.type === 'zone_accelerated' && e.reason === 'no_kill').length;
    }

    const snap = engine.getSnapshot();
    expect(accelEvents).toBe(1);
    expect(snap.safeZone.noKillTriggerCount).toBe(1);
    // Expected remaining ~ 60 - 5.1 - 12 = 42.9s
    expect(snap.safeZone.remainingCountdown).toBeLessThan(44);
    expect(snap.safeZone.remainingCountdown).toBeGreaterThan(41);
    expect(snap.safeZone.startTime).toBeLessThan(50);

    // Now test kill resets the no-kill timer before interval elapses
    const killer = makeStaticAlgo('killer', (obs) => {
      const ally = obs.teammates[0];
      const aimAngle = ally ? Math.atan2(ally.y - obs.self.y, ally.x - obs.self.x) : 0;
      return { moveX: 0, moveY: 0, aimAngle, fire: true };
    });
    const balance = cloneBalanceConfig(DEFAULT_BALANCE_CONFIG);
    balance.classes.heavy.bulletDamage = 200; // one-shot scout quickly
    const killCfg = createBaseConfig({
      balance,
      rules: {
        friendlyFire: true,
        powerUpsEnabled: false,
        suddenDeathEnabled: true,
        suddenDeathStartTime: 60,
        suddenDeathShrinkDuration: 40,
        suddenDeathNoKillAccelEnabled: true,
        suddenDeathNoKillInterval: 4,
        suddenDeathNoKillReduction: 10,
      },
      teams: [
        {
          id: 't1',
          name: 'Alpha',
          color: '#38bdf8',
          accentColor: '#0369a1',
          slots: [
            { id: 's1', tankClass: 'heavy', algorithmId: 'killer' },
            { id: 's2', tankClass: 'scout', algorithmId: 'idle' },
          ],
        },
        {
          id: 't2',
          name: 'Bravo',
          color: '#f43f5e',
          accentColor: '#9f1239',
          slots: [{ id: 's3', tankClass: 'assault', algorithmId: 'idle' }],
        },
      ],
    });
    const killEngine = new TankBattleEngine(killCfg, (id) => (id === 'killer' ? killer : idle));
    for (let i = 0; i < Math.ceil(4.2 * 60); i++) {
      killEngine.step(FIXED_DT);
    }
    const killSnap = killEngine.getSnapshot();
    // Ally died ~0.5s in, resetting stall timer, so by 4.2s no-kill acceleration should NOT have fired yet
    expect(killSnap.tanks.find((t) => t.id === 't1_u2')?.alive).toBe(false);
    expect(killSnap.safeZone.noKillTriggerCount).toBe(0);
  });

  it('supports manual shrink acceleration and immediate shrink trigger', () => {
    const idle = makeStaticAlgo('idle', () => ({ moveX: 0, moveY: 0, aimAngle: 0, fire: false }));
    const cfg = createBaseConfig({
      rules: {
        friendlyFire: true,
        powerUpsEnabled: false,
        suddenDeathEnabled: true,
        suddenDeathStartTime: 90,
        suddenDeathShrinkDuration: 40,
        suddenDeathNoKillAccelEnabled: false,
      },
    });
    const engine = new TankBattleEngine(cfg, () => idle);

    // 1. Accelerate during countdown: shaves 15s and bumps speed to 2x
    const r1 = engine.accelerateSafeZone();
    expect(r1.active).toBe(false);
    expect(r1.speedMult).toBe(2);
    expect(r1.remainingCountdown).toBe(75);

    // 2. Immediate trigger skips remaining countdown
    engine.triggerSafeZoneNow();
    const afterTrigger = engine.getSnapshot();
    expect(afterTrigger.safeZone.active).toBe(true);
    const radiusBefore = afterTrigger.safeZone.currentRadius;

    // 3. Accelerate while shrinking increases speed further (2x -> 3x -> 5x)
    const r2 = engine.accelerateSafeZone();
    expect(r2.speedMult).toBe(3);
    for (let i = 0; i < 60; i++) engine.step(FIXED_DT);
    const afterOneSecAt3x = engine.getSnapshot();
    // At 3x speed over 40s duration, 1s advances 3/40 = 7.5% of total radius span
    const expectedDrop = (afterTrigger.safeZone.initialRadius - afterTrigger.safeZone.minRadius) * (3 / 40);
    expect(radiusBefore - afterOneSecAt3x.safeZone.currentRadius).toBeCloseTo(expectedDrop, 0);
  });

  it('supports ±seconds countdown adjustments, restoring 1x speed, and pausing shrink (0x)', () => {
    const idle = makeStaticAlgo('idle', () => ({ moveX: 0, moveY: 0, aimAngle: 0, fire: false }));
    const cfg = createBaseConfig({
      rules: {
        friendlyFire: true,
        powerUpsEnabled: false,
        suddenDeathEnabled: true,
        suddenDeathStartTime: 25,
        suddenDeathShrinkDuration: 40,
        suddenDeathNoKillAccelEnabled: true,
        suddenDeathNoKillInterval: 15,
        suddenDeathNoKillReduction: 15,
      },
    });
    const engine = new TankBattleEngine(cfg, () => idle);

    // Step 5s -> countdown ~20s, stall timer ~5s
    for (let i = 0; i < 5 * 60; i++) engine.step(FIXED_DT);
    expect(engine.getSnapshot().safeZone.remainingCountdown).toBeCloseTo(20, 0);

    // +10s extends countdown to ~30s and resets stall timer
    engine.adjustSafeZoneCountdown(10);
    const afterPlus = engine.getSnapshot();
    expect(afterPlus.safeZone.remainingCountdown).toBeCloseTo(30, 0);
    expect(afterPlus.safeZone.timeSinceLastKill).toBe(0);

    // -10s drops countdown to ~20s, -30s drops to 0 and starts shrinking
    engine.adjustSafeZoneCountdown(-10);
    expect(engine.getSnapshot().safeZone.remainingCountdown).toBeCloseTo(20, 0);
    engine.adjustSafeZoneCountdown(-30);
    expect(engine.getSnapshot().safeZone.active).toBe(true);

    // Set speed to 4x, step 1s -> drops 4/40 of radius span
    engine.setSafeZoneSpeed(4);
    const r0 = engine.getSnapshot().safeZone.currentRadius;
    for (let i = 0; i < 60; i++) engine.step(FIXED_DT);
    const rAfter4x = engine.getSnapshot().safeZone.currentRadius;
    const span = engine.getSnapshot().safeZone.initialRadius - engine.getSnapshot().safeZone.minRadius;
    expect(r0 - rAfter4x).toBeCloseTo(span * (4 / 40), 0);

    // Restore normal 1x speed, step 1s -> drops only 1/40 of radius span
    engine.setSafeZoneSpeed(1);
    expect(engine.getSnapshot().safeZone.shrinkSpeedMult).toBe(1);
    for (let i = 0; i < 60; i++) engine.step(FIXED_DT);
    const rAfter1x = engine.getSnapshot().safeZone.currentRadius;
    expect(rAfter4x - rAfter1x).toBeCloseTo(span * (1 / 40), 0);

    // Pause shrink (0x), step 2s -> radius stays completely frozen
    engine.setSafeZoneSpeed(0);
    expect(engine.getSnapshot().safeZone.shrinkSpeedMult).toBe(0);
    for (let i = 0; i < 120; i++) engine.step(FIXED_DT);
    const rAfterPause = engine.getSnapshot().safeZone.currentRadius;
    expect(rAfterPause).toBeCloseTo(rAfter1x, 5);
  });

  it('generates valid multi-algorithm quick presets covering all registered AIs', () => {
    const defs = getPresetDefinitions();
    expect(defs.length).toBe(8);
    expect(DEFAULT_BALANCE_CONFIG.suddenDeath.startTime).toBe(90);

    for (const def of defs) {
      const teams = createPresetTeams(def.id);
      expect(teams.length).toBeGreaterThanOrEqual(2);
      expect(teams.length).toBeLessThanOrEqual(MAX_TEAMS);
      const totalTanks = teams.reduce((sum, t) => sum + t.slots.length, 0);
      expect(totalTanks).toBeLessThanOrEqual(MAX_TOTAL_TANKS);
      expect(detectActivePreset(teams)).toBe(def.id);
    }

    const expectedFlagship = new Set(['opus', 'carbon', 'neon', 'ds', 'ds2', 'astra', 'sol', 'astra-6.3']);

    const fullAi = createPresetTeams('all_ai_full');
    const fullAiIds = new Set(fullAi.map((t) => t.slots[0].algorithmId));
    expect(fullAiIds.size).toBe(MAX_TEAMS);
    expect(fullAi.reduce((s, t) => s + t.slots.length, 0)).toBe(30);
    for (const id of fullAiIds) {
      expect(expectedFlagship.has(id)).toBe(true);
    }

    // Re-rolling 6-team flagship preset avoids repeating the exact same 6-team combination
    const fullAiNext = createPresetTeams('all_ai_full', fullAi);
    const fullAiNextIds = new Set(fullAiNext.map((t) => t.slots[0].algorithmId));
    expect(fullAiNextIds.size).toBe(MAX_TEAMS);
    expect([...fullAiNextIds].sort().join('|')).not.toBe([...fullAiIds].sort().join('|'));

    // Across repeated draws, all flagship AIs (including astra-6.3) are reachable
    const seen = new Set<string>(fullAiIds);
    let prev = fullAi;
    for (let i = 0; i < 30 && seen.size < expectedFlagship.size; i++) {
      prev = createPresetTeams('all_ai_full', prev);
      for (const t of prev) seen.add(t.slots[0].algorithmId);
    }
    expect(seen).toEqual(expectedFlagship);

    const quickAi = createPresetTeams('all_ai_quick');
    const quickAiNext = createPresetTeams('all_ai_quick', quickAi);
    expect(quickAi.length).toBe(MAX_TEAMS);
    expect(quickAi.every((t) => t.slots.length === 3)).toBe(true);
    expect(quickAiNext.map((t) => t.slots[0].algorithmId).sort().join('|')).not.toBe(
      quickAi.map((t) => t.slots[0].algorithmId).sort().join('|'),
    );

    // Solo Royale (6x1)
    const solo = createPresetTeams('solo_royale');
    expect(solo.length).toBe(MAX_TEAMS);
    expect(solo.every((t) => t.slots.length === 1 && t.slots[0].tankClass === 'assault')).toBe(true);

    // Mirror Specialist Class (6x4) switches specialist class on re-click
    const mirror1 = createPresetTeams('mirror_class');
    const mirrorClass1 = mirror1[0].slots[0].tankClass;
    expect(mirror1.length).toBe(MAX_TEAMS);
    expect(
      mirror1.every((t) => t.slots.length === 4 && t.slots.every((s) => s.tankClass === mirrorClass1)),
    ).toBe(true);
    const mirror2 = createPresetTeams('mirror_class', mirror1);
    expect(mirror2[0].slots[0].tankClass).not.toBe(mirrorClass1);

    // All-Star Mystery Box (5v5 mixed flagship AIs + random tankClass)
    const mystery = createPresetTeams('allstar_mystery');
    expect(mystery.length).toBe(2);
    expect(mystery.every((t) => t.slots.length === 5 && t.slots.every((s) => s.tankClass === 'random'))).toBe(true);
    const mysteryAlgos = new Set(mystery.flatMap((t) => t.slots.map((s) => s.algorithmId)));
    expect(mysteryAlgos.size).toBe(expectedFlagship.size);
  });
});
