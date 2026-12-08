import type { DebugRenderOptions, GameSnapshot, TankDebugOverlay } from '../engine/types';

export type DebugStateTone = 'default' | 'hold_ally' | 'dodge' | 'breach';

export interface ResolvedDebugStateBadge {
  text: string;
  tone: DebugStateTone;
}

const STATE_TOKEN_ZH: Readonly<Record<string, string>> = {
  // Core combat / movement
  IDLE: '待命',
  INIT: '初始化',
  DEAD: '已阵亡',
  VICTORY: '胜利',
  PLAYER: '玩家操控',
  PATROL: '巡逻',
  TRACK: '索敌',
  APPROACH: '接近',
  ADVANCE: '推进',
  CHASE: '追击',
  HUNT: '猎杀',
  ENGAGE: '交火',
  PRESS: '压进',
  PUSH: '强推',
  FLANK: '包抄',
  CROSSFIRE: '交叉火力',
  STRAFE: '游走',
  SNIPE: '狙击',
  SPLASH: '溅射压制',
  HOLD: '架枪',
  SECURE: '控场',
  KITE: '拉扯',
  PEEK_HIDE: '闪身装填',
  RETREAT: '撤退',
  REGROUP: '集结',
  FORM: '编队',

  // FFA / multi-team modes
  HOLD_FFA: '混战稳守',
  VULTURE: '收割',
  FFA_EVADE: '混战避让',
  FFA_KILL: '残血收割',
  FFA_KITE: '混战拉扯',
  FFA_HOLD: '混战架枪',

  // Zone / loot
  ZONE: '进圈',
  ZONE_IN: '进圈',
  ROTATE: '转移进圈',
  LOOT: '拾补给',
  SUPPLY: '拾补给',
  POWERUP: '拾补给',
  HEAL: '吃血包',
  SALVAGE: '急修补给',

  // High-priority highlight states
  DODGE: '躲避来弹',
  EVADE: '躲避来弹',
  HOLD_ALLY: '防误伤停火',
  SIDESTEP_FF: '防误伤让线',
  BREACH: '破墙开路',
};

const HOLD_ALLY_TOKENS = new Set(['HOLD_ALLY', 'SIDESTEP_FF']);
const DODGE_TOKENS = new Set(['DODGE', 'EVADE', 'FFA_EVADE']);
const BREACH_TOKENS = new Set(['BREACH']);

const STATE_BADGE_STYLES: Readonly<
  Record<DebugStateTone, { fill: string; stroke: string; text: string }>
> = {
  hold_ally: {
    fill: 'rgba(180, 83, 9, 0.90)',
    stroke: '#fbbf24',
    text: '#fef3c7',
  },
  dodge: {
    fill: 'rgba(134, 25, 143, 0.90)',
    stroke: '#e879f9',
    text: '#fae8ff',
  },
  breach: {
    fill: 'rgba(154, 52, 18, 0.90)',
    stroke: '#fb923c',
    text: '#ffedd5',
  },
  default: {
    fill: 'rgba(15, 23, 42, 0.84)',
    stroke: 'rgba(148, 163, 184, 0.45)',
    text: '#f8fafc',
  },
};

function detectToneFromToken(token: string): DebugStateTone {
  if (HOLD_ALLY_TOKENS.has(token)) return 'hold_ally';
  if (DODGE_TOKENS.has(token)) return 'dodge';
  if (BREACH_TOKENS.has(token)) return 'breach';
  return 'default';
}

function detectToneFromChinese(text: string): DebugStateTone {
  if (text.includes('误伤') || text.includes('队友射线') || text.includes('避开队友')) {
    return 'hold_ally';
  }
  if (text.includes('躲避') || text.includes('躲弹') || text.includes('避让')) {
    return 'dodge';
  }
  if (text.includes('破墙') || text.includes('清理砖墙')) {
    return 'breach';
  }
  return 'default';
}

/**
 * Normalize any algorithm's raw debug stateLabel (English token, composite
 * `MODE:ACTION`, or Chinese phrase) into a consistent Chinese badge label
 * and resolve its highlight tone.
 */
export function resolveDebugStateBadge(
  rawLabel: string,
  dbg?: Pick<TankDebugOverlay, 'friendlyFireBlocked'>,
): ResolvedDebugStateBadge {
  const trimmed = rawLabel.trim();
  if (!trimmed) {
    return { text: '', tone: 'default' };
  }

  const parts = trimmed.split(':').map((p) => p.trim()).filter(Boolean);
  const translatedParts: string[] = [];
  let tone: DebugStateTone = 'default';

  for (const part of parts) {
    const upper = part.toUpperCase();
    const mapped = STATE_TOKEN_ZH[upper] ?? part;
    if (translatedParts[translatedParts.length - 1] !== mapped) {
      translatedParts.push(mapped);
    }

    const partTone =
      detectToneFromToken(upper) !== 'default'
        ? detectToneFromToken(upper)
        : detectToneFromChinese(mapped);
    if (partTone === 'hold_ally') {
      tone = 'hold_ally';
    } else if (partTone === 'dodge' && tone !== 'hold_ally') {
      tone = 'dodge';
    } else if (partTone === 'breach' && tone === 'default') {
      tone = 'breach';
    }
  }

  const text = translatedParts.join('·');
  if (tone === 'default' && dbg?.friendlyFireBlocked) {
    tone = 'hold_ally';
  }

  return { text, tone };
}

export function renderDebugOverlay(
  ctx: CanvasRenderingContext2D,
  snapshot: GameSnapshot,
  options: DebugRenderOptions,
): void {
  if (!options.enabled) return;

  const bulletById = new Map(snapshot.bullets.map((b) => [b.id, b]));

  ctx.save();

  for (const tank of snapshot.tanks) {
    if (!tank.alive || !tank.lastDebug) continue;
    const dbg = tank.lastDebug;

    // 1. A* planned path polyline
    if (options.showPaths && dbg.path && dbg.path.length > 0) {
      ctx.save();
      ctx.strokeStyle = tank.teamColor;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(tank.x, tank.y);
      for (const wp of dbg.path) {
        ctx.lineTo(wp.x, wp.y);
      }
      ctx.stroke();
      ctx.setLineDash([]);

      // Waypoint dots
      ctx.fillStyle = tank.teamColor;
      for (let i = 0; i < dbg.path.length; i += 2) {
        const wp = dbg.path[i];
        ctx.beginPath();
        ctx.arc(wp.x, wp.y, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // 2. Aim lead point & target reticle
    if (options.showAim && dbg.aimPoint) {
      ctx.save();
      ctx.strokeStyle = dbg.friendlyFireBlocked ? '#fbbf24' : tank.teamColor;
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(tank.x, tank.y);
      ctx.lineTo(dbg.aimPoint.x, dbg.aimPoint.y);
      ctx.stroke();
      ctx.setLineDash([]);

      // Aim diamond
      ctx.globalAlpha = 0.85;
      ctx.strokeStyle = dbg.friendlyFireBlocked ? '#fbbf24' : '#f8fafc';
      ctx.lineWidth = 1.5;
      const ax = dbg.aimPoint.x;
      const ay = dbg.aimPoint.y;
      ctx.beginPath();
      ctx.moveTo(ax, ay - 5);
      ctx.lineTo(ax + 5, ay);
      ctx.lineTo(ax, ay + 5);
      ctx.lineTo(ax - 5, ay);
      ctx.closePath();
      ctx.stroke();
      ctx.restore();
    }

    // 3. Bullet threat rays & evasive dodge vector
    if (options.showDodge) {
      if (dbg.threatBulletIds && dbg.threatBulletIds.length > 0) {
        ctx.save();
        ctx.strokeStyle = '#fb7185';
        ctx.globalAlpha = 0.7;
        ctx.lineWidth = 1.4;
        ctx.setLineDash([3, 3]);
        for (const bid of dbg.threatBulletIds) {
          const b = bulletById.get(bid);
          if (!b) continue;
          ctx.beginPath();
          ctx.moveTo(b.x, b.y);
          ctx.lineTo(tank.x, tank.y);
          ctx.stroke();
        }
        ctx.restore();
      }

      if (dbg.dodgeVector && Math.hypot(dbg.dodgeVector.x, dbg.dodgeVector.y) > 0.05) {
        drawArrow(
          ctx,
          tank.x,
          tank.y,
          tank.x + dbg.dodgeVector.x * 38,
          tank.y + dbg.dodgeVector.y * 38,
          '#e879f9',
          2.2,
        );
      }
    }

    // 4. Friendly-fire hold barrier indicator
    if (options.showFriendlyWarn && dbg.friendlyFireBlocked) {
      ctx.save();
      const bx = tank.x + Math.cos(tank.turretAngle) * (tank.radius + 18);
      const by = tank.y + Math.sin(tank.turretAngle) * (tank.radius + 18);
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(bx - 5, by - 5);
      ctx.lineTo(bx + 5, by + 5);
      ctx.moveTo(bx + 5, by - 5);
      ctx.lineTo(bx - 5, by + 5);
      ctx.stroke();
      ctx.restore();
    }

    // 5. AI state badge below tank
    if (options.showStates && dbg.stateLabel) {
      const badge = resolveDebugStateBadge(dbg.stateLabel, dbg);
      if (badge.text) {
        const style = STATE_BADGE_STYLES[badge.tone];
        ctx.save();
        ctx.font = '600 9.5px "PingFang SC", "Microsoft YaHei", ui-sans-serif, system-ui, sans-serif';
        const w = ctx.measureText(badge.text).width + 9;
        const h = 14;
        const x = tank.x - w / 2;
        const y = tank.y + tank.radius + 6;
        ctx.fillStyle = style.fill;
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = style.stroke;
        ctx.lineWidth = badge.tone === 'default' ? 0.8 : 1;
        ctx.strokeRect(x, y, w, h);
        ctx.fillStyle = style.text;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(badge.text, tank.x, y + h / 2 + 0.4);
        ctx.restore();
      }
    }
  }

  ctx.restore();
}

function drawArrow(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: string,
  width: number,
): void {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const head = 7;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - head * Math.cos(angle - 0.5), y2 - head * Math.sin(angle - 0.5));
  ctx.lineTo(x2 - head * Math.cos(angle + 0.5), y2 - head * Math.sin(angle + 0.5));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}
