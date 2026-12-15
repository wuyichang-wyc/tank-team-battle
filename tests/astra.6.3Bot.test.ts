import { describe, expect, it } from 'vitest';
import { getAiAlgorithms, getAlgorithmById } from '../src/algorithms/registry';
import type { TankClassId, TankObservation } from '../src/algorithms/sdk';
import { cloneBalanceConfig, FIXED_DT, TANK_CLASS_ORDER } from '../src/engine/balance';
import { TankBattleEngine } from '../src/engine/engine';
import { buildSharedFrameViews, buildTankObservation } from '../src/engine/observation';

const id = 'astra-6.3';
function battle(classes: ReadonlyArray<TankClassId>) {
  return new TankBattleEngine({
    mapId: 'iron-core-ring', mapSeed: 123, matchSeed: 63,
    rules: { friendlyFire: true, powerUpsEnabled: true, suddenDeathEnabled: true, suddenDeathStartTime: 0 },
    balance: cloneBalanceConfig(),
    teams: ['a', 'b'].map(team => ({
      id: team, name: team, color: '#fff', accentColor: '#abc',
      slots: classes.map((tankClass, i) => ({ id: team + i, tankClass, algorithmId: id })),
    })),
  }, getAlgorithmById);
}

function arena(type: TankClassId = 'assault') {
  const engine = battle([type]);
  const snap = engine.getSnapshot();
  const frame = buildSharedFrameViews(snap.tanks, [], [], engine.grid, snap.safeZone);
  const obs = buildTankObservation(snap.tanks[0], 1, FIXED_DT, FIXED_DT, frame, true, engine.balance);
  obs.map = { ...obs.map, tiles: Array(snap.cols * snap.rows).fill('empty') };
  obs.self = { ...obs.self, x: 400, y: 400, turretAngle: 0, fireCooldown: 0 };
  obs.enemies = [{ ...obs.enemies[0], x: 560, y: 400, fireCooldown: 0.8 }];
  return obs;
}

function addSteelInRing(obs: TankObservation) {
  const { cols, rows, tiles } = obs.map;
  const cells = [...tiles];
  cells[(rows / 2 + 1) * cols + cols / 2] = 'steel';
  obs.map = { ...obs.map, tiles: cells };
}

function decide(obs: TankObservation, seed = 63) {
  const controller = getAlgorithmById(id).createController({
    tankId: obs.self.id, teamId: obs.self.teamId, tankClass: obs.self.tankClass, seed,
  });
  return controller.update(obs, new Map());
}

describe('Astra 6.3', () => {
  it('keeps the existing Astra selectable alongside a distinct controller', () => {
    const ids = getAiAlgorithms().map(a => a.meta.id);
    expect(ids).toEqual(expect.arrayContaining(['astra', id]));
    expect(getAlgorithmById(id)).not.toBe(getAlgorithmById('astra'));
  });

  it('respects the actual turret turn and cooldown, then fires on a clear lane', () => {
    const obs = arena();
    expect(decide(obs).fire).toBe(true);
    obs.self.turretAngle = Math.PI;
    expect(decide(obs).fire).toBe(false);
    obs.self.turretAngle = 0;
    obs.self.fireCooldown = 0.05;
    expect(decide(obs).fire).toBe(false);
  });

  it('checks both the lane and the first splash point, including mixed teams', () => {
    const obs = arena('demolisher');
    const ally = { ...obs.enemies[0], id: 'ally', teamId: 'a', x: 480, algorithmId: 'human' };
    obs.teammates = [ally];
    expect(decide(obs)).toMatchObject({ fire: false, debug: { friendlyFireBlocked: true } });
    obs.teammates = [{ ...ally, x: 560, y: 444 }];
    expect(decide(obs)).toMatchObject({ fire: false, debug: { friendlyFireBlocked: true } });
    obs.rules.friendlyFire = false;
    expect(decide(obs).fire).toBe(true);
  });

  it('moves off a collision course in open space without modifying the observation', () => {
    const obs = arena();
    obs.bullets = [{
      id: 'bullet', ownerId: 'b_u1', teamId: 'b', tankClass: 'assault', x: 490, y: 400,
      vx: -430, vy: 0, speed: 430, radius: 4, damage: 24, splashRadius: 0,
      splashDamage: 0, wallDamage: 1, remainingRange: 300,
    }];
    const before = structuredClone(obs);
    const cmd = decide(obs);
    expect(Math.abs(cmd.moveY)).toBeGreaterThan(0.7);
    expect(obs).toEqual(before);
  });

  it('keeps an ally behind a moving opponent safe if the opponent moves away', () => {
    const obs = arena();
    obs.teammates = [{ ...obs.enemies[0], id: 'a_u2', teamId: 'a', x: 640 }];
    expect(decide(obs)).toMatchObject({ fire: false, debug: { friendlyFireBlocked: true } });
    obs.rules.friendlyFire = false;
    expect(decide(obs).fire).toBe(true);
  });

  it('closes an open gap when ready and backs off while recovering', () => {
    const obs = arena();
    obs.enemies = [{ ...obs.enemies[0], x: 481 }];
    expect(decide(obs).moveX).toBeGreaterThan(0);
    obs.self.fireCooldown = 0.46;
    obs.enemies = [{ ...obs.enemies[0], fireCooldown: 0 }];
    expect(decide(obs).moveX).toBeLessThan(0);
  });

  it('checks splash near an intervening unit before the selected target', () => {
    const obs = arena('demolisher');
    const enemy = obs.enemies[0];
    obs.enemies = [
      { ...enemy, x: 620, hp: 1 },
      { ...enemy, id: 'b_u2', x: 480, tankClass: 'heavy', hp: 210, maxHp: 210, shield: 60 },
    ];
    obs.teammates = [{ ...enemy, id: 'a_u2', teamId: 'a', x: 480, y: 452 }];
    expect(decide(obs)).toMatchObject({ fire: false, debug: { friendlyFireBlocked: true } });
    obs.teammates = [];
    expect(decide(obs).fire).toBe(true);
  });

  it('seeks a comeback instead of waiting out a losing tie-break at 300 seconds', () => {
    const obs = arena();
    obs.self.hp = 35;
    obs.elapsedTime = 293;
    obs.map.safeZone = { ...obs.map.safeZone, active: false, enabled: false };
    const opponent = { ...obs.enemies[0], x: 760 };
    obs.enemies = [opponent, { ...opponent, id: 'c_u1', teamId: 'c', y: 455 }];
    expect(decide(obs).moveX).toBeGreaterThan(0.65);
  });

  it('can move away from the zone to exit a U-shaped dead end', () => {
    const obs = arena();
    const tiles = [...obs.map.tiles];
    for (let k = 10; k <= 14; k++) {
      tiles[k * obs.map.cols + 14] = 'steel';
      tiles[10 * obs.map.cols + k] = tiles[14 * obs.map.cols + k] = 'steel';
    }
    obs.map = { ...obs.map, tiles, safeZone: { ...obs.map.safeZone, currentRadius: 120, remainingShrinkTime: 0 } };
    expect(decide(obs).moveX).toBeLessThan(-0.5);
  });

  it('avoids chasing into a crowd, then switches plans immediately when one team remains', () => {
    const obs = arena();
    const opponent = { ...obs.enemies[0], x: 760 };
    obs.enemies = [opponent, { ...opponent, teamId: 'c', id: 'c_u1', y: 450 }];
    const controller = getAlgorithmById(id).createController({
      tankId: obs.self.id, teamId: obs.self.teamId, tankClass: obs.self.tankClass, seed: 3,
    });
    const memory = new Map();
    expect(controller.update(obs, memory).moveX).toBeLessThan(0.3);
    obs.enemies = [opponent];
    obs.tick++;
    expect(controller.update(obs, memory).moveX).toBeGreaterThan(0.7);
  });

  it('limits pursuit only in six-team games with a blocked final ring until the last rival', () => {
    const obs = arena();
    const rival = obs.enemies[0];
    const others = ['c', 'd', 'e', 'f'].map((teamId, i) => ({
      ...rival, teamId, id: teamId + '_u1', x: 1200, y: 300 + i * 80,
    }));
    const controller = getAlgorithmById(id).createController({
      tankId: obs.self.id, teamId: obs.self.teamId, tankClass: obs.self.tankClass, seed: 63,
    });
    const memory = new Map();
    obs.enemies = [rival, ...others];
    expect(decide(obs).moveX).toBeGreaterThan(0.7);
    addSteelInRing(obs);
    expect(controller.update(obs, memory).moveX).toBeLessThan(0.3);
    obs.tick++;
    obs.enemies = [rival, others[0]];
    expect(controller.update(obs, memory).moveX).toBeLessThan(0.3);
    // Same remaining opponents in a match that started with only three teams.
    expect(decide(obs).moveX).toBeGreaterThan(0.7);
    obs.tick++;
    obs.enemies = [rival];
    expect(controller.update(obs, memory).moveX).toBeGreaterThan(0.7);
  });

  it('counts rival teams, not tanks, in a five-on-five opening', () => {
    const obs = arena();
    addSteelInRing(obs);
    const rival = obs.enemies[0];
    obs.teammates = Array.from({ length: 4 }, (_, i) => ({
      ...obs.self, id: 'a_u' + (i + 2), x: 240, y: 250 + i * 80,
    }));
    obs.enemies = [rival, ...obs.teammates.map((t, i) => ({
      ...rival, id: 'b_u' + (i + 2), x: 1000, y: t.y,
    }))];
    expect(decide(obs).moveX).toBeGreaterThan(0.7);

    // With one rival team the original return path goes straight to the inner ring.
    const z = obs.map.safeZone;
    obs.map.safeZone = { ...z, currentRadius: 400, remainingShrinkTime: 28 };
    obs.self = { ...obs.self, x: z.cx - 395, y: z.cy };
    const dest = decide(obs).debug?.path?.at(-1);
    expect(dest?.x).toBeCloseTo(z.cx - z.minRadius * 0.48);
  });

  it('returns partway into a shrinking zone and keeps outer formation slots inside the final ring', () => {
    const obs = arena();
    addSteelInRing(obs);
    const z = obs.map.safeZone;
    obs.enemies = ['b', 'c', 'd', 'e', 'f'].map((teamId, i) => ({
      ...obs.enemies[0], teamId, id: teamId + '_u1', x: 1300, y: z.cy + (i - 2) * 50,
    }));
    function destinationRadius(currentRadius: number, time: number, radial: number) {
      obs.map.safeZone = { ...z, currentRadius, remainingShrinkTime: time };
      obs.self = { ...obs.self, x: z.cx - radial, y: z.cy };
      const dest = decide(obs, 8).debug?.path?.at(-1);
      if (!dest) throw new Error('Expected a clear path on the left side of the ring');
      return Math.hypot(dest.x - z.cx, dest.y - z.cy);
    }
    const retreat = destinationRadius(400, 28, 395);
    expect(retreat).toBeGreaterThan(z.minRadius);
    expect(retreat).toBeLessThan(350);
    expect(destinationRadius(z.minRadius, 0, 25)).toBeLessThanOrEqual(z.minRadius - obs.self.radius);
  });

  it('allocates a single repair pack to the wounded member regardless of update order', () => {
    const obs = arena();
    obs.enemies = [{ ...obs.enemies[0], x: 1100 }];
    const hurt = { ...obs.self, id: 'a_u2', x: 300, hp: 30 };
    const other = { ...obs, self: hurt, teammates: [obs.self] };
    obs.teammates = [hurt];
    obs.powerUps = other.powerUps = [{
      id: 'p1', kind: 'repair', x: 200, y: 400, radius: 14, spawnEta: 0, ready: true, ttl: 20,
    }];
    for (const order of [[obs, other], [other, obs]]) {
      const memory = new Map();
      for (const view of order) {
        const s = view.self;
        const controller = getAlgorithmById(id).createController({
          tankId: s.id, teamId: s.teamId, tankClass: s.tankClass, seed: 7,
        });
        const cmd = controller.update(view, memory);
        if (s.id === hurt.id) expect(cmd.moveX).toBeLessThan(-0.7);
        else expect(cmd.moveX).toBeGreaterThan(0.7);
      }
    }
  });

  it('uses a reachable destination when the center of the zone is steel', () => {
    const engine = battle(['assault']);
    const start = engine.getSnapshot();
    const s = start.tanks[0];
    const distance = () => Math.hypot(s.x - start.safeZone.cx, s.y - start.safeZone.cy);
    const initial = distance();
    engine.setSafeZoneSpeed(8);
    for (let tick = 0; tick < 480; tick++) engine.step();
    expect(distance()).toBeLessThan(initial - 330);
    expect(engine.getSnapshot().tankStats.every(t => t.thinkErrors === 0)).toBe(true);
  });

  it('replays both teams deterministically with all five classes', () => {
    function play() {
      const engine = battle(TANK_CLASS_ORDER);
      for (let tick = 0; tick < 400; tick++) engine.step();
      const snap = engine.getSnapshot();
      expect(snap.tankStats.every(t => t.algorithmId === id && t.thinkErrors === 0)).toBe(true);
      expect(snap.tankStats.some(t => t.shotsFired > 0)).toBe(true);
      return snap.tanks.map(t => [t.x, t.y, t.hp, t.turretAngle]);
    }
    expect(play()).toEqual(play());
  });
});
