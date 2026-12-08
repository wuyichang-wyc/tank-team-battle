export type TankClassId = 'assault' | 'heavy' | 'sniper' | 'scout' | 'demolisher';

export type TileKind =
  | 'empty'
  | 'road'
  | 'mud'
  | 'brick'
  | 'reinforced'
  | 'steel'
  | 'water';

export type PowerUpKind = 'repair' | 'shield' | 'overclock' | 'turbo' | 'ap_rounds';

export type MapPresetId =
  | 'crossfire-arena'
  | 'shattered-district'
  | 'twin-canals'
  | 'foundry-labyrinth'
  | 'iron-core-ring'
  | 'procedural';

export type MatchPhase = 'playing' | 'finished';

export interface Vec2 {
  x: number;
  y: number;
}

export interface TankClassStats {
  id: TankClassId;
  name: string;
  shortTag: string;
  roleDesc: string;
  maxHp: number;
  moveSpeed: number;
  turretTurnSpeed: number;
  fireCooldown: number;
  bulletDamage: number;
  bulletSpeed: number;
  bulletRadius: number;
  bulletRange: number;
  wallDamage: number;
  splashRadius: number;
  splashDamage: number;
  tankRadius: number;
}

export interface PowerUpBalanceConfig {
  enabled: boolean;
  spawnInterval: number;
  maxActive: number;
  warningDuration: number;
  lifetime: number;
  repairPercent: number;
  shieldAmount: number;
  shieldDuration: number;
  overclockDuration: number;
  overclockFireRateMult: number;
  overclockBulletSpeedMult: number;
  turboDuration: number;
  turboMoveSpeedMult: number;
  turboTurretSpeedMult: number;
  apDuration: number;
  apDamageMult: number;
  apWallDamageMult: number;
}

export interface TerrainBalanceConfig {
  brickHp: number;
  reinforcedHp: number;
  roadSpeedMult: number;
  mudSpeedMult: number;
}

export interface SuddenDeathConfig {
  enabled: boolean;
  startTime: number;
  shrinkDuration: number;
  minRadius: number;
  damagePerSec: number;
  noKillAccelEnabled: boolean;
  noKillInterval: number;
  noKillReduction: number;
}

export interface BalanceConfig {
  classes: Record<TankClassId, TankClassStats>;
  powerUps: PowerUpBalanceConfig;
  terrain: TerrainBalanceConfig;
  suddenDeath: SuddenDeathConfig;
}

export interface TeamPalette {
  id: string;
  name: string;
  primary: string;
  secondary: string;
  glow: string;
  bullet: string;
}

export interface TankSlotConfig {
  id: string;
  tankClass: TankClassId | 'random';
  algorithmId: string;
}

export interface TeamConfig {
  id: string;
  name: string;
  color: string;
  accentColor: string;
  slots: TankSlotConfig[];
}

export interface MatchRulesConfig {
  friendlyFire: boolean;
  powerUpsEnabled: boolean;
  suddenDeathEnabled: boolean;
  suddenDeathStartTime: number;
  suddenDeathShrinkDuration?: number;
  suddenDeathNoKillAccelEnabled?: boolean;
  suddenDeathNoKillInterval?: number;
  suddenDeathNoKillReduction?: number;
}

export interface MatchConfig {
  mapId: MapPresetId;
  mapSeed: number;
  matchSeed: number;
  /** Team-order indices into the map's prepared spawn pockets. */
  spawnAnchorIndices?: ReadonlyArray<number>;
  teams: TeamConfig[];
  rules: MatchRulesConfig;
  balance: BalanceConfig;
}

export interface TankDebugOverlay {
  stateLabel?: string;
  path?: ReadonlyArray<Vec2>;
  aimPoint?: Vec2;
  targetId?: string;
  dodgeVector?: Vec2;
  moveVector?: Vec2;
  friendlyFireBlocked?: boolean;
  threatBulletIds?: ReadonlyArray<string>;
}

export interface TankCommand {
  moveX: number;
  moveY: number;
  aimAngle: number;
  fire: boolean;
  debug?: TankDebugOverlay;
}

export interface SafeZoneState {
  enabled: boolean;
  active: boolean;
  cx: number;
  cy: number;
  currentRadius: number;
  initialRadius: number;
  minRadius: number;
  startTime: number;
  damagePerSec: number;
  shrinkDuration?: number;
  remainingCountdown?: number;
  remainingShrinkTime?: number;
  shrinkSpeedMult?: number;
  noKillAccelEnabled?: boolean;
  noKillInterval?: number;
  noKillReduction?: number;
  timeSinceLastKill?: number;
  noKillTriggerCount?: number;
  lastAccelTime?: number | null;
  lastAccelLabel?: string | null;
}

export interface SelfTankView {
  id: string;
  teamId: string;
  teamIndex: number;
  tankClass: TankClassId;
  algorithmId: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  hullAngle: number;
  turretAngle: number;
  radius: number;
  hp: number;
  maxHp: number;
  shield: number;
  fireCooldown: number;
  maxFireCooldown: number;
  alive: boolean;
  overclockTimer: number;
  turboTimer: number;
  apTimer: number;
  shieldTimer: number;
  baseStats: Readonly<TankClassStats>;
  effectiveMoveSpeed: number;
  effectiveTurretTurnSpeed: number;
  effectiveFireCooldown: number;
  effectiveBulletSpeed: number;
  effectiveDamage: number;
  effectiveWallDamage: number;
  effectiveSplashRadius: number;
  effectiveSplashDamage: number;
  effectiveRange: number;
  effectiveBulletRadius: number;
}

export interface TankView {
  id: string;
  teamId: string;
  teamIndex: number;
  tankClass: TankClassId;
  algorithmId: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  hullAngle: number;
  turretAngle: number;
  radius: number;
  hp: number;
  maxHp: number;
  shield: number;
  fireCooldown: number;
  alive: boolean;
}

export interface BulletView {
  id: string;
  ownerId: string;
  teamId: string;
  tankClass: TankClassId;
  x: number;
  y: number;
  vx: number;
  vy: number;
  speed: number;
  radius: number;
  damage: number;
  splashRadius: number;
  splashDamage: number;
  wallDamage: number;
  remainingRange: number;
}

export interface PowerUpView {
  id: string;
  kind: PowerUpKind;
  x: number;
  y: number;
  radius: number;
  ready: boolean;
  spawnEta: number;
  ttl: number;
}

export interface MapView {
  cols: number;
  rows: number;
  tileSize: number;
  width: number;
  height: number;
  tiles: ReadonlyArray<TileKind>;
  tileHp: ReadonlyArray<number>;
  safeZone: Readonly<SafeZoneState>;
}

export interface MatchRulesView {
  friendlyFire: boolean;
  balance: Readonly<BalanceConfig>;
}

export interface TankObservation {
  tick: number;
  dt: number;
  elapsedTime: number;
  self: SelfTankView;
  teammates: ReadonlyArray<TankView>;
  enemies: ReadonlyArray<TankView>;
  bullets: ReadonlyArray<BulletView>;
  powerUps: ReadonlyArray<PowerUpView>;
  map: MapView;
  rules: MatchRulesView;
}

export interface AlgorithmMeta {
  id: string;
  name: string;
  shortLabel: string;
  version: string;
  author: string;
  description: string;
  badgeColor: string;
  isHuman?: boolean;
}

export interface AlgorithmContext {
  tankId: string;
  teamId: string;
  tankClass: TankClassId;
  seed: number;
}

export interface TankController {
  update(obs: TankObservation, teamMemory: Map<string, unknown>): TankCommand;
}

export interface TankAlgorithm {
  meta: AlgorithmMeta;
  createController(ctx: AlgorithmContext): TankController;
}

export interface TankEntity {
  id: string;
  name: string;
  teamId: string;
  teamIndex: number;
  teamColor: string;
  teamAccent: string;
  tankClass: TankClassId;
  algorithmId: string;
  algorithmLabel: string;
  isHuman: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  hullAngle: number;
  turretAngle: number;
  radius: number;
  hp: number;
  maxHp: number;
  shield: number;
  shieldTimer: number;
  overclockTimer: number;
  turboTimer: number;
  apTimer: number;
  fireCooldown: number;
  recoil: number;
  treadPhase: number;
  alive: boolean;
  deathTime: number | null;
  lastDebug?: TankDebugOverlay;
  lastDamageByTankId?: string;
  lastDamageByTeamId?: string;
}

export interface BulletEntity {
  id: string;
  ownerId: string;
  ownerTeamId: string;
  teamColor: string;
  tankClass: TankClassId;
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  vx: number;
  vy: number;
  speed: number;
  radius: number;
  damage: number;
  splashRadius: number;
  splashDamage: number;
  wallDamage: number;
  remainingRange: number;
  apEnhanced: boolean;
}

export interface PowerUpEntity {
  id: string;
  kind: PowerUpKind;
  x: number;
  y: number;
  radius: number;
  ready: boolean;
  spawnEta: number;
  ttl: number;
  age: number;
}

export interface TankMatchStats {
  tankId: string;
  tankName: string;
  teamId: string;
  teamName: string;
  teamColor: string;
  tankClass: TankClassId;
  algorithmId: string;
  algorithmName: string;
  alive: boolean;
  survivalTime: number;
  kills: number;
  friendlyKills: number;
  deaths: number;
  shotsFired: number;
  shotsHitEnemy: number;
  shotsHitFriendly: number;
  damageDealtEnemy: number;
  damageDealtFriendly: number;
  damageTaken: number;
  powerUpsCollected: number;
  wallsDestroyed: number;
  thinkCalls: number;
  totalThinkMs: number;
  thinkErrors: number;
}

export interface TeamMatchStats {
  teamId: string;
  teamName: string;
  color: string;
  totalTanks: number;
  aliveTanks: number;
  totalHp: number;
  maxTotalHp: number;
  kills: number;
  friendlyKills: number;
  damageDealtEnemy: number;
  damageDealtFriendly: number;
  powerUpsCollected: number;
  eliminatedAt: number | null;
}

export interface KillFeedEntry {
  id: string;
  time: number;
  killerName: string;
  killerTeamColor: string;
  victimName: string;
  victimTeamColor: string;
  friendlyFire: boolean;
  byZone: boolean;
  systemMessage?: string;
}

export type GameEvent =
  | {
      type: 'fire';
      tankId: string;
      teamColor: string;
      tankClass: TankClassId;
      x: number;
      y: number;
      angle: number;
    }
  | {
      type: 'hit_tank';
      x: number;
      y: number;
      damage: number;
      friendlyFire: boolean;
      shieldBlocked: boolean;
      teamColor: string;
    }
  | {
      type: 'hit_wall';
      x: number;
      y: number;
      tileKind: TileKind;
      destroyed: boolean;
    }
  | {
      type: 'explosion';
      x: number;
      y: number;
      radius: number;
      color: string;
      kind: 'tank' | 'shell';
    }
  | {
      type: 'tank_destroyed';
      tankId: string;
      x: number;
      y: number;
      teamColor: string;
      friendlyFire: boolean;
    }
  | {
      type: 'powerup_pickup';
      kind: PowerUpKind;
      x: number;
      y: number;
      tankId: string;
    }
  | {
      type: 'zone_accelerated';
      reason: 'no_kill' | 'manual_speed' | 'manual_trigger' | 'manual_adjust';
      reductionSeconds: number;
      speedMult: number;
    }
  | {
      type: 'match_end';
      winnerTeamId: string | null;
      reason: 'last_team_standing' | 'draw' | 'timeout';
    };

export interface GameSnapshot {
  tick: number;
  elapsedTime: number;
  phase: MatchPhase;
  mapId: MapPresetId;
  mapName: string;
  mapSeed: number;
  cols: number;
  rows: number;
  tileSize: number;
  width: number;
  height: number;
  tiles: ReadonlyArray<TileKind>;
  tileHp: ReadonlyArray<number>;
  tanks: ReadonlyArray<TankEntity>;
  bullets: ReadonlyArray<BulletEntity>;
  powerUps: ReadonlyArray<PowerUpEntity>;
  safeZone: Readonly<SafeZoneState>;
  teamStats: ReadonlyArray<TeamMatchStats>;
  tankStats: ReadonlyArray<TankMatchStats>;
  killFeed: ReadonlyArray<KillFeedEntry>;
  winnerTeamId: string | null;
  winnerTeamName: string | null;
  endReason: 'last_team_standing' | 'draw' | 'timeout' | null;
  friendlyFire: boolean;
}

export interface DebugRenderOptions {
  enabled: boolean;
  showPaths: boolean;
  showAim: boolean;
  showDodge: boolean;
  showStates: boolean;
  showFriendlyWarn: boolean;
}
