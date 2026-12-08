import {
  FIXED_DT,
  MATCH_HARD_TIMEOUT,
  POWERUP_ORDER,
  POWERUP_RADIUS,
  TANK_CLASS_ORDER,
  cloneBalanceConfig,
} from './balance';
import { MapGrid, isTileSolidForTank } from './mapGrid';
import {
  computeTeamSpawnPositions,
  generateMap,
  getSpawnAnchorIndices,
  type MapDefinition,
} from './maps';
import {
  buildSharedFrameViews,
  buildTankObservation,
  computeEffectiveTankStats,
} from './observation';
import { SeededRng } from './rng';
import type {
  BalanceConfig,
  BulletEntity,
  GameEvent,
  GameSnapshot,
  KillFeedEntry,
  MatchConfig,
  MatchPhase,
  PowerUpEntity,
  PowerUpKind,
  SafeZoneState,
  TankAlgorithm,
  TankClassId,
  TankCommand,
  TankController,
  TankEntity,
  TankMatchStats,
  TeamMatchStats,
} from './types';

function wrapAngle(a: number): number {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

function rotateToward(current: number, target: number, maxStep: number): number {
  const diff = wrapAngle(target - current);
  if (Math.abs(diff) <= maxStep) return wrapAngle(target);
  return wrapAngle(current + Math.sign(diff) * maxStep);
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Computes closest distance-squared and t in [0,1] from point P to segment AB.
 */
function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): { distSq: number; t: number } {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-8) {
    const dx = px - ax;
    const dy = py - ay;
    return { distSq: dx * dx + dy * dy, t: 0 };
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
  const cx = ax + abx * t;
  const cy = ay + aby * t;
  const dx = px - cx;
  const dy = py - cy;
  return { distSq: dx * dx + dy * dy, t };
}

export type AlgorithmResolver = (algorithmId: string) => TankAlgorithm;

export class TankBattleEngine {
  readonly config: MatchConfig;
  readonly balance: BalanceConfig;
  readonly mapDef: MapDefinition;
  readonly grid: MapGrid;

  private readonly rng: SeededRng;
  private readonly controllers = new Map<string, TankController>();
  private readonly teamMemories = new Map<string, Map<string, unknown>>();
  private readonly teamNames = new Map<string, string>();
  private readonly teamColors = new Map<string, string>();
  private readonly teamEliminatedAt = new Map<string, number | null>();
  private readonly statsByTank = new Map<string, TankMatchStats>();

  private tanks: TankEntity[] = [];
  private bullets: BulletEntity[] = [];
  private powerUps: PowerUpEntity[] = [];
  private killFeed: KillFeedEntry[] = [];
  private safeZone: SafeZoneState;

  private static readonly SHRINK_SPEED_STEPS = [1, 2, 3, 5, 8] as const;

  private tick = 0;
  private elapsedTime = 0;
  private shrinkElapsed = 0;
  private phase: MatchPhase = 'playing';
  private winnerTeamId: string | null = null;
  private endReason: 'last_team_standing' | 'draw' | 'timeout' | null = null;
  private nextBulletSeq = 1;
  private nextPowerUpSeq = 1;
  private nextFeedSeq = 1;
  private powerUpSpawnTimer = 5.0;

  constructor(config: MatchConfig, resolveAlgorithm: AlgorithmResolver) {
    this.config = config;
    this.balance = cloneBalanceConfig(config.balance);
    this.rng = new SeededRng(config.matchSeed);
    this.mapDef = generateMap(config.mapId, config.mapSeed);
    this.grid = new MapGrid(
      this.mapDef.cols,
      this.mapDef.rows,
      this.mapDef.tileSize,
      this.mapDef.tiles,
      this.balance.terrain,
    );

    const cx = this.grid.width / 2;
    const cy = this.grid.height / 2;
    const initRadius = Math.hypot(cx, cy) * 1.04;
    const sdCfg = this.balance.suddenDeath;
    const sdEnabled = config.rules.suddenDeathEnabled && sdCfg.enabled;
    const sdStart = Math.max(
      0,
      Math.min(300, config.rules.suddenDeathStartTime ?? sdCfg.startTime),
    );
    const sdDuration = Math.max(
      5,
      Math.min(240, config.rules.suddenDeathShrinkDuration ?? sdCfg.shrinkDuration),
    );
    const noKillAccelEnabled =
      config.rules.suddenDeathNoKillAccelEnabled ?? sdCfg.noKillAccelEnabled;
    const noKillInterval = Math.max(
      3,
      Math.min(60, config.rules.suddenDeathNoKillInterval ?? sdCfg.noKillInterval),
    );
    const noKillReduction = Math.max(
      1,
      Math.min(60, config.rules.suddenDeathNoKillReduction ?? sdCfg.noKillReduction),
    );

    this.safeZone = {
      enabled: sdEnabled,
      active: sdEnabled && sdStart <= 0,
      cx,
      cy,
      currentRadius: initRadius,
      initialRadius: initRadius,
      minRadius: sdCfg.minRadius,
      startTime: sdStart,
      damagePerSec: sdCfg.damagePerSec,
      shrinkDuration: sdDuration,
      remainingCountdown: sdStart,
      remainingShrinkTime: sdDuration,
      shrinkSpeedMult: 1,
      noKillAccelEnabled,
      noKillInterval,
      noKillReduction,
      timeSinceLastKill: 0,
      noKillTriggerCount: 0,
      lastAccelTime: null,
      lastAccelLabel: null,
    };

    this.powerUpSpawnTimer = Math.min(6, this.balance.powerUps.spawnInterval * 0.55);

    this.spawnTeams(resolveAlgorithm);
  }

  private spawnTeams(resolveAlgorithm: AlgorithmResolver): void {
    const teams = this.config.teams;
    const anchorIndices = getSpawnAnchorIndices(teams.length, this.config.spawnAnchorIndices);
    const centerX = this.grid.width / 2;
    const centerY = this.grid.height / 2;

    teams.forEach((team, teamIdx) => {
      this.teamNames.set(team.id, team.name);
      this.teamColors.set(team.id, team.color);
      this.teamEliminatedAt.set(team.id, null);

      const anchor = this.mapDef.spawnAnchors[anchorIndices[teamIdx] % this.mapDef.spawnAnchors.length];
      const positions = computeTeamSpawnPositions(this.mapDef, anchor, team.slots.length);

      team.slots.forEach((slot, slotIdx) => {
        const tankClass: TankClassId =
          slot.tankClass === 'random' ? this.rng.pick(TANK_CLASS_ORDER) : slot.tankClass;
        const stats = this.balance.classes[tankClass];
        const algo = resolveAlgorithm(slot.algorithmId);
        const pos = positions[slotIdx];
        const resolved = this.grid.resolveCirclePosition(pos.x, pos.y, stats.tankRadius);
        const angleToCenter = Math.atan2(centerY - resolved.y, centerX - resolved.x);

        const tankId = `${team.id}_u${slotIdx + 1}`;
        const tankName = `${team.name}#${slotIdx + 1}`;

        const tank: TankEntity = {
          id: tankId,
          name: tankName,
          teamId: team.id,
          teamIndex: teamIdx,
          teamColor: team.color,
          teamAccent: team.accentColor,
          tankClass,
          algorithmId: algo.meta.id,
          algorithmLabel: algo.meta.shortLabel,
          isHuman: Boolean(algo.meta.isHuman),
          x: resolved.x,
          y: resolved.y,
          vx: 0,
          vy: 0,
          hullAngle: angleToCenter,
          turretAngle: angleToCenter,
          radius: stats.tankRadius,
          hp: stats.maxHp,
          maxHp: stats.maxHp,
          shield: 0,
          shieldTimer: 0,
          overclockTimer: 0,
          turboTimer: 0,
          apTimer: 0,
          fireCooldown: 0.35, // short grace delay at start
          recoil: 0,
          treadPhase: 0,
          alive: true,
          deathTime: null,
        };

        this.tanks.push(tank);

        const controller = algo.createController({
          tankId,
          teamId: team.id,
          tankClass,
          seed: this.rng.fork(teamIdx * 100 + slotIdx).int(1, 0x7fffffff),
        });
        this.controllers.set(tankId, controller);

        const memKey = `${team.id}::${algo.meta.id}`;
        if (!this.teamMemories.has(memKey)) {
          this.teamMemories.set(memKey, new Map<string, unknown>());
        }

        this.statsByTank.set(tankId, {
          tankId,
          tankName,
          teamId: team.id,
          teamName: team.name,
          teamColor: team.color,
          tankClass,
          algorithmId: algo.meta.id,
          algorithmName: algo.meta.name,
          alive: true,
          survivalTime: 0,
          kills: 0,
          friendlyKills: 0,
          deaths: 0,
          shotsFired: 0,
          shotsHitEnemy: 0,
          shotsHitFriendly: 0,
          damageDealtEnemy: 0,
          damageDealtFriendly: 0,
          damageTaken: 0,
          powerUpsCollected: 0,
          wallsDestroyed: 0,
          thinkCalls: 0,
          totalThinkMs: 0,
          thinkErrors: 0,
        });
      });
    });
  }

  getPhase(): MatchPhase {
    return this.phase;
  }

  getHumanTank(): TankEntity | null {
    return this.tanks.find((t) => t.isHuman) ?? null;
  }

  private pushSystemFeed(message: string): void {
    this.killFeed.unshift({
      id: `kf_${this.nextFeedSeq++}`,
      time: this.elapsedTime,
      killerName: '系统',
      killerTeamColor: '#fbbf24',
      victimName: '',
      victimTeamColor: '#fbbf24',
      friendlyFire: false,
      byZone: true,
      systemMessage: message,
    });
    if (this.killFeed.length > 14) {
      this.killFeed.length = 14;
    }
  }

  /**
   * Manually speeds up the safe zone:
   * - If safe zone was disabled, enables and starts shrinking immediately.
   * - If counting down, steps up shrink speed multiplier AND shaves 15s off countdown.
   * - If actively shrinking, steps up shrink speed multiplier (1x -> 2x -> 3x -> 5x -> 8x);
   *   once at max speed, each click further advances shrink progress smoothly.
   */
  accelerateSafeZone(): {
    enabled: boolean;
    active: boolean;
    speedMult: number;
    remainingCountdown: number;
  } {
    if (this.phase === 'finished') {
      return {
        enabled: this.safeZone.enabled,
        active: this.safeZone.active,
        speedMult: this.safeZone.shrinkSpeedMult ?? 1,
        remainingCountdown: this.safeZone.remainingCountdown ?? 0,
      };
    }

    const steps = TankBattleEngine.SHRINK_SPEED_STEPS;
    const duration = Math.max(
      1,
      this.safeZone.shrinkDuration ?? this.balance.suddenDeath.shrinkDuration,
    );

    if (!this.safeZone.enabled) {
      this.safeZone.enabled = true;
      this.safeZone.active = true;
      this.safeZone.remainingCountdown = 0;
      this.safeZone.startTime = this.elapsedTime;
      this.safeZone.shrinkSpeedMult = 1;
      this.shrinkElapsed = 0;
      this.safeZone.lastAccelTime = this.elapsedTime;
      this.safeZone.lastAccelLabel = '手动开启缩圈';
      this.pushSystemFeed('⚡ 手动开启安全区，毒圈开始收缩！');
      return {
        enabled: true,
        active: true,
        speedMult: 1,
        remainingCountdown: 0,
      };
    }

    const curMult = this.safeZone.shrinkSpeedMult ?? 1;
    const nextStep = steps.find((s) => s > curMult) ?? steps[steps.length - 1];

    if (!this.safeZone.active) {
      this.safeZone.shrinkSpeedMult = nextStep;
      const nextRem = Math.max(0, (this.safeZone.remainingCountdown ?? 0) - 15);
      this.safeZone.remainingCountdown = nextRem;
      this.safeZone.lastAccelTime = this.elapsedTime;
      if (nextRem <= 0) {
        this.safeZone.active = true;
        this.safeZone.startTime = this.elapsedTime;
        this.safeZone.timeSinceLastKill = 0;
        this.safeZone.lastAccelLabel = `立即缩圈 ${nextStep}x`;
        this.pushSystemFeed(`⚡ 缩圈加速至 ${nextStep}x 并立即启动！`);
      } else {
        this.safeZone.startTime = this.elapsedTime + nextRem / nextStep;
        this.safeZone.lastAccelLabel = `加速 ${nextStep}x (-15s)`;
        this.pushSystemFeed(`⚡ 手动加快缩圈：倒计时 -15s，速率 ${nextStep}x`);
      }
      return {
        enabled: this.safeZone.enabled,
        active: this.safeZone.active,
        speedMult: nextStep,
        remainingCountdown: this.safeZone.remainingCountdown,
      };
    }

    // Already actively shrinking
    if (this.safeZone.currentRadius <= this.safeZone.minRadius + 0.5) {
      return {
        enabled: this.safeZone.enabled,
        active: true,
        speedMult: curMult,
        remainingCountdown: 0,
      };
    }

    this.safeZone.shrinkSpeedMult = nextStep;
    if (curMult >= steps[steps.length - 1]) {
      this.shrinkElapsed = Math.min(duration, this.shrinkElapsed + duration * 0.08);
      const frac = Math.min(1, this.shrinkElapsed / duration);
      this.safeZone.currentRadius =
        this.safeZone.initialRadius - (this.safeZone.initialRadius - this.safeZone.minRadius) * frac;
      this.safeZone.lastAccelLabel = `极速推进 ${nextStep}x`;
      this.pushSystemFeed(`⚡ 极速缩圈推进 (${nextStep}x)`);
    } else {
      this.safeZone.lastAccelLabel = `缩圈提速 ${nextStep}x`;
      this.pushSystemFeed(`⚡ 手动加快缩圈速率至 ${nextStep}x`);
    }
    this.safeZone.lastAccelTime = this.elapsedTime;

    return {
      enabled: this.safeZone.enabled,
      active: this.safeZone.active,
      speedMult: nextStep,
      remainingCountdown: 0,
    };
  }

  /**
   * Adjusts the safe-zone countdown by `deltaSeconds` (negative to speed up, positive to delay).
   * If the zone was disabled, negative delta starts shrinking immediately and positive delta
   * enables it with that countdown.
   */
  adjustSafeZoneCountdown(deltaSeconds: number): {
    enabled: boolean;
    active: boolean;
    remainingCountdown: number;
  } {
    if (this.phase === 'finished' || !Number.isFinite(deltaSeconds) || deltaSeconds === 0) {
      return {
        enabled: this.safeZone.enabled,
        active: this.safeZone.active,
        remainingCountdown: this.safeZone.remainingCountdown ?? 0,
      };
    }

    const delta = Math.round(deltaSeconds);
    if (!this.safeZone.enabled) {
      this.safeZone.enabled = true;
      this.safeZone.shrinkSpeedMult = 1;
      this.shrinkElapsed = 0;
      if (delta < 0) {
        this.safeZone.active = true;
        this.safeZone.remainingCountdown = 0;
        this.safeZone.startTime = this.elapsedTime;
        this.safeZone.lastAccelTime = this.elapsedTime;
        this.safeZone.lastAccelLabel = '开启并立即缩圈';
        this.pushSystemFeed('⚡ 已开启安全区并立即开始缩圈！');
      } else {
        const nextRem = Math.min(300, delta);
        this.safeZone.active = false;
        this.safeZone.remainingCountdown = nextRem;
        this.safeZone.startTime = this.elapsedTime + nextRem;
        this.safeZone.timeSinceLastKill = 0;
        this.safeZone.lastAccelTime = this.elapsedTime;
        this.safeZone.lastAccelLabel = `开启倒计时 ${nextRem}s`;
        this.pushSystemFeed(`⏱ 已开启缩圈倒计时：${nextRem}s`);
      }
      return {
        enabled: this.safeZone.enabled,
        active: this.safeZone.active,
        remainingCountdown: this.safeZone.remainingCountdown,
      };
    }

    if (this.safeZone.active) {
      return {
        enabled: this.safeZone.enabled,
        active: true,
        remainingCountdown: 0,
      };
    }

    const prevRem = this.safeZone.remainingCountdown ?? 0;
    const nextRem = Math.max(0, Math.min(300, prevRem + delta));
    this.safeZone.remainingCountdown = nextRem;
    this.safeZone.lastAccelTime = this.elapsedTime;

    if (delta > 0) {
      // Reset stall counter when manually delaying so no-kill doesn't immediately eat the added time
      this.safeZone.timeSinceLastKill = 0;
    }

    if (nextRem <= 0) {
      this.safeZone.active = true;
      this.safeZone.startTime = this.elapsedTime;
      this.safeZone.timeSinceLastKill = 0;
      this.safeZone.lastAccelLabel = '倒计时归零，开始缩圈';
      this.pushSystemFeed('⏭ 缩圈倒计时减至 0s，安全区开始收缩！');
    } else {
      const mult = Math.max(1, this.safeZone.shrinkSpeedMult ?? 1);
      this.safeZone.startTime = this.elapsedTime + nextRem / mult;
      const sign = delta > 0 ? '+' : '';
      this.safeZone.lastAccelLabel = `倒计时 ${sign}${delta}s`;
      this.pushSystemFeed(`⏱ 手动调整缩圈倒计时 ${sign}${delta}s（剩余 ${Math.ceil(nextRem / mult)}s）`);
    }

    return {
      enabled: this.safeZone.enabled,
      active: this.safeZone.active,
      remainingCountdown: this.safeZone.remainingCountdown,
    };
  }

  /**
   * Explicitly sets the safe-zone shrink speed multiplier (0 = paused, 1 = normal, >1 = faster).
   */
  setSafeZoneSpeed(speedMult: number): {
    enabled: boolean;
    active: boolean;
    speedMult: number;
  } {
    if (this.phase === 'finished' || !Number.isFinite(speedMult)) {
      return {
        enabled: this.safeZone.enabled,
        active: this.safeZone.active,
        speedMult: this.safeZone.shrinkSpeedMult ?? 1,
      };
    }

    const clamped = Math.max(0, Math.min(8, speedMult));
    const duration = Math.max(
      1,
      this.safeZone.shrinkDuration ?? this.balance.suddenDeath.shrinkDuration,
    );

    if (!this.safeZone.enabled) {
      if (clamped <= 0) {
        return { enabled: false, active: false, speedMult: 0 };
      }
      this.safeZone.enabled = true;
      this.safeZone.active = true;
      this.safeZone.remainingCountdown = 0;
      this.safeZone.startTime = this.elapsedTime;
      this.shrinkElapsed = 0;
    }

    const prevMult = this.safeZone.shrinkSpeedMult ?? 1;
    this.safeZone.shrinkSpeedMult = clamped;

    const remNominalShrink = Math.max(0, duration - this.shrinkElapsed);
    this.safeZone.remainingShrinkTime =
      clamped > 0 ? remNominalShrink / clamped : remNominalShrink;

    if (!this.safeZone.active && clamped > 0) {
      this.safeZone.startTime =
        this.elapsedTime + (this.safeZone.remainingCountdown ?? 0) / clamped;
    }

    if (clamped !== prevMult) {
      this.safeZone.lastAccelTime = this.elapsedTime;
      if (clamped === 0) {
        this.safeZone.lastAccelLabel = '缩圈已暂停';
        this.pushSystemFeed('⏸ 已暂停缩圈，安全区保持当前半径');
      } else if (clamped === 1) {
        this.safeZone.lastAccelLabel = '恢复正常 1x';
        this.pushSystemFeed('↺ 缩圈速率已恢复正常 (1x)');
      } else {
        this.safeZone.lastAccelLabel = `缩圈速率 ${clamped}x`;
        this.pushSystemFeed(`⚡ 缩圈速率调整为 ${clamped}x`);
      }
    }

    return {
      enabled: this.safeZone.enabled,
      active: this.safeZone.active,
      speedMult: clamped,
    };
  }

  /**
   * Immediately skips remaining countdown and begins shrinking.
   * If already shrinking, delegates to accelerateSafeZone().
   */
  triggerSafeZoneNow(): void {
    if (this.phase === 'finished') return;
    if (this.safeZone.enabled && this.safeZone.active) {
      this.accelerateSafeZone();
      return;
    }
    this.safeZone.enabled = true;
    this.safeZone.active = true;
    this.safeZone.remainingCountdown = 0;
    this.safeZone.startTime = this.elapsedTime;
    this.safeZone.timeSinceLastKill = 0;
    if ((this.safeZone.shrinkSpeedMult ?? 1) <= 0) {
      this.safeZone.shrinkSpeedMult = 1;
    }
    const duration = Math.max(
      1,
      this.safeZone.shrinkDuration ?? this.balance.suddenDeath.shrinkDuration,
    );
    const mult = Math.max(1, this.safeZone.shrinkSpeedMult ?? 1);
    this.safeZone.remainingShrinkTime = Math.max(0, duration - this.shrinkElapsed) / mult;
    this.safeZone.lastAccelTime = this.elapsedTime;
    this.safeZone.lastAccelLabel = '立即缩圈';
    this.pushSystemFeed('⏭ 已跳过倒计时，安全区立即开始缩圈！');
  }

  step(dt: number = FIXED_DT): GameEvent[] {
    if (this.phase === 'finished') return [];

    const events: GameEvent[] = [];
    this.tick++;
    this.elapsedTime += dt;

    this.updateSafeZone(dt, events);
    this.updateTimers(dt);
    this.stepTanks(dt, events);
    this.resolveTankOverlaps();
    this.stepBullets(dt, events);
    this.stepPowerUps(dt, events);
    this.checkWinCondition(events);

    return events;
  }

  private updateSafeZone(dt: number, events: GameEvent[]): void {
    if (!this.safeZone.enabled) return;

    const mult = Math.max(0, this.safeZone.shrinkSpeedMult ?? 1);
    const duration = Math.max(
      1,
      this.safeZone.shrinkDuration ?? this.balance.suddenDeath.shrinkDuration,
    );

    if (!this.safeZone.active) {
      const countdownRate = mult > 0 ? mult : 0;
      let rem = Math.max(0, (this.safeZone.remainingCountdown ?? 0) - dt * countdownRate);

      // No-kill stall check: if no tank dies for `noKillInterval` seconds, reduce countdown!
      if (rem > 0 && countdownRate > 0 && this.safeZone.noKillAccelEnabled) {
        const interval = Math.max(1, this.safeZone.noKillInterval ?? 15);
        const reduction = Math.max(1, this.safeZone.noKillReduction ?? 15);
        const nextStall = (this.safeZone.timeSinceLastKill ?? 0) + dt;
        if (nextStall >= interval) {
          this.safeZone.timeSinceLastKill = nextStall - interval;
          const prevRem = rem;
          rem = Math.max(0, rem - reduction);
          const actualReduced = prevRem - rem;
          this.safeZone.noKillTriggerCount = (this.safeZone.noKillTriggerCount ?? 0) + 1;
          this.safeZone.lastAccelTime = this.elapsedTime;
          this.safeZone.lastAccelLabel = `无阵亡 -${Math.round(reduction)}s`;
          if (actualReduced > 0) {
            this.pushSystemFeed(
              rem <= 0
                ? `⚡ 连续 ${interval}s 无坦克阵亡，倒计时归零并开始缩圈！`
                : `⚡ 连续 ${interval}s 无坦克阵亡，缩圈倒计时 -${Math.round(reduction)}s`,
            );
            events.push({
              type: 'zone_accelerated',
              reason: 'no_kill',
              reductionSeconds: actualReduced,
              speedMult: countdownRate,
            });
          }
        } else {
          this.safeZone.timeSinceLastKill = nextStall;
        }
      }

      this.safeZone.remainingCountdown = rem;
      if (rem <= 0) {
        this.safeZone.active = true;
        this.safeZone.remainingCountdown = 0;
        this.safeZone.startTime = this.elapsedTime;
        this.safeZone.timeSinceLastKill = 0;
      } else if (countdownRate > 0) {
        // Keep startTime aligned with actual ETA so renderer & AI pre-warning remain accurate
        this.safeZone.startTime = this.elapsedTime + rem / countdownRate;
      }
    }

    if (this.safeZone.active) {
      if (mult > 0) {
        this.shrinkElapsed = Math.min(duration, this.shrinkElapsed + dt * mult);
      }
      const frac = Math.min(1, this.shrinkElapsed / duration);
      this.safeZone.currentRadius =
        this.safeZone.initialRadius - (this.safeZone.initialRadius - this.safeZone.minRadius) * frac;
      const remNominal = Math.max(0, duration - this.shrinkElapsed);
      this.safeZone.remainingShrinkTime = mult > 0 ? remNominal / mult : remNominal;

      for (const tank of this.tanks) {
        if (!tank.alive) continue;
        const dist = Math.hypot(tank.x - this.safeZone.cx, tank.y - this.safeZone.cy);
        if (dist > this.safeZone.currentRadius) {
          const dmg = this.safeZone.damagePerSec * dt;
          this.applyRawDamage(tank, dmg, null, null, true, events);
        }
      }
    }
  }

  private updateTimers(dt: number): void {
    for (const tank of this.tanks) {
      if (!tank.alive) continue;
      if (tank.fireCooldown > 0) tank.fireCooldown = Math.max(0, tank.fireCooldown - dt);
      if (tank.overclockTimer > 0) tank.overclockTimer = Math.max(0, tank.overclockTimer - dt);
      if (tank.turboTimer > 0) tank.turboTimer = Math.max(0, tank.turboTimer - dt);
      if (tank.apTimer > 0) tank.apTimer = Math.max(0, tank.apTimer - dt);
      if (tank.shieldTimer > 0) {
        tank.shieldTimer = Math.max(0, tank.shieldTimer - dt);
        if (tank.shieldTimer <= 0) {
          tank.shield = 0;
        }
      }
      if (tank.recoil > 0) {
        tank.recoil = Math.max(0, tank.recoil - dt * 5.5);
      }
      const st = this.statsByTank.get(tank.id);
      if (st) st.survivalTime = this.elapsedTime;
    }
  }

  private stepTanks(dt: number, events: GameEvent[]): void {
    const shared = buildSharedFrameViews(
      this.tanks,
      this.bullets,
      this.powerUps,
      this.grid,
      this.safeZone,
    );

    for (const tank of this.tanks) {
      if (!tank.alive) continue;

      const controller = this.controllers.get(tank.id);
      const memKey = `${tank.teamId}::${tank.algorithmId}`;
      const teamMemory = this.teamMemories.get(memKey) ?? new Map<string, unknown>();
      const stats = this.statsByTank.get(tank.id)!;

      let cmd: TankCommand = { moveX: 0, moveY: 0, aimAngle: tank.turretAngle, fire: false };
      if (controller) {
        const obs = buildTankObservation(
          tank,
          this.tick,
          dt,
          this.elapsedTime,
          shared,
          this.config.rules.friendlyFire,
          this.balance,
        );
        const t0 = nowMs();
        try {
          const raw = controller.update(obs, teamMemory);
          cmd = {
            moveX: Number.isFinite(raw?.moveX) ? raw.moveX : 0,
            moveY: Number.isFinite(raw?.moveY) ? raw.moveY : 0,
            aimAngle: Number.isFinite(raw?.aimAngle) ? raw.aimAngle : tank.turretAngle,
            fire: Boolean(raw?.fire),
            debug: raw?.debug,
          };
        } catch {
          stats.thinkErrors++;
        }
        stats.thinkCalls++;
        stats.totalThinkMs += Math.max(0, nowMs() - t0);
      }

      tank.lastDebug = cmd.debug;

      const eff = computeEffectiveTankStats(tank, this.balance);

      // 1. Turret rotation constrained by effectiveTurretTurnSpeed
      tank.turretAngle = rotateToward(
        tank.turretAngle,
        cmd.aimAngle,
        eff.effectiveTurretTurnSpeed * dt,
      );

      // 2. Chassis 360-degree movement with terrain speed modifier & smooth wall sliding
      let mx = cmd.moveX;
      let my = cmd.moveY;
      const mag = Math.hypot(mx, my);
      if (mag > 1) {
        mx /= mag;
        my /= mag;
      }

      const terrainMult = this.grid.getSpeedMultiplierAt(tank.x, tank.y);
      const speed = eff.effectiveMoveSpeed * terrainMult;
      const desiredVx = mx * speed;
      const desiredVy = my * speed;

      const prevX = tank.x;
      const prevY = tank.y;
      const resolved = this.grid.resolveCirclePosition(
        tank.x + desiredVx * dt,
        tank.y + desiredVy * dt,
        tank.radius,
      );
      tank.x = resolved.x;
      tank.y = resolved.y;
      tank.vx = (tank.x - prevX) / dt;
      tank.vy = (tank.y - prevY) / dt;

      const actualSpeed = Math.hypot(tank.vx, tank.vy);
      if (actualSpeed > 4) {
        const moveAngle = Math.atan2(tank.vy, tank.vx);
        // Smoothly rotate hull visually along travel direction (allows reversing visually too)
        tank.hullAngle = rotateToward(tank.hullAngle, moveAngle, 9.5 * dt);
        tank.treadPhase += actualSpeed * dt * 0.25;
      }

      // 3. Fire weapon if requested and ready
      if (cmd.fire && tank.fireCooldown <= 0) {
        this.spawnBullet(tank, eff, stats, events);
      }
    }
  }

  private spawnBullet(
    tank: TankEntity,
    eff: ReturnType<typeof computeEffectiveTankStats>,
    stats: TankMatchStats,
    events: GameEvent[],
  ): void {
    const dirX = Math.cos(tank.turretAngle);
    const dirY = Math.sin(tank.turretAngle);
    // Start slightly inside hull rim so point-blank wall breaching always registers on the adjacent tile
    const startOffset = tank.radius * 0.55;
    const muzzleOffset = tank.radius + 5;
    const startX = tank.x + dirX * startOffset;
    const startY = tank.y + dirY * startOffset;

    const bullet: BulletEntity = {
      id: `b_${this.nextBulletSeq++}`,
      ownerId: tank.id,
      ownerTeamId: tank.teamId,
      teamColor: tank.teamColor,
      tankClass: tank.tankClass,
      x: startX,
      y: startY,
      prevX: tank.x,
      prevY: tank.y,
      vx: dirX * eff.effectiveBulletSpeed,
      vy: dirY * eff.effectiveBulletSpeed,
      speed: eff.effectiveBulletSpeed,
      radius: eff.effectiveBulletRadius,
      damage: eff.effectiveDamage,
      splashRadius: eff.effectiveSplashRadius,
      splashDamage: eff.effectiveSplashDamage,
      wallDamage: eff.effectiveWallDamage,
      remainingRange: eff.effectiveRange,
      apEnhanced: tank.apTimer > 0,
    };

    this.bullets.push(bullet);
    tank.fireCooldown = eff.effectiveFireCooldown;
    tank.recoil = 1;
    stats.shotsFired++;

    events.push({
      type: 'fire',
      tankId: tank.id,
      teamColor: tank.teamColor,
      tankClass: tank.tankClass,
      x: tank.x + dirX * muzzleOffset,
      y: tank.y + dirY * muzzleOffset,
      angle: tank.turretAngle,
    });
  }

  private resolveTankOverlaps(): void {
    const alive = this.tanks.filter((t) => t.alive);
    for (let iter = 0; iter < 2; iter++) {
      for (let i = 0; i < alive.length; i++) {
        for (let j = i + 1; j < alive.length; j++) {
          const a = alive[i];
          const b = alive[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const minDist = a.radius + b.radius + 1;
          const distSq = dx * dx + dy * dy;
          if (distSq < minDist * minDist) {
            const dist = Math.sqrt(distSq);
            const nx = dist > 1e-4 ? dx / dist : 1;
            const ny = dist > 1e-4 ? dy / dist : 0;
            const push = (minDist - dist) * 0.5;
            const ra = this.grid.resolveCirclePosition(a.x - nx * push, a.y - ny * push, a.radius);
            const rb = this.grid.resolveCirclePosition(b.x + nx * push, b.y + ny * push, b.radius);
            a.x = ra.x;
            a.y = ra.y;
            b.x = rb.x;
            b.y = rb.y;
          }
        }
      }
    }
  }

  private stepBullets(dt: number, events: GameEvent[]): void {
    const survivors: BulletEntity[] = [];
    const friendlyFire = this.config.rules.friendlyFire;

    for (const b of this.bullets) {
      b.prevX = b.x;
      b.prevY = b.y;
      const nextX = b.x + b.vx * dt;
      const nextY = b.y + b.vy * dt;
      const stepDist = Math.hypot(nextX - b.prevX, nextY - b.prevY);
      b.remainingRange -= stepDist;

      // 1. Check wall hit along segment
      const wallHit = this.grid.traceBulletSegment(b.prevX, b.prevY, nextX, nextY, b.radius);
      const wallDist = wallHit.hit
        ? Math.hypot(wallHit.x - b.prevX, wallHit.y - b.prevY)
        : Infinity;

      // 2. Check tank hit along segment
      let hitTank: TankEntity | null = null;
      let hitTankT = Infinity;
      for (const tank of this.tanks) {
        if (!tank.alive) continue;
        if (tank.id === b.ownerId) continue;
        if (!friendlyFire && tank.teamId === b.ownerTeamId) continue;

        const { distSq, t } = pointToSegmentDistSq(
          tank.x,
          tank.y,
          b.prevX,
          b.prevY,
          nextX,
          nextY,
        );
        const hitR = tank.radius + b.radius;
        if (distSq <= hitR * hitR && t < hitTankT) {
          hitTankT = t;
          hitTank = tank;
        }
      }

      const tankDist = hitTank ? hitTankT * stepDist : Infinity;

      if (hitTank && tankDist <= wallDist) {
        const hx = b.prevX + (nextX - b.prevX) * hitTankT;
        const hy = b.prevY + (nextY - b.prevY) * hitTankT;
        const isFriendly = hitTank.teamId === b.ownerTeamId;

        const shooterStats = this.statsByTank.get(b.ownerId);
        if (shooterStats) {
          if (isFriendly) shooterStats.shotsHitFriendly++;
          else shooterStats.shotsHitEnemy++;
        }

        this.applyRawDamage(hitTank, b.damage, b.ownerId, b.ownerTeamId, false, events, hx, hy);

        if (b.splashRadius > 0) {
          this.triggerSplashExplosion(b, hx, hy, hitTank.id, events);
        }
        continue;
      }

      if (wallHit.hit) {
        if (wallHit.col >= 0 && wallHit.row >= 0) {
          const dmgRes = this.grid.damageTile(wallHit.col, wallHit.row, b.wallDamage);
          if (dmgRes.destroyed) {
            const shooterStats = this.statsByTank.get(b.ownerId);
            if (shooterStats) shooterStats.wallsDestroyed++;
          }
          events.push({
            type: 'hit_wall',
            x: wallHit.x,
            y: wallHit.y,
            tileKind: wallHit.tileKind,
            destroyed: dmgRes.destroyed,
          });
        }

        if (b.splashRadius > 0) {
          this.triggerSplashExplosion(b, wallHit.x, wallHit.y, null, events);
        }
        continue;
      }

      if (b.remainingRange <= 0) {
        continue;
      }

      b.x = nextX;
      b.y = nextY;
      survivors.push(b);
    }

    this.bullets = survivors;
  }

  private triggerSplashExplosion(
    b: BulletEntity,
    cx: number,
    cy: number,
    directHitTankId: string | null,
    events: GameEvent[],
  ): void {
    events.push({
      type: 'explosion',
      x: cx,
      y: cy,
      radius: b.splashRadius,
      color: b.teamColor,
      kind: 'shell',
    });

    const broken = this.grid.damageTilesInRadius(cx, cy, b.splashRadius, b.wallDamage);
    const shooterStats = this.statsByTank.get(b.ownerId);
    for (const item of broken) {
      if (item.destroyed && shooterStats) {
        shooterStats.wallsDestroyed++;
      }
    }

    const friendlyFire = this.config.rules.friendlyFire;
    for (const tank of this.tanks) {
      if (!tank.alive) continue;
      if (tank.id === directHitTankId) continue;
      const isFriendly = tank.teamId === b.ownerTeamId;
      if (!friendlyFire && isFriendly && tank.id !== b.ownerId) continue;
      if (tank.id === b.ownerId) continue; // owner doesn't self-splash from own close blast

      const dist = Math.hypot(tank.x - cx, tank.y - cy);
      if (dist <= b.splashRadius + tank.radius) {
        const falloff = Math.max(0.35, 1 - dist / (b.splashRadius + tank.radius + 6));
        const dmg = b.splashDamage * falloff;
        if (shooterStats) {
          if (isFriendly) shooterStats.shotsHitFriendly++;
          else shooterStats.shotsHitEnemy++;
        }
        this.applyRawDamage(tank, dmg, b.ownerId, b.ownerTeamId, false, events, tank.x, tank.y);
      }
    }
  }

  private applyRawDamage(
    victim: TankEntity,
    amount: number,
    attackerId: string | null,
    attackerTeamId: string | null,
    byZone: boolean,
    events: GameEvent[],
    hitX?: number,
    hitY?: number,
  ): void {
    if (!victim.alive || amount <= 0) return;

    const isFriendly = attackerTeamId !== null && attackerTeamId === victim.teamId;
    let remaining = amount;
    let shieldBlocked = false;

    if (victim.shield > 0) {
      const absorbed = Math.min(victim.shield, remaining);
      victim.shield -= absorbed;
      remaining -= absorbed;
      shieldBlocked = absorbed > 0 && remaining <= 0.01;
    }

    if (remaining > 0) {
      victim.hp = Math.max(0, victim.hp - remaining);
    }

    const victimStats = this.statsByTank.get(victim.id);
    if (victimStats) {
      victimStats.damageTaken += amount;
    }

    if (attackerId) {
      victim.lastDamageByTankId = attackerId;
      victim.lastDamageByTeamId = attackerTeamId ?? undefined;
      const attackerStats = this.statsByTank.get(attackerId);
      if (attackerStats) {
        if (isFriendly) attackerStats.damageDealtFriendly += amount;
        else attackerStats.damageDealtEnemy += amount;
      }
    }

    if (!byZone) {
      events.push({
        type: 'hit_tank',
        x: hitX ?? victim.x,
        y: hitY ?? victim.y,
        damage: amount,
        friendlyFire: isFriendly,
        shieldBlocked,
        teamColor: victim.teamColor,
      });
    }

    if (victim.hp <= 0) {
      victim.alive = false;
      victim.hp = 0;
      victim.vx = 0;
      victim.vy = 0;
      victim.deathTime = this.elapsedTime;
      this.safeZone.timeSinceLastKill = 0;
      if (victimStats) {
        victimStats.alive = false;
        victimStats.deaths++;
        victimStats.survivalTime = this.elapsedTime;
      }

      let killerName = '安全区毒圈';
      let killerColor = '#f97316';
      let killFriendly = false;

      if (!byZone && attackerId) {
        const killer = this.tanks.find((t) => t.id === attackerId);
        const killerStats = this.statsByTank.get(attackerId);
        if (killer) {
          killerName = killer.name;
          killerColor = killer.teamColor;
        }
        killFriendly = isFriendly;
        if (killerStats) {
          if (isFriendly) killerStats.friendlyKills++;
          else killerStats.kills++;
        }
      }

      this.killFeed.unshift({
        id: `kf_${this.nextFeedSeq++}`,
        time: this.elapsedTime,
        killerName,
        killerTeamColor: killerColor,
        victimName: victim.name,
        victimTeamColor: victim.teamColor,
        friendlyFire: killFriendly,
        byZone,
      });
      if (this.killFeed.length > 14) {
        this.killFeed.length = 14;
      }

      events.push({
        type: 'tank_destroyed',
        tankId: victim.id,
        x: victim.x,
        y: victim.y,
        teamColor: victim.teamColor,
        friendlyFire: killFriendly,
      });
      events.push({
        type: 'explosion',
        x: victim.x,
        y: victim.y,
        radius: victim.radius * 3.1,
        color: victim.teamColor,
        kind: 'tank',
      });
    }
  }

  private stepPowerUps(dt: number, events: GameEvent[]): void {
    const pCfg = this.balance.powerUps;
    if (!this.config.rules.powerUpsEnabled || !pCfg.enabled) return;

    // 1. Tick existing power-ups
    const active: PowerUpEntity[] = [];
    for (const p of this.powerUps) {
      p.age += dt;
      if (!p.ready) {
        p.spawnEta -= dt;
        if (p.spawnEta <= 0) {
          p.spawnEta = 0;
          p.ready = true;
        }
        active.push(p);
        continue;
      }

      p.ttl -= dt;
      if (p.ttl <= 0) continue;

      let picked = false;
      for (const tank of this.tanks) {
        if (!tank.alive) continue;
        const d = Math.hypot(tank.x - p.x, tank.y - p.y);
        if (d <= tank.radius + p.radius + 2) {
          this.applyPowerUp(tank, p.kind);
          const st = this.statsByTank.get(tank.id);
          if (st) st.powerUpsCollected++;
          events.push({
            type: 'powerup_pickup',
            kind: p.kind,
            x: p.x,
            y: p.y,
            tankId: tank.id,
          });
          picked = true;
          break;
        }
      }
      if (!picked) {
        active.push(p);
      }
    }
    this.powerUps = active;

    // 2. Spawn new power-up on schedule
    this.powerUpSpawnTimer -= dt;
    if (this.powerUpSpawnTimer <= 0) {
      this.powerUpSpawnTimer = pCfg.spawnInterval;
      if (this.powerUps.length < pCfg.maxActive) {
        this.spawnRandomPowerUp();
      }
    }
  }

  private spawnRandomPowerUp(): void {
    const pCfg = this.balance.powerUps;
    const hotspots = this.mapDef.powerUpHotspots;
    const validCandidates: Array<{ x: number; y: number }> = [];

    for (const spot of hotspots) {
      if (isTileSolidForTank(this.grid.get(spot.col, spot.row))) continue;
      const world = this.grid.tileToWorldCenter(spot.col, spot.row);
      if (
        this.safeZone.active &&
        Math.hypot(world.x - this.safeZone.cx, world.y - this.safeZone.cy) >
          this.safeZone.currentRadius * 0.85
      ) {
        continue;
      }
      const tooClose = this.powerUps.some((p) => Math.hypot(p.x - world.x, p.y - world.y) < 96);
      if (!tooClose) {
        validCandidates.push(world);
      }
    }

    let pos: { x: number; y: number } | null = null;
    if (validCandidates.length > 0) {
      pos = this.rng.pick(validCandidates);
    } else {
      // Fallback: sample random open tile inside safe zone
      for (let attempt = 0; attempt < 25; attempt++) {
        const c = this.rng.int(3, this.grid.cols - 4);
        const r = this.rng.int(3, this.grid.rows - 4);
        if (isTileSolidForTank(this.grid.get(c, r))) continue;
        const w = this.grid.tileToWorldCenter(c, r);
        if (
          this.safeZone.active &&
          Math.hypot(w.x - this.safeZone.cx, w.y - this.safeZone.cy) >
            this.safeZone.currentRadius * 0.85
        ) {
          continue;
        }
        pos = w;
        break;
      }
    }

    if (!pos) return;
    const kind = this.rng.pick(POWERUP_ORDER);
    this.powerUps.push({
      id: `pu_${this.nextPowerUpSeq++}`,
      kind,
      x: pos.x,
      y: pos.y,
      radius: POWERUP_RADIUS,
      ready: false,
      spawnEta: pCfg.warningDuration,
      ttl: pCfg.lifetime,
      age: 0,
    });
  }

  private applyPowerUp(tank: TankEntity, kind: PowerUpKind): void {
    const pCfg = this.balance.powerUps;
    switch (kind) {
      case 'repair':
        tank.hp = Math.min(tank.maxHp, tank.hp + tank.maxHp * pCfg.repairPercent);
        break;
      case 'shield':
        tank.shield = Math.max(tank.shield, pCfg.shieldAmount);
        tank.shieldTimer = pCfg.shieldDuration;
        break;
      case 'overclock':
        tank.overclockTimer = Math.max(tank.overclockTimer, pCfg.overclockDuration);
        break;
      case 'turbo':
        tank.turboTimer = Math.max(tank.turboTimer, pCfg.turboDuration);
        break;
      case 'ap_rounds':
        tank.apTimer = Math.max(tank.apTimer, pCfg.apDuration);
        break;
    }
  }

  private checkWinCondition(events: GameEvent[]): void {
    const aliveTeamIds: string[] = [];
    for (const team of this.config.teams) {
      const hasAlive = this.tanks.some((t) => t.teamId === team.id && t.alive);
      if (hasAlive) {
        aliveTeamIds.push(team.id);
      } else if (this.teamEliminatedAt.get(team.id) === null) {
        this.teamEliminatedAt.set(team.id, this.elapsedTime);
      }
    }

    if (aliveTeamIds.length === 1) {
      this.phase = 'finished';
      this.winnerTeamId = aliveTeamIds[0];
      this.endReason = 'last_team_standing';
      events.push({
        type: 'match_end',
        winnerTeamId: this.winnerTeamId,
        reason: 'last_team_standing',
      });
      return;
    }

    if (aliveTeamIds.length === 0) {
      this.phase = 'finished';
      this.winnerTeamId = null;
      this.endReason = 'draw';
      events.push({ type: 'match_end', winnerTeamId: null, reason: 'draw' });
      return;
    }

    if (this.elapsedTime >= MATCH_HARD_TIMEOUT) {
      const ranked = this.computeTeamStats()
        .filter((ts) => ts.aliveTanks > 0)
        .sort(
          (a, b) =>
            b.aliveTanks - a.aliveTanks ||
            b.totalHp - a.totalHp ||
            b.damageDealtEnemy - a.damageDealtEnemy,
        );
      this.phase = 'finished';
      this.winnerTeamId = ranked[0]?.teamId ?? null;
      this.endReason = 'timeout';
      events.push({
        type: 'match_end',
        winnerTeamId: this.winnerTeamId,
        reason: 'timeout',
      });
    }
  }

  private computeTeamStats(): TeamMatchStats[] {
    return this.config.teams.map((team) => {
      const members = this.tanks.filter((t) => t.teamId === team.id);
      let aliveTanks = 0;
      let totalHp = 0;
      let maxTotalHp = 0;
      let kills = 0;
      let friendlyKills = 0;
      let damageDealtEnemy = 0;
      let damageDealtFriendly = 0;
      let powerUpsCollected = 0;

      for (const m of members) {
        maxTotalHp += m.maxHp;
        if (m.alive) {
          aliveTanks++;
          totalHp += m.hp;
        }
        const st = this.statsByTank.get(m.id);
        if (st) {
          kills += st.kills;
          friendlyKills += st.friendlyKills;
          damageDealtEnemy += st.damageDealtEnemy;
          damageDealtFriendly += st.damageDealtFriendly;
          powerUpsCollected += st.powerUpsCollected;
        }
      }

      return {
        teamId: team.id,
        teamName: team.name,
        color: team.color,
        totalTanks: members.length,
        aliveTanks,
        totalHp,
        maxTotalHp,
        kills,
        friendlyKills,
        damageDealtEnemy,
        damageDealtFriendly,
        powerUpsCollected,
        eliminatedAt: this.teamEliminatedAt.get(team.id) ?? null,
      };
    });
  }

  getSnapshot(): GameSnapshot {
    const teamStats = this.computeTeamStats();
    const tankStats = Array.from(this.statsByTank.values()).map((s) => ({ ...s }));
    return {
      tick: this.tick,
      elapsedTime: this.elapsedTime,
      phase: this.phase,
      mapId: this.mapDef.id,
      mapName: this.mapDef.name,
      mapSeed: this.config.mapSeed,
      cols: this.grid.cols,
      rows: this.grid.rows,
      tileSize: this.grid.tileSize,
      width: this.grid.width,
      height: this.grid.height,
      tiles: this.grid.tiles,
      tileHp: this.grid.tileHp,
      tanks: this.tanks,
      bullets: this.bullets,
      powerUps: this.powerUps,
      safeZone: { ...this.safeZone },
      teamStats,
      tankStats,
      killFeed: this.killFeed,
      winnerTeamId: this.winnerTeamId,
      winnerTeamName: this.winnerTeamId ? (this.teamNames.get(this.winnerTeamId) ?? null) : null,
      endReason: this.endReason,
      friendlyFire: this.config.rules.friendlyFire,
    };
  }
}
