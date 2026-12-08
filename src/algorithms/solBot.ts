import {
  angleDiff,
  computeLeadAim,
  findTacticalPath,
  getTileAt,
  getTileHpAt,
  isCircleWalkable,
  isDestructibleTile,
  isPassableTile,
  normalize,
  raycastBulletWalls,
  tileCenter,
  worldToTile,
} from './helpers';
import type { BulletView, MapView, TankAlgorithm, TankClassId, TankObservation, TankView, Vec2 } from './sdk';

const STOP: Vec2 = { x: 0, y: 0 };
const TARGET_MEMORY = 'sol.targets';
const DODGE_SECONDS = 0.42;
const STEERING_SECONDS = 0.16;
const CLOSE_RANGE_SCALE = 0.51;
const COLLISION_WEIGHT = 1.5;
const MIXED_OPENING_SECONDS = 28;
const MIXED_OPENING_DISTANCE = 145;
const FIRE_LANES: Record<TankClassId, { rangeFraction: number; flightSeconds: number }> = {
  assault: { rangeFraction: 0.56, flightSeconds: 0.43 },
  heavy: { rangeFraction: 0.49, flightSeconds: 0.40 },
  sniper: { rangeFraction: 0.58, flightSeconds: 0.56 },
  scout: { rangeFraction: 0.40, flightSeconds: 0.23 },
  demolisher: { rangeFraction: 0.49, flightSeconds: 0.41 },
};
const STEERING_OFFSETS = [0, Math.PI / 5, -Math.PI / 5, Math.PI / 2.7, -Math.PI / 2.7, 2, -2, Math.PI];

interface TargetChoice {
  enemy: TankView;
  clear: boolean;
}

function chooseTarget(obs: TankObservation, previousId: string | undefined, teamMemory: Map<string, unknown>) {
  const { self } = obs;
  let assignments = teamMemory.get(TARGET_MEMORY) as Map<string, string> | undefined;
  if (!assignments) {
    assignments = new Map();
    teamMemory.set(TARGET_MEMORY, assignments);
  }
  const votes = new Map<string, number>();
  for (const ally of obs.teammates) {
    const targetId = assignments.get(ally.id);
    if (targetId) votes.set(targetId, (votes.get(targetId) ?? 0) + 1);
  }

  let best: TargetChoice | undefined;
  let bestCost = Infinity;
  for (const enemy of obs.enemies) {
    const distance = Math.hypot(enemy.x - self.x, enemy.y - self.y);
    const shootable = distance <= self.effectiveRange + self.radius * 0.55;
    const clear = !raycastBulletWalls(obs.map, self.x, self.y, enemy.x, enemy.y, self.effectiveBulletRadius).blocked;
    const finishBonus = Math.max(0, 3 - (enemy.hp + enemy.shield) / self.effectiveDamage) * 22;
    const focusBonus = Math.min(3, votes.get(enemy.id) ?? 0) * 19;
    const cost = distance + (clear ? 0 : 105) + (shootable ? 0 : 45)
      - finishBonus - focusBonus - (enemy.id === previousId ? 30 : 0);
    if (cost < bestCost) {
      bestCost = cost;
      best = { enemy, clear };
    }
  }
  if (best) assignments.set(self.id, best.enemy.id);
  return best;
}

function choosePickup(obs: TankObservation, fighting: boolean) {
  const { self, map } = obs;
  const zone = map.safeZone;
  const missingHp = 1 - self.hp / self.maxHp;
  const pickupValue = {
    repair: missingHp >= 0.16 ? 65 + missingHp * 160 : 0,
    shield: self.shieldTimer > 2 ? 12 : 105 + missingHp * 50,
    overclock: self.overclockTimer > 2 ? 10 : 104,
    turbo: self.turboTimer > 2 ? 10 : 88,
    ap_rounds: self.apTimer > 2 ? 10 : 96,
  };
  let best = undefined;
  let bestValue = 0;
  for (const pickup of obs.powerUps) {
    if (zone.active && Math.hypot(pickup.x - zone.cx, pickup.y - zone.cy) > zone.currentRadius - 24) continue;
    const distance = Math.hypot(pickup.x - self.x, pickup.y - self.y);
    const arrival = distance / self.effectiveMoveSpeed;
    if (pickup.ready ? arrival > pickup.ttl : pickup.spawnEta > arrival + 0.55) continue;
    const detourCost = distance * (fighting ? 1.4 : 0.75);
    const closerAlly = obs.teammates.some((ally) => {
      if (ally.algorithmId !== self.algorithmId) return false;
      if (pickup.kind === 'repair' && ally.hp / ally.maxHp > 0.84) return false;
      return Math.hypot(ally.x - pickup.x, ally.y - pickup.y) + 20 < distance;
    });
    const value = pickupValue[pickup.kind] - detourCost - (closerAlly ? 58 : 0);
    if (value > bestValue) {
      bestValue = value;
      best = pickup;
    }
  }
  return best;
}

function terrainSpeed(obs: TankObservation): number {
  const { col, row } = worldToTile(obs.map, obs.self.x, obs.self.y);
  const terrain = getTileAt(obs.map, col, row);
  const { roadSpeedMult, mudSpeedMult } = obs.rules.balance.terrain;
  const multiplier = terrain === 'road' ? roadSpeedMult : terrain === 'mud' ? mudSpeedMult : 1;
  return obs.self.effectiveMoveSpeed * multiplier;
}

interface IncomingShot {
  bullet: BulletView;
  flightTime: number;
  impact?: Vec2;
}

function nearbyShots(obs: TankObservation, speed: number): IncomingShot[] {
  const { self } = obs;
  const shots: IncomingShot[] = [];
  for (const bullet of obs.bullets) {
    if (bullet.ownerId === self.id || (bullet.teamId === self.teamId && !obs.rules.friendlyFire)) continue;
    const flightTime = Math.min(DODGE_SECONDS, bullet.remainingRange / bullet.speed);
    const relativeX = bullet.x - self.x;
    const relativeY = bullet.y - self.y;
    const nearTime = Math.max(0, Math.min(flightTime, -(relativeX * bullet.vx + relativeY * bullet.vy) / bullet.speed ** 2));
    const reach = speed * DODGE_SECONDS + self.radius + bullet.radius + bullet.splashRadius + 10;
    if ((relativeX + bullet.vx * nearTime) ** 2 + (relativeY + bullet.vy * nearTime) ** 2 > reach ** 2) continue;
    const wall = raycastBulletWalls(obs.map, bullet.x, bullet.y,
      bullet.x + bullet.vx * flightTime, bullet.y + bullet.vy * flightTime, bullet.radius);
    shots.push(wall.blocked ? {
      bullet,
      flightTime: wall.distance / bullet.speed,
      impact: { x: wall.hitX, y: wall.hitY },
    } : { bullet, flightTime });
  }
  return shots;
}

function shotRisk(self: TankObservation['self'], shot: IncomingShot, vx: number, vy: number): number {
  const { bullet, flightTime, impact } = shot;
  const x = bullet.x - self.x;
  const y = bullet.y - self.y;
  const dx = bullet.vx - vx;
  const dy = bullet.vy - vy;
  const time = Math.max(0, Math.min(flightTime, -(x * dx + y * dy) / Math.max(1, dx * dx + dy * dy)));
  const separation = Math.hypot(x + dx * time, y + dy * time);
  // Penalize a predicted hit sharply. A near miss only needs a small clearance margin.
  const hitRadius = self.radius + bullet.radius;
  const nearMiss = Math.max(0, 1 - (separation - hitRadius) / 9);
  const collision = Math.max(0, Math.min(1, (hitRadius + 3 - separation) / 6));
  const directRisk = nearMiss * 1.8 + collision * (9 + bullet.damage * 0.3);
  if (!impact || bullet.splashRadius <= 0) return directRisk;
  const blastSeparation = Math.hypot(impact.x - self.x - vx * flightTime, impact.y - self.y - vy * flightTime);
  const blastClearance = self.radius + bullet.splashRadius + 10;
  return directRisk + Math.max(0, 1 - blastSeparation / blastClearance) * (6 + bullet.splashDamage * 0.3);
}

function steer(obs: TankObservation, desired: Vec2, previous: Vec2, turnSide: number) {
  const { self, map } = obs;
  const speed = terrainSpeed(obs);
  const shots = nearbyShots(obs, speed);
  const threatIds = shots.filter((shot) => shotRisk(self, shot, desired.x * speed, desired.y * speed) > 0.8)
    .map(({ bullet }) => bullet.id);
  const heading = Math.atan2(desired.y, desired.x);
  const directions = STEERING_OFFSETS.map((offset) => {
    const angle = heading + offset * turnSide;
    return { x: Math.cos(angle), y: Math.sin(angle) };
  });
  const candidates = [STOP, desired, ...directions];
  candidates.push({ x: 0.48 * Math.cos(heading), y: 0.48 * Math.sin(heading) });
  // Try the incoming shell's two exact perpendiculars in tight evasive turns.
  for (const shot of shots) {
    if (shotRisk(self, shot, desired.x * speed, desired.y * speed) < 1) continue;
    const perpendicular = { x: -shot.bullet.vy / shot.bullet.speed, y: shot.bullet.vx / shot.bullet.speed };
    candidates.push(perpendicular, { x: -perpendicular.x, y: -perpendicular.y });
  }

  const zone = map.safeZone;
  let best = STOP;
  let bestValue = -Infinity;
  const normalCount = candidates.length;
  if (threatIds.length) {
    candidates.push(...directions.map(({ x, y }) => ({ x: x * 0.55, y: y * 0.55 })));
  }
  for (const [index, candidate] of candidates.entries()) {
    // Only consider braking if the best normal movement is still likely to be hit.
    if (index === normalCount && !shots.some((shot) => shotRisk(self, shot, best.x * speed, best.y * speed) >= 4)) break;
    const vx = candidate.x * speed;
    const vy = candidate.y * speed;
    const x = self.x + vx * STEERING_SECONDS;
    const y = self.y + vy * STEERING_SECONDS;
    if (!isCircleWalkable(map, x, y, self.radius) ||
        !isCircleWalkable(map, (x + self.x) * 0.5, (y + self.y) * 0.5, self.radius)) continue;

    const error = (candidate.x - desired.x) ** 2 + (candidate.y - desired.y) ** 2;
    let value = -1.75 * error + 0.15 * (candidate.x * previous.x + candidate.y * previous.y);
    for (const shot of shots) value -= COLLISION_WEIGHT * shotRisk(self, shot, vx, vy);
    for (const ally of obs.teammates) {
      const distance = Math.hypot(x - ally.x - ally.vx * 0.14, y - ally.y - ally.vy * 0.14);
      const spacing = self.radius + ally.radius + 18;
      value -= Math.max(0, 1 - distance / spacing) * 2.7;
    }
    if (zone.active) {
      const radialDistance = Math.hypot(x - zone.cx, y - zone.cy);
      value -= Math.max(0, radialDistance - zone.currentRadius + 24) * 0.105;
    }
    if (value > bestValue) {
      best = candidate;
      bestValue = value;
    }
  }
  return { move: best, threatIds };
}

interface SolRoute {
  waypoint: Vec2;
  path?: ReadonlyArray<Vec2>;
}

function canDriveStraight(map: MapView, from: Vec2, to: Vec2, radius: number): boolean {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / (map.tileSize / 5)));

  for (let step = 1; step <= steps; step++) {
    const fraction = step / steps;
    if (!isCircleWalkable(map, from.x + dx * fraction, from.y + dy * fraction, radius)) return false;
  }
  return true;
}

function createSolNavigator(): (obs: TankObservation, goal: Vec2) => SolRoute {
  let path: Vec2[] = [];
  let plannedGoal: Vec2 | undefined;
  let refreshAt = 0;
  let redirectAt = 0;

  return ({ map, self, tick, rules }, destination) => {
    const radius = self.radius;
    const goal = {
      x: Math.max(radius, Math.min(map.width - radius, destination.x)),
      y: Math.max(radius, Math.min(map.height - radius, destination.y)),
    };
    if (canDriveStraight(map, self, goal, radius)) {
      plannedGoal = undefined;
      path = [];
      return { waypoint: goal };
    }

    const startTile = worldToTile(map, self.x, self.y);
    const startCenter = tileCenter(map, startTile.col, startTile.row);
    const goalTile = worldToTile(map, goal.x, goal.y);
    const goalCenter = tileCenter(map, goalTile.col, goalTile.row);
    const goalMovedFar = plannedGoal &&
      Math.hypot(goal.x - plannedGoal.x, goal.y - plannedGoal.y) >= map.tileSize * 1.5;

    if (!plannedGoal || tick >= refreshAt || (goalMovedFar && tick >= redirectAt)) {
      const terrain = rules.balance.terrain;
      // For a blocked point, let A* route toward the closest reachable part of the map.
      const endpoint = isCircleWalkable(map, goal.x, goal.y, radius) ? goal : goalCenter;
      path = findTacticalPath(map, self.x, self.y, endpoint.x, endpoint.y, (kind, col, row) => {
        if (!isPassableTile(kind)) return Infinity;
        const centerX = (col + 0.5) * map.tileSize;
        const centerY = (row + 0.5) * map.tileSize;
        if (!isCircleWalkable(map, centerX, centerY, radius)) return Infinity;
        if (kind === 'road') return Math.max(0.78, 1 / terrain.roadSpeedMult);
        if (kind === 'mud') return Math.max(0.78, 1 / terrain.mudSpeedMult);
        return 1;
      }, map.tiles.length);

      const endpointOnPath = path.at(-1);
      if (endpointOnPath && !isCircleWalkable(map, endpointOnPath.x, endpointOnPath.y, radius)) {
        path.pop();
      }
      plannedGoal = goal;
      // Spread updated searches across simulation ticks for teams with many Sol tanks.
      refreshAt = tick + 22 + self.id.charCodeAt(self.id.length - 1) % 9;
      redirectAt = tick + 9;
    }

    const next = path[0];
    if (next && Math.hypot(next.x - self.x, next.y - self.y) <= 3) path = path.slice(1);

    // Cut past a few nearby corners only when the hull can fit the entire shortcut.
    for (let index = Math.min(3, path.length - 1); index >= 0; index--) {
      const waypoint = path[index];
      if (!canDriveStraight(map, self, waypoint, radius)) continue;
      if (index > 0) path = path.slice(index);
      return { waypoint, path };
    }

    // Restore clearance if a dodge left the tank too close to a corner to follow the route.
    if (canDriveStraight(map, self, startCenter, radius)) return { waypoint: startCenter, path };
    return { waypoint: self, path };
  };
}

interface ShotRay {
  origin: Vec2;
  direction: Vec2;
  speed: number;
}

function nextTankPosition(obs: TankObservation, move: Vec2): Vec2 {
  const { self, map } = obs;
  const travel = terrainSpeed(obs) * obs.dt;
  const x = self.x + move.x * travel;
  const y = self.y + move.y * travel;

  if (isCircleWalkable(map, x, y, self.radius)) return { x, y };
  if (isCircleWalkable(map, x, self.y, self.radius)) return { x, y: self.y };
  if (isCircleWalkable(map, self.x, y, self.radius)) return { x: self.x, y };
  return { x: self.x, y: self.y };
}

// The relative-motion circle entry gives the first possible impact along the ray.
function contactDistance(ray: ShotRay, tank: TankView, radius: number, moving: boolean): number {
  const rx = tank.x - ray.origin.x;
  const ry = tank.y - ray.origin.y;
  if (rx * rx + ry * ry <= radius * radius) return 0;

  const dx = ray.direction.x - (moving ? tank.vx / ray.speed : 0);
  const dy = ray.direction.y - (moving ? tank.vy / ray.speed : 0);
  const speedSq = dx * dx + dy * dy;
  if (speedSq < 1e-8) return Infinity;
  const closest = (rx * dx + ry * dy) / speedSq;
  if (closest <= 0) return Infinity;

  const missX = rx - closest * dx;
  const missY = ry - closest * dy;
  const inside = radius * radius - missX * missX - missY * missY;
  if (inside < 0) return Infinity;
  return Math.max(0, closest - Math.sqrt(inside / speedSq));
}

function positionAlong(ray: ShotRay, distance: number): Vec2 {
  return {
    x: ray.origin.x + ray.direction.x * distance,
    y: ray.origin.y + ray.direction.y * distance,
  };
}

function friendlyFireRisk(
  obs: TankObservation,
  ray: ShotRay,
  impactDistance: number,
  wallDistance: number,
): boolean {
  if (!obs.rules.friendlyFire) return false;

  const { self } = obs;
  const impact = positionAlong(ray, impactDistance);
  const flightTime = impactDistance / ray.speed;
  const wallImpact = wallDistance < Infinity ? positionAlong(ray, wallDistance) : undefined;
  const wallFlightTime = wallDistance / ray.speed;
  // The engine resolves hits at discrete steps. Allow for a later contact and a small movement error.
  const uncertainty = ray.speed * obs.dt + 4;
  // A dodging target might never stop the shell. Check friendly crossings up to the wall or range limit.
  const directLimit = Math.min(self.effectiveRange, wallDistance + uncertainty);

  return obs.teammates.some((ally) => {
    if (!ally.alive) return false;
    const directRadius = ally.radius + self.effectiveBulletRadius + 7;
    if (contactDistance(ray, ally, directRadius, true) <= directLimit ||
        contactDistance(ray, ally, directRadius, false) <= directLimit) return true;
    if (self.effectiveSplashRadius <= 0) return false;

    const splashRadius = self.effectiveSplashRadius + ally.radius + uncertainty;
    const nearBlast = (point: Vec2, seconds: number) => Math.hypot(ally.x - point.x, ally.y - point.y) <= splashRadius ||
      Math.hypot(ally.x + ally.vx * seconds - point.x, ally.y + ally.vy * seconds - point.y) <= splashRadius;
    return nearBlast(impact, flightTime) || (wallImpact !== undefined && nearBlast(wallImpact, wallFlightTime));
  });
}

interface SolShotMemory {
  tick: number;
  targetId: string;
  vx: number;
  vy: number;
}

function solTargetMotion(obs: TankObservation, target: TankView, memory?: SolShotMemory): Vec2 {
  let vx = target.vx;
  let vy = target.vy;
  if (memory) {
    if (memory.targetId === target.id && memory.tick + 1 === obs.tick) {
      const similarDirection = target.vx * memory.vx + target.vy * memory.vy >= 0;
      const weight = similarDirection ? 0.35 : 0.16;
      vx += (memory.vx - vx) * weight;
      vy += (memory.vy - vy) * weight;
    }
    Object.assign(memory, { tick: obs.tick, targetId: target.id, vx, vy });
  }
  return { x: vx, y: vy };
}

// Follow a short projection along the target's current path. If it reaches terrain,
// retain movement along the clear axis instead of throwing away the entire lead.
function solForecastTarget(obs: TankObservation, target: TankView, velocity: Vec2, seconds: number): Vec2 {
  const { map } = obs;
  const length = Math.hypot(velocity.x, velocity.y) * seconds;
  if (length < 0.5) return target;
  const steps = Math.ceil(length / (map.tileSize / 3));
  const dx = velocity.x * seconds / steps;
  const dy = velocity.y * seconds / steps;
  let { x, y } = target;
  for (let step = 0; step < steps; step++) {
    const nextX = x + dx;
    const nextY = y + dy;
    if (isCircleWalkable(map, nextX, nextY, target.radius)) {
      x = nextX;
      y = nextY;
    } else if (Math.abs(dx) >= Math.abs(dy) && isCircleWalkable(map, nextX, y, target.radius)) {
      x = nextX;
    } else if (isCircleWalkable(map, x, nextY, target.radius)) {
      y = nextY;
    } else if (isCircleWalkable(map, nextX, y, target.radius)) {
      x = nextX;
    } else {
      break;
    }
  }
  return { x, y };
}

interface SolShot {
  aimAngle: number;
  aimPoint: Vec2;
  fire: boolean;
  friendlyFireBlocked: boolean;
}

function solEvaluateRay(
  obs: TankObservation,
  target: TankView,
  aimPoint: Vec2,
  actualAngle: number,
  position: Vec2,
  allowBreach: boolean,
): 'hit' | 'blocked' | 'miss' {
  const { self, map } = obs;
  const speed = self.effectiveBulletSpeed;
  const range = self.effectiveRange;
  const direction = { x: Math.cos(actualAngle), y: Math.sin(actualAngle) };
  const muzzle = self.radius * 0.55;
  const origin = { x: position.x + direction.x * muzzle, y: position.y + direction.y * muzzle };
  const ray = { origin, direction, speed };
  const rx = aimPoint.x - origin.x;
  const ry = aimPoint.y - origin.y;
  const along = rx * direction.x + ry * direction.y;
  const cross = rx * direction.y - ry * direction.x;
  const hitRadius = target.radius + self.effectiveBulletRadius;
  const focusEntry = along >= 0 && Math.abs(cross) <= hitRadius
    ? Math.max(0, along - Math.sqrt(hitRadius ** 2 - cross ** 2))
    : Infinity;

  let enemyDistance = focusEntry;
  for (const enemy of obs.enemies) {
    if (!enemy.alive || enemy.id === target.id) continue;
    enemyDistance = Math.min(enemyDistance, contactDistance(ray, enemy, enemy.radius + self.effectiveBulletRadius, true));
  }
  const canHit = enemyDistance <= range;
  const closeAim = along > 0 && Math.abs(cross) <= map.tileSize / 2;
  if (!canHit && !closeAim) return 'miss';

  const checkFriendly = obs.rules.friendlyFire && obs.teammates.length > 0;
  const checkThrough = checkFriendly ? range : Math.min(range, canHit ? enemyDistance + 2 : along + hitRadius);
  const end = positionAlong(ray, checkThrough);
  const wall = raycastBulletWalls(map, origin.x, origin.y, end.x, end.y, self.effectiveBulletRadius);
  const wallDistance = wall.blocked ? wall.distance : Infinity;
  let impactDistance: number;
  if (wallDistance < enemyDistance) {
    const flightTime = wallDistance / speed;
    const splashHitsTarget = self.effectiveSplashRadius > 0 && Math.hypot(
      target.x + target.vx * flightTime - wall.hitX,
      target.y + target.vy * flightTime - wall.hitY,
    ) <= self.effectiveSplashRadius + target.radius - 2;
    const usefulBreach = allowBreach && closeAim && isDestructibleTile(wall.hitKind) &&
      Math.hypot(target.x - wall.hitX, target.y - wall.hitY) <= map.tileSize * 2.25 &&
      Math.ceil(getTileHpAt(map, wall.hitCol, wall.hitRow) / self.effectiveWallDamage) * self.effectiveFireCooldown <= 2;
    if (!splashHitsTarget && !usefulBreach) return 'miss';
    impactDistance = wallDistance;
  } else {
    if (!canHit) return 'miss';
    impactDistance = enemyDistance;
  }
  return friendlyFireRisk(obs, ray, impactDistance, wallDistance) ? 'blocked' : 'hit';
}

function planSolShot(obs: TankObservation, target: TankView, move: Vec2, memory?: SolShotMemory): SolShot {
  const { self, map } = obs;
  const position = nextTankPosition(obs, move);
  const directAngle = Math.atan2(target.y - position.y, target.x - position.x);
  const spawnOffset = self.radius * 0.55;
  const speed = self.effectiveBulletSpeed;
  const range = self.effectiveRange;
  const velocity = solTargetMotion(obs, target, memory);
  const lead = computeLeadAim(position.x + Math.cos(directAngle) * spawnOffset,
    position.y + Math.sin(directAngle) * spawnOffset, target.x, target.y, velocity.x, velocity.y, speed, range / speed);
  const predictionTime = lead.timeToHit < 0.08 ? lead.timeToHit : 0.08 + (lead.timeToHit - 0.08) * 0.65;
  const aimPoint = solForecastTarget(obs, target, velocity, predictionTime);
  const aimAngle = Math.atan2(aimPoint.y - position.y, aimPoint.x - position.x);
  const hold = { aimAngle, aimPoint, fire: false, friendlyFireBlocked: false };
  if (self.fireCooldown > 0 || Math.hypot(target.x - position.x, target.y - position.y) > range + map.tileSize * 2) return hold;

  const turn = angleDiff(self.turretAngle, aimAngle);
  const turnLimit = self.effectiveTurretTurnSpeed * obs.dt;
  const actualAngle = self.turretAngle + Math.max(-turnLimit, Math.min(turnLimit, turn));
  const center = solEvaluateRay(obs, target, aimPoint, actualAngle, position, true);
  if (center === 'hit') return { ...hold, fire: true };

  // A narrow offset can retain a hit while clearing the edge of a teammate or a wall.
  // Leave margin inside the target disc to account for movement during flight.
  if (Math.abs(turn) <= turnLimit) {
    const halfAngle = Math.atan2(target.radius + self.effectiveBulletRadius, Math.hypot(aimPoint.x - position.x, aimPoint.y - position.y));
    const offset = halfAngle * 0.46;
    for (const direction of [-1, 1]) {
      const alternate = aimAngle + direction * offset;
      if (Math.abs(angleDiff(self.turretAngle, alternate)) > turnLimit) continue;
      if (solEvaluateRay(obs, target, aimPoint, alternate, position, false) === 'hit') {
        return { ...hold, aimAngle: alternate, fire: true };
      }
    }
  }

  return { ...hold, friendlyFireBlocked: center === 'blocked' };
}
export const solBotAlgorithm: TankAlgorithm = {
  meta: {
    id: 'sol',
    name: 'Sol 坦克',
    shortLabel: 'SOL',
    version: '3.1.0',
    author: 'Codex',
    description: '在对手装填或转炮时贴近，结合地形预判目标走位。',
    badgeColor: '#f59e0b',
  },

  createController(ctx) {
    const navigate = createSolNavigator();
    const openingSide = (ctx.seed & 1) === 0 ? 1 : -1;
    let targetId: string | undefined;
    let targetClear = false;
    let nextTargetTick = 0;
    let previousMove = STOP;
    const shotMemory: SolShotMemory = { tick: -1, targetId: '', vx: 0, vy: 0 };

    return {
      update(obs, teamMemory) {
        const { self } = obs;
        let target = obs.enemies.find((enemy) => enemy.id === targetId);
        if (!target || obs.tick >= nextTargetTick) {
          const choice = chooseTarget(obs, targetId, teamMemory);
          target = choice?.enemy;
          targetId = target?.id;
          targetClear = choice?.clear ?? false;
          nextTargetTick = obs.tick + (nextTargetTick === 0 ? 5 + ((ctx.seed >>> 1) % 7) : 8);
        }

        const rangeModel = FIRE_LANES[self.tankClass];
        let approachScale = 1;
        if (target && targetClear) {
          const enemyStats = obs.rules.balance.classes[target.tankClass];
          const currentBearing = Math.atan2(self.y - target.y, self.x - target.x);
          const requiredTurn = Math.max(0, Math.abs(angleDiff(target.turretAngle, currentBearing)) - 0.2);
          const safeSeconds = Math.max(target.fireCooldown, requiredTurn / enemyStats.turretTurnSpeed);
          approachScale = 1.19 - 0.75 * Math.min(1, safeSeconds / 0.42);
        }
        const preferredRange = Math.max(self.radius + (target?.radius ?? 12) + 5,
          Math.min(self.effectiveRange * rangeModel.rangeFraction, self.effectiveBulletSpeed * rangeModel.flightSeconds * CLOSE_RANGE_SCALE * approachScale));
        const distance = target ? Math.hypot(target.x - self.x, target.y - self.y) : Infinity;
        const fighting = targetClear && distance <= preferredRange * 1.32;
        let turnSide = openingSide * (Math.floor(obs.elapsedTime / 2.6) % 2 === 0 ? 1 : -1);
        if (target && fighting) {
          const bearing = Math.atan2(self.y - target.y, self.x - target.x);
          const turretGap = angleDiff(target.turretAngle, bearing);
          if (Math.abs(turretGap) >= 0.15 && Math.abs(turretGap) <= 1.6) turnSide = -Math.sign(turretGap);
        }
        const zone = obs.map.safeZone;
        const returnToZone = zone.active && Math.hypot(self.x - zone.cx, self.y - zone.cy) > zone.currentRadius - 32;
        const pickup = returnToZone ? undefined : choosePickup(obs, fighting);
        // Keep a fire lane open during multi-team starts without chasing into crossfire.
        const holdingOpening = !fighting && distance > MIXED_OPENING_DISTANCE &&
          obs.elapsedTime < MIXED_OPENING_SECONDS && obs.enemies.some((enemy) => enemy.teamId !== target?.teamId);
        const goal = returnToZone ? { x: zone.cx, y: zone.cy } : pickup ?? (fighting || holdingOpening ? undefined : target);
        const route = goal ? navigate(obs, goal) : undefined;
        let desired = STOP;
        let stateLabel = 'TRACK';
        if (route) {
          const x = route.waypoint.x - self.x;
          const y = route.waypoint.y - self.y;
          const step = Math.min(1, Math.hypot(x, y) / 26);
          const direction = normalize(x, y);
          desired = { x: direction.x * step, y: direction.y * step };
          stateLabel = returnToZone ? 'ZONE' : pickup ? 'SUPPLY' : 'APPROACH';
        } else if (target && !holdingOpening) {
          const direction = normalize(target.x - self.x, target.y - self.y);
          const pressure = Math.max(-1.25, Math.min(1, (distance - preferredRange) / (preferredRange * 0.38)));
          desired = normalize(direction.x * pressure - turnSide * direction.y * 0.59,
            direction.y * pressure + turnSide * direction.x * 0.59);
          stateLabel = 'STRAFE';
        }

        const { move, threatIds } = steer(obs, desired, previousMove, turnSide);
        previousMove = move;
        let shot = target ? planSolShot(obs, target, move, shotMemory) : undefined;
        if (target && !shot?.fire && self.fireCooldown <= 0 && obs.enemies.length > 1) {
          let alternate: TankView | undefined;
          let smallestAngle = 0.20;
          for (const enemy of obs.enemies) {
            if (enemy.id === target.id) continue;
            const x = enemy.x - self.x;
            const y = enemy.y - self.y;
            const gap = Math.abs(angleDiff(self.turretAngle, Math.atan2(y, x)));
            if (gap >= smallestAngle || x * x + y * y > (self.effectiveRange + enemy.radius) ** 2) continue;
            smallestAngle = gap;
            alternate = enemy;
          }
          if (alternate) {
            const opportunistic = planSolShot(obs, alternate, move);
            if (opportunistic.fire) shot = opportunistic;
          }
        }
        if (threatIds.length) stateLabel = 'DODGE';
        else if (shot?.friendlyFireBlocked) stateLabel = 'HOLD_ALLY';

        return {
          moveX: move.x,
          moveY: move.y,
          aimAngle: shot?.aimAngle ?? self.turretAngle,
          fire: shot?.fire ?? false,
          debug: {
            stateLabel,
            path: route?.path,
            targetId,
            aimPoint: shot?.aimPoint,
            moveVector: move,
            dodgeVector: threatIds.length ? move : undefined,
            threatBulletIds: threatIds,
            friendlyFireBlocked: shot?.friendlyFireBlocked,
          },
        };
      },
    };
  },
};
