import { describe, expect, it } from 'vitest';
import type { BulletView, TankAlgorithm, TankClassId, TankObservation, TileKind } from '../src/algorithms/sdk';
import { solBotAlgorithm } from '../src/algorithms/solBot';
import { cloneBalanceConfig, FIXED_DT, MAP_COLS, MAP_ROWS, TILE_SIZE } from '../src/engine/balance';
import { TankBattleEngine } from '../src/engine/engine';
import { MapGrid } from '../src/engine/mapGrid';
import { buildSharedFrameViews, buildTankObservation } from '../src/engine/observation';

const stationaryTarget: TankAlgorithm = {
  meta: { ...solBotAlgorithm.meta, id: 'stationary-target', name: 'Stationary target' },
  createController: () => ({
    update: (obs) => ({ moveX: 0, moveY: 0, aimAngle: obs.self.turretAngle, fire: false }),
  }),
};

function makeMatch(tankClass: TankClassId = 'assault'): TankBattleEngine {
  return new TankBattleEngine({
    mapId: 'crossfire-arena',
    mapSeed: 2026,
    matchSeed: 2026,
    rules: {
      friendlyFire: true,
      powerUpsEnabled: false,
      suddenDeathEnabled: false,
      suddenDeathStartTime: 120,
    },
    balance: cloneBalanceConfig(),
    teams: [
      {
        id: 'sol-team', name: 'Sol', color: '#ffffff', accentColor: '#eeeeee',
        slots: [{ id: 'sol-tank', tankClass, algorithmId: 'sol' }],
      },
      {
        id: 'target-team', name: 'Target', color: '#000000', accentColor: '#222222',
        slots: [{ id: 'target-tank', tankClass: 'assault', algorithmId: stationaryTarget.meta.id }],
      },
    ],
  }, (id) => id === stationaryTarget.meta.id ? stationaryTarget : solBotAlgorithm);
}

function shotObservation(tankClass: TankClassId, allyOffset?: { x: number; y: number }): TankObservation {
  const engine = makeMatch(tankClass);
  const { tanks, safeZone } = engine.getSnapshot();
  const self = { ...tanks[0], x: 240, y: 304, turretAngle: 0, fireCooldown: 0 };
  const target = { ...tanks[1], x: 440, y: self.y };
  const lineup = [self, target];
  if (allyOffset) {
    lineup.push({
      ...target, id: 'ally', teamId: self.teamId, teamIndex: self.teamIndex,
      x: target.x + allyOffset.x, y: target.y + allyOffset.y,
    });
  }
  const tiles = Array<TileKind>(MAP_COLS * MAP_ROWS).fill('empty');
  const grid = new MapGrid(MAP_COLS, MAP_ROWS, TILE_SIZE, tiles, engine.balance.terrain);
  const shared = buildSharedFrameViews(lineup, [], [], grid, safeZone);
  return buildTankObservation(self, 1, FIXED_DT, FIXED_DT, shared, true, engine.balance);
}

function decide(obs: TankObservation) {
  const { id: tankId, teamId, tankClass } = obs.self;
  return solBotAlgorithm.createController({ tankId, teamId, tankClass, seed: 2026 })
    .update(obs, new Map());
}

describe('Sol tank controller', () => {
  it('fires when an aligned enemy is in clear range', () => {
    expect(decide(shotObservation('assault')).fire).toBe(true);
  });

  it('holds fire when a teammate blocks the path to the enemy', () => {
    expect(decide(shotObservation('assault', { x: -110, y: 0 })).fire).toBe(false);
  });

  it('holds fire if a missed shot could reach a teammate behind the target', () => {
    expect(decide(shotObservation('assault', { x: 160, y: 0 })).fire).toBe(false);
  });

  it('holds explosive fire when a teammate is next to the target', () => {
    expect(decide(shotObservation('demolisher', { x: -23, y: 30 })).fire).toBe(false);
  });

  it('closes a clear gap before settling into a firing position', () => {
    const command = decide(shotObservation('assault'));
    expect(command.moveX).toBeGreaterThan(0.8);
  });

  it('closes faster while the enemy is reloading', () => {
    const obs = shotObservation('assault');
    const enemy = { ...obs.enemies[0], x: obs.self.x + 120, turretAngle: Math.PI };
    const ready = decide({ ...obs, enemies: [{ ...enemy, fireCooldown: 0 }] });
    const reloading = decide({ ...obs, enemies: [{ ...enemy, fireCooldown: 0.43 }] });
    expect(ready.moveX).toBeLessThan(0.65);
    expect(reloading.moveX).toBeGreaterThan(0.8);
  });

  it('preserves lateral aim lead when a target approaches a wall', () => {
    const obs = shotObservation('assault');
    const enemy = { ...obs.enemies[0], vx: 120, vy: 60 };
    const column = 15;
    const wallX = column * TILE_SIZE;
    const tiles = obs.map.tiles.map((tile, index) => index % obs.map.cols === column ? 'steel' as const : tile);
    const command = decide({ ...obs, enemies: [enemy], map: { ...obs.map, tiles } });
    expect(command.debug?.aimPoint?.x).toBeLessThanOrEqual(wallX - enemy.radius);
    expect(command.debug?.aimPoint?.y).toBeGreaterThan(enemy.y + 6);
  });

  it('keeps firing without chasing distant opponents in a multi-team opening', () => {
    const obs = shotObservation('assault');
    const enemy = obs.enemies[0];
    const enemies = [...obs.enemies, {
      ...enemy, id: 'third-tank', teamId: 'third-team', teamIndex: 2, x: enemy.x + 45, y: enemy.y + 60,
    }];
    const opening = decide({ ...obs, enemies });
    expect(opening.moveX).toBe(0);
    expect(opening.moveY).toBe(0);
    expect(opening.fire).toBe(true);
    expect(decide({ ...obs, enemies, elapsedTime: 29 }).moveX).toBeGreaterThan(0.8);
  });

  it('leaves a closing line to avoid a predicted direct hit', () => {
    const obs = shotObservation('assault');
    const enemy = obs.enemies[0];
    const shell: BulletView = {
      id: 'incoming', ownerId: enemy.id, teamId: enemy.teamId, tankClass: enemy.tankClass,
      x: obs.self.x + 95, y: obs.self.y, vx: -430, vy: 0, speed: 430,
      radius: 3, damage: 24, splashRadius: 0, splashDamage: 0, wallDamage: 1, remainingRange: 300,
    };
    const command = decide({ ...obs, bullets: [shell] });
    expect(command.debug?.threatBulletIds).toContain(shell.id);
    expect(Math.abs(command.moveY)).toBeGreaterThan(0.55);
  });

  it('can slow a sidestep to dodge a shell next to a wall', () => {
    const obs = shotObservation('assault');
    const self = { ...obs.self, y: 301 };
    const enemy = { ...obs.enemies[0], y: self.y, turretAngle: Math.PI };
    const tiles = obs.map.tiles.map((tile, index) =>
      Math.floor(index / obs.map.cols) === 10 ? 'steel' as const : tile);
    const shell: BulletView = {
      id: 'incoming', ownerId: enemy.id, teamId: enemy.teamId, tankClass: enemy.tankClass,
      x: self.x + 50, y: self.y - 14, vx: -430, vy: 0, speed: 430,
      radius: 3, damage: 24, splashRadius: 0, splashDamage: 0, wallDamage: 1, remainingRange: 300,
    };
    const command = decide({ ...obs, self, enemies: [enemy], bullets: [shell], map: { ...obs.map, tiles } });

    const dx = shell.x - self.x;
    const dy = shell.y - self.y;
    const vx = shell.vx - command.moveX * self.effectiveMoveSpeed;
    const vy = shell.vy - command.moveY * self.effectiveMoveSpeed;
    const closestTime = Math.max(0, -(dx * vx + dy * vy) / (vx * vx + vy * vy));
    const separation = Math.hypot(dx + vx * closestTime, dy + vy * closestTime);
    expect(command.debug?.threatBulletIds).toContain(shell.id);
    expect(Math.hypot(command.moveX, command.moveY)).toBeLessThan(0.75);
    expect(separation).toBeGreaterThan(self.radius + shell.radius);
  });

  it('engages an enemy from normal spawns without decision errors', () => {
    const engine = makeMatch();
    for (let tick = 0; tick < 60 * 25 && engine.getPhase() === 'playing'; tick++) {
      engine.step();
    }
    const [sol] = engine.getSnapshot().tankStats;
    expect(sol.algorithmId).toBe('sol');
    expect(sol.thinkCalls).toBeGreaterThan(0);
    expect(sol.thinkErrors).toBe(0);
    expect(sol.damageDealtEnemy).toBeGreaterThan(0);
  });
});
