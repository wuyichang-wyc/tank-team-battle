import { describe, expect, it } from 'vitest';
import { astraBotAlgorithm, steerLocally } from '../src/algorithms/astraBot';
import { getAiAlgorithms, getAlgorithmById } from '../src/algorithms/registry';
import type { TankAlgorithm, TankClassId, TankObservation } from '../src/algorithms/sdk';
import { cloneBalanceConfig, FIXED_DT } from '../src/engine/balance';
import { TankBattleEngine } from '../src/engine/engine';
import { buildSharedFrameViews, buildTankObservation } from '../src/engine/observation';
import type { MatchConfig } from '../src/engine/types';

const stationaryTarget: TankAlgorithm = {
  meta: {
    id: 'stationary', name: '测试靶', shortLabel: '靶', version: '1',
    author: 'test', description: '', badgeColor: '#fff',
  },
  createController: () => ({
    update: () => ({ moveX: 0, moveY: 0, aimAngle: 0, fire: false }),
  }),
};

function createArena(tankClass: TankClassId) {
  const config: MatchConfig = {
    mapId: 'crossfire-arena', mapSeed: 29, matchSeed: 17,
    rules: {
      friendlyFire: true, powerUpsEnabled: false,
      suddenDeathEnabled: false, suddenDeathStartTime: 120,
    },
    balance: cloneBalanceConfig(),
    teams: [
      { id: 'blue', name: 'A', color: '#00f', accentColor: '#fff',
        slots: [{ id: 'a', tankClass, algorithmId: 'astra' }] },
      { id: 'red', name: 'B', color: '#f00', accentColor: '#fff',
        slots: [{ id: 'b', tankClass: 'assault', algorithmId: 'stationary' }] },
    ],
  };
  return new TankBattleEngine(config, (id) =>
    id === stationaryTarget.meta.id ? stationaryTarget : getAlgorithmById(id));
}

function openLane(tankClass: TankClassId) {
  const engine = createArena(tankClass);
  const snap = engine.getSnapshot();
  const self = { ...snap.tanks[0], x: 480, y: 480, turretAngle: 0, fireCooldown: 0 };
  const enemy = { ...snap.tanks[1], x: 680, y: 480 };
  engine.grid.tiles.fill('empty');
  engine.grid.tileHp.fill(0);
  const frame = buildSharedFrameViews([self, enemy], [], [], engine.grid, snap.safeZone);
  return buildTankObservation(self, 60, FIXED_DT, 1, frame, true, engine.balance);
}

function decide(observation: TankObservation, teamMemory = new Map<string, unknown>()) {
  const self = observation.self;
  const controller = astraBotAlgorithm.createController({
    tankId: self.id, teamId: self.teamId, tankClass: self.tankClass, seed: 17,
  });
  return controller.update(observation, teamMemory);
}

describe('Astra bot', () => {
  it('registers the same selectable controller that the engine resolves', () => {
    expect(getAiAlgorithms()).toContain(astraBotAlgorithm);
    expect(getAlgorithmById('astra')).toBe(astraBotAlgorithm);
  });

  it.each([
    { tankClass: 'assault', allyPosition: { x: 580, y: 480 }, hazard: 'direct hit' },
    { tankClass: 'demolisher', allyPosition: { x: 680, y: 518 }, hazard: 'splash' },
  ] as const)('guards against $hazard when friendly fire is enabled', ({ tankClass, allyPosition }) => {
    const observation = openLane(tankClass);
    observation.teammates = [{ ...observation.self, id: 'ally', ...allyPosition }];
    expect(decide(observation).fire).toBe(false);
    observation.rules = { ...observation.rules, friendlyFire: false };
    expect(decide(observation).fire).toBe(true);
  });

  it('uses a steel wall to splash a nearby enemy and holds fire when an ally enters the blast', () => {
    const obs = openLane('demolisher');
    obs.self.y = 496;
    obs.enemies = [{ ...obs.enemies[0], x: 688, y: obs.self.y }];
    const tiles = [...obs.map.tiles];
    tiles[15 * obs.map.cols + 20] = 'steel';
    obs.map.tiles = tiles;
    const shot = decide(obs);
    expect(shot.fire).toBe(true);
    const impact = shot.debug!.aimPoint!;
    expect(impact.x).toBeLessThan(obs.enemies[0].x - obs.enemies[0].radius);
    expect(Math.hypot(impact.x - obs.enemies[0].x, impact.y - obs.enemies[0].y))
      .toBeLessThan(obs.self.effectiveSplashRadius + obs.enemies[0].radius);
    obs.teammates = [{ ...obs.self, id: 'ally', x: 628, y: 456 }];
    expect(decide(obs).fire).toBe(false);
  });

  it('maintains a shared target and advances in separate slots as two opponents cross in priority', () => {
    const upper = openLane('assault'), lower = openLane('assault');
    Object.assign(upper.self, { id: 'upper', y: 448 });
    Object.assign(lower.self, { id: 'lower', y: 512 });
    upper.teammates = [lower.self];
    lower.teammates = [upper.self];
    const north = { ...upper.enemies[0], id: 'north', x: 749, y: 420 };
    const south = { ...north, id: 'south', x: 751, y: 540 };
    upper.enemies = [north, south];
    lower.tick++;
    lower.elapsedTime += lower.dt;
    lower.enemies = [{ ...north, x: 751 }, { ...south, x: 749 }];
    const memory = new Map<string, unknown>();
    const first = decide(upper, memory);
    const independent = decide(lower);
    const together = decide(lower, memory);
    expect(first.debug!.targetId).not.toBe(independent.debug!.targetId);
    expect(together.debug!.targetId).toBe(first.debug!.targetId);
    expect(first.moveX).toBeGreaterThan(0);
    expect(together.moveX).toBeGreaterThan(0);
    expect(first.debug!.path!.at(-1)).not.toEqual(together.debug!.path!.at(-1));
  });

  it('turns toward a clear target before firing', () => {
    const observation = openLane('assault');
    observation.self.turretAngle = Math.PI;
    const command = decide(observation);
    expect(Math.cos(command.aimAngle)).toBeGreaterThan(0.9);
    expect(command.fire).toBe(false);
  });

  it('pulls the squad away from two rival teams and resumes pursuit as soon as one is eliminated', () => {
    const obs = openLane('assault');
    obs.teammates = [{ ...obs.self, id: 'ally', y: obs.self.y + 36 }];
    const nearest = obs.enemies[0];
    obs.enemies = [nearest, { ...nearest, id: 'third', teamId: 'green', y: nearest.y + 80 }];
    const memory = new Map<string, unknown>();
    expect(decide(obs, memory).moveX).toBeLessThan(0);
    obs.tick++;
    obs.elapsedTime += obs.dt;
    obs.enemies = [nearest];
    expect(decide(obs, memory).moveX).toBeGreaterThan(0);
  });

  it('leads a crossing scout for the full flight of a long shot', () => {
    const obs = openLane('assault');
    const target = { ...obs.enemies[0], x: obs.self.x + 500, vy: 148 };
    obs.enemies = [target];
    const point = decide(obs).debug!.aimPoint!;
    const travel = (Math.hypot(point.x - obs.self.x, point.y - obs.self.y) - obs.self.radius * 0.55)
      / obs.self.effectiveBulletSpeed;
    expect(travel).toBeGreaterThan(1);
    expect(Math.abs(point.y - target.y - target.vy * travel)).toBeLessThan(2);
  });

  it('guards a late ally crossing but allows a shot with an ally beside the empty range endpoint', () => {
    const obs = openLane('demolisher');
    obs.enemies = [{ ...obs.enemies[0], x: obs.self.x + 450 }];
    obs.teammates = [{ ...obs.self, id: 'ally', x: obs.self.x + 360, y: obs.self.y + 175, vy: -148 }];
    expect(decide(obs).fire).toBe(false);
    obs.enemies = [{ ...obs.enemies[0], x: obs.self.x + 100 }];
    obs.teammates = [{ ...obs.self, id: 'ally', x: obs.self.x + 480, y: obs.self.y + 50 }];
    expect(decide(obs).fire).toBe(true);
  });

  it('passes up an unreachable repair pack but takes the same pack when the road opens', () => {
    const obs = openLane('assault');
    obs.self.hp = 24;
    const { cols, tileSize } = obs.map;
    const col = 17, row = 15;
    obs.powerUps = [{ id: 'pack', kind: 'repair', ready: true, radius: 14, spawnEta: 0, ttl: 22,
      x: (col + 0.5) * tileSize, y: (row + 0.5) * tileSize }];
    const tiles = [...obs.map.tiles];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx || dy) tiles[(row + dy) * cols + col + dx] = 'steel';
      }
    }
    obs.map.tiles = tiles;
    expect(decide(obs).debug?.stateLabel).not.toBe('拾取补给');
    tiles[row * cols + col - 1] = 'empty';
    expect(decide(obs).debug?.stateLabel).toBe('拾取补给');
  });

  it('moves back into the safe zone when an enemy is farther outside', () => {
    const observation = openLane('assault');
    observation.map.safeZone = {
      ...observation.map.safeZone, enabled: true, active: true,
      cx: 256, cy: observation.self.y, currentRadius: 100,
    };
    expect(decide(observation).moveX).toBeLessThan(0);
  });

  it('changes course for a wall explosion that will reach the planned route', () => {
    const obs = openLane('assault');
    Object.assign(obs.self, { x: 475, y: 478 });
    const tiles = [...obs.map.tiles];
    tiles[16 * obs.map.cols + 16] = 'steel';
    obs.map.tiles = tiles;
    const shell = obs.rules.balance.classes.demolisher;
    obs.bullets = [{ id: 'incoming', ownerId: obs.enemies[0].id, teamId: obs.enemies[0].teamId,
      tankClass: 'demolisher', x: 400, y: 528, vx: shell.bulletSpeed, vy: 0,
      speed: shell.bulletSpeed, remainingRange: 300, radius: shell.bulletRadius, damage: shell.bulletDamage,
      splashRadius: shell.splashRadius, splashDamage: shell.splashDamage, wallDamage: shell.wallDamage }];
    const decision = steerLocally(obs, { x: 0, y: 1 }, 1);
    expect(decision.dodging).toBe(true);
    expect(decision.threatBulletIds).toContain('incoming');
  });

  it('travels from its spawn and eliminates a stationary opponent through the engine', () => {
    const engine = createArena('assault');
    for (let frame = 0; frame < 60 * 90; frame++) {
      if (engine.step(FIXED_DT).some(event => event.type === 'match_end')) break;
    }
    const result = engine.getSnapshot();
    const shooter = result.tankStats.find(tank => tank.algorithmId === 'astra')!;
    expect(shooter.thinkErrors).toBe(0);
    expect(shooter.shotsFired).toBeGreaterThan(0);
    expect(shooter.shotsHitEnemy).toBeGreaterThan(0);
    expect(result.winnerTeamId).toBe('blue');
    expect(result.endReason).toBe('last_team_standing');
  });
});
