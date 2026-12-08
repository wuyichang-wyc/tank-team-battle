import type { DebugRenderOptions, GameSnapshot } from '../engine/types';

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
      ctx.save();
      ctx.font = 'bold 9px ui-monospace, SFMono-Regular, Menlo, monospace';
      const label = dbg.stateLabel;
      const w = ctx.measureText(label).width + 8;
      const x = tank.x - w / 2;
      const y = tank.y + tank.radius + 6;
      ctx.fillStyle =
        label === 'HOLD_ALLY'
          ? 'rgba(180, 83, 9, 0.88)'
          : label === 'DODGE'
            ? 'rgba(134, 25, 143, 0.88)'
            : label === 'BREACH'
              ? 'rgba(154, 52, 18, 0.88)'
              : 'rgba(15, 23, 42, 0.82)';
      ctx.fillRect(x, y, w, 13);
      ctx.strokeStyle = label === 'HOLD_ALLY' ? '#fbbf24' : 'rgba(148, 163, 184, 0.4)';
      ctx.lineWidth = 0.8;
      ctx.strokeRect(x, y, w, 13);
      ctx.fillStyle = '#f8fafc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, tank.x, y + 6.7);
      ctx.restore();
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
