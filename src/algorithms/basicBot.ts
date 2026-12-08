import {
  angleDiff,
  checkFriendlyFireRisk,
  dist,
  isCircleWalkable,
  isDestructibleTile,
  normalize,
  raycastBulletWalls,
} from './helpers';
import type {
  AlgorithmContext,
  TankAlgorithm,
  TankCommand,
  TankController,
  TankObservation,
  TankView,
} from './sdk';

/**
 * Baseline Bot Algorithm ("普通 Bot")
 *
 * Designed as a straightforward, readable reference baseline:
 * - Chases the nearest enemy using simple direct steering + local whisker obstacle avoidance.
 * - Shoots directly at enemies (no velocity lead) or nearby brick walls blocking the way.
 * - Performs basic current-position friendly-fire blocking checks.
 * - Minimal reactive dodging when an enemy shell is very close.
 */
class BasicBotController implements TankController {
  private wanderSign: number;
  private wanderTimer = 0;

  constructor(ctx: AlgorithmContext) {
    this.wanderSign = ctx.seed % 2 === 0 ? 1 : -1;
  }

  update(obs: TankObservation): TankCommand {
    const { self, enemies, teammates, bullets, powerUps, map } = obs;
    this.wanderTimer -= obs.dt;
    if (this.wanderTimer <= 0) {
      this.wanderSign *= -1;
      this.wanderTimer = 2.0 + ((obs.tick % 17) * 0.1);
    }

    // 1. Pick nearest enemy
    let target: TankView | null = null;
    let bestDist = Infinity;
    for (const e of enemies) {
      if (!e.alive) continue;
      const d = dist(self.x, self.y, e.x, e.y);
      if (d < bestDist) {
        bestDist = d;
        target = e;
      }
    }

    let moveX = 0;
    let moveY = 0;
    let aimAngle = self.turretAngle;
    let fire = false;
    let stateLabel = 'IDLE';
    let friendlyBlocked = false;
    let aimPoint: { x: number; y: number } | undefined;
    let dodgeVector: { x: number; y: number } | undefined;

    // 2. Safe zone return if outside
    const distFromZone = dist(self.x, self.y, map.safeZone.cx, map.safeZone.cy);
    if (map.safeZone.active && distFromZone > map.safeZone.currentRadius - 36) {
      const toCenter = normalize(map.safeZone.cx - self.x, map.safeZone.cy - self.y);
      moveX = toCenter.x;
      moveY = toCenter.y;
      stateLabel = 'ZONE';
    } else {
      // Optional close power-up pickup if wounded
      let goalX = target ? target.x : map.width / 2;
      let goalY = target ? target.y : map.height / 2;
      stateLabel = target ? 'CHASE' : 'PATROL';

      if (self.hp < self.maxHp * 0.65) {
        for (const p of powerUps) {
          if (!p.ready) continue;
          if (dist(self.x, self.y, p.x, p.y) < 180) {
            goalX = p.x;
            goalY = p.y;
            stateLabel = 'LOOT';
            break;
          }
        }
      }

      const desiredDir = normalize(goalX - self.x, goalY - self.y);
      // Keep mild distance if already very close to target
      if (target && bestDist < 140 && stateLabel === 'CHASE') {
        moveX = -desiredDir.y * this.wanderSign * 0.7;
        moveY = desiredDir.x * this.wanderSign * 0.7;
      } else {
        // Basic whisker obstacle steering
        const baseAngle = Math.atan2(desiredDir.y, desiredDir.x);
        const testAngles = [
          0,
          0.55 * this.wanderSign,
          -0.55 * this.wanderSign,
          1.15 * this.wanderSign,
          -1.15 * this.wanderSign,
          1.75 * this.wanderSign,
        ];
        let chosenAngle = baseAngle;
        for (const offset of testAngles) {
          const a = baseAngle + offset;
          const probeX = self.x + Math.cos(a) * (self.radius + 22);
          const probeY = self.y + Math.sin(a) * (self.radius + 22);
          if (isCircleWalkable(map, probeX, probeY, self.radius)) {
            chosenAngle = a;
            break;
          }
        }
        moveX = Math.cos(chosenAngle);
        moveY = Math.sin(chosenAngle);
      }
    }

    // 3. Minimal reactive bullet dodge (very short range only)
    for (const b of bullets) {
      if (b.teamId === self.teamId) continue;
      const toSelfX = self.x - b.x;
      const toSelfY = self.y - b.y;
      const bDist = Math.hypot(toSelfX, toSelfY);
      if (bDist > 110 || bDist < 1) continue;
      const bDir = normalize(b.vx, b.vy);
      const approach = (toSelfX * bDir.x + toSelfY * bDir.y) / bDist;
      if (approach > 0.85) {
        const cross = bDir.x * toSelfY - bDir.y * toSelfX;
        const side = cross >= 0 ? 1 : -1;
        const dx = -bDir.y * side;
        const dy = bDir.x * side;
        dodgeVector = { x: dx, y: dy };
        moveX = moveX * 0.35 + dx * 0.85;
        moveY = moveY * 0.35 + dy * 0.85;
        stateLabel = 'DODGE';
        break;
      }
    }

    // 4. Aiming & Firing (direct aim, no lead)
    if (target) {
      aimAngle = Math.atan2(target.y - self.y, target.x - self.x);
      aimPoint = { x: target.x, y: target.y };

      const wallCheck = raycastBulletWalls(
        map,
        self.x,
        self.y,
        target.x,
        target.y,
        self.effectiveBulletRadius,
      );
      const aimAligned = Math.abs(angleDiff(self.turretAngle, aimAngle)) < 0.2;
      const inRange = bestDist <= self.effectiveRange;

      if (aimAligned && inRange) {
        const canShootThrough =
          !wallCheck.blocked ||
          (isDestructibleTile(wallCheck.hitKind) && wallCheck.distance < 110);

        if (canShootThrough) {
          // Basic friendly fire check (current teammate position only)
          const ff = checkFriendlyFireRisk(
            self.x,
            self.y,
            self.turretAngle,
            self.effectiveBulletSpeed,
            self.effectiveBulletRadius,
            Math.min(bestDist, self.effectiveRange),
            self.effectiveSplashRadius,
            teammates,
            map,
            6,
            false,
          );
          if (ff.unsafe) {
            friendlyBlocked = true;
            stateLabel = 'HOLD_ALLY';
          } else {
            fire = true;
          }
        }
      }
    }

    // If completely stuck facing a brick wall, shoot it
    if (!fire && Math.hypot(self.vx, self.vy) < 12 && Math.hypot(moveX, moveY) > 0.3) {
      const mAngle = Math.atan2(moveY, moveX);
      const wallAhead = raycastBulletWalls(
        map,
        self.x,
        self.y,
        self.x + Math.cos(mAngle) * 55,
        self.y + Math.sin(mAngle) * 55,
        self.effectiveBulletRadius,
      );
      if (wallAhead.blocked && isDestructibleTile(wallAhead.hitKind)) {
        aimAngle = mAngle;
        if (Math.abs(angleDiff(self.turretAngle, aimAngle)) < 0.25) {
          const ff = checkFriendlyFireRisk(
            self.x,
            self.y,
            self.turretAngle,
            self.effectiveBulletSpeed,
            self.effectiveBulletRadius,
            60,
            self.effectiveSplashRadius,
            teammates,
            map,
            6,
            false,
          );
          if (!ff.unsafe) {
            fire = true;
            stateLabel = 'BREACH';
          }
        }
      }
    }

    return {
      moveX,
      moveY,
      aimAngle,
      fire,
      debug: {
        stateLabel,
        aimPoint,
        targetId: target?.id,
        dodgeVector,
        moveVector: { x: moveX, y: moveY },
        friendlyFireBlocked: friendlyBlocked,
      },
    };
  }
}

export const basicBotAlgorithm: TankAlgorithm = {
  meta: {
    id: 'basic-bot',
    name: '普通 Bot',
    shortLabel: 'BOT',
    version: '1.0.0',
    author: 'System',
    description: '基础对照算法：直线追击最近敌人、基础绕障与拆砖、直线瞄准与基础防误伤。',
    badgeColor: '#94a3b8',
  },
  createController(ctx) {
    return new BasicBotController(ctx);
  },
};
