import type {
  BalanceConfig,
  BulletEntity,
  BulletView,
  MapView,
  PowerUpEntity,
  PowerUpView,
  SafeZoneState,
  SelfTankView,
  TankEntity,
  TankObservation,
  TankView,
} from './types';
import type { MapGrid } from './mapGrid';

export function computeEffectiveTankStats(tank: TankEntity, balance: BalanceConfig) {
  const base = balance.classes[tank.tankClass];
  const p = balance.powerUps;

  const moveMult = tank.turboTimer > 0 ? p.turboMoveSpeedMult : 1;
  const turretMult = tank.turboTimer > 0 ? p.turboTurretSpeedMult : 1;
  const fireRateMult = tank.overclockTimer > 0 ? p.overclockFireRateMult : 1;
  const bulletSpeedMult = tank.overclockTimer > 0 ? p.overclockBulletSpeedMult : 1;
  const dmgMult = tank.apTimer > 0 ? p.apDamageMult : 1;
  const wallMult = tank.apTimer > 0 ? p.apWallDamageMult : 1;

  return {
    base,
    effectiveMoveSpeed: base.moveSpeed * moveMult,
    effectiveTurretTurnSpeed: base.turretTurnSpeed * turretMult,
    effectiveFireCooldown: base.fireCooldown / fireRateMult,
    effectiveBulletSpeed: base.bulletSpeed * bulletSpeedMult,
    effectiveDamage: base.bulletDamage * dmgMult,
    effectiveWallDamage: base.wallDamage * wallMult,
    effectiveSplashRadius: base.splashRadius,
    effectiveSplashDamage: base.splashDamage * dmgMult,
    effectiveRange: base.bulletRange,
    effectiveBulletRadius: base.bulletRadius,
  };
}

export interface SharedFrameViews {
  allTankViews: TankView[];
  bulletViews: BulletView[];
  powerUpViews: PowerUpView[];
  mapView: MapView;
}

export function buildSharedFrameViews(
  tanks: ReadonlyArray<TankEntity>,
  bullets: ReadonlyArray<BulletEntity>,
  powerUps: ReadonlyArray<PowerUpEntity>,
  grid: MapGrid,
  safeZone: SafeZoneState,
): SharedFrameViews {
  const allTankViews: TankView[] = [];
  for (const t of tanks) {
    if (!t.alive) continue;
    allTankViews.push({
      id: t.id,
      teamId: t.teamId,
      teamIndex: t.teamIndex,
      tankClass: t.tankClass,
      algorithmId: t.algorithmId,
      x: t.x,
      y: t.y,
      vx: t.vx,
      vy: t.vy,
      hullAngle: t.hullAngle,
      turretAngle: t.turretAngle,
      radius: t.radius,
      hp: t.hp,
      maxHp: t.maxHp,
      shield: t.shield,
      fireCooldown: t.fireCooldown,
      alive: t.alive,
    });
  }

  const bulletViews: BulletView[] = bullets.map((b) => ({
    id: b.id,
    ownerId: b.ownerId,
    teamId: b.ownerTeamId,
    tankClass: b.tankClass,
    x: b.x,
    y: b.y,
    vx: b.vx,
    vy: b.vy,
    speed: b.speed,
    radius: b.radius,
    damage: b.damage,
    splashRadius: b.splashRadius,
    splashDamage: b.splashDamage,
    wallDamage: b.wallDamage,
    remainingRange: b.remainingRange,
  }));

  const powerUpViews: PowerUpView[] = powerUps.map((p) => ({
    id: p.id,
    kind: p.kind,
    x: p.x,
    y: p.y,
    radius: p.radius,
    ready: p.ready,
    spawnEta: p.spawnEta,
    ttl: p.ttl,
  }));

  const mapView: MapView = {
    cols: grid.cols,
    rows: grid.rows,
    tileSize: grid.tileSize,
    width: grid.width,
    height: grid.height,
    tiles: grid.tiles,
    tileHp: grid.tileHp,
    safeZone: { ...safeZone },
  };

  return { allTankViews, bulletViews, powerUpViews, mapView };
}

export function buildTankObservation(
  tank: TankEntity,
  tick: number,
  dt: number,
  elapsedTime: number,
  shared: SharedFrameViews,
  friendlyFire: boolean,
  balance: BalanceConfig,
): TankObservation {
  const eff = computeEffectiveTankStats(tank, balance);
  const self: SelfTankView = {
    id: tank.id,
    teamId: tank.teamId,
    teamIndex: tank.teamIndex,
    tankClass: tank.tankClass,
    algorithmId: tank.algorithmId,
    x: tank.x,
    y: tank.y,
    vx: tank.vx,
    vy: tank.vy,
    hullAngle: tank.hullAngle,
    turretAngle: tank.turretAngle,
    radius: tank.radius,
    hp: tank.hp,
    maxHp: tank.maxHp,
    shield: tank.shield,
    fireCooldown: tank.fireCooldown,
    maxFireCooldown: eff.effectiveFireCooldown,
    alive: tank.alive,
    overclockTimer: tank.overclockTimer,
    turboTimer: tank.turboTimer,
    apTimer: tank.apTimer,
    shieldTimer: tank.shieldTimer,
    baseStats: eff.base,
    effectiveMoveSpeed: eff.effectiveMoveSpeed,
    effectiveTurretTurnSpeed: eff.effectiveTurretTurnSpeed,
    effectiveFireCooldown: eff.effectiveFireCooldown,
    effectiveBulletSpeed: eff.effectiveBulletSpeed,
    effectiveDamage: eff.effectiveDamage,
    effectiveWallDamage: eff.effectiveWallDamage,
    effectiveSplashRadius: eff.effectiveSplashRadius,
    effectiveSplashDamage: eff.effectiveSplashDamage,
    effectiveRange: eff.effectiveRange,
    effectiveBulletRadius: eff.effectiveBulletRadius,
  };

  const teammates: TankView[] = [];
  const enemies: TankView[] = [];
  for (const tv of shared.allTankViews) {
    if (tv.id === tank.id) continue;
    if (tv.teamId === tank.teamId) {
      teammates.push(tv);
    } else {
      enemies.push(tv);
    }
  }

  return {
    tick,
    dt,
    elapsedTime,
    self,
    teammates,
    enemies,
    bullets: shared.bulletViews,
    powerUps: shared.powerUpViews,
    map: shared.mapView,
    rules: {
      friendlyFire,
      balance,
    },
  };
}
