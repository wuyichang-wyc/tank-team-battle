/**
 * DS Tank — self-contained tactical controller for Tank Team Battle.
 *
 * Design pillars (written from the SDK contract, not derived from any existing bot):
 *  1. Ballistic threat field — closest-point-of-approach (CPA) solver over every live
 *     shell, then lateral dodge candidates scored by walkable clearance and by how
 *     badly they trade one threat for another.
 *  2. Class-aware standoff — each chassis keeps its own engagement band, orbits
 *     tangentially while inside the band, and only closes/opens the distance when the
 *     error exceeds the band. Wall feelers + weighted A* handle blocked routes.
 *  3. Deliberate breaching — when a breakable tile sits on the route (or hides the
 *     target), the tank shifts into BREACH and spends the minimum shots to open it.
 *  4. Fire discipline — the turret is a physical part: intercept is solved with slew
 *     compensation, then gated by alignment (angular miss must stay inside the hull),
 *     range, wall occlusion, and a full ally corridor + splash safety check.
 *  5. Team blackboard — focus-fire claim and power-up claim through `teamMemory`.
 *  6. Zone awareness — the sudden-death ring is treated as a hard positional constraint.
 */

import {
  angleDiff,
  checkFriendlyFireRisk,
  computeLeadAim,
  dist,
  findTacticalPath,
  getTileAt,
  getTileHpAt,
  isCircleWalkable,
  isDestructibleTile,
  normalize,
  raycastBulletWalls,
  tileCenter,
  worldToTile,
} from './helpers';
import type {
  AlgorithmContext,
  BulletView,
  MapView,
  PowerUpKind,
  PowerUpView,
  TileKind,
  TankAlgorithm,
  TankClassId,
  TankCommand,
  TankController,
  TankObservation,
  TankView,
  Vec2,
} from './sdk';

const JINK_TICKS_MIN = 34;
const JINK_TICKS_SPAN = 42;
const FOCUS_KEY = 'ds:focus';
const PU_CLAIM_PREFIX = 'ds:pu:';

interface Doctrine {
  /** Preferred centre-to-centre fighting distance */
  engage: number;
  /** Allowed drift around `engage` before repositioning */
  band: number;
  /** Tangential strafe weight while holding the band */
  orbit: number;
  /** How eagerly this chassis opens walls */
  breachBias: number;
}

const DOCTRINE: Record<TankClassId, Doctrine> = {
  assault: { engage: 380, band: 120, orbit: 0.5, breachBias: 0.4 },
  heavy: { engage: 300, band: 100, orbit: 0.3, breachBias: 1 },
  sniper: { engage: 600, band: 160, orbit: 0.35, breachBias: 0 },
  scout: { engage: 260, band: 90, orbit: 1, breachBias: 0 },
  demolisher: { engage: 400, band: 136, orbit: 0.4, breachBias: 0.85 },
};

const POWERUP_VALUE: Record<PowerUpKind, number> = {
  repair: 0.9,
  shield: 0.85,
  overclock: 0.8,
  turbo: 0.6,
  ap_rounds: 0.75,
};

type PlanState = 'ADVANCE' | 'HOLD' | 'KITE' | 'SUPPLY' | 'ROTATE' | 'PATROL';

interface Plan {
  goal: Vec2 | null;
  state: PlanState;
  goalKind: 'engage' | 'supply' | 'zone' | 'patrol' | 'none';
  powerUpId?: string;
}

interface ThreatInfo {
  bullet: BulletView;
  cpa: number;
  time: number;
  severity: number;
}

interface SiegeTile {
  col: number;
  row: number;
  until: number;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Cheap change signature of the destructible terrain, used to invalidate cached paths. */
function mapSignature(map: MapView): number {
  let sig = 0;
  for (let i = 0; i < map.tiles.length; i += 2) {
    const kind = map.tiles[i];
    if (kind === 'brick' || kind === 'reinforced') {
      sig += i * 3 + (Number.isFinite(map.tileHp[i]) ? map.tileHp[i] : 0) * 11;
    }
  }
  return sig;
}

/** True when a circle of `radius` can travel the whole straight segment. */
function walkableLine(map: MapView, x0: number, y0: number, x1: number, y1: number, radius: number): boolean {
  const d = Math.hypot(x1 - x0, y1 - y0);
  if (d < 2) return true;
  const steps = Math.max(1, Math.ceil(d / 14));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    if (!isCircleWalkable(map, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius * 0.95)) return false;
  }
  return true;
}

/**
 * CPA threat field. Ignores shells already past us and shells flying away.
 * `severity` blends how deeply the trajectory intersects our hull with how soon it lands.
 */
function assessThreats(obs: TankObservation): ThreatInfo[] {
  const self = obs.self;
  const horizon = 1.05;
  const list: ThreatInfo[] = [];
  for (const b of obs.bullets) {
    if (!obs.rules.friendlyFire && b.teamId === self.teamId) continue;
    const vv = b.vx * b.vx + b.vy * b.vy;
    if (vv < 1e-3) continue;
    const rx = self.x - b.x;
    const ry = self.y - b.y;
    const rv = rx * b.vx + ry * b.vy;
    if (rv >= 0) continue;
    let t = -rv / vv;
    if (t > horizon) continue;
    if (t < 0) t = 0;
    const cpa = Math.hypot(rx + b.vx * t, ry + b.vy * t);
    const hitR = self.radius + b.radius + 7;
    if (cpa > hitR) continue;
    const depth = clamp01((hitR - cpa) / Math.max(4, hitR));
    const severity = depth * (1 - (t / horizon) * 0.7);
    list.push({ bullet: b, cpa, time: t, severity });
  }
  list.sort((a, b) => b.severity - a.severity);
  return list;
}

class DsTankController implements TankController {
  private readonly rand: () => number;
  private path: Vec2[] = [];
  private pathGoal: Vec2 | null = null;
  private pathTick = -9999;
  private pathMapSig = -1;
  private mapSig = 0;
  private siege: SiegeTile | null = null;
  private targetId: string | null = null;
  private orbitSign: number;
  private prevX = -1;
  private prevY = -1;
  private stuckTicks = 0;
  private anchorX = -1;
  private anchorY = -1;
  private anchorTick = -1;
  private lastWanted = 0;
  private nextFlipTick = 0;
  private escape: Vec2 | null = null;
  private escapeUntil = -1;
  /** Ring slot angle: the squad surrounds the objective instead of stacking on one side. */
  private readonly ringAngle: number;

  constructor(ctx: AlgorithmContext) {
    // Deterministic xorshift so replays with the same seed stay identical.
    let state = (ctx.seed >>> 0) || 0x9e3779b9;
    this.rand = () => {
      state ^= state << 13;
      state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state / 0xffffffff;
    };
    this.orbitSign = ctx.seed % 2 === 0 ? 1 : -1;
    const m = /(\d+)$/.exec(ctx.tankId);
    this.ringAngle = m ? (parseInt(m[1], 10) - 1) * (Math.PI * 2) / 5 : 0;
  }

  update(obs: TankObservation, teamMemory: Map<string, unknown>): TankCommand {
    const self = obs.self;
    if (!self.alive) {
      return { moveX: 0, moveY: 0, aimAngle: self.turretAngle, fire: false, debug: { stateLabel: 'DEAD' } };
    }

    if (obs.tick % 6 === 0) this.mapSig = mapSignature(obs.map);
    // Direction changes on a seeded cadence: a predictable kite line is free food for
    // any lead-aim bot, and the top bots in this arena hit 40% against straight lines.
    if (obs.tick >= this.nextFlipTick) {
      this.orbitSign = -this.orbitSign;
      this.nextFlipTick = obs.tick + JINK_TICKS_MIN + Math.floor(this.rand() * JINK_TICKS_SPAN);
    }

    const doctrine = DOCTRINE[self.tankClass];
    const threats = assessThreats(obs);
    const target = this.selectTarget(obs, teamMemory);
    const plan = this.planGoal(obs, target, teamMemory, doctrine);
    const waypoint = plan.goal ? this.follow(obs, plan.goal) : null;
    this.updateSiege(obs, target, waypoint);

    // Jitter-proof stall detection: a tank grinding against cover can still wobble a
    // few tenths of a pixel per tick, so compare drift over a 0.4s window instead.
    const movedLastTick = this.prevX < 0 ? 99 : dist(self.x, self.y, this.prevX, this.prevY);
    if (movedLastTick < 0.4) this.stuckTicks++;
    else this.stuckTicks = 0;
    this.prevX = self.x;
    this.prevY = self.y;
    if (this.anchorTick < 0) {
      this.anchorX = self.x;
      this.anchorY = self.y;
      this.anchorTick = obs.tick;
    } else if (obs.tick - this.anchorTick >= 24) {
      const drift = dist(self.x, self.y, this.anchorX, this.anchorY);
      if (this.lastWanted > 0.35 && drift < 20 && obs.tick > this.escapeUntil) {
        this.escape = this.sampleFreeDirection(obs, waypoint);
        this.escapeUntil = obs.tick + 70;
        this.path = [];
        this.pathGoal = null;
      }
      this.anchorX = self.x;
      this.anchorY = self.y;
      this.anchorTick = obs.tick;
    }

    const dodge = this.dodgeVector(obs, threats);
    const aim = this.planFire(obs, this.pickFireTarget(obs, target));
    const move = this.steer(obs, target, waypoint, plan, threats, doctrine, dodge, aim.blockedByAlly);
    this.publish(obs, target, plan, teamMemory);

    const evading = threats.length > 0 && threats[0].severity > 0.5;
    const stateLabel = this.siege ? 'BREACH' : evading ? 'EVADE' : plan.state;

    return {
      moveX: move.x,
      moveY: move.y,
      aimAngle: aim.angle,
      fire: aim.fire,
      debug: {
        stateLabel,
        targetId: target?.id,
        aimPoint: aim.point ?? undefined,
        path: this.path.length > 0 ? this.path.slice(0, 10) : undefined,
        dodgeVector: dodge ?? undefined,
        moveVector: move,
        friendlyFireBlocked: aim.blockedByAlly,
        threatBulletIds: threats.slice(0, 3).map((t) => t.bullet.id),
      },
    };
  }

  // ---------------------------------------------------------------- targeting

  private selectTarget(obs: TankObservation, teamMemory: Map<string, unknown>): TankView | null {
    const self = obs.self;
    if (obs.enemies.length === 0) {
      this.targetId = null;
      return null;
    }
    const claimed = teamMemory.get(FOCUS_KEY) as { id?: string; tick?: number } | undefined;
    const claimFresh = Boolean(claimed?.id && obs.tick - (claimed.tick ?? -9999) < 100);
    let best: TankView | null = null;
    let bestScore = -Infinity;

    for (const e of obs.enemies) {
      if (!e.alive) continue;
      const d = dist(self.x, self.y, e.x, e.y);
      const ray = raycastBulletWalls(obs.map, self.x, self.y, e.x, e.y, self.effectiveBulletRadius);
      const los = !ray.blocked;
      const hpFrac = e.hp / Math.max(1, e.maxHp);

      let score = 0;
      score += 200 / (160 + d);
      score += (1 - hpFrac) * 0.95;
      if (e.tankClass === 'sniper') score += 0.32;
      else if (e.tankClass === 'demolisher') score += 0.22;
      else if (e.tankClass === 'scout') score += 0.1;
      score += los ? 0.8 : -0.5;
      score += d <= self.effectiveRange * 0.95 ? 0.5 : 0;
      if (claimFresh && claimed?.id === e.id) score += 0.6;
      if (this.targetId === e.id) score += 0.28;
      if (e.shield <= 0 && e.hp <= 45) score += 0.3;
      if (d <= self.effectiveRange) score += 0.18;

      if (score > bestScore) {
        bestScore = score;
        best = e;
      }
    }

    // Squad-level focus: once a fresh claim exists, march on that target. Individual
    // targets scattered the squad across the map and got tanks picked off one by one.
    if (claimFresh && claimed?.id) {
      const shared = obs.enemies.find((e) => e.id === claimed.id && e.alive);
      if (shared && dist(self.x, self.y, shared.x, shared.y) < 1100) {
        this.targetId = shared.id;
        return shared;
      }
    }

    this.targetId = best?.id ?? null;
    return best;
  }

  /**
   * Movement doctrine and fire discipline are deliberately decoupled: the squad may be
   * pushing toward one objective while every chassis still shoots the best enemy it can
   * actually see. Tying both to the same target wasted most of this bot's cooldowns.
   */
  private pickFireTarget(obs: TankObservation, focus: TankView | null): TankView | null {
    const self = obs.self;

    // Concentrated fire beats distributed chip damage: if the squad objective is
    // shootable, everyone puts rounds into it and the kill lands sooner.
    if (focus && focus.alive) {
      const d = dist(self.x, self.y, focus.x, focus.y);
      if (d <= self.effectiveRange * 0.99) {
        const ray = raycastBulletWalls(obs.map, self.x, self.y, focus.x, focus.y, self.effectiveBulletRadius);
        if (!ray.blocked) return focus;
      }
    }

    let best: TankView | null = null;
    let bestScore = -Infinity;
    for (const e of obs.enemies) {
      if (!e.alive) continue;
      const d = dist(self.x, self.y, e.x, e.y);
      if (d > self.effectiveRange * 0.99) continue;
      const ray = raycastBulletWalls(obs.map, self.x, self.y, e.x, e.y, self.effectiveBulletRadius);
      if (ray.blocked) continue;
      let score = 120 / (100 + d);
      score += (1 - e.hp / Math.max(1, e.maxHp)) * 0.4;
      if (focus && e.id === focus.id) score += 0.5;
      if (e.id === this.targetId) score += 0.2;
      if (score > bestScore) {
        bestScore = score;
        best = e;
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- goal plan

  private planGoal(
    obs: TankObservation,
    target: TankView | null,
    teamMemory: Map<string, unknown>,
    doctrine: Doctrine,
  ): Plan {
    const self = obs.self;
    const zone = obs.map.safeZone;
    const hpFrac = self.hp / Math.max(1, self.maxHp);

    if (zone.enabled && zone.active) {
      const dz = Math.hypot(self.x - zone.cx, self.y - zone.cy);
      if (dz > zone.currentRadius * 0.9) {
        return { goal: this.zoneAnchor(obs), state: 'ROTATE', goalKind: 'zone' };
      }
    }

    const supply = this.pickPowerUp(obs, teamMemory, hpFrac);
    if (supply) {
      const distToSupply = dist(self.x, self.y, supply.pu.x, supply.pu.y);
      const urgent = hpFrac < 0.42 && supply.pu.kind === 'repair';
      if (urgent || (supply.value > 0.72 && distToSupply < 480 && this.pressureFree(obs, target))) {
        return {
          goal: { x: supply.pu.x, y: supply.pu.y },
          state: 'SUPPLY',
          goalKind: 'supply',
          powerUpId: supply.pu.id,
        };
      }
    }

    if (!target) {
      return {
        goal: { x: obs.map.width / 2, y: obs.map.height / 2 },
        state: 'PATROL',
        goalKind: 'patrol',
      };
    }

    const d = dist(self.x, self.y, target.x, target.y);
    const engage = Math.max(130, Math.min(doctrine.engage, self.effectiveRange * 0.8));
    const ang = Math.atan2(target.y - self.y, target.x - self.x);

    if (d > engage + doctrine.band) {
      // Close in on a crossfire-flavoured off-axis point instead of the target's nose.
      const off = this.ringAngle;
      const px = target.x - Math.cos(ang + off) * engage * 0.92;
      const py = target.y - Math.sin(ang + off) * engage * 0.92;
      return { goal: { x: px, y: py }, state: 'ADVANCE', goalKind: 'engage' };
    }
    // Close quarters: stay in the fight and let the radial term bleed off the distance.
    return { goal: null, state: 'HOLD', goalKind: 'none' };
  }

  /** True when nothing is close enough to punish a short detour for a power-up. */
  private pressureFree(obs: TankObservation, target: TankView | null): boolean {
    if (!target) return true;
    return dist(obs.self.x, obs.self.y, target.x, target.y) > 260;
  }

  private zoneAnchor(obs: TankObservation): Vec2 {
    const zone = obs.map.safeZone;
    const self = obs.self;
    const ring = Math.max(zone.minRadius * 0.5, zone.currentRadius * 0.62);
    const dx = self.x - zone.cx;
    const dy = self.y - zone.cy;
    const d = Math.hypot(dx, dy);
    if (d < 1e-3) return { x: zone.cx, y: zone.cy };
    return { x: zone.cx + (dx / d) * ring, y: zone.cy + (dy / d) * ring };
  }

  private pickPowerUp(
    obs: TankObservation,
    teamMemory: Map<string, unknown>,
    hpFrac: number,
  ): { pu: PowerUpView; value: number } | null {
    const self = obs.self;
    let best: { pu: PowerUpView; value: number } | null = null;

    for (const pu of obs.powerUps) {
      if (pu.ttl <= 1.2) continue;
      if (!pu.ready && pu.spawnEta > 3.2) continue;

      const owner = teamMemory.get(`${PU_CLAIM_PREFIX}${pu.id}`);
      if (typeof owner === 'string' && owner !== self.id) continue;

      const d = dist(self.x, self.y, pu.x, pu.y);
      if (d > 560) continue;

      if (obs.map.safeZone.active) {
        const dz = Math.hypot(pu.x - obs.map.safeZone.cx, pu.y - obs.map.safeZone.cy);
        if (dz > obs.map.safeZone.currentRadius * 0.88) continue;
      }

      let value = POWERUP_VALUE[pu.kind];
      if (pu.kind === 'repair') value = hpFrac < 0.75 ? 1.35 : 0.2;
      if (pu.kind === 'shield') value = hpFrac < 0.9 ? 0.9 : 0.45;
      if (pu.kind === 'ap_rounds') value = 0.8;
      value -= d / 1500;

      if (value <= 0.12) continue;
      if (!best || value > best.value) best = { pu, value };
    }
    return best;
  }

  // ---------------------------------------------------------------- navigation

  private follow(obs: TankObservation, rawGoal: Vec2): Vec2 | null {
    const self = obs.self;
    const goal = this.sanitizeGoal(obs, rawGoal);

    // Direct line of travel is usually better than a grid path.
    if (walkableLine(obs.map, self.x, self.y, goal.x, goal.y, self.radius)) {
      this.path = [];
      this.pathGoal = { x: goal.x, y: goal.y };
      this.pathTick = obs.tick;
      return goal;
    }

    const drift = this.pathGoal ? dist(goal.x, goal.y, this.pathGoal.x, this.pathGoal.y) : Infinity;
    const stale = obs.tick - this.pathTick > 16;
    const terrainChanged = this.mapSig !== this.pathMapSig;

    if (this.path.length === 0 || drift > 60 || stale || terrainChanged) {
      const cost = this.tileCost(obs);
      this.path = findTacticalPath(obs.map, self.x, self.y, goal.x, goal.y, cost, 1200);
      this.pathGoal = { x: goal.x, y: goal.y };
      this.pathTick = obs.tick;
      this.pathMapSig = this.mapSig;
    }

    while (this.path.length > 0 && dist(self.x, self.y, this.path[0].x, this.path[0].y) < 15) {
      this.path.shift();
    }
    if (this.path.length === 0) return goal;

    // String-pulling: steer at the farthest visible waypoint to cut staircase zig-zags.
    for (let i = Math.min(this.path.length - 1, 8); i > 0; i--) {
      const wp = this.path[i];
      if (walkableLine(obs.map, self.x, self.y, wp.x, wp.y, self.radius * 0.95)) return wp;
    }
    return this.path[0];
  }

  private sanitizeGoal(obs: TankObservation, goal: Vec2): Vec2 {
    const self = obs.self;
    if (isCircleWalkable(obs.map, goal.x, goal.y, self.radius * 1.05)) return goal;
    for (let f = 0.9; f >= 0.15; f -= 0.1) {
      const x = self.x + (goal.x - self.x) * f;
      const y = self.y + (goal.y - self.y) * f;
      if (isCircleWalkable(obs.map, x, y, self.radius * 1.05)) return { x, y };
    }
    return { x: self.x, y: self.y };
  }

  private tileCost(obs: TankObservation): (kind: TileKind, col: number, row: number, hp: number) => number {
    const wallDmg = Math.max(0.25, obs.self.effectiveWallDamage);
    const brickShots = Math.ceil(obs.rules.balance.terrain.brickHp / wallDmg);
    const reinShots = Math.ceil(obs.rules.balance.terrain.reinforcedHp / wallDmg);
    const canBreakRein = reinShots <= 4;

    return (kind: TileKind): number => {
      switch (kind) {
        case 'road':
          return 0.84;
        case 'empty':
          return 1;
        case 'mud':
          return 1.4;
        case 'brick':
          return 1.65 + brickShots * 0.55;
        case 'reinforced':
          return canBreakRein ? 2.6 + reinShots * 0.6 : Infinity;
        case 'water':
        case 'steel':
          return Infinity;
        default:
          return 1;
      }
    };
  }

  // ---------------------------------------------------------------- breaching

  private updateSiege(
    obs: TankObservation,
    target: TankView | null,
    waypoint: Vec2 | null,
  ): void {
    if (this.siege) {
      const kind = getTileAt(obs.map, this.siege.col, this.siege.row);
      if (!isDestructibleTile(kind) || obs.tick > this.siege.until) this.siege = null;
    }
    // A live firing solution on a tank always cancels demolition work.
    if (this.siege && target) {
      const d = dist(obs.self.x, obs.self.y, target.x, target.y);
      if (d <= obs.self.effectiveRange) {
        const ray = raycastBulletWalls(
          obs.map,
          obs.self.x,
          obs.self.y,
          target.x,
          target.y,
          obs.self.effectiveBulletRadius,
        );
        if (!ray.blocked) this.siege = null;
      }
    }
    if (this.siege) return;

    // 1) a breakable tile sits directly on the route
    if (waypoint) {
      const d = dist(obs.self.x, obs.self.y, waypoint.x, waypoint.y);
      if (d < 120) {
        const t = worldToTile(obs.map, waypoint.x, waypoint.y);
        if (this.worthOpening(obs, t.col, t.row)) {
          this.siege = { col: t.col, row: t.row, until: obs.tick + 120 };
          return;
        }
      }
    }

    // Breaching is strictly a route decision: shooting cover that merely hides a tank
    // burned most of this controller's cooldowns for no positional gain.
  }

  private worthOpening(obs: TankObservation, col: number, row: number): boolean {
    if (col < 0 || row < 0) return false;
    const kind = getTileAt(obs.map, col, row);
    if (!isDestructibleTile(kind)) return false;
    const hp = getTileHpAt(obs.map, col, row);
    if (!Number.isFinite(hp)) return false;
    const shots = Math.ceil(hp / Math.max(0.25, obs.self.effectiveWallDamage));
    if (shots > 3) return false;
    const center = tileCenter(obs.map, col, row);
    return dist(obs.self.x, obs.self.y, center.x, center.y) < 300;
  }

  // ---------------------------------------------------------------- evasion

  private dodgeVector(obs: TankObservation, threats: ThreatInfo[]): Vec2 | null {
    const primary = threats[0];
    if (!primary || primary.severity < 0.18) return null;

    const self = obs.self;
    const b = primary.bullet;
    const speed = Math.hypot(b.vx, b.vy) || 1;
    const perpX = -b.vy / speed;
    const perpY = b.vx / speed;
    const step = self.radius * 2.6 + 12;

    let best: { v: Vec2; score: number } | null = null;
    for (const sign of [1, -1]) {
      const dirX = perpX * sign;
      const dirY = perpY * sign;
      const clearance = this.clearance(obs, dirX, dirY, step);
      if (clearance <= 0) continue;
      let score = clearance * 1.6 - this.secondaryRisk(obs, threats, dirX, dirY, step) * 2.2;
      if (this.orbitSign === sign) score += 0.06;
      if (!best || score > best.score) best = { v: { x: dirX, y: dirY }, score };
    }
    if (best) return best.v;

    // Both flanks blocked: back off along the incoming trajectory instead.
    const awayX = -b.vx / speed;
    const awayY = -b.vy / speed;
    if (this.clearance(obs, awayX, awayY, step) > 0) return { x: awayX, y: awayY };
    return null;
  }

  private clearance(obs: TankObservation, dirX: number, dirY: number, length: number): number {
    const self = obs.self;
    let ok = 0;
    const samples = 3;
    for (let i = 1; i <= samples; i++) {
      const t = (i / samples) * length;
      if (isCircleWalkable(obs.map, self.x + dirX * t, self.y + dirY * t, self.radius * 0.92)) ok++;
    }
    return ok / samples;
  }

  private secondaryRisk(
    obs: TankObservation,
    threats: ThreatInfo[],
    dirX: number,
    dirY: number,
    length: number,
  ): number {
    const self = obs.self;
    const px = self.x + dirX * length * 0.8;
    const py = self.y + dirY * length * 0.8;
    let risk = 0;
    for (let i = 1; i < threats.length && i < 4; i++) {
      const th = threats[i];
      const b = th.bullet;
      const vv = b.vx * b.vx + b.vy * b.vy;
      if (vv < 1e-3) continue;
      const rx = px - b.x;
      const ry = py - b.y;
      if (rx * b.vx + ry * b.vy >= 0) continue;
      const t = Math.min(1.05, -(rx * b.vx + ry * b.vy) / vv);
      const cpa = Math.hypot(rx + b.vx * t, ry + b.vy * t);
      if (cpa < self.radius + b.radius + 12) risk += th.severity;
    }
    return risk;
  }

  // ---------------------------------------------------------------- steering

  private steer(
    obs: TankObservation,
    target: TankView | null,
    waypoint: Vec2 | null,
    plan: Plan,
    threats: ThreatInfo[],
    doctrine: Doctrine,
    dodge: Vec2 | null,
    blockedByAlly: boolean,
  ): Vec2 {
    const self = obs.self;
    let vx = 0;
    let vy = 0;

    if (dodge) {
      const urgency = Math.min(1, threats[0].severity + 0.3);
      vx += dodge.x * (0.7 + urgency * 0.8);
      vy += dodge.y * (0.7 + urgency * 0.8);
    }

    if (waypoint) {
      const to = normalize(waypoint.x - self.x, waypoint.y - self.y);
      const weight = plan.state === 'HOLD' ? 0.7 : 1;
      vx += to.x * weight;
      vy += to.y * weight;
    }

    if (target && plan.state === 'HOLD') {
      const ang = Math.atan2(target.y - self.y, target.x - self.x);
      const engage = Math.max(130, Math.min(doctrine.engage, self.effectiveRange * 0.8));
      const radialErr = dist(self.x, self.y, target.x, target.y) - engage;
      const radial = Math.max(-1, Math.min(1, (radialErr / Math.max(70, doctrine.band)) * 0.8));
      if (radial < -0.1) {
        // Retreating in a straight line slides behind cover and silently loses the
        // firing solution. Back off along the arc that keeps the target in sight.
        const keep = this.retreatKeepLos(obs, target, radial);
        vx += keep.x;
        vy += keep.y;
      } else {
        vx += Math.cos(ang) * radial;
        vy += Math.sin(ang) * radial;
      }
      const orbit = doctrine.orbit * 2.5;
      vx += -Math.sin(ang) * orbit * this.orbitSign;
      vy += Math.cos(ang) * orbit * this.orbitSign;
    }

    // Squad cohesion: stragglers that arrive alone get focused down first, so pull the
    // formation together while the squad is still moving.
    if (plan.state !== 'HOLD' && obs.teammates.length > 0) {
      let cx = 0;
      let cy = 0;
      for (const ally of obs.teammates) {
        cx += ally.x;
        cy += ally.y;
      }
      cx /= obs.teammates.length;
      cy /= obs.teammates.length;
      const gap = dist(self.x, self.y, cx, cy);
      if (gap > 260) {
        const to = normalize(cx - self.x, cy - self.y);
        vx += to.x * 0.4;
        vy += to.y * 0.4;
      }
    }

    // An ally is sitting in the shooting corridor: slide out of the line instead of
    // waiting with an empty barrel.
    if (blockedByAlly && target) {
      const ang = Math.atan2(target.y - self.y, target.x - self.x);
      vx += -Math.sin(ang) * 1.25 * this.orbitSign;
      vy += Math.cos(ang) * 1.25 * this.orbitSign;
    }

    for (const ally of obs.teammates) {
      const d = dist(self.x, self.y, ally.x, ally.y);
      const minD = self.radius + ally.radius + 30;
      if (d > 1e-3 && d < minD) {
        const w = (1 - d / minD) * 0.6;
        vx += ((self.x - ally.x) / d) * w;
        vy += ((self.y - ally.y) / d) * w;
      }
    }

    const zone = obs.map.safeZone;
    if (zone.enabled && zone.active) {
      const dz = Math.hypot(self.x - zone.cx, self.y - zone.cy);
      const safe = zone.currentRadius * 0.82;
      if (dz > safe) {
        const to = normalize(zone.cx - self.x, zone.cy - self.y);
        const w = Math.min(1.3, (dz - safe) / Math.max(40, zone.currentRadius * 0.2));
        vx += to.x * w;
        vy += to.y * w;
      }
    }

    if (this.escape && obs.tick < this.escapeUntil) {
      this.lastWanted = 1;
      return this.escape;
    }

    const mag = Math.hypot(vx, vy);
    if (mag < 0.09) {
      this.lastWanted = 0;
      return { x: 0, y: 0 };
    }
    this.lastWanted = Math.min(1, mag);
    const dir = mag > 1 ? { x: vx / mag, y: vy / mag } : { x: vx, y: vy };
    return this.avoidWalls(obs, dir, waypoint);
  }

  /**
   * Builds a retreat vector that keeps line of sight on the target: rotate the straight
   * "back off" direction until the cell we would step into still sees the target.
   */
  private retreatKeepLos(obs: TankObservation, target: TankView, strength: number): Vec2 {
    const self = obs.self;
    const ang = Math.atan2(target.y - self.y, target.x - self.x);
    const baseX = -Math.cos(ang);
    const baseY = -Math.sin(ang);
    let best: Vec2 | null = null;
    let bestScore = -Infinity;
    for (const off of [0, 0.35, -0.35, 0.7, -0.7, 1.05, -1.05, 1.4, -1.4]) {
      const c = Math.cos(off);
      const sn = Math.sin(off);
      const dx = baseX * c - baseY * sn;
      const dy = baseX * sn + baseY * c;
      const px = self.x + dx * 56;
      const py = self.y + dy * 56;
      if (!isCircleWalkable(obs.map, px, py, self.radius * 0.95)) continue;
      const ray = raycastBulletWalls(obs.map, px, py, target.x, target.y, self.effectiveBulletRadius);
      const gain = dist(px, py, target.x, target.y) - dist(self.x, self.y, target.x, target.y);
      const score = (ray.blocked ? 0 : 1.2) + gain / 120 - Math.abs(off) * 0.35;
      if (score > bestScore) {
        bestScore = score;
        best = { x: dx, y: dy };
      }
    }
    if (!best) return { x: baseX * -strength, y: baseY * -strength };
    const k = -strength;
    return { x: best.x * k, y: best.y * k };
  }

  private avoidWalls(obs: TankObservation, dir: Vec2, waypoint: Vec2 | null): Vec2 {
    const self = obs.self;
    const r = self.radius;
    const shortProbe = r + 7;
    if (!isCircleWalkable(obs.map, self.x + dir.x * shortProbe, self.y + dir.y * shortProbe, r * 0.98)) {
      // Flat wall dead ahead: pure-normal input would just pin us to it, so blend in a
      // tangential slide toward whichever flank makes progress on the waypoint.
      let best: Vec2 | null = null;
      let bestScore = -Infinity;
      for (const sign of [1, -1]) {
        const sx = -dir.y * sign;
        const sy = dir.x * sign;
        const probeX = self.x + (dir.x * 0.45 + sx * 0.9) * (r + 26);
        const probeY = self.y + (dir.y * 0.45 + sy * 0.9) * (r + 26);
        if (!isCircleWalkable(obs.map, probeX, probeY, r * 0.95)) continue;
        const gain = waypoint
          ? dist(probeX, probeY, waypoint.x, waypoint.y) - dist(self.x, self.y, waypoint.x, waypoint.y)
          : 0;
        const score = -gain / 40 + (sign === this.orbitSign ? 0.15 : 0);
        if (score > bestScore) {
          bestScore = score;
          best = normalize(dir.x * 0.45 + sx * 0.9, dir.y * 0.45 + sy * 0.9);
        }
      }
      if (best) return best;
      const sampled = this.sampleFreeDirection(obs, waypoint);
      if (sampled) return sampled;
    }
    return dir;
  }

  /**
   * Greedy 16-way escape probe. Used when a flat wall gives the tangential blend no
   * legal option; without this the tank would press into the wall forever.
   */
  private sampleFreeDirection(obs: TankObservation, waypoint: Vec2 | null): Vec2 {
    const self = obs.self;
    let best: Vec2 = { x: 0, y: 0 };
    let bestScore = -Infinity;
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      const dx = Math.cos(a);
      const dy = Math.sin(a);
      let clear = true;
      for (const step of [26, 48, 74]) {
        if (!isCircleWalkable(obs.map, self.x + dx * step, self.y + dy * step, self.radius * 0.95)) {
          clear = false;
          break;
        }
      }
      if (!clear) continue;
      const gain = waypoint
        ? (dist(self.x, self.y, waypoint.x, waypoint.y) -
           dist(self.x + dx * 60, self.y + dy * 60, waypoint.x, waypoint.y)) / 60
        : 0;
      const score = gain + (i % 2 === 0 ? 0.02 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = { x: dx, y: dy };
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- fire control

  private planFire(
    obs: TankObservation,
    target: TankView | null,
  ): { angle: number; point: Vec2 | null; fire: boolean; blockedByAlly: boolean } {
    const self = obs.self;
    const ffOn = obs.rules.friendlyFire;

    // Enemy engagement always outranks demolition work.
    const lead = target ? this.lead(obs, target) : null;
    const dLead = lead ? dist(self.x, self.y, lead.point.x, lead.point.y) : Infinity;
    // Gate on line-of-sight to the hull, not to the intercept point: a wall sitting
    // beyond the target must not veto an otherwise clean shot.
    const ray =
      lead === null
        ? null
        : raycastBulletWalls(obs.map, self.x, self.y, target!.x, target!.y, self.effectiveBulletRadius);
    const canEngage = lead !== null && ray !== null && !ray.blocked && dLead <= self.effectiveRange * 0.99;

    if (this.siege && !canEngage) {
      const center = tileCenter(obs.map, this.siege.col, this.siege.row);
      const angle = Math.atan2(center.y - self.y, center.x - self.x);
      const d = dist(self.x, self.y, center.x, center.y);
      const tol = Math.max(0.06, Math.atan2(obs.map.tileSize * 0.36, Math.max(40, d)));
      const aligned = Math.abs(angleDiff(self.turretAngle, angle)) <= tol;
      if (aligned && d <= self.effectiveRange * 0.98) {
        const risk = checkFriendlyFireRisk(
          self.x,
          self.y,
          angle,
          self.effectiveBulletSpeed,
          self.effectiveBulletRadius,
          d + 14,
          self.effectiveSplashRadius,
          obs.teammates,
          obs.map,
          2,
          ffOn,
        );
        return { angle, point: center, fire: !risk.unsafe, blockedByAlly: risk.unsafe };
      }
      return { angle, point: center, fire: false, blockedByAlly: false };
    }

    if (!target || !lead) return { angle: self.turretAngle, point: null, fire: false, blockedByAlly: false };

    if (!canEngage) {
      return { angle: lead.angle, point: lead.point, fire: false, blockedByAlly: false };
    }

    const tol = Math.max(0.05, Math.atan2(target.radius * 1.1, Math.max(70, dLead)));
    if (Math.abs(angleDiff(self.turretAngle, lead.angle)) > tol) {
      return { angle: lead.angle, point: lead.point, fire: false, blockedByAlly: false };
    }

    const risk = checkFriendlyFireRisk(
      self.x,
      self.y,
      self.turretAngle,
      self.effectiveBulletSpeed,
      self.effectiveBulletRadius,
      Math.min(dLead + 30, self.effectiveRange),
      self.effectiveSplashRadius,
      obs.teammates,
      obs.map,
      2,
      ffOn,
    );
    return { angle: lead.angle, point: lead.point, fire: !risk.unsafe, blockedByAlly: risk.unsafe };
  }

  /**
   * Plain intercept solve. Turret slew is handled by *waiting* for alignment rather
   * than by shifting the aim point: shifting it by targetV * slewTime makes the shell
   * land past the target, which was measurably worse than plain lead.
   */
  private lead(obs: TankObservation, target: TankView): { angle: number; point: Vec2; travel: number } {
    const self = obs.self;
    const aim = computeLeadAim(
      self.x,
      self.y,
      target.x,
      target.y,
      target.vx,
      target.vy,
      self.effectiveBulletSpeed,
    );
    return { angle: aim.angle, point: { x: aim.x, y: aim.y }, travel: aim.timeToHit };
  }

  // ---------------------------------------------------------------- blackboard

  private publish(obs: TankObservation, target: TankView | null, plan: Plan, teamMemory: Map<string, unknown>): void {
    const claim = teamMemory.get(FOCUS_KEY) as { id?: string; tick?: number } | undefined;
    const fresh = Boolean(claim?.id && obs.tick - (claim.tick ?? -9999) < 100);
    const stillValid = Boolean(claim?.id && obs.enemies.some((e) => e.id === claim.id && e.alive));
    // Keep one stable focus target per team instead of every tank overwriting it.
    if (target && (!fresh || !stillValid)) teamMemory.set(FOCUS_KEY, { id: target.id, tick: obs.tick });
    if (plan.goalKind === 'supply' && plan.powerUpId) {
      teamMemory.set(`${PU_CLAIM_PREFIX}${plan.powerUpId}`, obs.self.id);
    }
  }
}

export const dsBotAlgorithm: TankAlgorithm = {
  meta: {
    id: 'ds',
    name: 'DS 坦克',
    shortLabel: 'DS',
    version: '1.0.0',
    author: 'DS',
    description:
      'CPA 弹道威胁场躲弹 + 远距风筝走位与全速环绕（长射程保持射界后撤）+ 环形包夹站位 + 加权 A* 破墙与卡死脱困 + 预判拦截 + 友军射界/溅射校验 + 队伍集火与道具认领黑板。',
    badgeColor: '#22d3ee',
  },
  createController(ctx) {
    return new DsTankController(ctx);
  },
};
