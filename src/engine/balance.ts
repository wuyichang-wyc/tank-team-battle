import type {
  BalanceConfig,
  PowerUpKind,
  TankClassId,
  TankClassStats,
  TeamPalette,
} from './types';

export const MAP_COLS = 48;
export const MAP_ROWS = 32;
export const TILE_SIZE = 32;
export const WORLD_WIDTH = MAP_COLS * TILE_SIZE; // 1536
export const WORLD_HEIGHT = MAP_ROWS * TILE_SIZE; // 1024

export const FIXED_DT = 1 / 60;
export const MAX_FRAME_DT = 0.05;
export const MAX_TEAMS = 6;
export const MIN_TEAMS = 2;
export const MAX_TANKS_PER_TEAM = 8;
export const MAX_TOTAL_TANKS = 30;
export const POWERUP_RADIUS = 14;
export const MATCH_HARD_TIMEOUT = 300; // 5 min hard safety cap

export const TANK_CLASS_ORDER: ReadonlyArray<TankClassId> = [
  'assault',
  'heavy',
  'sniper',
  'scout',
  'demolisher',
];

export const POWERUP_ORDER: ReadonlyArray<PowerUpKind> = [
  'repair',
  'shield',
  'overclock',
  'turbo',
  'ap_rounds',
];

export const POWERUP_META: Record<
  PowerUpKind,
  { name: string; shortTag: string; color: string; desc: string }
> = {
  repair: {
    name: '维修包',
    shortTag: '+HP',
    color: '#22c55e',
    desc: '立即恢复一定比例的最大生命值',
  },
  shield: {
    name: '能量护盾',
    shortTag: 'SHD',
    color: '#38bdf8',
    desc: '获得临时吸收伤害的护盾值',
  },
  overclock: {
    name: '火力超频',
    shortTag: 'OVR',
    color: '#facc15',
    desc: '临时提升射速与炮弹飞行速度',
  },
  turbo: {
    name: '涡轮加速',
    shortTag: 'SPD',
    color: '#fb923c',
    desc: '临时提升车体移速与炮塔转速',
  },
  ap_rounds: {
    name: '穿甲弹药',
    shortTag: 'AP',
    color: '#f43f5e',
    desc: '临时提升单发伤害与破墙威力',
  },
};

export const TEAM_PALETTES: ReadonlyArray<TeamPalette> = [
  {
    id: 'cyan',
    name: '苍穹蓝',
    primary: '#38bdf8',
    secondary: '#0369a1',
    glow: 'rgba(56, 189, 248, 0.35)',
    bullet: '#7dd3fc',
  },
  {
    id: 'crimson',
    name: '绯红',
    primary: '#f43f5e',
    secondary: '#9f1239',
    glow: 'rgba(244, 63, 94, 0.35)',
    bullet: '#fda4af',
  },
  {
    id: 'emerald',
    name: '翡翠绿',
    primary: '#34d399',
    secondary: '#047857',
    glow: 'rgba(52, 211, 153, 0.35)',
    bullet: '#6ee7b7',
  },
  {
    id: 'amber',
    name: '琥珀金',
    primary: '#fbbf24',
    secondary: '#b45309',
    glow: 'rgba(251, 191, 36, 0.35)',
    bullet: '#fde68a',
  },
  {
    id: 'violet',
    name: '极光紫',
    primary: '#a855f7',
    secondary: '#6b21a8',
    glow: 'rgba(168, 85, 247, 0.35)',
    bullet: '#d8b4fe',
  },
  {
    id: 'orange',
    name: '炽橙',
    primary: '#fb923c',
    secondary: '#c2410c',
    glow: 'rgba(251, 146, 60, 0.35)',
    bullet: '#fed7aa',
  },
];

export const DEFAULT_BALANCE_CONFIG: BalanceConfig = {
  classes: {
    assault: {
      id: 'assault',
      name: '突击坦',
      shortTag: '突击',
      roleDesc: '均衡全能，攻防与机动稳定，适应任意地形',
      maxHp: 120,
      moveSpeed: 115,
      turretTurnSpeed: 5.2,
      fireCooldown: 0.48,
      bulletDamage: 24,
      bulletSpeed: 430,
      bulletRadius: 4,
      bulletRange: 580,
      wallDamage: 1.0,
      splashRadius: 0,
      splashDamage: 0,
      tankRadius: 12.5,
    },
    heavy: {
      id: 'heavy',
      name: '重装坦',
      shortTag: '重装',
      roleDesc: '前排重甲与强力破墙炮，适合推进与拆解工事',
      maxHp: 210,
      moveSpeed: 84,
      turretTurnSpeed: 3.2,
      fireCooldown: 0.95,
      bulletDamage: 42,
      bulletSpeed: 360,
      bulletRadius: 5.5,
      bulletRange: 540,
      wallDamage: 2.5,
      splashRadius: 0,
      splashDamage: 0,
      tankRadius: 14,
    },
    sniper: {
      id: 'sniper',
      name: '狙击坦',
      shortTag: '狙击',
      roleDesc: '超快弹速与超远射程点杀，脆皮惧怕近身缠斗',
      maxHp: 85,
      moveSpeed: 104,
      turretTurnSpeed: 4.2,
      fireCooldown: 1.35,
      bulletDamage: 56,
      bulletSpeed: 760,
      bulletRadius: 3.5,
      bulletRange: 860,
      wallDamage: 1.0,
      splashRadius: 0,
      splashDamage: 0,
      tankRadius: 12,
    },
    scout: {
      id: 'scout',
      name: '游击坦',
      shortTag: '游击',
      roleDesc: '极速绕后、闪避弹道与抢占道具，近战连射压制',
      maxHp: 90,
      moveSpeed: 148,
      turretTurnSpeed: 6.8,
      fireCooldown: 0.24,
      bulletDamage: 12,
      bulletSpeed: 470,
      bulletRadius: 3,
      bulletRange: 360,
      wallDamage: 0.5,
      splashRadius: 0,
      splashDamage: 0,
      tankRadius: 11,
    },
    demolisher: {
      id: 'demolisher',
      name: '爆破坦',
      shortTag: '爆破',
      roleDesc: '高爆范围溅射与成片拆墙，严苛考验防误伤能力',
      maxHp: 140,
      moveSpeed: 94,
      turretTurnSpeed: 3.6,
      fireCooldown: 1.15,
      bulletDamage: 34,
      bulletSpeed: 300,
      bulletRadius: 5.5,
      bulletRange: 480,
      wallDamage: 2.5,
      splashRadius: 54,
      splashDamage: 22,
      tankRadius: 13.5,
    },
  },
  powerUps: {
    enabled: true,
    spawnInterval: 11,
    maxActive: 5,
    warningDuration: 2.0,
    lifetime: 22,
    repairPercent: 0.4,
    shieldAmount: 60,
    shieldDuration: 10,
    overclockDuration: 8,
    overclockFireRateMult: 1.4,
    overclockBulletSpeedMult: 1.2,
    turboDuration: 8,
    turboMoveSpeedMult: 1.35,
    turboTurretSpeedMult: 1.3,
    apDuration: 9,
    apDamageMult: 1.3,
    apWallDamageMult: 2.0,
  },
  terrain: {
    brickHp: 2,
    reinforcedHp: 5,
    roadSpeedMult: 1.22,
    mudSpeedMult: 0.68,
  },
  suddenDeath: {
    enabled: true,
    startTime: 120,
    shrinkDuration: 75,
    minRadius: 120,
    damagePerSec: 16,
    noKillAccelEnabled: true,
    noKillInterval: 15,
    noKillReduction: 15,
  },
};

export function cloneBalanceConfig(cfg: BalanceConfig = DEFAULT_BALANCE_CONFIG): BalanceConfig {
  return structuredClone(cfg);
}

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeClassStats(
  raw: Partial<TankClassStats> | undefined,
  def: TankClassStats,
): TankClassStats {
  return {
    id: def.id,
    name: def.name,
    shortTag: def.shortTag,
    roleDesc: def.roleDesc,
    maxHp: clampNum(raw?.maxHp, def.maxHp, 30, 600),
    moveSpeed: clampNum(raw?.moveSpeed, def.moveSpeed, 40, 260),
    turretTurnSpeed: clampNum(raw?.turretTurnSpeed, def.turretTurnSpeed, 1, 15),
    fireCooldown: clampNum(raw?.fireCooldown, def.fireCooldown, 0.1, 4.0),
    bulletDamage: clampNum(raw?.bulletDamage, def.bulletDamage, 4, 200),
    bulletSpeed: clampNum(raw?.bulletSpeed, def.bulletSpeed, 150, 1200),
    bulletRadius: clampNum(raw?.bulletRadius, def.bulletRadius, 2, 10),
    bulletRange: clampNum(raw?.bulletRange, def.bulletRange, 180, 1400),
    wallDamage: clampNum(raw?.wallDamage, def.wallDamage, 0.25, 10),
    splashRadius: clampNum(raw?.splashRadius, def.splashRadius, 0, 120),
    splashDamage: clampNum(raw?.splashDamage, def.splashDamage, 0, 150),
    tankRadius: clampNum(raw?.tankRadius, def.tankRadius, 9, 15),
  };
}

export function sanitizeBalanceConfig(raw: unknown): BalanceConfig {
  const def = DEFAULT_BALANCE_CONFIG;
  if (!raw || typeof raw !== 'object') {
    return cloneBalanceConfig(def);
  }
  const obj = raw as Partial<BalanceConfig>;
  const rawClasses = (obj.classes ?? {}) as Partial<Record<TankClassId, Partial<TankClassStats>>>;
  const classes: Record<TankClassId, TankClassStats> = {
    assault: sanitizeClassStats(rawClasses.assault, def.classes.assault),
    heavy: sanitizeClassStats(rawClasses.heavy, def.classes.heavy),
    sniper: sanitizeClassStats(rawClasses.sniper, def.classes.sniper),
    scout: sanitizeClassStats(rawClasses.scout, def.classes.scout),
    demolisher: sanitizeClassStats(rawClasses.demolisher, def.classes.demolisher),
  };

  const rp = obj.powerUps ?? ({} as Partial<BalanceConfig['powerUps']>);
  const rt = obj.terrain ?? ({} as Partial<BalanceConfig['terrain']>);
  const rs = obj.suddenDeath ?? ({} as Partial<BalanceConfig['suddenDeath']>);

  return {
    classes,
    powerUps: {
      enabled: typeof rp.enabled === 'boolean' ? rp.enabled : def.powerUps.enabled,
      spawnInterval: clampNum(rp.spawnInterval, def.powerUps.spawnInterval, 3, 45),
      maxActive: Math.round(clampNum(rp.maxActive, def.powerUps.maxActive, 1, 15)),
      warningDuration: clampNum(rp.warningDuration, def.powerUps.warningDuration, 0.5, 5),
      lifetime: clampNum(rp.lifetime, def.powerUps.lifetime, 5, 60),
      repairPercent: clampNum(rp.repairPercent, def.powerUps.repairPercent, 0.1, 1.0),
      shieldAmount: clampNum(rp.shieldAmount, def.powerUps.shieldAmount, 15, 250),
      shieldDuration: clampNum(rp.shieldDuration, def.powerUps.shieldDuration, 3, 30),
      overclockDuration: clampNum(rp.overclockDuration, def.powerUps.overclockDuration, 3, 25),
      overclockFireRateMult: clampNum(rp.overclockFireRateMult, def.powerUps.overclockFireRateMult, 1.1, 2.5),
      overclockBulletSpeedMult: clampNum(rp.overclockBulletSpeedMult, def.powerUps.overclockBulletSpeedMult, 1.0, 2.0),
      turboDuration: clampNum(rp.turboDuration, def.powerUps.turboDuration, 3, 25),
      turboMoveSpeedMult: clampNum(rp.turboMoveSpeedMult, def.powerUps.turboMoveSpeedMult, 1.1, 2.0),
      turboTurretSpeedMult: clampNum(rp.turboTurretSpeedMult, def.powerUps.turboTurretSpeedMult, 1.0, 2.0),
      apDuration: clampNum(rp.apDuration, def.powerUps.apDuration, 3, 25),
      apDamageMult: clampNum(rp.apDamageMult, def.powerUps.apDamageMult, 1.1, 2.5),
      apWallDamageMult: clampNum(rp.apWallDamageMult, def.powerUps.apWallDamageMult, 1.0, 5.0),
    },
    terrain: {
      brickHp: clampNum(rt.brickHp, def.terrain.brickHp, 1, 10),
      reinforcedHp: clampNum(rt.reinforcedHp, def.terrain.reinforcedHp, 2, 20),
      roadSpeedMult: clampNum(rt.roadSpeedMult, def.terrain.roadSpeedMult, 1.0, 1.6),
      mudSpeedMult: clampNum(rt.mudSpeedMult, def.terrain.mudSpeedMult, 0.35, 1.0),
    },
    suddenDeath: {
      enabled: typeof rs.enabled === 'boolean' ? rs.enabled : def.suddenDeath.enabled,
      startTime: clampNum(rs.startTime, def.suddenDeath.startTime, 0, 300),
      shrinkDuration: clampNum(rs.shrinkDuration, def.suddenDeath.shrinkDuration, 5, 240),
      minRadius: clampNum(rs.minRadius, def.suddenDeath.minRadius, 60, 400),
      damagePerSec: clampNum(rs.damagePerSec, def.suddenDeath.damagePerSec, 4, 60),
      noKillAccelEnabled:
        typeof rs.noKillAccelEnabled === 'boolean'
          ? rs.noKillAccelEnabled
          : def.suddenDeath.noKillAccelEnabled,
      noKillInterval: clampNum(rs.noKillInterval, def.suddenDeath.noKillInterval, 3, 60),
      noKillReduction: clampNum(rs.noKillReduction, def.suddenDeath.noKillReduction, 1, 60),
    },
  };
}
