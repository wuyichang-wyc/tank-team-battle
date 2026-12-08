import {
  angleDiff,
  computeLeadAim,
  findTacticalPath,
  getTileHpAt,
  isCircleWalkable,
  isDestructibleTile,
  isPassableTile,
  normalize,
  raycastBulletWalls,
  tileCenter,
  worldToTile,
} from './helpers';
import type { BulletView, PowerUpView, TankAlgorithm, TankClassId, TankObservation, TankView, Vec2 } from './sdk';

const rangeFraction: Record<TankClassId, number> = {
  assault: 0.56, heavy: 0.43, sniper: 0.78, scout: 0.64, demolisher: 0.60,
};

function distance(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// Compare a few nearby cells when the target, the surroundings or the cannon's
// cooldown changes. The per-frame dodge layer can still override this destination.
function chooseFightingPosition(obs: TankObservation, target: TankView, side: number): Vec2 {
  const { self, map } = obs;
  const stride = Math.min(map.tileSize * 2, self.effectiveMoveSpeed * 0.45);
  const bearing = Math.atan2(target.y - self.y, target.x - self.x);
  const threats = obs.enemies.filter(enemy =>
    distance(self, enemy) <= obs.rules.balance.classes[enemy.tankClass].bulletRange + stride
  ).sort((a, b) => distance(self, a) - distance(self, b)).slice(0, 3);
  const nearbyAllies = obs.teammates.filter(ally => distance(self, ally) < map.tileSize * 7);
  const outnumbered = threats.length > nearbyAllies.length + 1;
  const enemyStats = obs.rules.balance.classes[target.tankClass];
  const health = Math.min(1, (self.hp + self.shield) / self.maxHp);
  // Slow rounds benefit from closing the distance on mobile opponents. A range
  // advantage against a short-range class is worth keeping when available.
  const mobile = enemyStats.moveSpeed / self.effectiveBulletSpeed;
  let comfortable = self.effectiveRange * (rangeFraction[self.tankClass] - Math.min(0.2, mobile * 0.48));
  if (self.effectiveRange > enemyStats.bulletRange + 3 * map.tileSize) {
    comfortable = Math.max(comfortable, enemyStats.bulletRange + map.tileSize);
  }
  if (outnumbered || health < 0.38) comfortable = Math.max(comfortable, self.effectiveRange * 0.70);

  const reloading = self.fireCooldown > 0.32;
  let best = { x: self.x, y: self.y };
  let bestScore = -Infinity;
  for (let i = 0; i <= 12; i++) {
    const angle = bearing + side * i * Math.PI / 6;
    const length = i === 12 ? 0 : stride;
    const point = { x: self.x + Math.cos(angle) * length, y: self.y + Math.sin(angle) * length };
    if (!canDriveTo(obs, point)) continue;
    const targetDistance = distance(point, target);
    const dx = (target.x - point.x) / Math.max(1, targetDistance);
    const dy = (target.y - point.y) / Math.max(1, targetDistance);
    const covered = (enemy: TankView) => raycastBulletWalls(
      map, enemy.x, enemy.y, point.x, point.y, obs.rules.balance.classes[enemy.tankClass].bulletRadius
    ).blocked;
    const targetBlocked = covered(target);
    let score = -Math.abs(targetDistance - comfortable) / stride;
    if (targetBlocked) score += reloading ? 0.4 : -2.5;
    // Crossing the line of sight is better than standing still in an open lane.
    score += length > 0 ? 0.55 * Math.sin(angle - bearing) * side : -0.65;
    for (const enemy of threats) {
      if (enemy.id === target.id ? targetBlocked : covered(enemy)) continue;
      const toward = Math.atan2(point.y - enemy.y, point.x - enemy.x);
      const facing = Math.max(0, Math.cos(angleDiff(enemy.turretAngle, toward)));
      const pressure = Math.min(1.5, obs.rules.balance.classes[enemy.tankClass].bulletRange / Math.max(1, distance(enemy, point)));
      score -= pressure * (0.25 + facing ** 6) * (enemy.fireCooldown < 0.45 ? 1.0 : 0.4);
    }
    for (const ally of nearbyAllies) {
      score -= Math.max(0, 1 - distance(point, ally) / (self.radius + ally.radius + map.tileSize));
      if (obs.rules.friendlyFire && targetDistance > 0) {
        const along = (ally.x - point.x) * dx + (ally.y - point.y) * dy;
        const gap = Math.abs((ally.x - point.x) * dy - (ally.y - point.y) * dx);
        if (along > 0 && along < targetDistance && gap < ally.radius + self.effectiveBulletRadius + 5) score -= 2;
      }
    }
    const zone = map.safeZone;
    if (zone.active) {
      const outside = Math.hypot(point.x - zone.cx, point.y - zone.cy) + self.radius - zone.currentRadius;
      score -= Math.max(0, outside) / stride * 4;
    }
    if (score > bestScore) {
      bestScore = score;
      best = point;
    }
  }
  return best;
}

interface PositionPlan {
  target: string;
  goal: Vec2;
  expires: number;
  reloading: boolean;
}

interface SquadOrder {
  anchor: Vec2;
  forward: Vec2;
  targetId: string;
  members: number;
  expires: number;
}

function hasDenseSteel(map: TankObservation['map']): boolean {
  let steel = 0;
  for (let row = 1; row < map.rows - 1; row++) {
    for (let col = 1; col < map.cols - 1; col++) {
      if (map.tiles[row * map.cols + col] === 'steel') steel++;
    }
  }
  return steel * 20 >= (map.cols - 2) * (map.rows - 2);
}

// A single moving reference point keeps fast and slow classes in the same encounter.
// The unit closest to the team's centre supplies a walkable origin at bridges.
function squadOrder(obs: TankObservation, memory: Map<string, unknown>): SquadOrder | undefined {
  const { self, teammates, enemies, map } = obs;
  const friends = teammates.filter(ally => ally.algorithmId === self.algorithmId);
  if (!friends.length || !enemies.length) return undefined;
  const cached = memory.get('astra.formation') as SquadOrder | undefined;
  if (cached && cached.members === friends.length + 1 && obs.elapsedTime < cached.expires &&
      enemies.some(enemy => enemy.id === cached.targetId)) return cached;

  const members = [self, ...friends];
  const centre = members.reduce((sum, member) => ({ x: sum.x + member.x, y: sum.y + member.y }), { x: 0, y: 0 });
  centre.x /= members.length;
  centre.y /= members.length;
  const guide = members.reduce((best, unit) => distance(unit, centre) < distance(best, centre) ? unit : best);
  const anchor = isCircleWalkable(map, centre.x, centre.y, 15) ? centre : { x: guide.x, y: guide.y };
  // In a two-team maze, a close enemy across several steel walls can split
  // the squad. Classify this once from the opening roster and permanent tiles.
  let weighSupport = memory.get('astra.weighSupport') as boolean | undefined;
  if (weighSupport === undefined) {
    weighSupport = enemies.every(enemy => enemy.teamId === enemies[0].teamId) && hasDenseSteel(map);
    memory.set('astra.weighSupport', weighSupport);
  }
  let target = enemies[0];
  let best = Infinity;
  for (const enemy of enemies) {
    const gap = distance(anchor, enemy);
    const remaining = (enemy.hp + enemy.shield) / enemy.maxHp;
    let localBalance = 0;
    if (weighSupport && gap < map.tileSize * 16) {
      // Prefer the nearby engagement that more teammates can join at once.
      for (const member of members) {
        const stats = obs.rules.balance.classes[member.tankClass];
        const reach = Math.min(stats.bulletRange, map.tileSize * 12);
        const proximity = 1 - distance(member, enemy) / reach;
        if (proximity > 0 && !raycastBulletWalls(map, member.x, member.y, enemy.x, enemy.y, stats.bulletRadius).blocked) {
          localBalance += proximity;
        }
      }
      for (const rival of enemies) {
        if (rival.id === enemy.id || rival.teamId !== enemy.teamId) continue;
        const proximity = 1 - distance(rival, enemy) / (map.tileSize * 5);
        if (proximity > 0) localBalance -= 0.6 * proximity;
      }
    }
    const cost = gap - 40 * localBalance + 45 * remaining - (cached?.targetId === enemy.id ? 34 : 0);
    if (cost < best) {
      target = enemy;
      best = cost;
    }
  }
  let destination: Vec2 = target;
  const direct = normalize(target.x - anchor.x, target.y - anchor.y);
  const probe = Math.min(map.tileSize * 4, distance(anchor, target));
  // Use the shared route's next bend where pushing straight would strand the team.
  if (probe > 0 && !clearDrive(map, anchor, { x: anchor.x + direct.x * probe, y: anchor.y + direct.y * probe }, 15)) {
    const route = plan(obs, target, anchor);
    let bend = route[0];
    for (const point of route.slice(0, 5)) {
      if (!clearDrive(map, anchor, point, 15)) break;
      bend = point;
    }
    if (bend) destination = bend;
  }
  const order = {
    anchor, forward: normalize(destination.x - anchor.x, destination.y - anchor.y),
    targetId: target.id, members: members.length, expires: obs.elapsedTime + 0.22,
  };
  memory.set('astra.formation', order);
  return order;
}

const squadSlots: Record<TankClassId, readonly [number, number]> = {
  assault: [15, -44], heavy: [40, 0], scout: [0, 55], sniper: [-52, 30], demolisher: [-30, -35],
};

function formationPosition(obs: TankObservation, order: SquadOrder, target: TankView): Vec2 {
  const { self, map } = obs;
  let [rank, lane] = squadSlots[self.tankClass];
  const duplicates = obs.teammates.filter(ally => ally.algorithmId === self.algorithmId && ally.tankClass === self.tankClass);
  const index = duplicates.filter(ally => ally.id < self.id).length;
  // With a single class, centre the formation on its route. Otherwise, for
  // example, an all-scout team would keep drifting towards the same flank.
  if (duplicates.length === order.members - 1) {
    rank = 0;
    lane = 0;
  }
  const lateral = lane + (index - duplicates.length / 2) * (self.radius * 2 + 10);
  const forward = Math.min(66, distance(order.anchor, target) - 52) + rank;
  const { x: dx, y: dy } = order.forward;
  const middle = { x: order.anchor.x + dx * forward, y: order.anchor.y + dy * forward };
  // Collapse lanes inside a one-tile crossing; reopen them as soon as the road widens.
  for (const spread of [1, 0.5, 0]) {
    const point = { x: middle.x - dy * lateral * spread, y: middle.y + dx * lateral * spread };
    if (isCircleWalkable(map, point.x, point.y, self.radius) &&
        clearDrive(map, order.anchor, point, self.radius)) return point;
  }
  return target;
}

interface Shelter {
  goal: Vec2;
  until: number;
}

// A third team can fire into either side of a duel. Score the nearby tiles
// against all visible opponents and give the squad time to reach its shelter.
function shelterGoal(obs: TankObservation, anchor: Vec2, memory: Map<string, unknown>): Vec2 {
  const { self, map } = obs;
  const zone = map.safeZone;
  let shelter = memory.get('astra.shelter') as Shelter | undefined;
  if (!shelter || obs.elapsedTime > shelter.until) {
    const tile = worldToTile(map, anchor.x, anchor.y);
    let goal = anchor;
    let bestCost = Infinity;
    for (let row = -4; row <= 4; row += 2) {
      for (let col = -4; col <= 4; col += 2) {
        const point = tileCenter(map, tile.col + col, tile.row + row);
        if (!isCircleWalkable(map, point.x, point.y, 15)) continue;
        let cost = distance(anchor, point) * 0.15;
        if (zone.active) {
          const gap = Math.hypot(point.x - zone.cx, point.y - zone.cy);
          cost += 8 * Math.max(0, gap - zone.currentRadius + 100);
        }
        for (const enemy of obs.enemies) {
          const gap = distance(point, enemy);
          if (gap >= 650) continue;
          const wall = raycastBulletWalls(map, enemy.x, enemy.y, point.x, point.y, 4);
          cost += (1 - gap / 650) * (wall.blocked ? 24 : 155);
        }
        if (cost < bestCost) {
          bestCost = cost;
          goal = point;
        }
      }
    }
    shelter = { goal, until: obs.elapsedTime + 1.2 };
    memory.set('astra.shelter', shelter);
  }
  const [rank, lane] = squadSlots[self.tankClass];
  const peers = obs.teammates.filter(ally => ally.algorithmId === self.algorithmId && ally.tankClass === self.tankClass);
  const slot = peers.filter(ally => ally.id < self.id).length - peers.length / 2;
  const spread = {
    x: shelter.goal.x + rank * 0.65,
    y: shelter.goal.y + lane * 0.65 + slot * (2 * self.radius + 4),
  };
  return isCircleWalkable(map, spread.x, spread.y, self.radius) ? spread : shelter.goal;
}

function chooseMovement(
  obs: TankObservation,
  shot: Shot,
  navigator: ReturnType<typeof createNavigator>,
  side: number,
  plan: PositionPlan,
  teamMemory: Map<string, unknown>,
  order: SquadOrder | undefined,
) {
  const { self, map } = obs;
  const zone = map.safeZone;
  const margin = Math.min(zone.currentRadius * 0.35, map.tileSize * 2);
  if (zone.active && Math.hypot(self.x - zone.cx, self.y - zone.cy) > zone.currentRadius - margin) {
    plan.expires = 0;
    return { ...navigator.steer(obs, { x: zone.cx, y: zone.cy }), label: '向安全区转移' };
  }
  const supply = navigator.chooseSupply(obs, shot.clearShot, teamMemory);
  if (supply && (!order || distance(self, supply) < map.tileSize * 2.6 ||
      (supply.kind === 'repair' && self.hp < self.maxHp * 0.45) ||
      distance(supply, order.anchor) < map.tileSize * 3)) {
    plan.expires = 0;
    return { ...navigator.steer(obs, supply), label: supply.ready ? '拾取补给' : '赶往补给点' };
  }

  if (obs.enemies.some(enemy => enemy.teamId !== obs.enemies[0].teamId)) {
    const goal = shelterGoal(obs, order?.anchor ?? self, teamMemory);
    if (distance(self, goal) < self.radius) return { direction: { x: 0, y: 0 }, path: [goal], label: '据守掩体' };
    return { ...navigator.steer(obs, goal), label: '寻找掩体' };
  }

  const target = shot.target;
  if (!target) return { direction: { x: 0, y: 0 }, path: [], label: '观察战场' };
  if (order) {
    const opponent = obs.enemies.find(enemy => enemy.id === order.targetId);
    if (opponent) {
      let goal = formationPosition(obs, order, opponent);
      const zoneGap = Math.hypot(goal.x - zone.cx, goal.y - zone.cy);
      if (zone.active && zoneGap > zone.currentRadius - margin) {
        const scale = Math.max(0, zone.currentRadius - margin - self.radius) / zoneGap;
        goal = { x: zone.cx + (goal.x - zone.cx) * scale, y: zone.cy + (goal.y - zone.cy) * scale };
      }
      if (distance(self, goal) < 9) return { direction: { x: 0, y: 0 }, path: [goal], label: '协同接敌' };
      return { ...navigator.steer(obs, goal), label: '编队推进' };
    }
  }
  const reloading = self.fireCooldown > 0.32;
  const validPlan = plan.target === target.id && obs.elapsedTime < plan.expires && plan.reloading === reloading;
  if (!shot.clearShot && !(validPlan && reloading)) {
    plan.expires = 0;
    // A fast scout can outrun its own support on the way to the first encounter.
    const nearest = obs.teammates.reduce<TankView | undefined>((closest, ally) =>
      !closest || distance(self, ally) < distance(self, closest) ? ally : closest, undefined);
    if (nearest && distance(self, nearest) > map.tileSize * 6 &&
        distance(nearest, target) - distance(self, target) > map.tileSize * 3 &&
        obs.enemies.length > 1 && !shot.breach) {
      return { ...navigator.steer(obs, nearest), label: '与队友会合' };
    }
    return { ...navigator.steer(obs, target), label: shot.breach ? '清理砖墙' : '绕障接近' };
  }
  if (!validPlan) {
    plan.goal = chooseFightingPosition(obs, target, side);
    plan.target = target.id;
    plan.reloading = reloading;
    plan.expires = obs.elapsedTime + 0.22;
  }
  const direction = distance(self, plan.goal) < 2
    ? { x: 0, y: 0 }
    : normalize(plan.goal.x - self.x, plan.goal.y - self.y);
  return { direction, path: [plan.goal], label: shot.friendlyBlocked ? '避开队友射线' : '选择交火位置' };
}

export const astraBotAlgorithm: TankAlgorithm = {
  meta: {
    id: 'astra', name: 'Astra 坦克', shortLabel: 'Astra', version: '3.1.0', author: 'Astra',
    description: '同队按兵种协同推进，跟踪敌车走位，寻找射击机会并连续避弹。', badgeColor: '#2dd4bf',
  },
  createController(ctx) {
    const navigator = createNavigator();
    const selectShot = createShotPlanner();
    const steer = createSteerer();
    let side = ctx.seed % 2 === 0 ? 1 : -1;
    let previousTarget: string | undefined;
    let previousCooldown = 0;
    let lastTurn = -Infinity;
    const plan: PositionPlan = { target: '', goal: { x: 0, y: 0 }, expires: 0, reloading: false };
    return {
      update(obs, teamMemory) {
        const order = squadOrder(obs, teamMemory);
        if (order) teamMemory.set('astra.orderTarget', order.targetId);
        else teamMemory.delete('astra.orderTarget');
        const shot = selectShot(obs, teamMemory);
        if (shot.target) {
          const fired = shot.target.id === previousTarget && shot.target.fireCooldown > previousCooldown + obs.dt;
          if (shot.clearShot && fired && obs.elapsedTime - lastTurn > 0.48) {
            side *= -1;
            plan.expires = 0;
            lastTurn = obs.elapsedTime;
          }
          previousTarget = shot.target.id;
          previousCooldown = shot.target.fireCooldown;
        }
        const movement = chooseMovement(obs, shot, navigator, side, plan, teamMemory, order);
        const { direction, dodging, threatBulletIds } = steer(obs, movement.direction, side);
        return {
          moveX: direction.x, moveY: direction.y, aimAngle: shot.aimAngle, fire: shot.fire,
          debug: {
            stateLabel: dodging ? '躲避来弹' : movement.label, path: movement.path,
            targetId: shot.target?.id, aimPoint: shot.aimPoint, moveVector: direction,
            dodgeVector: dodging ? direction : undefined, friendlyFireBlocked: shot.friendlyBlocked, threatBulletIds,
          },
        };
      },
    };
  },
};

// 目标选择与开火

interface Shot {
  target?: TankView;
  aimPoint: Vec2;
  aimAngle: number;
  fire: boolean;
  friendlyBlocked: boolean;
  clearShot: boolean;
  breach: boolean;
  wallSplash?: boolean;
  nominalAim?: Vec2;
}

interface Focus {
  id: string;
  damage: number;
  arrival: number;
}

interface Motion {
  heading: number;
  time: number;
  speed: number;
  rate: number;
  steadyFor: number;
  lastReverse: number;
  weaveLead: number;
}

interface AimFrame {
  key: string;
  targetId: string;
  arrival: number;
  expected: Vec2;
  dx: number;
  dy: number;
  side: number;
  scale: number;
}

interface AimFit {
  forward: number;
  across: number;
  meanSquare: number;
  count: number;
  time: number;
}

// Compare the original forecast at the instant of firing to the position visible
// at shell arrival. Express misses in the shot's frame so either flank can learn.
function aimFrame(obs: TankObservation, target: TankView, expected: Vec2): AimFrame {
  const { self } = obs;
  const distance = Math.max(1, Math.hypot(target.x - self.x, target.y - self.y));
  const dx = (target.x - self.x) / distance, dy = (target.y - self.y) / distance;
  const flight = Math.max(0, Math.hypot(expected.x - self.x, expected.y - self.y) - self.radius * 0.55) /
    self.effectiveBulletSpeed;
  const speed = Math.hypot(target.vx, target.vy);
  const lateral = -dy * target.vx + dx * target.vy;
  const forward = dx * target.vx + dy * target.vy;
  const gait = speed < 20 ? 'idle' : Math.abs(lateral) > speed * 0.5 ? 'cross' : forward > 0 ? 'out' : 'in';
  return { key: target.id + '/' + gait, targetId: target.id, arrival: obs.elapsedTime + flight,
    expected, dx, dy, side: lateral < -10 ? -1 : 1,
    scale: Math.max(1, flight * Math.max(speed, obs.rules.balance.classes[target.tankClass].moveSpeed)) };
}

function learnFromFlight(fits: Map<string, AimFit>, frame: AimFrame, target: TankView, now: number) {
  const x = (target.x - frame.expected.x) / frame.scale, y = (target.y - frame.expected.y) / frame.scale;
  const forward = x * frame.dx + y * frame.dy, across = (-x * frame.dy + y * frame.dx) * frame.side;
  const magnitude = forward * forward + across * across;
  if (magnitude > 6.25) return;
  const old = fits.get(frame.key);
  if (!old || now - old.time > 8) {
    fits.set(frame.key, { forward, across, meanSquare: magnitude, count: 1, time: now });
    return;
  }
  const weight = 1 / Math.min(4, old.count + 1);
  old.forward += weight * (forward - old.forward);
  old.across += weight * (across - old.across);
  old.meanSquare += weight * (magnitude - old.meanSquare);
  old.count++;
  old.time = now;
}

function adjustedAim(obs: TankObservation, target: TankView, nominal: Vec2, fits: Map<string, AimFit>): Vec2 {
  const frame = aimFrame(obs, target, nominal);
  const fit = fits.get(frame.key);
  if (!fit || fit.count < 2 || obs.elapsedTime - fit.time > 6) return nominal;
  const signal = fit.forward * fit.forward + fit.across * fit.across;
  const variance = Math.max(0, fit.meanSquare - signal);
  if (signal < 0.04 || signal < variance * 0.8) return nominal;
  const gain = frame.scale * Math.min(0.95, fit.count / 3) * signal / (signal + variance + 0.01);
  const x = gain * (frame.dx * fit.forward - frame.dy * frame.side * fit.across);
  const y = gain * (frame.dy * fit.forward + frame.dx * frame.side * fit.across);
  const steps = Math.max(1, Math.ceil(Math.hypot(x, y) / (obs.map.tileSize * 0.45)));
  let point = nominal;
  for (let i = 1; i <= steps; i++) {
    const px = nominal.x + x * i / steps, py = nominal.y + y * i / steps;
    if (!isCircleWalkable(obs.map, px, py, target.radius)) break;
    point = { x: px, y: py };
  }
  return point;
}

function observeMotion(previous: Motion | undefined, unit: TankView, now: number): Motion {
  const heading = Math.atan2(unit.vy, unit.vx);
  const speed = Math.hypot(unit.vx, unit.vy);
  if (!previous || now - previous.time > 0.3 || speed < 15 || previous.speed < 15) {
    return { heading, time: now, speed, rate: 0, steadyFor: 0, lastReverse: -Infinity, weaveLead: 0 };
  }
  const dt = now - previous.time;
  if (dt < 0.09) return previous;
  const turn = angleDiff(previous.heading, heading);
  const rate = turn / dt;
  const consistent = rate * previous.rate > 0 && Math.abs(rate - previous.rate) < 0.3 + 0.4 * Math.abs(rate);
  const measurable = Math.abs(rate) >= 0.2 && Math.abs(rate) <= 4.5;
  previous.steadyFor = measurable && consistent ? previous.steadyFor + dt : 0;
  previous.rate = measurable && consistent ? 0.5 * (rate + previous.rate) : rate;
  if (Math.abs(turn) > 2.25) {
    const interval = now - previous.lastReverse;
    previous.weaveLead = interval <= 0.75 ? interval / 2 : 0;
    previous.lastReverse = now;
  }
  previous.heading = heading;
  previous.time = now;
  previous.speed = speed;
  return previous;
}

function curvedIntercept(obs: TankObservation, target: TankView, rate: number, horizon: number): Vec2 {
  const { self, map } = obs;
  const speed = Math.hypot(target.vx, target.vy);
  const steps = Math.ceil(horizon / Math.min(0.12, map.tileSize * 0.35 / speed));
  let previous: Vec2 = target;
  let gap = Math.hypot(target.x - self.x, target.y - self.y) - self.radius * 0.55;
  for (let i = 1; i <= steps; i++) {
    const t = horizon * i / steps;
    const forward = Math.sin(rate * t) / rate;
    const side = (1 - Math.cos(rate * t)) / rate;
    const x = target.x + target.vx * forward - target.vy * side;
    const y = target.y + target.vy * forward + target.vx * side;
    if (!isCircleWalkable(map, x, y, target.radius)) break;
    const nextGap = Math.hypot(x - self.x, y - self.y) - self.radius * 0.55 - self.effectiveBulletSpeed * t;
    if (nextGap <= 0) {
      const fraction = gap / (gap - nextGap);
      return { x: previous.x + (x - previous.x) * fraction, y: previous.y + (y - previous.y) * fraction };
    }
    previous = { x, y };
    gap = nextGap;
  }
  return previous;
}

function unobstructedMotionTime(obs: TankObservation, unit: TankView, horizon: number): number {
  const speed = Math.hypot(unit.vx, unit.vy);
  if (speed === 0) return horizon;
  const steps = Math.ceil(speed * horizon / (obs.map.tileSize * 0.4));
  for (let i = 1; i <= steps; i++) {
    const t = horizon * i / steps;
    if (!isCircleWalkable(obs.map, unit.x + unit.vx * t, unit.y + unit.vy * t, unit.radius)) {
      return horizon * (i - 1) / steps;
    }
  }
  return horizon;
}

function predictPosition(obs: TankObservation, target: TankView, movingUntil: number): Vec2 {
  const { self } = obs;
  if (target.vx === 0 && target.vy === 0) return target;
  const bearing = Math.atan2(target.y - self.y, target.x - self.x);
  const offset = self.radius * 0.55;
  const lead = computeLeadAim(
    self.x + Math.cos(bearing) * offset, self.y + Math.sin(bearing) * offset,
    target.x, target.y, target.vx, target.vy, self.effectiveBulletSpeed, movingUntil,
  );
  return { x: lead.x, y: lead.y };
}

// First contact of two disks during one constant-velocity segment, in seconds.
function contactTime(x: number, y: number, vx: number, vy: number, radius: number, duration: number): number {
  const clearance = x * x + y * y - radius * radius;
  if (clearance <= 0) return 0;
  const closing = -(x * vx + y * vy);
  if (closing <= 0) return Infinity;
  const speedSq = vx * vx + vy * vy;
  const discriminant = closing * closing - speedSq * clearance;
  if (discriminant < 0) return Infinity;
  const t = clearance / (closing + Math.sqrt(discriminant));
  return t <= duration ? t : Infinity;
}

function allyInDanger(obs: TankObservation, angle: number, movingUntil: (unit: TankView) => number,
  plannedImpact?: Vec2): boolean {
  const { self, teammates, map } = obs;
  if (!obs.rules.friendlyFire || teammates.length === 0) return false;
  const dx = Math.cos(angle), dy = Math.sin(angle);
  const x = self.x + dx * self.radius * 0.55, y = self.y + dy * self.radius * 0.55;
  const vx = dx * self.effectiveBulletSpeed, vy = dy * self.effectiveBulletSpeed;
  const step = self.effectiveBulletSpeed * obs.dt;
  const range = Math.ceil(self.effectiveRange / step) * step;
  const wall = raycastBulletWalls(map, x, y, x + dx * range, y + dy * range, self.effectiveBulletRadius);
  const horizon = wall.distance / self.effectiveBulletSpeed;

  const hitTime = (unit: TankView, margin: number) => {
    const stop = Math.min(movingUntil(unit), horizon);
    const rx = unit.x - x, ry = unit.y - y;
    const radius = self.effectiveBulletRadius + unit.radius + margin;
    const hit = contactTime(rx, ry, unit.vx - vx, unit.vy - vy, radius, stop);
    if (Number.isFinite(hit) || stop >= horizon) return hit;
    return stop + contactTime(rx + (unit.vx - vx) * stop, ry + (unit.vy - vy) * stop,
      -vx, -vy, radius, horizon - stop);
  };
  if (teammates.some(ally => Number.isFinite(hitTime(ally, 5)))) return true;
  if (self.effectiveSplashRadius <= 0) return false;

  const blastReachesAlly = (time: number) => teammates.some(ally => {
    const t = Math.min(time, movingUntil(ally));
    return Math.hypot(ally.x + ally.vx * t - x - vx * time, ally.y + ally.vy * t - y - vy * time)
      <= self.effectiveSplashRadius + ally.radius + 5;
  });
  // Range expiry removes a shell silently. Only a wall or a tank creates a blast.
  if (wall.blocked && blastReachesAlly(horizon)) return true;
  if (plannedImpact) {
    const arrival = Math.hypot(plannedImpact.x - x, plannedImpact.y - y) / self.effectiveBulletSpeed;
    if (arrival <= horizon && blastReachesAlly(arrival)) return true;
  }
  for (const enemy of obs.enemies) {
    const hit = hitTime(enemy, 0);
    if (Number.isFinite(hit) && (blastReachesAlly(hit) || blastReachesAlly(Math.min(horizon, hit + obs.dt)))) {
      return true;
    }
  }
  return false;
}

function selectShot(obs: TankObservation, teamMemory: Map<string, unknown>, tracks: Map<string, Motion>,
  fits: Map<string, AimFit>): Shot {
  const { self, map } = obs;
  const range = self.effectiveRange + self.radius * 0.55;
  const flightTime = self.effectiveRange / self.effectiveBulletSpeed + obs.dt;
  const stops = new Map<TankView, number>();
  const movingUntil = (unit: TankView) => {
    let time = stops.get(unit);
    if (time === undefined) {
      time = unobstructedMotionTime(obs, unit, flightTime);
      stops.set(unit, time);
    }
    return time;
  };
  const focus = teamMemory.get('astra.focus') as Focus | undefined;
  const orderTarget = teamMemory.get('astra.orderTarget');
  let bestScore = -Infinity;
  let best: Shot = {
    aimPoint: { x: self.x, y: self.y }, aimAngle: self.turretAngle, fire: false,
    friendlyBlocked: false, clearShot: false, breach: false,
  };
  for (const target of obs.enemies) {
    const distance = Math.hypot(target.x - self.x, target.y - self.y);
    const nearby = distance <= range + Math.max(4 * map.tileSize, Math.hypot(target.vx, target.vy) * flightTime);
    let aimPoint: Vec2 = target;
    const track = tracks.get(target.id);
    if (nearby) {
      if (track && track.steadyFor >= 0.25 &&
          Math.abs(angleDiff(track.heading, Math.atan2(target.vy, target.vx))) < 0.55) {
        aimPoint = curvedIntercept(obs, target, track.rate, flightTime);
      } else {
        const weaving = track && track.weaveLead > 0 && obs.elapsedTime - track.lastReverse < track.weaveLead * 2;
        const limit = weaving ? Math.min(track.weaveLead, movingUntil(target)) : movingUntil(target);
        aimPoint = predictPosition(obs, target, limit);
      }
    }
    const nominalAim = aimPoint;
    if (nearby && fits.size > 0) aimPoint = adjustedAim(obs, target, nominalAim, fits);
    const aimAngle = Math.atan2(aimPoint.y - self.y, aimPoint.x - self.x);
    const turn = Math.abs(angleDiff(self.turretAngle, aimAngle));
    const health = target.hp + target.shield;
    let score = -distance / range * 2 - turn * 0.22;
    score += (1 - Math.min(1, health / target.maxHp)) * 0.7;
    if (nearby && health <= self.effectiveDamage) score += 0.85;
    if (focus?.id === target.id && focus.arrival + 0.2 > obs.elapsedTime) {
      const arrival = obs.elapsedTime + Math.max(self.fireCooldown, turn / self.effectiveTurretTurnSpeed)
        + distance / self.effectiveBulletSpeed;
      const covered = focus.damage >= health && focus.arrival > obs.elapsedTime && focus.arrival <= arrival;
      score += covered ? -1 : 0.5;
    }

    let clearShot = false;
    let breach = false;
    let wallSplash = false;
    if (nearby) {
      const aimDistance = Math.hypot(aimPoint.x - self.x, aimPoint.y - self.y);
      const reach = Math.max(0, aimDistance - target.radius * 0.75);
      const rayLength = Math.min(range, reach);
      const wall = raycastBulletWalls(
        map, self.x, self.y, self.x + Math.cos(aimAngle) * rayLength,
        self.y + Math.sin(aimAngle) * rayLength, self.effectiveBulletRadius,
      );
      clearShot = !wall.blocked && reach <= range;
      if (clearShot) score += 6;
      // In this arena a shell bursts against steel as well as brick, and the
      // explosion reaches tanks on both sides of the tile.
      if (wall.blocked && self.effectiveSplashDamage > 0 && self.effectiveSplashRadius > 0) {
        const blastGap = Math.hypot(aimPoint.x - wall.hitX, aimPoint.y - wall.hitY);
        if (blastGap < self.effectiveSplashRadius + target.radius * 0.6) {
          wallSplash = true;
          aimPoint = { x: wall.hitX, y: wall.hitY };
          score += 4.7 - blastGap / self.effectiveSplashRadius;
        }
      }
      if (wall.blocked && isDestructibleTile(wall.hitKind)) {
        const hp = getTileHpAt(map, wall.hitCol, wall.hitRow);
        const shots = Math.ceil(hp / self.effectiveWallDamage);
        breach = shots <= 3 || (wall.distance < 3 * map.tileSize && shots <= 6);
        if (breach) {
          aimPoint = { x: wall.hitX, y: wall.hitY };
          if (!wallSplash) score += 2.5 - shots * 0.18;
        }
      }
    }
    const available = clearShot || breach || wallSplash;
    const orderBonus = orderTarget === target.id && (clearShot || wallSplash) ? 1.15 : 0;
    score += orderBonus;
    if (score <= bestScore) continue;
    const friendlyBlocked = available && allyInDanger(obs, aimAngle, movingUntil, clearShot ? aimPoint : undefined);
    if (friendlyBlocked) score -= 6 + orderBonus;
    if (score <= bestScore) continue;
    bestScore = score;
    // The engine turns the turret once, then sends the shell along its actual angle.
    const aligned = turn <= self.effectiveTurretTurnSpeed * obs.dt + 1e-6;
    best = {
      target, aimPoint, aimAngle, clearShot, breach, wallSplash, friendlyBlocked, nominalAim,
      fire: available && aligned && !friendlyBlocked && self.fireCooldown <= 0,
    };
  }
  if (best.target && best.clearShot && best.fire) {
    const distance = Math.hypot(best.aimPoint.x - self.x, best.aimPoint.y - self.y);
    const arrival = obs.elapsedTime + Math.max(0, distance - self.radius * 0.55) / self.effectiveBulletSpeed;
    teamMemory.set('astra.focus', { id: best.target.id, damage: self.effectiveDamage, arrival } satisfies Focus);
  }
  return best;
}

function createShotPlanner() {
  // One motion record per opposing tank for this controller's match.
  const tracks = new Map<string, Motion>();
  const fits = new Map<string, AimFit>();
  const flights: AimFrame[] = [];
  return (obs: TankObservation, teamMemory: Map<string, unknown>): Shot => {
    for (let i = flights.length - 1; i >= 0; i--) {
      const frame = flights[i];
      if (obs.elapsedTime < frame.arrival) continue;
      const target = obs.enemies.find(enemy => enemy.id === frame.targetId);
      if (target) learnFromFlight(fits, frame, target, obs.elapsedTime);
      flights.splice(i, 1);
    }
    for (const target of obs.enemies) {
      tracks.set(target.id, observeMotion(tracks.get(target.id), target, obs.elapsedTime));
    }
    const shot = selectShot(obs, teamMemory, tracks, fits);
    if (shot.fire && shot.clearShot && shot.target && shot.nominalAim && flights.length < 12) {
      // Snapshot scalar coordinates: a test harness or game view may reuse objects.
      const frame = aimFrame(obs, shot.target, { x: shot.nominalAim.x, y: shot.nominalAim.y });
      if (frame.arrival - obs.elapsedTime > 0.20) flights.push(frame);
    }
    return shot;
  };
}

// 地图寻路与补给

/** Test the whole drive, including the tank body at a turn or bridge entrance. */
function canDriveTo(obs: TankObservation, point: Vec2): boolean {
  return clearDrive(obs.map, obs.self, point, obs.self.radius);
}

function clearDrive(map: TankObservation['map'], from: Vec2, point: Vec2, radius: number): boolean {
  const dx = point.x - from.x;
  const dy = point.y - from.y;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 4));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    if (!isCircleWalkable(map, from.x + dx * t, from.y + dy * t, radius)) return false;
  }
  return true;
}

function plan(obs: TankObservation, goal: Vec2, from: Vec2 = obs.self): Vec2[] {
  const { map } = obs;
  const { terrain } = obs.rules.balance;
  const tile = worldToTile(map, goal.x, goal.y);
  const center = tileCenter(map, tile.col, tile.row);
  // Aim for a tile center first. A moving target may be closer to a wall than
  // this tank can fit; the shared planner also returns the closest reachable tile.
  return findTacticalPath(map, from.x, from.y, center.x, center.y, (kind) => {
    if (!isPassableTile(kind)) return Infinity;
    if (kind === 'road') return 1 / terrain.roadSpeedMult;
    if (kind === 'mud') return 1 / terrain.mudSpeedMult;
    return 1;
  }, map.cols * map.rows);
}

function terrainTravelTime(obs: TankObservation, from: Vec2, to: Vec2): number {
  const { map, self } = obs;
  const { terrain } = obs.rules.balance;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  const samples = Math.max(1, Math.ceil(length / (map.tileSize / 2)));
  const stepTime = length / (samples * self.effectiveMoveSpeed);
  let seconds = 0;
  for (let i = 0; i < samples; i++) {
    const t = (i + 0.5) / samples;
    const tile = worldToTile(map, from.x + dx * t, from.y + dy * t);
    const kind = map.tiles[tile.row * map.cols + tile.col];
    const speed = kind === 'road' ? terrain.roadSpeedMult : kind === 'mud' ? terrain.mudSpeedMult : 1;
    seconds += stepTime / speed;
  }
  return seconds;
}

function pickupEdge(from: Vec2, item: PowerUpView, radius: number): Vec2 {
  const scale = radius / Math.hypot(from.x - item.x, from.y - item.y);
  return { x: item.x + (from.x - item.x) * scale, y: item.y + (from.y - item.y) * scale };
}

function supplyTravelTime(obs: TankObservation, item: PowerUpView, radius: number): number {
  const { self, map } = obs;
  const distance = Math.hypot(item.x - self.x, item.y - self.y);
  if (distance <= radius) return 0;
  const contact = pickupEdge(self, item, radius);
  if (canDriveTo(obs, contact)) return terrainTravelTime(obs, self, contact);

  const path = plan(obs, item);
  const end = path[path.length - 1];
  if (!end || Math.hypot(end.x - item.x, end.y - item.y) > radius) return Infinity;

  let from: Vec2 = self;
  let seconds = 0;
  if (!canDriveTo(obs, path[0])) {
    const here = worldToTile(map, self.x, self.y);
    from = tileCenter(map, here.col, here.row);
    seconds += terrainTravelTime(obs, self, from);
  }
  for (const waypoint of path) {
    if (Math.hypot(waypoint.x - item.x, waypoint.y - item.y) <= radius) {
      // Stop at the pickup circle. The final grid node is the spawn tile center.
      const previousGap = Math.hypot(from.x - item.x, from.y - item.y);
      if (previousGap <= radius) return seconds;
      return seconds + terrainTravelTime(obs, from, pickupEdge(from, item, radius));
    }
    seconds += terrainTravelTime(obs, from, waypoint);
    from = waypoint;
  }
  return seconds;
}

function supplyValue(obs: TankObservation, item: PowerUpView): number {
  const { self } = obs;
  const config = obs.rules.balance.powerUps;
  const missing = 1 - self.hp / self.maxHp;
  switch (item.kind) {
    case 'repair': return 6 * Math.min(missing, config.repairPercent) * (1 + missing);
    case 'shield': return 5 * Math.max(0, config.shieldAmount - self.shield) / self.maxHp;
    case 'turbo': return (config.turboMoveSpeedMult - 1) * Math.max(0, config.turboDuration - self.turboTimer);
    case 'ap_rounds': return (config.apDamageMult - 1) * Math.max(0, config.apDuration - self.apTimer);
    case 'overclock': return (config.overclockFireRateMult - 1) * Math.max(0, config.overclockDuration - self.overclockTimer);
  }
}

interface SupplyClaim { id: string; score: number; until: number }

function createNavigator() {
  let route: Vec2[] = [];
  let next = 0;
  let plannedAt = -Infinity;
  let plannedGoal: Vec2 = { x: 0, y: 0 };
  const supplyTimes = new Map<string, number>();
  let supplyOrigin: Vec2 = { x: 0, y: 0 };
  let supplyCheckedAt = -Infinity;

  return {
    chooseSupply(obs: TankObservation, fighting: boolean, teamMemory: Map<string, unknown>): PowerUpView | undefined {
      const { self, map, elapsedTime } = obs;
      if (elapsedTime - supplyCheckedAt >= 0.5 || Math.hypot(self.x - supplyOrigin.x, self.y - supplyOrigin.y) > map.tileSize * 0.65) {
        supplyTimes.clear();
        supplyCheckedAt = elapsedTime;
        supplyOrigin = { x: self.x, y: self.y };
      }
      let best: PowerUpView | undefined;
      let bestScore = 0;
      const { terrain } = obs.rules.balance;
      const maxSpeed = self.effectiveMoveSpeed * Math.max(1, terrain.roadSpeedMult, terrain.mudSpeedMult);
      for (const item of obs.powerUps) {
        const zone = map.safeZone;
        if (zone.active && Math.hypot(item.x - zone.cx, item.y - zone.cy) > zone.currentRadius - self.radius) continue;
        const radius = self.radius + item.radius + 2;
        const gap = Math.max(0, Math.hypot(self.x - item.x, self.y - item.y) - radius);
        const value = supplyValue(obs, item) - (fighting ? 0.85 : 0);
        if (value - gap / maxSpeed <= bestScore) continue;
        let eta = supplyTimes.get(item.id);
        if (eta === undefined) {
          eta = supplyTravelTime(obs, item, radius);
          supplyTimes.set(item.id, eta);
        }
        const wait = item.ready ? 0 : item.spawnEta;
        if (eta >= wait + item.ttl || wait > eta + 0.6) continue;
        const score = value - Math.max(wait, eta);
        if (score <= bestScore) continue;
        const claimed = obs.teammates.some(ally => {
          const claim = teamMemory.get('astra.supply.' + ally.id) as SupplyClaim | undefined;
          return claim?.id === item.id && claim.until > elapsedTime && claim.score + 0.35 >= score;
        });
        if (!claimed) {
          bestScore = score;
          best = item;
        }
      }
      const key = 'astra.supply.' + self.id;
      if (best) teamMemory.set(key, { id: best.id, score: bestScore, until: elapsedTime + 0.5 });
      else teamMemory.delete(key);
      return best;
    },

    steer(obs: TankObservation, goal: Vec2): { direction: Vec2; path: ReadonlyArray<Vec2> } {
      const { self, map } = obs;
      const dx = goal.x - self.x;
      const dy = goal.y - self.y;
      const distance = Math.hypot(dx, dy);
      if (distance <= map.tileSize * 4 && canDriveTo(obs, goal)) {
        plannedAt = -Infinity;
        return { direction: distance < 2 ? { x: 0, y: 0 } : normalize(dx, dy), path: [goal] };
      }

      const age = obs.elapsedTime - plannedAt;
      const goalShift = Math.hypot(goal.x - plannedGoal.x, goal.y - plannedGoal.y);
      if (age > 1.5 || (age > 0.2 && goalShift > map.tileSize)) {
        route = plan(obs, goal);
        next = 0;
        plannedAt = obs.elapsedTime;
        plannedGoal = { x: goal.x, y: goal.y };
      }

      while (next < route.length && Math.hypot(route[next].x - self.x, route[next].y - self.y) < 3) {
        next++;
      }
      if (next === route.length) return { direction: { x: 0, y: 0 }, path: [] };

      // Skip stair-steps in open terrain, keeping enough clearance around corners.
      for (let i = Math.min(next + 3, route.length - 1); i > next; i--) {
        if (canDriveTo(obs, route[i])) {
          next = i;
          break;
        }
      }
      let waypoint = route[next];
      if (!canDriveTo(obs, waypoint)) {
        // A lateral dodge can leave us on the opposite side of a cached turn.
        // Rejoin from our current tile center and refresh the route soon.
        const here = worldToTile(map, self.x, self.y);
        waypoint = tileCenter(map, here.col, here.row);
        if (age >= 0.2) plannedAt = -Infinity;
      }
      return {
        direction: normalize(waypoint.x - self.x, waypoint.y - self.y),
        path: route.slice(next, next + 8),
      };
    },
  };
}

// 来弹与溅射规避

const horizon = 0.78;
const clearance = 6; // Covers the wall ray's sampling step and one frame of movement.
const turnAngles = [0, 30, -30, 60, -60, 90, -90, 120, -120, 150, -150, 180];

interface Flight {
  bullet: BulletView;
  until: number;
  blast?: Vec2;
  possibleBlast?: { time: number; point: Vec2 };
}

interface DodgeMemory {
  direction: Vec2;
  expires: number;
  threats: string[];
  turn?: { time: number; direction: Vec2 };
}

// Time of first contact if the other tank keeps its observed velocity.
function tankContact(b: BulletView, tank: TankView): number {
  const x = b.x - tank.x, y = b.y - tank.y;
  const vx = b.vx - tank.vx, vy = b.vy - tank.vy;
  const radius = b.radius + tank.radius;
  const outside = x * x + y * y - radius * radius;
  if (outside <= 0) return 0;
  const dot = x * vx + y * vy;
  if (dot >= 0) return Infinity;
  const speedSq = vx * vx + vy * vy;
  const disc = dot * dot - speedSq * outside;
  return disc < 0 ? Infinity : outside / (-dot + Math.sqrt(disc));
}

function nearbyFlights(obs: TankObservation, speed: number): Flight[] {
  const flights: Flight[] = [];
  for (const b of obs.bullets) {
    if (b.ownerId === obs.self.id || (!obs.rules.friendlyFire && b.teamId === obs.self.teamId)) continue;
    // The engine collision-checks its final full step before expiring a projectile.
    const lifetime = Math.ceil(b.remainingRange / (Math.max(1, b.speed) * obs.dt)) * obs.dt;
    let until = Math.min(horizon, lifetime);
    if (until <= 0) continue;
    const dx = obs.self.x - b.x, dy = obs.self.y - b.y;
    const closest = Math.max(0, Math.min(until, (dx * b.vx + dy * b.vy) / Math.max(1, b.speed * b.speed)));
    const reach = obs.self.radius + b.radius + b.splashRadius + clearance + speed * until;
    if (Math.hypot(dx - b.vx * closest, dy - b.vy * closest) > reach) continue;

    const wall = raycastBulletWalls(obs.map, b.x, b.y, b.x + b.vx * until, b.y + b.vy * until, b.radius);
    let blast: Vec2 | undefined;
    if (wall.blocked) {
      until = wall.distance / b.speed;
      if (b.splashRadius > 0) blast = { x: wall.hitX, y: wall.hitY };
    }
    let possibleBlast: Flight['possibleBlast'];
    for (const group of [obs.teammates, obs.enemies]) {
      for (const tank of group) {
        if (tank.id === b.ownerId || (!obs.rules.friendlyFire && tank.teamId === b.teamId)) continue;
        const time = tankContact(b, tank);
        if (time > until) continue;
        // Only imminent contact can reliably shield us. Farther out the
        // intervening player can turn away and leave the original lane open.
        const certain = time < 0.09 || (time < 0.16 && Math.hypot(tank.vx, tank.vy) < 5);
        if (certain) {
          until = time;
          if (b.splashRadius > 0) blast = { x: b.x + b.vx * time, y: b.y + b.vy * time };
        } else if (b.splashRadius > 0 && (!possibleBlast || time < possibleBlast.time)) {
          possibleBlast = { time, point: { x: b.x + b.vx * time, y: b.y + b.vy * time } };
        }
      }
    }
    flights.push({ bullet: b, until, blast, possibleBlast: possibleBlast && possibleBlast.time < until ? possibleBlast : undefined });
  }
  return flights;
}

function exposure(gap: number, radius: number, damage: number, time: number): number {
  const margin = radius + clearance - gap;
  if (margin <= 0) return 0;
  return damage / (3.5 + 6 * time) * (Math.min(1, margin / clearance) + Math.max(0, 1 - gap / radius));
}

// Follow a heading up to the first tile that obstructs the tank body.
function freeTravel(obs: TankObservation, dir: Vec2, distance: number, from: Vec2 = obs.self): number {
  if (dir.x === 0 && dir.y === 0) return 0;
  const { self, map } = obs;
  const count = Math.max(1, Math.ceil(distance / 5));
  for (let i = 1; i <= count; i++) {
    const d = distance * i / count;
    if (!isCircleWalkable(map, from.x + dir.x * d, from.y + dir.y * d, self.radius)) {
      return distance * (i - 1) / count;
    }
  }
  return distance;
}

function risk(
  obs: TankObservation, flights: Flight[], dir: Vec2, speed: number, travel: number, ids?: string[],
  from: Vec2 = obs.self, start = 0, end = Infinity,
): number {
  let total = 0;
  for (const { bullet: b, until, blast, possibleBlast } of flights) {
    const duration = Math.min(until, end) - start;
    if (duration < 0) continue;
    const dx = b.x + b.vx * start - from.x, dy = b.y + b.vy * start - from.y;
    const vx = b.vx - dir.x * speed, vy = b.vy - dir.y * speed;
    const moving = Math.min(travel / speed, duration);
    const t = Math.max(0, Math.min(moving, -(dx * vx + dy * vy) / Math.max(1, vx * vx + vy * vy)));
    const hitRadius = b.radius + obs.self.radius;
    let cost = exposure(Math.hypot(dx + vx * t, dy + vy * t), hitRadius, b.damage, start + t);

    if (moving < duration) {
      // After reaching an obstacle the tank stays put, but the bullet can still approach.
      const endX = dx + vx * moving, endY = dy + vy * moving;
      const wait = Math.max(0, Math.min(duration - moving,
        -(endX * b.vx + endY * b.vy) / Math.max(1, b.speed * b.speed)));
      cost = Math.max(cost, exposure(Math.hypot(endX + b.vx * wait, endY + b.vy * wait),
        hitRadius, b.damage, start + moving + wait));
    }
    if (blast && until <= end) {
      const x = from.x + dir.x * speed * moving, y = from.y + dir.y * speed * moving;
      cost = Math.max(cost, exposure(Math.hypot(blast.x - x, blast.y - y),
        obs.self.radius + b.splashRadius, b.splashDamage, until));
    }
    if (possibleBlast && possibleBlast.time >= start && possibleBlast.time <= end) {
      const d = speed * Math.min(moving, possibleBlast.time - start);
      const gap = Math.hypot(possibleBlast.point.x - from.x - dir.x * d, possibleBlast.point.y - from.y - dir.y * d);
      cost = Math.max(cost, 0.75 * exposure(gap, obs.self.radius + b.splashRadius, b.splashDamage, possibleBlast.time));
    }
    if (cost > 0) ids?.push(b.id);
    total += cost;
  }
  return total;
}

function createSteerer() {
  const memory: DodgeMemory = { direction: { x: 0, y: 0 }, expires: -Infinity, threats: [] };
  return (obs: TankObservation, desired: Vec2, side: number) => steerLocally(obs, desired, side, memory);
}

export function steerLocally(obs: TankObservation, desired: Vec2, side: number, memory?: DodgeMemory): {
  direction: Vec2; dodging: boolean; threatBulletIds?: string[];
} {
  const { self, map } = obs;
  const cell = worldToTile(map, self.x, self.y);
  const kind = map.tiles[cell.row * map.cols + cell.col];
  const terrain = obs.rules.balance.terrain;
  const speed = self.effectiveMoveSpeed * (kind === 'road' ? terrain.roadSpeedMult : kind === 'mud' ? terrain.mudSpeedMult : 1);
  let x = desired.x, y = desired.y;
  for (const ally of obs.teammates) {
    const gap = Math.hypot(self.x - ally.x, self.y - ally.y);
    const spacing = self.radius + ally.radius + 12;
    if (gap > 0 && gap < spacing) {
      const weight = 1.4 * (1 - gap / spacing) / gap;
      x += (self.x - ally.x) * weight;
      y += (self.y - ally.y) * weight;
    }
  }
  const preferred = normalize(x, y);
  const flights = nearbyFlights(obs, speed);
  const step = Math.max(3, speed * obs.dt);
  const lookahead = flights.reduce((d, flight) => Math.max(d, speed * flight.until), step);
  const available = freeTravel(obs, preferred, lookahead);
  const threatBulletIds: string[] = [];
  const preferredRisk = risk(obs, flights, preferred, speed, available, threatBulletIds);
  const held = memory && memory.expires > obs.elapsedTime && flights.some(f =>
    memory.threats.includes(f.bullet.id) && (f.blast || f.possibleBlast ||
      (self.x - f.bullet.x) * f.bullet.vx + (self.y - f.bullet.y) * f.bullet.vy > 0));
  const committed = held && memory.turn && obs.elapsedTime >= memory.turn.time ? memory.turn.direction : memory?.direction;
  if (held && memory.turn && memory.turn.time > obs.elapsedTime) {
    // Honor a planned corner until its original turn time, unless the new
    // observation invalidates that two-part path.
    const pivot = memory.turn.time - obs.elapsedTime;
    const first = memory.direction, follow = memory.turn.direction;
    const travel = freeTravel(obs, first, Math.min(lookahead, speed * pivot));
    const from = { x: self.x + first.x * travel, y: self.y + first.y * travel };
    if (travel >= step && risk(obs, flights, first, speed, travel, undefined, self, 0, pivot) === 0) {
      const after = freeTravel(obs, follow, Math.max(0, lookahead - speed * pivot), from);
      if (risk(obs, flights, follow, speed, after, undefined, from, pivot) === 0) {
        return { direction: first, dodging: true, threatBulletIds: memory.threats };
      }
    }
  }
  if (preferredRisk === 0 && (available >= step || (preferred.x === 0 && preferred.y === 0))) {
    // Do not reverse back into the same volley on its next frame. The
    // commitment ends immediately if the old route itself becomes dangerous.
    if (held && committed && preferred.x * committed.x + preferred.y * committed.y < 0.45) {
      const travel = freeTravel(obs, committed, lookahead);
      if (travel >= step && risk(obs, flights, committed, speed, travel) === 0) {
        return { direction: committed, dodging: true, threatBulletIds: memory.threats };
      }
    }
    return { direction: preferred, dodging: false };
  }

  const heading = Math.atan2(preferred.y, preferred.x);
  const bodies = [...obs.teammates, ...obs.enemies].filter(unit =>
    Math.hypot(unit.x - self.x, unit.y - self.y) < self.radius + unit.radius + speed * 0.22);
  const preference = (dir: Vec2) => {
    let score = dir.x * preferred.x + dir.y * preferred.y;
    if (held && committed) score += 0.85 * (dir.x * committed.x + dir.y * committed.y);
    // The game separates overlapping tanks after movement; avoid depending
    // on a close vehicle moving out of the way to complete this escape.
    for (const unit of bodies) {
      const dx = unit.x - self.x, dy = unit.y - self.y;
      const closing = dx * (dir.x * speed - unit.vx) + dy * (dir.y * speed - unit.vy);
      if (closing <= 0) continue;
      const contact = tankContactDistance(dx, dy, dir.x * speed - unit.vx, dir.y * speed - unit.vy);
      score -= Math.max(0, 1 - contact / (self.radius + unit.radius + 4)) * 1.3;
    }
    return score;
  };
  let best = { x: 0, y: 0 };
  let bestRisk = risk(obs, flights, best, speed, 0);
  let bestScore = preference(best) - bestRisk - 0.15;
  let nextTurn: DodgeMemory['turn'];
  const candidates: Array<{ dir: Vec2; travel: number; preference: number }> = [];
  const directions = turnAngles.map(degrees => {
    const angle = heading + side * degrees * Math.PI / 180;
    return { x: Math.cos(angle), y: Math.sin(angle) };
  });
  if (held && committed) directions.push(committed);
  const crossing = flights.find(f => threatBulletIds.includes(f.bullet.id));
  if (crossing) {
    const across = normalize(-crossing.bullet.vy, crossing.bullet.vx);
    directions.push(across, { x: -across.x, y: -across.y });
  }
  for (const dir of directions) {
    const travel = freeTravel(obs, dir, lookahead);
    if (travel < step) continue;
    const routeRisk = risk(obs, flights, dir, speed, travel);
    const headingPreference = preference(dir);
    const score = headingPreference - routeRisk;
    candidates.push({ dir, travel, preference: headingPreference });
    if (score > bestScore) {
      bestScore = score;
      bestRisk = routeRisk;
      best = dir;
    }
  }

  // A crossing or a corner can require two different headings before a
  // volley passes. Only expand three options when every good straight
  // escape still carries a damage penalty.
  if (bestRisk > 0.2 && lookahead > speed * 0.23) {
    const pivot = held && memory.turn && memory.turn.time > obs.elapsedTime
      ? memory.turn.time - obs.elapsedTime : 0.16;
    const starts = candidates.map(candidate => {
      const firstTravel = Math.min(speed * pivot, candidate.travel);
      const firstRisk = risk(obs, flights, candidate.dir, speed, firstTravel, undefined, self, 0, pivot);
      return { ...candidate, firstTravel, firstRisk, score: candidate.preference - firstRisk };
    }).sort((a, b) => b.score - a.score);
    for (const { dir, firstTravel, firstRisk, preference: headingPreference } of starts.slice(0, 3)) {
      const from = { x: self.x + dir.x * firstTravel, y: self.y + dir.y * firstTravel };
      const heading = Math.atan2(dir.y, dir.x);
      for (const bend of [-Math.PI / 2, Math.PI / 2, -Math.PI / 3, Math.PI / 3]) {
        const follow = { x: Math.cos(heading + bend), y: Math.sin(heading + bend) };
        const travelAfter = freeTravel(obs, follow, lookahead - speed * pivot, from);
        if (travelAfter < step) continue;
        const laterRisk = risk(obs, flights, follow, speed, travelAfter, undefined, from, pivot);
        const score = headingPreference - 0.2 - Math.max(firstRisk, laterRisk);
        if (score > bestScore) {
          best = dir;
          bestScore = score;
          nextTurn = { time: obs.elapsedTime + pivot, direction: follow };
        }
      }
    }
  }
  const dodging = preferredRisk > 0 && Math.hypot(best.x - preferred.x, best.y - preferred.y) > 0.01;
  if (memory && dodging) {
    memory.direction = best;
    memory.expires = obs.elapsedTime + 0.24;
    memory.threats = threatBulletIds;
    memory.turn = nextTurn;
  }
  return { direction: best, dodging, threatBulletIds };
}

function tankContactDistance(dx: number, dy: number, closingX: number, closingY: number): number {
  const time = Math.max(0, Math.min(0.22, (dx * closingX + dy * closingY)
    / Math.max(1, closingX * closingX + closingY * closingY)));
  return Math.hypot(dx - closingX * time, dy - closingY * time);
}
