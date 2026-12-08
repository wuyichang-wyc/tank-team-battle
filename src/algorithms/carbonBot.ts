import {
  angleDiff,
  checkFriendlyFireRisk,
  dist,
  findTacticalPath,
  getTileAt,
  isBulletBlockingTile,
  isCircleWalkable,
  isDestructibleTile,
  isPassableTile,
  normalize,
  raycastBulletWalls,
  tileCenter,
  worldToTile,
  wrapAngle,
} from './helpers';
import type {
  AlgorithmContext,
  BulletView,
  MapView,
  PowerUpView,
  SelfTankView,
  TankAlgorithm,
  TankClassId,
  TankCommand,
  TankController,
  TankObservation,
  TankView,
  TileKind,
  Vec2,
} from './sdk';

interface ClassCombatProfile {
  minRange: number;
  idealRange: number;
  maxRange: number;
  brickBreachWeight: number;
  reinforcedBreachWeight: number;
  reloadCoverWeight: number;
  retreatReloadBias: number;
}

const PROFILES: Record<TankClassId, ClassCombatProfile> = {
  assault: {
    minRange: 170,
    idealRange: 260,
    maxRange: 495,
    brickBreachWeight: 2.0,
    reinforcedBreachWeight: 3.8,
    reloadCoverWeight: 32,
    retreatReloadBias: 0.24,
  },
  heavy: {
    minRange: 140,
    idealRange: 215,
    maxRange: 415,
    brickBreachWeight: 1.35,
    reinforcedBreachWeight: 1.95,
    reloadCoverWeight: 34,
    retreatReloadBias: 0.16,
  },
  sniper: {
    minRange: 295,
    idealRange: 435,
    maxRange: 810,
    brickBreachWeight: 3.4,
    reinforcedBreachWeight: 5.8,
    reloadCoverWeight: 62,
    retreatReloadBias: 0.42,
  },
  scout: {
    minRange: 115,
    idealRange: 178,
    maxRange: 300,
    brickBreachWeight: 4.4,
    reinforcedBreachWeight: 8.2,
    reloadCoverWeight: 18,
    retreatReloadBias: 0.18,
  },
  demolisher: {
    minRange: 165,
    idealRange: 252,
    maxRange: 425,
    brickBreachWeight: 1.25,
    reinforcedBreachWeight: 1.8,
    reloadCoverWeight: 48,
    retreatReloadBias: 0.32,
  },
};

const NUM_PREDICTORS = 5;
// Closed-loop non-offset kinematic virtual guns (zero causal self-sabotage):
// 0: FULL_LINEAR (1.0*v), 1: DAMPED_LINEAR (0.55*v), 2: CURVED_ORBIT (omega),
// 3: MACRO_DRIFT (tau=0.45s oscillation center), 4: BRAKE_REVERSE_PIN (0.05*v + 0.35*macroV)
const INITIAL_PREDICTOR_WEIGHTS = [2.1, 2.3, 2.2, 2.6, 2.3] as const;

interface PendingShotProbe {
  shooterX: number;
  shooterY: number;
  targetId: string;
  targetTeamId: string;
  arrivalTime: number;
  hitRadius: number;
  angles: number[];
}

interface EnemyKinematicTrack {
  emaVx: number;
  emaVy: number;
  macroVx: number;
  macroVy: number;
  prevVx: number;
  prevVy: number;
  omega: number;
  jitter: number;
  lastTick: number;
}

interface PreparedBullet {
  bullet: BulletView;
  maxFreeTime: number;
  hitRadius: number;
  softRadius: number;
  lethalWeight: number;
  wallBlastX: number;
  wallBlastY: number;
  wallBlastTime: number;
  wallBlastRadius: number;
}

interface MuzzleHazard {
  x: number;
  y: number;
  dirX: number;
  dirY: number;
  range: number;
  weight: number;
}

interface CarbonTeamNexus {
  lastUpdateTick: number;
  assignments: Map<string, { enemyId: string; attackAngle: number; dist: number; tick: number }>;
  lootClaims: Map<string, { tankId: string; eta: number; score: number; healthy: boolean; tick: number }>;
  predictorWeightsByTeam: Map<string, Float64Array>;
  evasionByTeam: Map<string, { probes: number; hitsByModel: Uint16Array }>;
  shotProbes: PendingShotProbe[];
}

function getTeamNexus(teamMemory: Map<string, unknown>): CarbonTeamNexus {
  let nexus = teamMemory.get('carbon_gm_nexus') as CarbonTeamNexus | undefined;
  if (!nexus) {
    nexus = {
      lastUpdateTick: -1,
      assignments: new Map(),
      lootClaims: new Map(),
      predictorWeightsByTeam: new Map(),
      evasionByTeam: new Map(),
      shotProbes: [],
    };
    teamMemory.set('carbon_gm_nexus', nexus);
  }
  return nexus;
}

function getTeamPredictorWeights(nexus: CarbonTeamNexus, enemyTeamId: string): Float64Array {
  let w = nexus.predictorWeightsByTeam.get(enemyTeamId);
  if (!w) {
    w = Float64Array.from(INITIAL_PREDICTOR_WEIGHTS);
    nexus.predictorWeightsByTeam.set(enemyTeamId, w);
  }
  return w;
}

interface VelocityCandidate {
  x: number;
  y: number;
  speedFrac: number;
}

const CANDIDATE_VELS: ReadonlyArray<VelocityCandidate> = (() => {
  const arr: VelocityCandidate[] = [{ x: 0, y: 0, speedFrac: 0 }];
  const fullCount = 24;
  for (let i = 0; i < fullCount; i++) {
    const a = (i / fullCount) * Math.PI * 2;
    arr.push({ x: Math.cos(a), y: Math.sin(a), speedFrac: 1.0 });
  }
  const halfCount = 8;
  for (let i = 0; i < halfCount; i++) {
    const a = (i / halfCount) * Math.PI * 2;
    arr.push({ x: Math.cos(a) * 0.52, y: Math.sin(a) * 0.52, speedFrac: 0.52 });
  }
  return arr;
})();

const ROLLOUT_STEPS = 8;
const ROLLOUT_DT = 0.09; // 8 * 0.09s = 0.72s exact wall-sliding rollout + tail check up to 1.35s
const MAX_BULLET_HORIZON = 1.35;

/**
 * Exact minimum distance on t in [t0, t1] between two linearly moving points:
 * P_self(t) interpolating (sx0,sy0)->(sx1,sy1) and P_bullet(t) = b0 + bVel * t.
 */
function segmentBulletMinDist(
  sx0: number,
  sy0: number,
  sx1: number,
  sy1: number,
  t0: number,
  t1: number,
  bx0: number,
  by0: number,
  bvx: number,
  bvy: number,
): number {
  const dt = t1 - t0;
  if (dt <= 1e-6) {
    return Math.hypot(bx0 + bvx * t0 - sx0, by0 + bvy * t0 - sy0);
  }
  const svx = (sx1 - sx0) / dt;
  const svy = (sy1 - sy0) / dt;
  const rx0 = bx0 + bvx * t0 - sx0;
  const ry0 = by0 + bvy * t0 - sy0;
  const rvx = bvx - svx;
  const rvy = bvy - svy;
  const rvSq = rvx * rvx + rvy * rvy;
  const uStar = rvSq > 1e-4 ? Math.max(0, Math.min(dt, -(rx0 * rvx + ry0 * rvy) / rvSq)) : 0;
  return Math.hypot(rx0 + rvx * uStar, ry0 + rvy * uStar);
}

function advanceClamped(
  map: MapView,
  px: number,
  py: number,
  vx: number,
  vy: number,
  radius: number,
  dt: number,
): Vec2 {
  let x = px;
  let y = py;
  const nx = px + vx * dt;
  const ny = py + vy * dt;
  if (isCircleWalkable(map, nx, ny, radius)) {
    x = nx;
    y = ny;
  } else if (isCircleWalkable(map, nx, py, radius)) {
    x = nx;
  } else if (isCircleWalkable(map, px, ny, radius)) {
    y = ny;
  }
  return { x, y };
}

/**
 * Carbon Tank Algorithm v2.0 ("Carbon 坦克")
 *
 * Grandmaster tactical engine featuring:
 * 1. Multi-Speed Wall-Clamped 8-Step Physics Rollout VO + 1.35s Long-Horizon Tail:
 *    simulates exact wall-sliding trajectories across 33 velocity candidates (full, half, stop)
 *    with exact sub-step bullet clearance, splash blast avoidance, and map-corner anti-pinning.
 * 2. Unbiased 4-Model Kinematic Virtual Guns + Real-Time Two-Bullet Scissor Crossfire:
 *    learns each rival team's natural movement (linear, EMA, circular angular-rate orbit, short pin)
 *    without causal self-sabotage, AND detects in-flight friendly bullets to snipe the enemy's
 *    forced VO-escape lane for undodgeable 2-bullet bracket traps.
 * 3. Wolfpack Cohesion & Focus-Fire + Anti-Pinch Battle Royale Perimeter Control.
 * 4. Exact Post-Turn Hitbox Muzzle Gate, Opportunistic Snap-Shots & Zero Friendly-Fire Discipline.
 */
class CarbonTankController implements TankController {
  private readonly tracks = new Map<string, EnemyKinematicTrack>();
  private orbitSign: number;
  private orbitFlipCooldown = 1.4;
  private jukePhaseTimer: number;
  private radialPhase = 1;
  private lastMove: Vec2 = { x: 0, y: 0 };
  private prevCooldown = 0;
  private shotSeq = 0;
  private slotHash: number;
  private lastPlannedHypotheses: {
    targetId: string;
    targetTeamId: string;
    flightTime: number;
    hitRadius: number;
    angles: number[];
  } | null = null;

  private navPath: Vec2[] = [];
  private navGoal: Vec2 | null = null;
  private navTimer = 0;
  private lastMapBrickSample = -1;

  private readonly simX = new Float64Array(ROLLOUT_STEPS + 1);
  private readonly simY = new Float64Array(ROLLOUT_STEPS + 1);

  constructor(ctx: AlgorithmContext) {
    this.orbitSign = ctx.seed % 2 === 0 ? 1 : -1;
    this.jukePhaseTimer = 0.8 + (ctx.seed % 9) * 0.11;
    let h = ctx.seed;
    for (let i = 0; i < ctx.tankId.length; i++) {
      h = (h * 31 + ctx.tankId.charCodeAt(i)) | 0;
    }
    this.slotHash = Math.abs(h);
  }

  update(obs: TankObservation, teamMemory: Map<string, unknown>): TankCommand {
    const { self, enemies, teammates, map } = obs;
    const profile = PROFILES[self.tankClass];
    const nexus = getTeamNexus(teamMemory);

    // 1. Update enemy velocity, macro oscillation center, angular turn-rate (omega), and jitter
    this.updateEnemyTracks(enemies, obs.tick, obs.dt);

    // Once per tick across the team: evaluate matured real-shot probes & clean stale claims
    if (nexus.lastUpdateTick !== obs.tick) {
      nexus.lastUpdateTick = obs.tick;
      this.evaluateMaturedShotProbes(obs, nexus);
      for (const [k, v] of nexus.assignments) {
        if (obs.tick - v.tick > 10) nexus.assignments.delete(k);
      }
      for (const [k, v] of nexus.lootClaims) {
        if (obs.tick - v.tick > 10) nexus.lootClaims.delete(k);
      }
    }

    if (self.fireCooldown > this.prevCooldown + 0.05) {
      this.shotSeq++;
      if (this.lastPlannedHypotheses) {
        const h = this.lastPlannedHypotheses;
        nexus.shotProbes.push({
          shooterX: self.x,
          shooterY: self.y,
          targetId: h.targetId,
          targetTeamId: h.targetTeamId,
          arrivalTime: obs.elapsedTime + h.flightTime,
          hitRadius: h.hitRadius,
          angles: h.angles,
        });
        if (nexus.shotProbes.length > 64) {
          nexus.shotProbes.shift();
        }
      }
    }
    this.prevCooldown = self.fireCooldown;
    this.lastPlannedHypotheses = null;

    this.navTimer -= obs.dt;
    this.orbitFlipCooldown -= obs.dt;
    this.jukePhaseTimer -= obs.dt;
    if (this.jukePhaseTimer <= 0) {
      this.radialPhase *= -1;
      this.jukePhaseTimer = 0.85 + (((obs.tick * 13 + self.teamIndex * 5) % 11) * 0.09);
    }

    // 2. Estimate in-flight friendly damage
    const incomingDmgByEnemy = this.estimateInFlightFriendlyDamage(obs);

    // 3. Prepare active bullet obstacles (1.35s horizon) & loaded enemy muzzles
    const preparedBullets = this.prepareBulletObstacles(obs);
    const muzzleHazards = this.collectEnemyMuzzleHazards(obs);

    // 4. Multi-team Battle Royale & team centroid geometry
    const enemyTeamIds = new Set<string>();
    let enemySumX = 0;
    let enemySumY = 0;
    let aliveEnemyCount = 0;
    for (const e of enemies) {
      if (!e.alive) continue;
      enemyTeamIds.add(e.teamId);
      enemySumX += e.x;
      enemySumY += e.y;
      aliveEnemyCount++;
    }
    const isMultiTeamRoyale = enemyTeamIds.size >= 2;
    const enemyCentroid: Vec2 =
      aliveEnemyCount > 0
        ? { x: enemySumX / aliveEnemyCount, y: enemySumY / aliveEnemyCount }
        : { x: map.width / 2, y: map.height / 2 };

    let allySumX = self.x;
    let allySumY = self.y;
    let aliveAllyCount = 1;
    for (const a of teammates) {
      if (!a.alive) continue;
      allySumX += a.x;
      allySumY += a.y;
      aliveAllyCount++;
    }
    const allyCentroid: Vec2 = { x: allySumX / aliveAllyCount, y: allySumY / aliveAllyCount };

    // 5. Select primary target with wolfpack proximity bonus
    const targetEval = this.pickTarget(
      obs,
      profile,
      nexus,
      incomingDmgByEnemy,
      allyCentroid,
      isMultiTeamRoyale,
    );
    const primaryTarget = targetEval?.enemy ?? null;

    if (primaryTarget && targetEval) {
      nexus.assignments.set(self.id, {
        enemyId: primaryTarget.id,
        attackAngle: Math.atan2(self.y - primaryTarget.y, self.x - primaryTarget.x),
        dist: targetEval.distance,
        tick: obs.tick,
      });
    }

    // 6. Smart safe-side / midline power-up harvesting (decoupled from turret!)
    const lootGoal = this.evaluatePowerUps(
      obs,
      nexus,
      primaryTarget,
      allyCentroid,
      enemyCentroid,
      isMultiTeamRoyale,
    );

    // 7. Determine chassis navigation objective
    const hpFrac = self.hp / Math.max(1, self.maxHp);
    const zoneDist = dist(self.x, self.y, map.safeZone.cx, map.safeZone.cy);
    const toCenterDir = normalize(map.safeZone.cx - self.x, map.safeZone.cy - self.y);
    const radialBlockedByObstacle =
      zoneDist > 95 &&
      (!isCircleWalkable(
        map,
        self.x + toCenterDir.x * 64,
        self.y + toCenterDir.y * 64,
        self.radius,
      ) ||
        !isCircleWalkable(
          map,
          self.x + toCenterDir.x * 124,
          self.y + toCenterDir.y * 124,
          self.radius,
        ));
    const zoneMargin = radialBlockedByObstacle ? 185 : 102;
    const outsideZoneSoon =
      map.safeZone.enabled &&
      (map.safeZone.active || obs.elapsedTime >= map.safeZone.startTime - 8) &&
      zoneDist > map.safeZone.currentRadius - zoneMargin;

    let modeLabel = 'HUNT';
    let navWaypoint: Vec2 | null = null;
    let breachTarget: Vec2 | null = null;
    let usedPath = false;

    const distToSquad = dist(self.x, self.y, allyCentroid.x, allyCentroid.y);
    const strandedFromSquad =
      aliveAllyCount >= 2 &&
      !lootGoal &&
      distToSquad > (self.tankClass === 'sniper' ? 195 : 185);

    let closestAnyEnemyDist = Infinity;
    for (const e of enemies) {
      if (!e.alive) continue;
      const de = dist(self.x, self.y, e.x, e.y);
      if (de < closestAnyEnemyDist) closestAnyEnemyDist = de;
    }
    const ambushHoldDist = self.tankClass === 'sniper' ? 265 : 150;

    if (outsideZoneSoon) {
      modeLabel = 'ZONE';
      navWaypoint = this.followPathTo(obs, { x: map.safeZone.cx, y: map.safeZone.cy }, profile);
      usedPath = true;
      breachTarget = this.findImmediateBreachTile(map);
    } else if (lootGoal) {
      modeLabel = hpFrac < 0.5 && lootGoal.item.kind === 'repair' ? 'SALVAGE' : 'LOOT';
      navWaypoint = this.followPathTo(obs, { x: lootGoal.item.x, y: lootGoal.item.y }, profile);
      usedPath = true;
      breachTarget = this.findImmediateBreachTile(map);
    } else if (strandedFromSquad && (!targetEval || !targetEval.canEngageNow) && closestAnyEnemyDist > 190) {
      // Regroup with wolfpack instead of dying isolated!
      modeLabel = 'REGROUP';
      navWaypoint = this.followPathTo(obs, allyCentroid, profile);
      usedPath = true;
      breachTarget = this.findImmediateBreachTile(map);
    } else if (primaryTarget && targetEval) {
      if (!targetEval.canEngageNow && closestAnyEnemyDist > ambushHoldDist) {
        modeLabel = 'FLANK';
        // Blend flank goal slightly toward squad centroid so we advance together as a 5-gun pack
        const flankGoal =
          aliveAllyCount >= 2 && distToSquad > 200
            ? {
                x: primaryTarget.x * 0.62 + allyCentroid.x * 0.38,
                y: primaryTarget.y * 0.62 + allyCentroid.y * 0.38,
              }
            : { x: primaryTarget.x, y: primaryTarget.y };
        navWaypoint = this.followPathTo(obs, flankGoal, profile);
        usedPath = true;
        breachTarget = this.findImmediateBreachTile(map);
      } else {
        modeLabel = 'CROSSFIRE';
      }
    } else {
      modeLabel = 'PATROL';
      navWaypoint = this.followPathTo(obs, { x: map.safeZone.cx, y: map.safeZone.cy }, profile);
      usedPath = true;
    }

    // 8. Solve Turret Aiming via Unbiased Ensemble + 2-Bullet Scissor Crossfire & Exact Hitbox Gate
    const fireDecision = this.solveWeaponControl(
      obs,
      nexus,
      primaryTarget,
      targetEval?.hasDirectLos ?? false,
      breachTarget,
    );
    if (fireDecision.modeOverride && modeLabel !== 'LOOT' && modeLabel !== 'ZONE') {
      modeLabel = fireDecision.modeOverride;
    }

    // 9. O(1) adjacent pillar shadow for reload ducking
    const coverShadow =
      self.fireCooldown > 0.25 && primaryTarget
        ? this.findNearbyCoverShadow(self, primaryTarget, map)
        : null;

    // 10. Run Multi-Speed Wall-Clamped Physics Rollout VO Optimizer
    const isLootingMode = modeLabel === 'LOOT' || modeLabel === 'SALVAGE';
    const isZoneEscapeMode = outsideZoneSoon;
    const moveChoice = this.optimizeMovementVelocity(
      obs,
      profile,
      nexus,
      preparedBullets,
      muzzleHazards,
      primaryTarget,
      Boolean(primaryTarget) && !usedPath,
      isLootingMode,
      isZoneEscapeMode,
      radialBlockedByObstacle,
      navWaypoint,
      breachTarget,
      coverShadow,
      fireDecision.blockingAlly,
      allyCentroid,
      aliveAllyCount,
      isMultiTeamRoyale,
      enemyTeamIds.size,
    );

    this.lastMove = moveChoice.vel;

    if (moveChoice.evadingThreats.length > 0 && modeLabel !== 'HOLD_ALLY') {
      modeLabel = 'EVADE';
    }

    return {
      moveX: moveChoice.vel.x,
      moveY: moveChoice.vel.y,
      aimAngle: fireDecision.aimAngle,
      fire: fireDecision.fire,
      debug: {
        stateLabel: modeLabel,
        path: usedPath ? this.navPath : undefined,
        aimPoint: fireDecision.aimPoint,
        targetId: primaryTarget?.id,
        dodgeVector: moveChoice.evadingThreats.length > 0 ? moveChoice.vel : undefined,
        moveVector: moveChoice.vel,
        friendlyFireBlocked: fireDecision.friendlyBlocked,
        threatBulletIds:
          moveChoice.evadingThreats.length > 0 ? moveChoice.evadingThreats : undefined,
      },
    };
  }

  private updateEnemyTracks(enemies: ReadonlyArray<TankView>, tick: number, dt: number): void {
    const aliveIds = new Set<string>();
    const safeDt = Math.max(1 / 120, dt);

    for (const e of enemies) {
      if (!e.alive) continue;
      aliveIds.add(e.id);
      const prev = this.tracks.get(e.id);
      if (!prev) {
        this.tracks.set(e.id, {
          emaVx: e.vx,
          emaVy: e.vy,
          macroVx: e.vx,
          macroVy: e.vy,
          prevVx: e.vx,
          prevVy: e.vy,
          omega: 0,
          jitter: 0,
          lastTick: tick,
        });
      } else {
        const curSpd = Math.hypot(e.vx, e.vy);
        const prevSpd = Math.hypot(prev.prevVx, prev.prevVy);
        let instOmega = 0;
        if (curSpd > 25 && prevSpd > 25 && tick > prev.lastTick) {
          const curAng = Math.atan2(e.vy, e.vx);
          const prevAng = Math.atan2(prev.prevVy, prev.prevVx);
          const dAng = angleDiff(prevAng, curAng);
          const elapsed = (tick - prev.lastTick) * safeDt;
          instOmega = Math.max(-3.2, Math.min(3.2, dAng / Math.max(safeDt, elapsed)));
        }

        const dv = Math.hypot(e.vx - prev.emaVx, e.vy - prev.emaVy);
        const normJitter = Math.min(1, dv / 145);

        prev.emaVx = prev.emaVx * 0.74 + e.vx * 0.26;
        prev.emaVy = prev.emaVy * 0.74 + e.vy * 0.26;
        // tau ~ 0.45s macro filter completely cancels 0.25s left-right juke oscillations!
        prev.macroVx = prev.macroVx * 0.962 + e.vx * 0.038;
        prev.macroVy = prev.macroVy * 0.962 + e.vy * 0.038;
        prev.omega = prev.omega * 0.8 + instOmega * 0.2;
        prev.jitter = prev.jitter * 0.82 + normJitter * 0.18;
        prev.prevVx = e.vx;
        prev.prevVy = e.vy;
        prev.lastTick = tick;
      }
    }
    for (const id of this.tracks.keys()) {
      if (!aliveIds.has(id)) this.tracks.delete(id);
    }
  }

  /**
   * Closed-loop real-shot virtual guns over 5 non-offset kinematic models (zero causal bias!):
   * learns whether the rival team runs full linear, damped linear, curved orbits, macro-oscillation
   * jukes, or immediate brake-reversals when real shells arrive!
   */
  private evaluateMaturedShotProbes(obs: TankObservation, nexus: CarbonTeamNexus): void {
    if (nexus.shotProbes.length === 0) return;
    const enemyById = new Map<string, TankView>();
    for (const e of obs.enemies) {
      if (e.alive) enemyById.set(e.id, e);
    }

    const remaining: PendingShotProbe[] = [];
    for (const probe of nexus.shotProbes) {
      if (obs.elapsedTime < probe.arrivalTime) {
        remaining.push(probe);
        continue;
      }
      const target = enemyById.get(probe.targetId);
      if (!target) continue;

      const actualDist = dist(probe.shooterX, probe.shooterY, target.x, target.y);
      if (actualDist < 22) continue;
      const actualAngle = Math.atan2(target.y - probe.shooterY, target.x - probe.shooterX);
      const hitAngTol = Math.atan2(probe.hitRadius, actualDist);

      const weights = getTeamPredictorWeights(nexus, probe.targetTeamId);
      let ev = nexus.evasionByTeam.get(probe.targetTeamId);
      if (!ev) {
        ev = { probes: 0, hitsByModel: new Uint16Array(NUM_PREDICTORS) };
        nexus.evasionByTeam.set(probe.targetTeamId, ev);
      }
      ev.probes++;

      for (let i = 0; i < NUM_PREDICTORS; i++) {
        weights[i] *= 0.93;
        const err = Math.abs(angleDiff(probe.angles[i], actualAngle));
        if (err <= hitAngTol) {
          weights[i] += 1.65;
          ev.hitsByModel[i]++;
        } else if (err <= hitAngTol * 1.75) {
          weights[i] += 0.45;
        }
        weights[i] = Math.max(0.3, Math.min(18, weights[i]));
      }
    }
    nexus.shotProbes = remaining;
  }

  private simulateClampedIntercept(
    self: SelfTankView,
    enemy: TankView,
    initVx: number,
    initVy: number,
    omega: number,
    map: MapView,
  ): { x: number; y: number; flightTime: number } {
    const bSpeed = Math.max(120, self.effectiveBulletSpeed);
    const startOffset = self.radius * 0.55;
    const maxFlight = Math.min(1.3, self.effectiveRange / bSpeed);

    const stepDt = 0.045;
    let px = enemy.x;
    let py = enemy.y;
    let vx = initVx;
    let vy = initVy;
    let prevPx = px;
    let prevPy = py;
    let simT = 0;

    while (simT < maxFlight) {
      prevPx = px;
      prevPy = py;
      simT += stepDt;

      if (Math.abs(omega) > 0.02) {
        const c = Math.cos(omega * stepDt);
        const sn = Math.sin(omega * stepDt);
        const nvx = vx * c - vy * sn;
        const nvy = vx * sn + vy * c;
        vx = nvx;
        vy = nvy;
      }

      const next = advanceClamped(map, px, py, vx, vy, enemy.radius, stepDt);
      px = next.x;
      py = next.y;

      if (map.safeZone.active) {
        const dz = dist(px, py, map.safeZone.cx, map.safeZone.cy);
        if (dz > map.safeZone.currentRadius - enemy.radius) {
          const pull = normalize(map.safeZone.cx - px, map.safeZone.cy - py);
          px += pull.x * (dz - (map.safeZone.currentRadius - enemy.radius));
          py += pull.y * (dz - (map.safeZone.currentRadius - enemy.radius));
        }
      }

      // Bullet spawns at startOffset from self center along the firing ray toward (px, py)
      const bulletTravel = Math.max(0, dist(self.x, self.y, px, py) - startOffset) / bSpeed;
      if (bulletTravel <= simT) {
        const prevTravel = Math.max(0, dist(self.x, self.y, prevPx, prevPy) - startOffset) / bSpeed;
        const prevDiff = prevTravel - (simT - stepDt);
        const curDiff = simT - bulletTravel;
        const frac = prevDiff + curDiff > 1e-4 ? prevDiff / (prevDiff + curDiff) : 1;
        return {
          x: prevPx + (px - prevPx) * frac,
          y: prevPy + (py - prevPy) * frac,
          flightTime: simT - stepDt + stepDt * frac,
        };
      }
    }

    return { x: px, y: py, flightTime: maxFlight };
  }

  /**
   * Solves primary intercept AND checks if an in-flight friendly bullet is ALREADY forcing
   * `enemy` to VO-dodge perpendicular — if so, shifts aim into the forced escape lane
   * to create an inescapable 2-bullet scissor crossfire!
   */
  private solveAdaptiveEnsembleIntercept(
    obs: TankObservation,
    enemy: TankView,
    nexus: CarbonTeamNexus,
  ): { point: Vec2; angle: number; flightTime: number; allAngles: number[] } {
    const { self, map } = obs;
    const track = this.tracks.get(enemy.id);
    const macroVx = track ? track.macroVx : enemy.vx;
    const macroVy = track ? track.macroVy : enemy.vy;
    const omega = track ? Math.max(-2.4, Math.min(2.4, track.omega * 0.78)) : 0;
    const jitter = track ? track.jitter : 0;

    // H0: Strong forward velocity (0.86 * v — high accuracy without overshooting!)
    const h0 = this.simulateClampedIntercept(self, enemy, enemy.vx * 0.86, enemy.vy * 0.86, 0, map);
    // H1: Damped center-cone linear (0.54 * v)
    const h1 = this.simulateClampedIntercept(self, enemy, enemy.vx * 0.54, enemy.vy * 0.54, 0, map);
    // H2: Curved orbit (integrates angular velocity omega)
    const h2 = this.simulateClampedIntercept(self, enemy, enemy.vx * 0.84, enemy.vy * 0.84, omega, map);
    // H3: Macro drift (tau=0.45s oscillation center — pierces rapid left-right jukers!)
    const h3 = this.simulateClampedIntercept(self, enemy, macroVx, macroVy, 0, map);
    // H4: Short / brake-reverse trap (0.20*v + 0.35*macroV — catches VO brake-dodgers!)
    const h4 = this.simulateClampedIntercept(
      self,
      enemy,
      enemy.vx * 0.2 + macroVx * 0.35,
      enemy.vy * 0.2 + macroVy * 0.35,
      0,
      map,
    );

    const candidates = [h0, h1, h2, h3, h4];
    const allAngles = candidates.map((c) => Math.atan2(c.y - self.y, c.x - self.x));
    const weights = getTeamPredictorWeights(nexus, enemy.teamId);
    const ev = nexus.evasionByTeam.get(enemy.teamId);
    let maxModelHits = 0;
    if (ev) {
      for (let i = 0; i < NUM_PREDICTORS; i++) {
        if (ev.hitsByModel[i] > maxModelHits) maxModelHits = ev.hitsByModel[i];
      }
    }
    // Engage 4-prong Nash fan against reactive VO-dodging teams (<13% single-model hit rate)
    const isEvasiveTeam = ev !== undefined && ev.probes >= 7 && maxModelHits / ev.probes < 0.13;

    let bestIdx = 0;
    let bestScore = -1;
    for (let i = 0; i < NUM_PREDICTORS; i++) {
      const c = candidates[i];
      const d = dist(self.x, self.y, c.x, c.y);
      if (d > self.effectiveRange) continue;
      const ray = raycastBulletWalls(map, self.x, self.y, c.x, c.y, self.effectiveBulletRadius);
      if (ray.blocked) continue;

      let w = weights[i];
      if (c.flightTime < 0.2 && i === 0) w *= 1.3;
      if (jitter > 0.42 && (i === 3 || i === 4)) w *= 1.25;
      if (Math.abs(omega) > 0.55 && i === 2) w *= 1.2;

      if (w > bestScore) {
        bestScore = w;
        bestIdx = i;
      }
    }

    let chosen = candidates[bestIdx];

    // Against reactive VO-dodgers (who dodge 100% of synchronized deterministic shots!),
    // unleash a 4-Prong Staggered Nash Equilibrium Fan across (shotSeq + slotHash) % 4 so
    // teammates & rapid follow-up shots simultaneously cover front-lead, brake-pin, mid-curve,
    // and perpendicular VO-escape lanes!
    if (isEvasiveTeam && chosen.flightTime > 0.24) {
      const prong = (this.shotSeq + this.slotHash) % 4;
      let prongPt: { x: number; y: number; flightTime: number } | null = null;
      if (self.tankClass === 'sniper') {
        // Hyper-velocity 760px/s railgun: stay inside tight forward/mid/bracket cone!
        if (prong === 0) prongPt = h0;
        else if (prong === 1) prongPt = h1;
        else if (prong === 2) prongPt = Math.abs(omega) > 0.35 ? h2 : h3;
        else {
          const bracket = this.computeForcedDodgeBracket(obs, enemy, h1);
          prongPt = bracket ? { x: bracket.x, y: bracket.y, flightTime: h1.flightTime } : h1;
        }
      } else if (prong === 0) {
        prongPt = h0; // Front lead (punishes continuing forward)
      } else if (prong === 1) {
        prongPt = h4; // Brake/reverse trap (punishes VO braking/reversing!)
      } else if (prong === 2) {
        prongPt = Math.abs(omega) > 0.4 ? h2 : h1; // Mid/curved lead
      } else {
        const bracket = this.computeForcedDodgeBracket(obs, enemy, h1);
        prongPt = bracket ? { x: bracket.x, y: bracket.y, flightTime: h1.flightTime } : h3;
      }

      if (
        prongPt &&
        dist(self.x, self.y, prongPt.x, prongPt.y) <= self.effectiveRange &&
        !raycastBulletWalls(map, self.x, self.y, prongPt.x, prongPt.y, self.effectiveBulletRadius)
          .blocked
      ) {
        chosen = prongPt;
      }
    } else if (chosen.flightTime > 0.24) {
      const bracketPt = this.computeForcedDodgeBracket(obs, enemy, chosen);
      if (bracketPt) {
        chosen = {
          x: bracketPt.x,
          y: bracketPt.y,
          flightTime: chosen.flightTime,
        };
      }
    }

    return {
      point: { x: chosen.x, y: chosen.y },
      angle: Math.atan2(chosen.y - self.y, chosen.x - self.x),
      flightTime: chosen.flightTime,
      allAngles,
    };
  }

  private computeForcedDodgeBracket(
    obs: TankObservation,
    enemy: TankView,
    baseIntercept: { x: number; y: number; flightTime: number },
  ): Vec2 | null {
    const { self, bullets, map } = obs;
    let pinningBullet: BulletView | null = null;
    let bestPinT = Infinity;

    for (const b of bullets) {
      if (b.teamId !== self.teamId || b.ownerId === self.id) continue;
      const rvx = b.vx - enemy.vx * 0.6;
      const rvy = b.vy - enemy.vy * 0.6;
      const rvSq = rvx * rvx + rvy * rvy;
      if (rvSq < 100) continue;
      const tHit = -((b.x - enemy.x) * rvx + (b.y - enemy.y) * rvy) / rvSq;
      if (tHit < 0.08 || tHit > 0.68 || tHit * b.speed > b.remainingRange) continue;

      const bx = b.x + b.vx * tHit;
      const by = b.y + b.vy * tHit;
      const ex = enemy.x + enemy.vx * 0.6 * tHit;
      const ey = enemy.y + enemy.vy * 0.6 * tHit;
      if (Math.hypot(ex - bx, ey - by) <= enemy.radius + b.radius + 15) {
        if (tHit < bestPinT) {
          bestPinT = tHit;
          pinningBullet = b;
        }
      }
    }

    if (!pinningBullet) return null;

    const bDir = normalize(pinningBullet.vx, pinningBullet.vy);
    const perpX = -bDir.y;
    const perpY = bDir.x;

    // Determine which perpendicular side the enemy VO-dodger will choose:
    // 1. Check wall constraints on both sides
    const shift = Math.min(22, enemy.radius + self.effectiveBulletRadius + 3);
    const posPt = { x: baseIntercept.x + perpX * shift, y: baseIntercept.y + perpY * shift };
    const negPt = { x: baseIntercept.x - perpX * shift, y: baseIntercept.y - perpY * shift };

    const posWalkable = isCircleWalkable(map, posPt.x, posPt.y, enemy.radius * 0.85);
    const negWalkable = isCircleWalkable(map, negPt.x, negPt.y, enemy.radius * 0.85);
    if (!posWalkable && !negWalkable) return null;

    let chosenSidePt: Vec2;
    if (posWalkable && !negWalkable) {
      chosenSidePt = posPt;
    } else if (!posWalkable && negWalkable) {
      chosenSidePt = negPt;
    } else {
      // Both sides walkable: VO-dodgers escape toward the side they already have offset + momentum toward
      const relX = enemy.x - pinningBullet.x;
      const relY = enemy.y - pinningBullet.y;
      const sideBias =
        (relX * perpX + relY * perpY) + (enemy.vx * perpX + enemy.vy * perpY) * 0.22;
      chosenSidePt = sideBias >= 0 ? posPt : negPt;
    }

    if (dist(self.x, self.y, chosenSidePt.x, chosenSidePt.y) > self.effectiveRange) return null;
    const wall = raycastBulletWalls(
      map,
      self.x,
      self.y,
      chosenSidePt.x,
      chosenSidePt.y,
      self.effectiveBulletRadius,
    );
    if (wall.blocked) return null;

    return chosenSidePt;
  }

  private estimateInFlightFriendlyDamage(obs: TankObservation): Map<string, number> {
    const result = new Map<string, number>();
    for (const b of obs.bullets) {
      if (b.teamId !== obs.self.teamId) continue;
      const bSpeed = Math.max(1, b.speed);
      const bDirX = b.vx / bSpeed;
      const bDirY = b.vy / bSpeed;
      for (const e of obs.enemies) {
        if (!e.alive) continue;
        const rx = e.x - b.x;
        const ry = e.y - b.y;
        const along = rx * bDirX + ry * bDirY;
        if (along < 0 || along > Math.min(250, b.remainingRange)) continue;
        const t = along / bSpeed;
        const ex = e.x + e.vx * t;
        const ey = e.y + e.vy * t;
        const bx = b.x + b.vx * t;
        const by = b.y + b.vy * t;
        if (Math.hypot(ex - bx, ey - by) <= e.radius + b.radius + 2) {
          result.set(e.id, (result.get(e.id) ?? 0) + b.damage);
          break;
        }
      }
    }
    return result;
  }

  private prepareBulletObstacles(obs: TankObservation): PreparedBullet[] {
    const { self, bullets, map, rules } = obs;
    const out: PreparedBullet[] = [];

    for (const b of bullets) {
      if (b.ownerId === self.id) continue;
      if (b.teamId === self.teamId && !rules.friendlyFire) continue;

      const d = dist(self.x, self.y, b.x, b.y);
      const maxHorizonDist = Math.min(b.remainingRange, b.speed * MAX_BULLET_HORIZON + 40);
      if (d > maxHorizonDist + self.effectiveMoveSpeed * MAX_BULLET_HORIZON + b.splashRadius + 45) {
        continue;
      }

      const bDir = normalize(b.vx, b.vy);
      const endX = b.x + bDir.x * maxHorizonDist;
      const endY = b.y + bDir.y * maxHorizonDist;
      const wall = raycastBulletWalls(map, b.x, b.y, endX, endY, b.radius);

      const freeDist = wall.blocked ? wall.distance : maxHorizonDist;
      const maxFreeTime = freeDist / Math.max(1, b.speed);

      const hitRadius = self.radius + b.radius + 6.0;
      const softRadius = hitRadius + 24;
      const lethalWeight = 1250 + (b.damage + b.splashDamage) * 22;

      let blastX = wall.hitX;
      let blastY = wall.hitY;
      let blastTime = wall.blocked && b.splashRadius > 0 ? maxFreeTime : -1;
      if (b.splashRadius > 0) {
        for (const ally of obs.teammates) {
          if (!ally.alive) continue;
          const rvx = b.vx - ally.vx;
          const rvy = b.vy - ally.vy;
          const rvSq = rvx * rvx + rvy * rvy;
          if (rvSq <= 1) continue;
          const tHit = Math.max(
            0,
            Math.min(maxFreeTime, -((b.x - ally.x) * rvx + (b.y - ally.y) * rvy) / rvSq),
          );
          const ax = ally.x + ally.vx * tHit;
          const ay = ally.y + ally.vy * tHit;
          const bx = b.x + b.vx * tHit;
          const by = b.y + b.vy * tHit;
          if (Math.hypot(ax - bx, ay - by) <= ally.radius + b.radius + 4) {
            if (blastTime < 0 || tHit < blastTime) {
              blastTime = tHit;
              blastX = bx;
              blastY = by;
            }
          }
        }
      }

      out.push({
        bullet: b,
        maxFreeTime,
        hitRadius,
        softRadius,
        lethalWeight,
        wallBlastX: blastX,
        wallBlastY: blastY,
        wallBlastTime: blastTime,
        wallBlastRadius: b.splashRadius > 0 ? b.splashRadius + self.radius + 8 : 0,
      });
    }
    return out;
  }

  private collectEnemyMuzzleHazards(obs: TankObservation): MuzzleHazard[] {
    const { self, enemies, map, rules } = obs;
    const hazards: MuzzleHazard[] = [];

    for (const e of enemies) {
      if (!e.alive) continue;
      if (e.fireCooldown > 0.25) continue;
      const eStats = rules.balance.classes[e.tankClass];
      const d = dist(self.x, self.y, e.x, e.y);
      if (d > eStats.bulletRange + 40) continue;

      const wall = raycastBulletWalls(map, e.x, e.y, self.x, self.y, eStats.bulletRadius);
      if (wall.blocked) continue;

      hazards.push({
        x: e.x,
        y: e.y,
        dirX: Math.cos(e.turretAngle),
        dirY: Math.sin(e.turretAngle),
        range: eStats.bulletRange,
        weight: e.tankClass === 'sniper' ? 210 : e.tankClass === 'heavy' ? 135 : 85,
      });
    }
    return hazards;
  }

  private pickTarget(
    obs: TankObservation,
    profile: ClassCombatProfile,
    nexus: CarbonTeamNexus,
    incomingFriendlyDmg: Map<string, number>,
    allyCentroid: Vec2,
    isMultiTeamRoyale: boolean,
  ): {
    enemy: TankView;
    distance: number;
    hasDirectLos: boolean;
    canEngageNow: boolean;
    score: number;
  } | null {
    const { self, enemies, teammates, map } = obs;
    let best: {
      enemy: TankView;
      distance: number;
      hasDirectLos: boolean;
      canEngageNow: boolean;
      score: number;
    } | null = null;

    for (const e of enemies) {
      if (!e.alive) continue;
      const d = dist(self.x, self.y, e.x, e.y);
      const dToSquad = dist(allyCentroid.x, allyCentroid.y, e.x, e.y);
      const wall = raycastBulletWalls(map, self.x, self.y, e.x, e.y, self.effectiveBulletRadius);
      const hasDirectLos = !wall.blocked;

      const canSplashCover =
        self.effectiveSplashRadius > 0 &&
        wall.blocked &&
        d <= self.effectiveRange + 20 &&
        dist(wall.hitX, wall.hitY, e.x, e.y) <= self.effectiveSplashRadius + e.radius - 4;

      const canPunchBrick =
        wall.blocked &&
        wall.hitKind === 'brick' &&
        d <= Math.min(310, self.effectiveRange * 0.88) &&
        self.tankClass !== 'sniper';

      const maxEngageRange =
        self.effectiveRange * (self.tankClass === 'scout' ? 0.89 : 0.96);
      const canEngageNow =
        (hasDirectLos && d <= maxEngageRange) || canSplashCover || canPunchBrick;

      const effectiveEnemyHp = Math.max(
        0,
        e.hp + e.shield - (incomingFriendlyDmg.get(e.id) ?? 0) * 0.85,
      );

      // Prioritize the enemy closest to BOTH us and our wolfpack centroid (local superiority!)
      let score =
        760 - d * 0.44 - dToSquad * 0.28 - Math.abs(d - profile.idealRange) * 0.18;
      if (hasDirectLos && d <= maxEngageRange) score += 330;
      else if (canSplashCover) score += 280;
      else if (canPunchBrick) score += 165;
      else if (hasDirectLos) score += 120;

      if (effectiveEnemyHp <= 0.5) {
        score -= 240;
      } else {
        const shotsToKill = Math.ceil(effectiveEnemyHp / Math.max(1, self.effectiveDamage));
        if (shotsToKill <= 1) score += 290;
        else if (shotsToKill === 2) score += 145;
        score += (1 - Math.min(1, effectiveEnemyHp / Math.max(1, e.maxHp))) * 165;
      }

      if (e.tankClass === 'scout') {
        if (d < 210 || effectiveEnemyHp <= 36) {
          score += 75;
        } else if (d > 255 && self.tankClass !== 'scout') {
          score -= 40;
        }
      } else if (e.tankClass === 'sniper') {
        score += 68;
      } else if (e.tankClass === 'demolisher') {
        score += 62;
      } else if (e.tankClass === 'assault') {
        score += 48;
      } else if (e.tankClass === 'heavy') {
        score += 38;
      }

      if (d < 180) {
        // Immediately focus-delete any enemy tank diving into point-blank range!
        score += (180 - d) * 1.55;
      }

      for (const ally of teammates) {
        if (ally.alive && dist(ally.x, ally.y, e.x, e.y) < 230) {
          score += 55;
          break;
        }
      }

      // Strong coordinated focus-fire on reachable targets
      let focusedByAllies = 0;
      for (const [allyId, info] of nexus.assignments) {
        if (allyId !== self.id && info.enemyId === e.id) focusedByAllies++;
      }
      if (focusedByAllies > 0 && effectiveEnemyHp > 5 && d <= self.effectiveRange * 1.3) {
        score += Math.min(210, focusedByAllies * 105);
      }

      if (isMultiTeamRoyale) {
        let thirdPartyNear = 0;
        for (const other of enemies) {
          if (other.alive && other.teamId !== e.teamId && dist(other.x, other.y, e.x, e.y) < 380) {
            thirdPartyNear++;
          }
        }
        score -= thirdPartyNear * (canEngageNow ? 35 : 95);
      }

      const aimToEnemy = Math.atan2(e.y - self.y, e.x - self.x);
      const aimTurnCost = Math.abs(angleDiff(self.turretAngle, aimToEnemy));
      score -= aimTurnCost * 24;

      // Strongly penalize targets blocked by a friendly tank or friendly splash zone so our 5 guns
      // automatically distribute onto clear firing lanes instead of sitting in HOLD_ALLY!
      if (d > 25 && teammates.length > 0) {
        const rayX = (e.x - self.x) / d;
        const rayY = (e.y - self.y) / d;
        for (const ally of teammates) {
          if (!ally.alive) continue;
          const rx = ally.x - self.x;
          const ry = ally.y - self.y;
          const along = rx * rayX + ry * rayY;
          if (along > 0 && along < d + 12) {
            const perp = Math.hypot(rx - rayX * along, ry - rayY * along);
            if (perp <= ally.radius + self.effectiveBulletRadius + 12) {
              score -= 210;
              break;
            }
          }
          if (
            self.effectiveSplashRadius > 0 &&
            dist(ally.x, ally.y, e.x, e.y) <= self.effectiveSplashRadius + ally.radius + 14
          ) {
            score -= 240;
            break;
          }
        }
      }

      if (!best || score > best.score) {
        best = { enemy: e, distance: d, hasDirectLos, canEngageNow, score };
      }
    }

    return best;
  }

  private evaluatePowerUps(
    obs: TankObservation,
    nexus: CarbonTeamNexus,
    primaryTarget: TankView | null,
    allyCentroid: Vec2,
    enemyCentroid: Vec2,
    isMultiTeamRoyale: boolean,
  ): { item: PowerUpView; score: number } | null {
    const { self, powerUps, enemies, map } = obs;
    if (powerUps.length === 0) return null;

    const hpFrac = self.hp / Math.max(1, self.maxHp);
    const isHealthy = hpFrac >= 0.58;

    let healthyAlliesLooting = 0;
    for (const [_, claim] of nexus.lootClaims) {
      if (claim.tankId !== self.id && claim.healthy) healthyAlliesLooting++;
    }
    const maxHealthyLooters = 1; // Never split 2+ healthy tanks away from the 5-gun wolfpack!

    let best: { item: PowerUpView; score: number; eta: number } | null = null;

    for (const p of powerUps) {
      if (!p.ready && p.spawnEta > 3.0) continue;
      if (
        map.safeZone.active &&
        dist(p.x, p.y, map.safeZone.cx, map.safeZone.cy) > map.safeZone.currentRadius - 32
      ) {
        continue;
      }

      const d = dist(self.x, self.y, p.x, p.y);
      const travelTime = Math.max(p.spawnEta, d / Math.max(55, self.effectiveMoveSpeed));
      if (travelTime > (self.tankClass === 'scout' ? 6.8 : 5.4)) continue;

      if (isHealthy && healthyAlliesLooting >= maxHealthyLooters && d > 155) continue;

      const dToOurSquad = dist(p.x, p.y, allyCentroid.x, allyCentroid.y);
      const dToEnemySquad = dist(p.x, p.y, enemyCentroid.x, enemyCentroid.y);
      const contestMargin = isMultiTeamRoyale ? 35 : self.tankClass === 'scout' ? 380 : 185;
      if (d > 220 && dToOurSquad > dToEnemySquad + contestMargin) {
        continue;
      }

      let utility = 0;
      switch (p.kind) {
        case 'repair':
          if (hpFrac < 0.94) {
            utility = 1.45 + (1 - hpFrac) * 3.2;
          } else {
            const deny = enemies.some(
              (e) => e.alive && dist(e.x, e.y, p.x, p.y) < 520,
            );
            utility = deny ? 1.45 : d < 220 ? 1.05 : 0;
          }
          break;
        case 'shield':
          utility = self.shield > 35 ? 1.35 : 2.4 + (1 - hpFrac) * 0.85;
          break;
        case 'overclock':
          utility = self.overclockTimer > 3 ? 1.35 : 2.3;
          break;
        case 'ap_rounds':
          utility = self.apTimer > 3 ? 1.25 : 2.1;
          break;
        case 'turbo':
          utility = self.turboTimer > 3 ? 1.15 : 1.95;
          break;
      }

      if (self.tankClass === 'scout') utility *= 1.24;
      if (d < 175) utility *= 1.42;

      let enemyCloserCount = 0;
      for (const e of enemies) {
        if (!e.alive) continue;
        const de = dist(e.x, e.y, p.x, p.y);
        if (de < d * 0.65 && de < 185) enemyCloserCount++;
      }
      utility -= enemyCloserCount * (isMultiTeamRoyale ? 0.95 : 0.38);
      if (utility <= 0.35) continue;

      if (
        primaryTarget &&
        dist(self.x, self.y, primaryTarget.x, primaryTarget.y) < 175 &&
        isHealthy &&
        d > 180 &&
        self.tankClass !== 'scout'
      ) {
        utility *= 0.62;
      }

      const score = utility / (0.4 + travelTime * 0.3);
      const claim = nexus.lootClaims.get(p.id);
      if (claim && claim.tankId !== self.id) {
        if (claim.eta < travelTime - 0.3 || claim.score > score * 1.06) continue;
      }

      if (score > 0.54 && (!best || score > best.score)) {
        best = { item: p, score, eta: travelTime };
      }
    }

    if (best) {
      nexus.lootClaims.set(best.item.id, {
        tankId: self.id,
        eta: best.eta,
        score: best.score,
        healthy: isHealthy,
        tick: obs.tick,
      });
      return { item: best.item, score: best.score };
    }
    return null;
  }

  private followPathTo(
    obs: TankObservation,
    goal: Vec2,
    profile: ClassCombatProfile,
  ): Vec2 {
    const { self, map } = obs;

    let brickChecksum = 0;
    for (let i = 0; i < map.tiles.length; i += 7) {
      if (map.tiles[i] === 'empty') brickChecksum += i;
    }
    const mapChanged = brickChecksum !== this.lastMapBrickSample;
    this.lastMapBrickSample = brickChecksum;

    while (
      this.navPath.length > 0 &&
      dist(self.x, self.y, this.navPath[0].x, this.navPath[0].y) < map.tileSize * 0.75
    ) {
      this.navPath.shift();
    }

    const goalShifted = !this.navGoal || dist(goal.x, goal.y, this.navGoal.x, this.navGoal.y) > 70;
    if (this.navTimer <= 0 || goalShifted || mapChanged || this.navPath.length === 0) {
      const wallDmg = Math.max(0.5, self.effectiveWallDamage);
      const costFn = (kind: TileKind, _c: number, _r: number, hp: number): number => {
        switch (kind) {
          case 'road':
            return 0.72;
          case 'empty':
            return 1.0;
          case 'mud':
            return 1.65;
          case 'brick':
            return 1.15 + (Math.max(1, hp) / wallDmg) * profile.brickBreachWeight;
          case 'reinforced':
            return 1.4 + (Math.max(1, hp) / wallDmg) * profile.reinforcedBreachWeight;
          case 'steel':
          case 'water':
            return Infinity;
        }
      };

      const safeGoal = this.snapToPassableGoal(map, goal.x, goal.y, self.x, self.y);
      this.navPath = findTacticalPath(map, self.x, self.y, safeGoal.x, safeGoal.y, costFn, 1536);
      this.navGoal = { x: goal.x, y: goal.y };
      this.navTimer = 0.22;
    }

    return this.navPath[0] ?? goal;
  }

  private snapToPassableGoal(
    map: MapView,
    gx: number,
    gy: number,
    selfX: number,
    selfY: number,
  ): Vec2 {
    const tc = worldToTile(map, gx, gy);
    if (isPassableTile(getTileAt(map, tc.col, tc.row))) {
      return { x: gx, y: gy };
    }
    for (let rad = 1; rad <= 8; rad++) {
      let bestPt: Vec2 | null = null;
      let bestCost = Infinity;
      for (let dr = -rad; dr <= rad; dr++) {
        for (let dc = -rad; dc <= rad; dc++) {
          if (Math.abs(dr) !== rad && Math.abs(dc) !== rad) continue;
          const c = tc.col + dc;
          const r = tc.row + dr;
          if (!isPassableTile(getTileAt(map, c, r))) continue;
          const pt = tileCenter(map, c, r);
          const cost = dist(gx, gy, pt.x, pt.y) * 1.6 + dist(selfX, selfY, pt.x, pt.y) * 0.35;
          if (cost < bestCost) {
            bestCost = cost;
            bestPt = pt;
          }
        }
      }
      if (bestPt) return bestPt;
    }
    return { x: gx, y: gy };
  }

  private findImmediateBreachTile(map: MapView): Vec2 | null {
    for (let i = 0; i < Math.min(2, this.navPath.length); i++) {
      const wp = this.navPath[i];
      const tc = worldToTile(map, wp.x, wp.y);
      if (isDestructibleTile(getTileAt(map, tc.col, tc.row))) {
        return wp;
      }
    }
    return null;
  }

  private findNearbyCoverShadow(self: SelfTankView, threat: TankView, map: MapView): Vec2 | null {
    const sc = worldToTile(map, self.x, self.y);
    let bestPt: Vec2 | null = null;
    let bestDist = Infinity;

    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        const c = sc.col + dc;
        const r = sc.row + dr;
        const kind = getTileAt(map, c, r);
        if (!isBulletBlockingTile(kind)) continue;
        const center = tileCenter(map, c, r);
        const awayFromThreat = normalize(center.x - threat.x, center.y - threat.y);
        const shadowX = center.x + awayFromThreat.x * (map.tileSize * 0.75 + self.radius + 4);
        const shadowY = center.y + awayFromThreat.y * (map.tileSize * 0.75 + self.radius + 4);
        if (!isCircleWalkable(map, shadowX, shadowY, self.radius + 1)) continue;
        const d = dist(self.x, self.y, shadowX, shadowY);
        if (d < 82 && d < bestDist) {
          bestDist = d;
          bestPt = { x: shadowX, y: shadowY };
        }
      }
    }
    return bestPt;
  }

  private solveWeaponControl(
    obs: TankObservation,
    nexus: CarbonTeamNexus,
    target: TankView | null,
    hasDirectLos: boolean,
    breachTarget: Vec2 | null,
  ): {
    aimAngle: number;
    aimPoint?: Vec2;
    fire: boolean;
    friendlyBlocked: boolean;
    blockingAlly: TankView | null;
    modeOverride?: string;
  } {
    const { self, enemies, map } = obs;

    if (target) {
      const ensemble = this.solveAdaptiveEnsembleIntercept(obs, target, nexus);
      const interceptRay = raycastBulletWalls(
        map,
        self.x,
        self.y,
        ensemble.point.x,
        ensemble.point.y,
        self.effectiveBulletRadius,
      );

      let chosenAim: Vec2 | null = null;
      let splashMode = false;

      // Demolisher proactive wall-splash: walls cannot VO-dodge! If an evasive target hugs a wall
      // within 46px, detonate our shell directly on that adjacent wall for guaranteed AoE damage!
      const ev = nexus.evasionByTeam.get(target.teamId);
      let bestHits = 0;
      if (ev) {
        for (let i = 0; i < NUM_PREDICTORS; i++) {
          if (ev.hitsByModel[i] > bestHits) bestHits = ev.hitsByModel[i];
        }
      }
      const targetIsEvasive = ev !== undefined && ev.probes >= 7 && bestHits / ev.probes < 0.13;
      if (
        self.effectiveSplashRadius > 0 &&
        targetIsEvasive &&
        dist(self.x, self.y, target.x, target.y) > 145
      ) {
        const splashPt = this.findSplashWallShot(self, target, ensemble.point, map);
        if (splashPt && dist(splashPt.x, splashPt.y, target.x, target.y) <= self.effectiveSplashRadius * 0.78 + target.radius) {
          chosenAim = splashPt;
          splashMode = true;
        }
      }

      const maxFireDist =
        self.effectiveRange * (self.tankClass === 'scout' ? 0.9 : 0.97);
      if (!chosenAim) {
        if (
          !interceptRay.blocked &&
          dist(self.x, self.y, ensemble.point.x, ensemble.point.y) <= maxFireDist
        ) {
          chosenAim = ensemble.point;
        } else if (hasDirectLos && dist(self.x, self.y, target.x, target.y) <= maxFireDist) {
          chosenAim = { x: target.x, y: target.y };
        } else if (self.effectiveSplashRadius > 0) {
          const splashPt = this.findSplashWallShot(self, target, ensemble.point, map);
          if (splashPt) {
            chosenAim = splashPt;
            splashMode = true;
          }
        }
      }

      if (
        !chosenAim &&
        interceptRay.blocked &&
        (interceptRay.hitKind === 'brick' ||
          (isDestructibleTile(interceptRay.hitKind) && self.effectiveWallDamage >= 2.0)) &&
        self.tankClass !== 'sniper' &&
        dist(self.x, self.y, target.x, target.y) <= Math.min(325, self.effectiveRange * 0.88)
      ) {
        chosenAim = ensemble.point;
      }

      if (chosenAim) {
        const aimAngle = Math.atan2(chosenAim.y - self.y, chosenAim.x - self.x);
        const targetDist = Math.max(20, dist(self.x, self.y, chosenAim.x, chosenAim.y));

        const maxTurnStep = self.effectiveTurretTurnSpeed * obs.dt;
        const rawDiff = angleDiff(self.turretAngle, aimAngle);
        const firedAngle =
          Math.abs(rawDiff) <= maxTurnStep
            ? wrapAngle(aimAngle)
            : wrapAngle(self.turretAngle + Math.sign(rawDiff) * maxTurnStep);

        const hitRadius = splashMode
          ? Math.max(16, self.effectiveSplashRadius * 0.38)
          : (target.radius + self.effectiveBulletRadius) * 0.96;
        const postTurnGate = Math.max(0.022, Math.min(0.135, Math.atan2(hitRadius, targetDist)));

        // Trigger fires if barrel aligns with chosenAim OR (against juking enemies while slewing)
        // sweeps directly across their macro oscillation center (allAngles[3]) or mid-lead (allAngles[1])!
        const alignedChosen = Math.abs(angleDiff(firedAngle, aimAngle)) <= postTurnGate;
        const alignedSweep =
          !splashMode &&
          targetIsEvasive &&
          targetDist <= maxFireDist &&
          (Math.abs(angleDiff(firedAngle, ensemble.allAngles[3])) <= postTurnGate * 0.85 ||
            Math.abs(angleDiff(firedAngle, ensemble.allAngles[1])) <= postTurnGate * 0.85);

        if (alignedChosen || alignedSweep) {
          const muzzleEndX = self.x + Math.cos(firedAngle) * targetDist;
          const muzzleEndY = self.y + Math.sin(firedAngle) * targetDist;
          const actualWall = raycastBulletWalls(
            map,
            self.x,
            self.y,
            muzzleEndX,
            muzzleEndY,
            self.effectiveBulletRadius,
          );
          const validImpact =
            !actualWall.blocked ||
            (splashMode &&
              dist(actualWall.hitX, actualWall.hitY, target.x, target.y) <=
                self.effectiveSplashRadius + target.radius - 2) ||
            (actualWall.hitKind === 'brick' && self.tankClass !== 'sniper') ||
            (isDestructibleTile(actualWall.hitKind) && self.effectiveWallDamage >= 2.0);

          if (validImpact) {
            const safety = this.verifyStrictAllySafety(obs, firedAngle, self.effectiveRange);
            if (!safety.safe) {
              // Before idling in HOLD_ALLY, check if any other visible enemy has a clear unblocked shot!
              for (const alt of enemies) {
                if (!alt.alive || alt.id === target.id) continue;
                const dAlt = dist(self.x, self.y, alt.x, alt.y);
                if (dAlt > maxFireDist) continue;
                const altEns = this.solveAdaptiveEnsembleIntercept(obs, alt, nexus);
                const wAlt = raycastBulletWalls(
                  map,
                  self.x,
                  self.y,
                  altEns.point.x,
                  altEns.point.y,
                  self.effectiveBulletRadius,
                );
                if (wAlt.blocked) continue;
                const altRaw = angleDiff(self.turretAngle, altEns.angle);
                const altFired =
                  Math.abs(altRaw) <= maxTurnStep
                    ? wrapAngle(altEns.angle)
                    : wrapAngle(self.turretAngle + Math.sign(altRaw) * maxTurnStep);
                if (!this.verifyStrictAllySafety(obs, altFired, self.effectiveRange).safe) continue;
                const altGate = Math.max(
                  0.02,
                  Math.atan2((alt.radius + self.effectiveBulletRadius) * 0.9, Math.max(30, dAlt)),
                );
                const canFireAlt = Math.abs(angleDiff(altFired, altEns.angle)) <= altGate;
                if (canFireAlt) {
                  this.lastPlannedHypotheses = {
                    targetId: alt.id,
                    targetTeamId: alt.teamId,
                    flightTime: altEns.flightTime,
                    hitRadius: alt.radius + self.effectiveBulletRadius,
                    angles: altEns.allAngles,
                  };
                }
                return {
                  aimAngle: altEns.angle,
                  aimPoint: altEns.point,
                  fire: canFireAlt,
                  friendlyBlocked: false,
                  blockingAlly: safety.blockingAlly,
                };
              }
              return {
                aimAngle,
                aimPoint: chosenAim,
                fire: false,
                friendlyBlocked: true,
                blockingAlly: safety.blockingAlly,
                modeOverride: 'HOLD_ALLY',
              };
            }
            if (!splashMode) {
              this.lastPlannedHypotheses = {
                targetId: target.id,
                targetTeamId: target.teamId,
                flightTime: ensemble.flightTime,
                hitRadius: target.radius + self.effectiveBulletRadius,
                angles: ensemble.allAngles,
              };
            }
            return {
              aimAngle,
              aimPoint: chosenAim,
              fire: true,
              friendlyBlocked: false,
              blockingAlly: null,
              modeOverride: splashMode ? 'SPLASH' : self.tankClass === 'sniper' ? 'SNIPE' : undefined,
            };
          }
        }

        // Opportunistic Snap-Shot onto secondary crossing enemies while turret slews
        if (self.fireCooldown <= 0) {
          for (const other of enemies) {
            if (!other.alive || other.id === target.id) continue;
            const dOther = dist(self.x, self.y, other.x, other.y);
            if (dOther > self.effectiveRange * 0.94) continue;
            const otherEns = this.solveAdaptiveEnsembleIntercept(obs, other, nexus);
            const errOther = Math.abs(angleDiff(firedAngle, otherEns.angle));
            const gateOther = Math.atan2(
              (other.radius + self.effectiveBulletRadius) * 0.85,
              Math.max(36, dOther),
            );
            if (errOther <= gateOther) {
              const wOther = raycastBulletWalls(
                map,
                self.x,
                self.y,
                otherEns.point.x,
                otherEns.point.y,
                self.effectiveBulletRadius,
              );
              if (!wOther.blocked && this.verifyStrictAllySafety(obs, firedAngle, self.effectiveRange).safe) {
                return {
                  aimAngle,
                  aimPoint: chosenAim,
                  fire: true,
                  friendlyBlocked: false,
                  blockingAlly: null,
                };
              }
            }
          }
        }

        return {
          aimAngle,
          aimPoint: chosenAim,
          fire: false,
          friendlyBlocked: false,
          blockingAlly: null,
        };
      }
    }

    if (breachTarget) {
      const bDist = dist(self.x, self.y, breachTarget.x, breachTarget.y);
      if (bDist <= Math.min(250, self.effectiveRange * 0.85)) {
        const aimAngle = Math.atan2(breachTarget.y - self.y, breachTarget.x - self.x);
        const maxTurnStep = self.effectiveTurretTurnSpeed * obs.dt;
        const rawDiff = angleDiff(self.turretAngle, aimAngle);
        const firedAngle =
          Math.abs(rawDiff) <= maxTurnStep
            ? wrapAngle(aimAngle)
            : wrapAngle(self.turretAngle + Math.sign(rawDiff) * maxTurnStep);

        if (Math.abs(angleDiff(firedAngle, aimAngle)) <= 0.1) {
          const safety = this.verifyStrictAllySafety(obs, firedAngle, self.effectiveRange);
          if (!safety.safe) {
            return {
              aimAngle,
              aimPoint: breachTarget,
              fire: false,
              friendlyBlocked: true,
              blockingAlly: safety.blockingAlly,
              modeOverride: 'HOLD_ALLY',
            };
          }
          return {
            aimAngle,
            aimPoint: breachTarget,
            fire: true,
            friendlyBlocked: false,
            blockingAlly: null,
            modeOverride: 'BREACH',
          };
        }
        return {
          aimAngle,
          aimPoint: breachTarget,
          fire: false,
          friendlyBlocked: false,
          blockingAlly: null,
          modeOverride: 'BREACH',
        };
      }
    }

    if (target) {
      const ensemble = this.solveAdaptiveEnsembleIntercept(obs, target, nexus);
      return {
        aimAngle: ensemble.angle,
        aimPoint: ensemble.point,
        fire: false,
        friendlyBlocked: false,
        blockingAlly: null,
      };
    }

    return {
      aimAngle: self.turretAngle,
      fire: false,
      friendlyBlocked: false,
      blockingAlly: null,
    };
  }

  private findSplashWallShot(
    self: SelfTankView,
    target: TankView,
    intercept: Vec2,
    map: MapView,
  ): Vec2 | null {
    const baseAngle = Math.atan2(intercept.y - self.y, intercept.x - self.x);
    const maxSplashReach = self.effectiveSplashRadius + target.radius - 5;
    const offsets = [0, 0.08, -0.08, 0.16, -0.16, 0.25, -0.25];

    let bestPt: Vec2 | null = null;
    let bestDist = Infinity;

    for (const off of offsets) {
      const a = baseAngle + off;
      const rx = self.x + Math.cos(a) * self.effectiveRange;
      const ry = self.y + Math.sin(a) * self.effectiveRange;
      const hit = raycastBulletWalls(map, self.x, self.y, rx, ry, self.effectiveBulletRadius);
      if (!hit.blocked) continue;
      if (hit.distance < self.effectiveSplashRadius + self.radius + 12) continue;

      const dPred = Math.min(
        dist(hit.hitX, hit.hitY, intercept.x, intercept.y),
        dist(hit.hitX, hit.hitY, target.x, target.y),
      );
      if (dPred <= maxSplashReach && dPred < bestDist) {
        bestDist = dPred;
        bestPt = { x: hit.hitX, y: hit.hitY };
      }
    }
    return bestPt;
  }

  private verifyStrictAllySafety(
    obs: TankObservation,
    fireAngle: number,
    maxRange: number,
  ): { safe: boolean; blockingAlly: TankView | null } {
    const { self, teammates, enemies, map } = obs;
    if (teammates.length === 0) return { safe: true, blockingAlly: null };

    const corridorCheck = checkFriendlyFireRisk(
      self.x,
      self.y,
      fireAngle,
      self.effectiveBulletSpeed,
      self.effectiveBulletRadius,
      maxRange,
      0,
      teammates,
      map,
      7,
      true,
    );
    if (corridorCheck.unsafe) {
      return { safe: false, blockingAlly: corridorCheck.blockingAlly };
    }

    const dx = Math.cos(fireAngle);
    const dy = Math.sin(fireAngle);
    const bSpeed = Math.max(120, self.effectiveBulletSpeed);
    const wallRay = raycastBulletWalls(
      map,
      self.x,
      self.y,
      self.x + dx * maxRange,
      self.y + dy * maxRange,
      self.effectiveBulletRadius,
    );
    let stopDist = wallRay.blocked ? wallRay.distance : maxRange;
    let explodesAtStop = wallRay.blocked && self.effectiveSplashRadius > 0;

    for (const e of enemies) {
      if (!e.alive) continue;
      const rvx = dx * bSpeed - e.vx;
      const rvy = dy * bSpeed - e.vy;
      const rvSq = rvx * rvx + rvy * rvy;
      if (rvSq <= 1) continue;
      const tHit = Math.max(
        0,
        Math.min(stopDist / bSpeed, ((e.x - self.x) * rvx + (e.y - self.y) * rvy) / rvSq),
      );
      const travel = tHit * bSpeed;
      if (travel <= 4 || travel >= stopDist) continue;
      const bx = self.x + dx * travel;
      const by = self.y + dy * travel;
      const ex = e.x + e.vx * tHit;
      const ey = e.y + e.vy * tHit;
      if (Math.hypot(ex - bx, ey - by) <= e.radius + self.effectiveBulletRadius + 8) {
        stopDist = travel;
        explodesAtStop = self.effectiveSplashRadius > 0;
      }
    }

    const maxT = stopDist / bSpeed;
    const stopX = self.x + dx * stopDist;
    const stopY = self.y + dy * stopDist;

    for (const ally of teammates) {
      if (!ally.alive) continue;

      const rvx = dx * bSpeed - ally.vx;
      const rvy = dy * bSpeed - ally.vy;
      const rvSq = rvx * rvx + rvy * rvy;
      if (rvSq > 1) {
        const tStar = Math.max(
          0,
          Math.min(maxT, ((ally.x - self.x) * rvx + (ally.y - self.y) * rvy) / rvSq),
        );
        const bx = self.x + dx * bSpeed * tStar;
        const by = self.y + dy * bSpeed * tStar;
        const ax = ally.x + ally.vx * tStar;
        const ay = ally.y + ally.vy * tStar;
        const accelPad = Math.min(14, tStar * 18);
        if (Math.hypot(ax - bx, ay - by) <= ally.radius + self.effectiveBulletRadius + 6 + accelPad) {
          return { safe: false, blockingAlly: ally };
        }
      }

      if (explodesAtStop) {
        const axStop = ally.x + ally.vx * maxT;
        const ayStop = ally.y + ally.vy * maxT;
        const exactBlastR = self.effectiveSplashRadius + ally.radius;
        if (
          dist(ally.x, ally.y, stopX, stopY) <= exactBlastR + 12 ||
          dist(axStop, ayStop, stopX, stopY) <= exactBlastR + 16 + Math.min(22, maxT * 24)
        ) {
          return { safe: false, blockingAlly: ally };
        }
      }
    }

    return { safe: true, blockingAlly: null };
  }

  private optimizeMovementVelocity(
    obs: TankObservation,
    profile: ClassCombatProfile,
    nexus: CarbonTeamNexus,
    bullets: ReadonlyArray<PreparedBullet>,
    muzzles: ReadonlyArray<MuzzleHazard>,
    primaryTarget: TankView | null,
    inDirectCombatMode: boolean,
    isLootingMode: boolean,
    isZoneEscapeMode: boolean,
    radialBlockedByObstacle: boolean,
    navWaypoint: Vec2 | null,
    breachTarget: Vec2 | null,
    coverShadow: Vec2 | null,
    blockingAlly: TankView | null,
    allyCentroid: Vec2,
    aliveAllyCount: number,
    isMultiTeamRoyale: boolean,
    enemyTeamCount: number,
  ): { vel: Vec2; evadingThreats: string[] } {
    const { self, teammates, enemies, map } = obs;
    const curTile = getTileAt(map, Math.floor(self.x / map.tileSize), Math.floor(self.y / map.tileSize));
    const terrainMult =
      curTile === 'road'
        ? obs.rules.balance.terrain.roadSpeedMult
        : curTile === 'mud'
          ? obs.rules.balance.terrain.mudSpeedMult
          : 1.0;
    const speed = self.effectiveMoveSpeed * terrainMult;

    const evadingThreats: string[] = [];
    for (const pb of bullets) {
      const b = pb.bullet;
      const rvx = b.vx - self.vx;
      const rvy = b.vy - self.vy;
      const rvSq = rvx * rvx + rvy * rvy;
      const t =
        rvSq > 1
          ? Math.max(0, Math.min(pb.maxFreeTime, -((b.x - self.x) * rvx + (b.y - self.y) * rvy) / rvSq))
          : 0;
      const cx = b.x + b.vx * t - (self.x + self.vx * t);
      const cy = b.y + b.vy * t - (self.y + self.vy * t);
      if (Math.hypot(cx, cy) < pb.softRadius) {
        evadingThreats.push(b.id);
      } else if (
        pb.wallBlastTime > 0 &&
        dist(
          self.x + self.vx * pb.wallBlastTime,
          self.y + self.vy * pb.wallBlastTime,
          pb.wallBlastX,
          pb.wallBlastY,
        ) <
          pb.wallBlastRadius + 14
      ) {
        evadingThreats.push(b.id);
      }
    }

    const navDir = navWaypoint ? normalize(navWaypoint.x - self.x, navWaypoint.y - self.y) : null;

    const allyAnglesOnTarget: number[] = [];
    if (primaryTarget) {
      for (const [aid, info] of nexus.assignments) {
        if (aid !== self.id && info.enemyId === primaryTarget.id) {
          allyAnglesOnTarget.push(info.attackAngle);
        }
      }
    }

    const selfBorderMargin = Math.min(
      self.x,
      map.width - self.x,
      self.y,
      map.height - self.y,
    );

    if (primaryTarget && inDirectCombatMode && this.orbitFlipCooldown <= 0) {
      const toE = normalize(primaryTarget.x - self.x, primaryTarget.y - self.y);
      const sideX = self.x + -toE.y * this.orbitSign * (self.radius + 36);
      const sideY = self.y + toE.x * this.orbitSign * (self.radius + 36);
      const hitsMapEdge =
        sideX < 64 || sideX > map.width - 64 || sideY < 64 || sideY > map.height - 64;
      if (hitsMapEdge || !isCircleWalkable(map, sideX, sideY, self.radius)) {
        this.orbitSign *= -1;
        this.orbitFlipCooldown = 0.9;
      }
    }

    // Multi-Team Royale anti-pinch escape direction away from third-party teams
    let royaleThirdPartyPullX = 0;
    let royaleThirdPartyPullY = 0;
    if (isMultiTeamRoyale) {
      for (const e of enemies) {
        if (!e.alive) continue;
        if (primaryTarget && e.teamId === primaryTarget.teamId) continue;
        const d = dist(self.x, self.y, e.x, e.y);
        if (d > 1 && d < 620) {
          const w = (620 - d) / 620;
          royaleThirdPartyPullX += ((self.x - e.x) / d) * w;
          royaleThirdPartyPullY += ((self.y - e.y) / d) * w;
        }
      }
    }
    const royaleEscapeDir =
      Math.hypot(royaleThirdPartyPullX, royaleThirdPartyPullY) > 0.05
        ? normalize(royaleThirdPartyPullX, royaleThirdPartyPullY)
        : null;

    const rolloutHorizon = ROLLOUT_STEPS * ROLLOUT_DT; // 0.72s

    let bestVel: Vec2 = { x: 0, y: 0 };
    let bestScore = -Infinity;

    this.simX[0] = self.x;
    this.simY[0] = self.y;

    for (const cand of CANDIDATE_VELS) {
      const isStop = cand.speedFrac === 0;
      const vx = cand.x * speed;
      const vy = cand.y * speed;
      const unitX = isStop ? 0 : cand.x / cand.speedFrac;
      const unitY = isStop ? 0 : cand.y / cand.speedFrac;

      let score = 0;

      // 1. Simulate exact wall-clamped trajectory over 8 steps (0.72s)
      let px = self.x;
      let py = self.y;
      let hitWallStep = -1;

      for (let s = 1; s <= ROLLOUT_STEPS; s++) {
        if (!isStop) {
          const nx = px + vx * ROLLOUT_DT;
          const ny = py + vy * ROLLOUT_DT;
          if (isCircleWalkable(map, nx, ny, self.radius + 0.8)) {
            px = nx;
            py = ny;
          } else {
            if (hitWallStep < 0) hitWallStep = s;
            if (isCircleWalkable(map, nx, py, self.radius + 0.8)) {
              px = nx;
            } else if (isCircleWalkable(map, px, ny, self.radius + 0.8)) {
              py = ny;
            }
          }
        }
        this.simX[s] = px;
        this.simY[s] = py;
      }

      if (hitWallStep === 1) score -= 460;
      else if (hitWallStep === 2) score -= 175;
      else if (hitWallStep === 3) score -= 70;
      else if (hitWallStep === 4) score -= 28;

      const p1x = this.simX[2]; // t = 0.18s
      const p1y = this.simY[2];
      const p2x = this.simX[3]; // t = 0.27s
      const p2y = this.simY[3];
      const p3x = this.simX[5]; // t = 0.45s
      const p3y = this.simY[5];
      const endX = this.simX[ROLLOUT_STEPS]; // t = 0.72s
      const endY = this.simY[ROLLOUT_STEPS];
      const tailVx = (endX - this.simX[ROLLOUT_STEPS - 1]) / ROLLOUT_DT;
      const tailVy = (endY - this.simY[ROLLOUT_STEPS - 1]) / ROLLOUT_DT;

      // 2. Exact wall-clamped sub-step bullet avoidance + 1.35s long-horizon tail!
      for (const pb of bullets) {
        const b = pb.bullet;
        let worstClearance = Infinity;
        let worstTime = MAX_BULLET_HORIZON;

        const activeSteps = Math.min(ROLLOUT_STEPS, Math.ceil(pb.maxFreeTime / ROLLOUT_DT));
        for (let s = 1; s <= activeSteps; s++) {
          const t0 = (s - 1) * ROLLOUT_DT;
          const t1 = Math.min(s * ROLLOUT_DT, pb.maxFreeTime);
          if (t1 <= t0) break;
          const dSeg = segmentBulletMinDist(
            this.simX[s - 1],
            this.simY[s - 1],
            this.simX[s],
            this.simY[s],
            t0,
            t1,
            b.x,
            b.y,
            b.vx,
            b.vy,
          );
          if (dSeg < worstClearance) {
            worstClearance = dSeg;
            worstTime = (t0 + t1) * 0.5;
          }
        }

        // Long-horizon tail [0.72s, min(1.35s, pb.maxFreeTime)] for Sniper/Assault crossfires
        if (pb.maxFreeTime > rolloutHorizon) {
          const tEnd = Math.min(MAX_BULLET_HORIZON, pb.maxFreeTime);
          const dtTail = tEnd - rolloutHorizon;
          const tailEnd = advanceClamped(map, endX, endY, tailVx, tailVy, self.radius, dtTail);
          const dTail = segmentBulletMinDist(
            endX,
            endY,
            tailEnd.x,
            tailEnd.y,
            rolloutHorizon,
            tEnd,
            b.x,
            b.y,
            b.vx,
            b.vy,
          );
          if (dTail < worstClearance) {
            worstClearance = dTail;
            worstTime = (rolloutHorizon + tEnd) * 0.5;
          }
        }

        if (worstClearance < pb.hitRadius) {
          const pen = (pb.hitRadius - worstClearance) / pb.hitRadius;
          score -= (pb.lethalWeight * (1 + pen * 1.25)) / (0.08 + worstTime);
        } else if (worstClearance < pb.softRadius) {
          const ratio = (pb.softRadius - worstClearance) / (pb.softRadius - pb.hitRadius);
          score -= (ratio * 195) / (0.14 + worstTime);
        }

        if (pb.wallBlastTime >= 0 && pb.wallBlastTime <= rolloutHorizon) {
          const blastStep = Math.min(ROLLOUT_STEPS, Math.max(0, Math.round(pb.wallBlastTime / ROLLOUT_DT)));
          const blastDist = dist(
            this.simX[blastStep],
            this.simY[blastStep],
            pb.wallBlastX,
            pb.wallBlastY,
          );
          if (blastDist < pb.wallBlastRadius) {
            score -= (pb.lethalWeight * 0.95) / (0.11 + pb.wallBlastTime);
          } else if (blastDist < pb.wallBlastRadius + 18) {
            score -= 115 / (0.16 + pb.wallBlastTime);
          }
        }
      }

      // 3. Imminent enemy barrel pre-juke
      for (const mh of muzzles) {
        const rx = p2x - mh.x;
        const ry = p2y - mh.y;
        const along = rx * mh.dirX + ry * mh.dirY;
        if (along > 0 && along < mh.range) {
          const perp = Math.hypot(rx - mh.dirX * along, ry - mh.dirY * along);
          const dangerCorridor = self.radius + 14;
          if (perp < dangerCorridor) {
            score -= mh.weight * (1 - perp / dangerCorridor);
          }
        }
      }

      // 4. Safe Zone survival (canal/bridge-aware!) + Map Border Anti-Cornering Repulsion
      if (map.safeZone.enabled) {
        const warnActive = map.safeZone.active || obs.elapsedTime >= map.safeZone.startTime - 8;
        if (warnActive) {
          if (isZoneEscapeMode && radialBlockedByObstacle && navDir) {
            // Water canal or steel labyrinth blocks radial center pull: follow A* bridge path!
            if (!isStop) {
              score += (unitX * navDir.x + unitY * navDir.y) * (150 + 95 * cand.speedFrac);
            } else {
              score -= 95;
            }
          } else {
            const dZone = dist(p3x, p3y, map.safeZone.cx, map.safeZone.cy);
            const hardEdge = map.safeZone.currentRadius - self.radius - 8;
            const softEdge = map.safeZone.currentRadius - 68;
            if (map.safeZone.active && dZone > hardEdge) {
              score -= 600 + (dZone - hardEdge) * 24;
            } else if (dZone > softEdge) {
              score -= (dZone - softEdge) * 6.5;
            }
          }
        }
      }

      // Never back ourselves into outer map borders / corners where wolfpacks pin & execute us!
      if (inDirectCombatMode || !navDir) {
        const mx = Math.min(p3x, map.width - p3x);
        const my = Math.min(p3y, map.height - p3y);
        if (mx < 68) score -= 360 + (68 - mx) * 5;
        else if (mx < 140) score -= (140 - mx) * 1.85;
        if (my < 68) score -= 360 + (68 - my) * 5;
        else if (my < 140) score -= (140 - my) * 1.85;
        if (mx < 170 && my < 170) {
          score -= (340 - (mx + my)) * 0.95;
        }
      }

      // 5. Tactical Movement Objective
      if (breachTarget && dist(self.x, self.y, breachTarget.x, breachTarget.y) < 68 && !inDirectCombatMode) {
        const dB = dist(p2x, p2y, breachTarget.x, breachTarget.y);
        score -= Math.abs(dB - 54) * 1.4;
      } else if (navDir && !inDirectCombatMode) {
        if (!isStop) {
          score += (unitX * navDir.x + unitY * navDir.y) * (62 + 34 * cand.speedFrac);
        } else {
          score -= 36;
        }
      } else if (primaryTarget && inDirectCombatMode) {
        const curDist = dist(self.x, self.y, primaryTarget.x, primaryTarget.y);
        const nextDist = dist(p2x, p2y, primaryTarget.x, primaryTarget.y);
        const hpRatio = (self.hp + self.shield * 0.7) / Math.max(1, self.maxHp);

        let desiredDist = profile.idealRange + this.radialPhase * 22;
        if (self.fireCooldown > self.maxFireCooldown * 0.45) {
          desiredDist += profile.retreatReloadBias * 64;
        }
        if (hpRatio < 0.4 && self.tankClass !== 'heavy') {
          desiredDist = Math.max(desiredDist, profile.maxRange * 0.88);
        }
        if (enemyTeamCount >= 3) {
          desiredDist = Math.max(desiredDist, profile.idealRange * 1.2);
        }

        score += (Math.abs(curDist - desiredDist) - Math.abs(nextDist - desiredDist)) * 1.42;
        if (nextDist < profile.minRange * 0.8) {
          score -= (profile.minRange * 0.8 - nextDist) * 1.25;
        }

        if (coverShadow && self.fireCooldown > 0.28) {
          const curCov = dist(self.x, self.y, coverShadow.x, coverShadow.y);
          const nextCov = dist(p2x, p2y, coverShadow.x, coverShadow.y);
          score += ((curCov - nextCov) / Math.max(1, speed * 0.27)) * profile.reloadCoverWeight;
        }

        if (!isStop) {
          const toE = normalize(primaryTarget.x - self.x, primaryTarget.y - self.y);
          const tangX = -toE.y * this.orbitSign;
          const tangY = toE.x * this.orbitSign;
          // Curve faster tangentially when near a map border to sweep out into open space!
          const orbitWeight = selfBorderMargin < 155 ? 76 : 48;
          score += (unitX * tangX + unitY * tangY) * orbitWeight * (0.45 + 0.55 * cand.speedFrac);

          if (allyAnglesOnTarget.length > 0) {
            const myNewAngle = Math.atan2(p3y - primaryTarget.y, p3x - primaryTarget.x);
            for (const allyAng of allyAnglesOnTarget) {
              const sep = Math.abs(angleDiff(allyAng, myNewAngle));
              score += (1 - Math.abs(sep - 1.1) / 1.1) * 32;
            }
          }
        } else {
          score -= 26;
        }
      }

      // 6. Battle Royale Anti-Sandwich & Perimeter Positioning
      if (royaleEscapeDir && !isStop) {
        const weight = enemyTeamCount >= 3 ? 46 : 26;
        score += (unitX * royaleEscapeDir.x + unitY * royaleEscapeDir.y) * weight * cand.speedFrac;
      }

      const personalSpace =
        self.tankClass === 'sniper'
          ? 230
          : self.tankClass === 'heavy' || self.tankClass === 'demolisher'
            ? 148
            : self.tankClass === 'assault'
              ? 135
              : 100;
      for (const e of enemies) {
        if (!e.alive) continue;
        if (dist(p1x, p1y, e.x, e.y) < self.radius + e.radius + 8) {
          score -= 190;
        }
        const dENow = dist(self.x, self.y, e.x, e.y);
        const dENext = dist(p2x, p2y, e.x, e.y);
        if (dENow < personalSpace || dENext < personalSpace) {
          const urgency = 1 + Math.max(0, (personalSpace - dENext) / personalSpace) * 1.4;
          score += (dENext - dENow) * 1.85 * urgency;
        }
      }

      // 7. Wolfpack Cohesion (active in BOTH 5v5 duels and Multi-Team Royales, paused during quick crate pickup!)
      if (aliveAllyCount >= 2 && !isLootingMode) {
        const dSquadNow = dist(self.x, self.y, allyCentroid.x, allyCentroid.y);
        const dSquadNext = dist(p3x, p3y, allyCentroid.x, allyCentroid.y);
        const maxPackRadius = isMultiTeamRoyale
          ? 265
          : self.tankClass === 'sniper'
            ? 175
            : 152;
        if (dSquadNext > maxPackRadius) {
          score += (dSquadNow - dSquadNext) * 0.85 - (dSquadNext - maxPackRadius) * 0.28;
        }
      }

      for (const ally of teammates) {
        if (!ally.alive) continue;
        const d1 = dist(p1x, p1y, ally.x, ally.y);
        const d2 = dist(p2x, p2y, ally.x, ally.y);
        if (d1 < self.radius + ally.radius + 5) score -= 185;
        if (d2 < 62) score -= (62 - d2) * 1.1;

        if (ally.fireCooldown < 0.3 && dist(self.x, self.y, ally.x, ally.y) < 245) {
          const adx = Math.cos(ally.turretAngle);
          const ady = Math.sin(ally.turretAngle);
          const rx = p2x - ally.x;
          const ry = p2y - ally.y;
          const along = rx * adx + ry * ady;
          if (along > 0 && along < 235) {
            const perp = Math.hypot(rx - adx * along, ry - ady * along);
            if (perp < self.radius + 14) {
              score -= 110;
            }
          }
        }
      }

      // 8. Step clear when blocking teammate blocks our shot
      if (blockingAlly && !isStop) {
        const aimDirX = Math.cos(self.turretAngle);
        const aimDirY = Math.sin(self.turretAngle);
        const cross = aimDirX * (blockingAlly.y - self.y) - aimDirY * (blockingAlly.x - self.x);
        const clearSide = cross >= 0 ? -1 : 1;
        const stepX = -aimDirY * clearSide;
        const stepY = aimDirX * clearSide;
        score += (unitX * stepX + unitY * stepY) * 105;
      }

      // 9. Terrain preference & velocity smoothness
      if (!isStop) {
        const tc = worldToTile(map, p2x, p2y);
        const tileKind = getTileAt(map, tc.col, tc.row);
        if (tileKind === 'road') score += 16;
        else if (tileKind === 'mud') score -= 24;
        else if (!isPassableTile(tileKind)) score -= 80;

        score += (cand.x * this.lastMove.x + cand.y * this.lastMove.y) * 13;
        if (cand.speedFrac === 1.0 && evadingThreats.length === 0) {
          score += 5;
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestVel = { x: cand.x, y: cand.y };
      }
    }

    return { vel: bestVel, evadingThreats };
  }
}

export const carbonBotAlgorithm: TankAlgorithm = {
  meta: {
    id: 'carbon',
    name: 'Carbon 坦克',
    shortLabel: 'CARB',
    version: '2.0.0',
    author: 'Carbon',
    description:
      '速度障碍物轨迹寻优 v2：变速墙体滑动物理推演避险、无偏运动学自学习+双弹剪刀差预判、狼群集火与多队反包夹。',
    badgeColor: '#f59e0b',
  },
  createController(ctx) {
    return new CarbonTankController(ctx);
  },
};
