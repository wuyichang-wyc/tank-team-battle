import {
  angleDiff,
  checkFriendlyFireRisk,
  computeLeadAim,
  dist,
  normalize,
  raycastBulletWalls,
} from './helpers';
import type {
  AlgorithmContext,
  TankAlgorithm,
  TankCommand,
  TankController,
  TankObservation,
} from './sdk';

/**
 * Starter Template for Adding a New Tank Control Algorithm.
 *
 * Copy this file to `src/algorithms/<myModelBot>.ts`, customize the logic and
 * `meta`, then import and append it to `REGISTERED_ALGORITHMS` in
 * `src/algorithms/registry.ts`.
 */
class TemplateTankController implements TankController {
  private readonly seed: number;

  constructor(ctx: AlgorithmContext) {
    this.seed = ctx.seed;
  }

  update(obs: TankObservation, _teamMemory: Map<string, unknown>): TankCommand {
    const { self, enemies, teammates, map } = obs;

    // 1. Find closest enemy
    let target = enemies[0] ?? null;
    let bestDist = Infinity;
    for (const e of enemies) {
      const d = dist(self.x, self.y, e.x, e.y);
      if (d < bestDist) {
        bestDist = d;
        target = e;
      }
    }

    if (!target) {
      return { moveX: 0, moveY: 0, aimAngle: self.turretAngle, fire: false };
    }

    // 2. Move toward enemy
    const move = normalize(target.x - self.x, target.y - self.y);

    // 3. Lead aim + strict friendly-fire safety check
    const lead = computeLeadAim(
      self.x,
      self.y,
      target.x,
      target.y,
      target.vx,
      target.vy,
      self.effectiveBulletSpeed,
    );
    const wall = raycastBulletWalls(map, self.x, self.y, lead.x, lead.y, self.effectiveBulletRadius);
    const aligned = Math.abs(angleDiff(self.turretAngle, lead.angle)) < 0.12;

    let fire = false;
    let friendlyBlocked = false;
    if (!wall.blocked && aligned && bestDist <= self.effectiveRange) {
      const ff = checkFriendlyFireRisk(
        self.x,
        self.y,
        self.turretAngle,
        self.effectiveBulletSpeed,
        self.effectiveBulletRadius,
        bestDist,
        self.effectiveSplashRadius,
        teammates,
        map,
        10,
        true,
      );
      friendlyBlocked = ff.unsafe;
      fire = !ff.unsafe;
    }

    void this.seed;
    return {
      moveX: move.x,
      moveY: move.y,
      aimAngle: lead.angle,
      fire,
      debug: {
        stateLabel: friendlyBlocked ? 'HOLD_ALLY' : 'ENGAGE',
        aimPoint: { x: lead.x, y: lead.y },
        targetId: target.id,
        friendlyFireBlocked: friendlyBlocked,
      },
    };
  }
}

export const templateAlgorithm: TankAlgorithm = {
  meta: {
    id: 'template-bot',
    name: '模板算法',
    shortLabel: 'TPL',
    version: '0.1.0',
    author: 'Your Model Name',
    description: '在此描述你的坦克控制算法策略。',
    badgeColor: '#c084fc',
  },
  createController(ctx) {
    return new TemplateTankController(ctx);
  },
};
