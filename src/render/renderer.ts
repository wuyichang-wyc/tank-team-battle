import { DEFAULT_BALANCE_CONFIG, POWERUP_META } from '../engine/balance';
import type { MapDefinition } from '../engine/maps';
import type {
  BulletEntity,
  DebugRenderOptions,
  GameSnapshot,
  PowerUpEntity,
  TankEntity,
  TileKind,
} from '../engine/types';
import type { BattleCamera } from './camera';
import { renderDebugOverlay } from './debugOverlay';
import type { ParticleSystem } from './particles';

export class BattleRenderer {
  render(
    ctx: CanvasRenderingContext2D,
    canvas: HTMLCanvasElement,
    snapshot: GameSnapshot,
    camera: BattleCamera,
    particles: ParticleSystem,
    debugOptions: DebugRenderOptions,
    hoveredTankId: string | null,
    humanAimWorld?: { x: number; y: number } | null,
  ): void {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cssW = canvas.clientWidth || 1200;
    const cssH = canvas.clientHeight || 760;
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }
    camera.setViewport(cssW, cssH);

    // Outer letterbox canvas background
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#040811';
    ctx.fillRect(0, 0, cssW, cssH);

    // World space transform
    camera.applyTransform(ctx, dpr);

    // Battlefield base
    ctx.fillStyle = '#0a1220';
    ctx.fillRect(0, 0, snapshot.width, snapshot.height);

    this.drawFloorGrid(ctx, snapshot);
    this.drawTerrain(ctx, snapshot);
    particles.renderGroundMarks(ctx);
    this.drawPowerUps(ctx, snapshot.powerUps, snapshot.elapsedTime);
    this.drawBullets(ctx, snapshot.bullets);
    this.drawTanks(ctx, snapshot.tanks, snapshot.elapsedTime, camera.getFollowTankId(), hoveredTankId);
    particles.renderEffects(ctx);
    this.drawSafeZone(ctx, snapshot);
    renderDebugOverlay(ctx, snapshot, debugOptions);

    if (humanAimWorld) {
      this.drawHumanCrosshair(ctx, humanAimWorld.x, humanAimWorld.y);
    }

    // Battlefield crisp border frame
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
    ctx.lineWidth = 2.5;
    ctx.strokeRect(0, 0, snapshot.width, snapshot.height);
  }

  private drawFloorGrid(ctx: CanvasRenderingContext2D, snapshot: GameSnapshot): void {
    const ts = snapshot.tileSize;
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.055)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let c = 0; c <= snapshot.cols; c++) {
      const x = c * ts;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, snapshot.height);
    }
    for (let r = 0; r <= snapshot.rows; r++) {
      const y = r * ts;
      ctx.moveTo(0, y);
      ctx.lineTo(snapshot.width, y);
    }
    ctx.stroke();

    // Subtle sector lines every 8 tiles
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.08)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let c = 8; c < snapshot.cols; c += 8) {
      ctx.moveTo(c * ts, 0);
      ctx.lineTo(c * ts, snapshot.height);
    }
    for (let r = 8; r < snapshot.rows; r += 8) {
      ctx.moveTo(0, r * ts);
      ctx.lineTo(snapshot.width, r * ts);
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawTerrain(ctx: CanvasRenderingContext2D, snapshot: GameSnapshot): void {
    const { cols, rows, tileSize: ts, tiles, tileHp, elapsedTime } = snapshot;
    const maxBrickHp = DEFAULT_BALANCE_CONFIG.terrain.brickHp;
    const maxReinfHp = DEFAULT_BALANCE_CONFIG.terrain.reinforcedHp;

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const kind = tiles[idx];
        if (kind === 'empty') continue;

        const x = c * ts;
        const y = r * ts;

        switch (kind) {
          case 'road':
            ctx.fillStyle = '#142235';
            ctx.fillRect(x, y, ts, ts);
            ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
            ctx.fillRect(x + 2, y + 2, ts - 4, 2);
            ctx.fillRect(x + 2, y + ts - 4, ts - 4, 2);
            break;

          case 'mud':
            ctx.fillStyle = '#251e18';
            ctx.fillRect(x, y, ts, ts);
            ctx.fillStyle = 'rgba(180, 120, 60, 0.25)';
            ctx.fillRect(x + 4, y + 6, 7, 4);
            ctx.fillRect(x + 18, y + 14, 9, 5);
            ctx.fillRect(x + 8, y + 22, 6, 4);
            break;

          case 'water': {
            ctx.fillStyle = '#0c3559';
            ctx.fillRect(x, y, ts, ts);
            const wave = Math.sin(elapsedTime * 2.6 + c * 0.7 + r * 0.5) * 0.5 + 0.5;
            ctx.fillStyle = `rgba(56, 189, 248, ${0.12 + wave * 0.12})`;
            ctx.fillRect(x + 3, y + 6 + wave * 4, ts - 6, 3);
            ctx.fillRect(x + 7, y + 18 - wave * 3, ts - 12, 2.5);
            ctx.strokeStyle = 'rgba(125, 211, 252, 0.2)';
            ctx.lineWidth = 1;
            ctx.strokeRect(x + 0.5, y + 0.5, ts - 1, ts - 1);
            break;
          }

          case 'brick': {
            const hp = tileHp[idx];
            const dmgFrac = 1 - Math.min(1, hp / Math.max(1, maxBrickHp));
            ctx.fillStyle = '#7c2d12';
            ctx.fillRect(x + 1, y + 1, ts - 2, ts - 2);
            ctx.fillStyle = '#b45309';
            // Layered bricks
            ctx.fillRect(x + 2, y + 2, 13, 8);
            ctx.fillRect(x + 17, y + 2, 13, 8);
            ctx.fillRect(x + 2, y + 12, 7, 8);
            ctx.fillRect(x + 11, y + 12, 12, 8);
            ctx.fillRect(x + 25, y + 12, 5, 8);
            ctx.fillRect(x + 2, y + 22, 14, 8);
            ctx.fillRect(x + 18, y + 22, 12, 8);
            // Highlight edge
            ctx.fillStyle = 'rgba(254, 215, 170, 0.16)';
            ctx.fillRect(x + 2, y + 2, ts - 4, 2);

            if (dmgFrac > 0.15) {
              this.drawWallCracks(ctx, x, y, ts, dmgFrac);
            }
            break;
          }

          case 'reinforced': {
            const hp = tileHp[idx];
            const dmgFrac = 1 - Math.min(1, hp / Math.max(1, maxReinfHp));
            ctx.fillStyle = '#334155';
            ctx.fillRect(x + 1, y + 1, ts - 2, ts - 2);
            ctx.fillStyle = '#475569';
            ctx.fillRect(x + 3, y + 3, ts - 6, ts - 6);
            ctx.strokeStyle = '#94a3b8';
            ctx.lineWidth = 1.4;
            ctx.strokeRect(x + 4, y + 4, ts - 8, ts - 8);
            // Corner rivets
            ctx.fillStyle = '#cbd5e1';
            ctx.fillRect(x + 5, y + 5, 2.5, 2.5);
            ctx.fillRect(x + ts - 7.5, y + 5, 2.5, 2.5);
            ctx.fillRect(x + 5, y + ts - 7.5, 2.5, 2.5);
            ctx.fillRect(x + ts - 7.5, y + ts - 7.5, 2.5, 2.5);
            // Center amber tactical band
            ctx.fillStyle = 'rgba(251, 191, 36, 0.35)';
            ctx.fillRect(x + 10, y + 14, ts - 20, 4);

            if (dmgFrac > 0.15) {
              this.drawWallCracks(ctx, x, y, ts, dmgFrac);
            }
            break;
          }

          case 'steel': {
            let size = ts;
            if (
              snapshot.mapId === 'iron-core-ring' &&
              Math.abs(c + 0.5 - cols / 2) < 1 &&
              Math.abs(r + 0.5 - rows / 2) < 1
            ) {
              // The four center collision tiles form one solid steel block.
              if (c !== cols / 2 - 1 || r !== rows / 2 - 1) break;
              size = 2 * ts;
            }
            ctx.fillStyle = '#1e293b';
            ctx.fillRect(x, y, size, size);
            ctx.fillStyle = '#475569';
            ctx.fillRect(x + 2, y + 2, size - 4, size - 4);
            ctx.fillStyle = '#64748b';
            ctx.fillRect(x + 2, y + 2, size - 4, 4);
            ctx.fillRect(x + 2, y + 2, 4, size - 4);
            ctx.fillStyle = '#0f172a';
            ctx.fillRect(x + 8, y + 8, size - 16, size - 16);
            ctx.strokeStyle = '#94a3b8';
            ctx.lineWidth = 1;
            ctx.strokeRect(x + 8.5, y + 8.5, size - 17, size - 17);
            break;
          }
        }
      }
    }
  }

  private drawWallCracks(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    _ts: number,
    intensity: number,
  ): void {
    ctx.save();
    ctx.strokeStyle = `rgba(15, 23, 42, ${0.55 + intensity * 0.4})`;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(x + 5, y + 6);
    ctx.lineTo(x + 15, y + 14);
    ctx.lineTo(x + 11, y + 25);
    if (intensity > 0.45) {
      ctx.moveTo(x + 15, y + 14);
      ctx.lineTo(x + 26, y + 19);
      ctx.moveTo(x + 24, y + 5);
      ctx.lineTo(x + 15, y + 14);
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawPowerUps(
    ctx: CanvasRenderingContext2D,
    powerUps: ReadonlyArray<PowerUpEntity>,
    elapsed: number,
  ): void {
    for (const p of powerUps) {
      const meta = POWERUP_META[p.kind];
      ctx.save();
      ctx.translate(p.x, p.y);

      if (!p.ready) {
        // Pre-spawn landing beacon
        const pulse = Math.sin(elapsed * 9) * 0.2 + 0.8;
        const ringR = p.radius + p.spawnEta * 9;
        ctx.strokeStyle = meta.color;
        ctx.globalAlpha = 0.55 * pulse;
        ctx.lineWidth = 2;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.arc(0, 0, ringR, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.globalAlpha = 0.7;
        ctx.fillStyle = meta.color;
        ctx.font = 'bold 9px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${p.spawnEta.toFixed(1)}s`, 0, 0);
        ctx.restore();
        continue;
      }

      // Low-TTL blink
      if (p.ttl < 3.5 && Math.floor(elapsed * 10) % 2 === 0) {
        ctx.globalAlpha = 0.45;
      }

      const bob = Math.sin(elapsed * 4.5 + p.age) * 1.5;
      ctx.translate(0, bob);

      // Outer glow halo
      const glow = ctx.createRadialGradient(0, 0, 2, 0, 0, p.radius + 9);
      glow.addColorStop(0, `${meta.color}55`);
      glow.addColorStop(1, `${meta.color}00`);
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(0, 0, p.radius + 9, 0, Math.PI * 2);
      ctx.fill();

      // Octagonal tactical crate
      ctx.fillStyle = '#0f172a';
      ctx.strokeStyle = meta.color;
      ctx.lineWidth = 2;
      drawOctagon(ctx, 0, 0, p.radius);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = meta.color;
      ctx.font = 'bold 9px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(meta.shortTag, 0, 0.5);

      ctx.restore();
    }
  }

  private drawBullets(ctx: CanvasRenderingContext2D, bullets: ReadonlyArray<BulletEntity>): void {
    for (const b of bullets) {
      const angle = Math.atan2(b.vy, b.vx);
      ctx.save();
      ctx.translate(b.x, b.y);
      ctx.rotate(angle);

      // Glowing trail
      const trailLen =
        b.tankClass === 'sniper' ? 32 : b.tankClass === 'demolisher' ? 16 : b.tankClass === 'heavy' ? 18 : 13;
      const grad = ctx.createLinearGradient(-trailLen, 0, b.radius, 0);
      grad.addColorStop(0, `${b.teamColor}00`);
      grad.addColorStop(1, b.apEnhanced ? '#f43f5e' : b.teamColor);
      ctx.strokeStyle = grad;
      ctx.lineWidth = Math.max(2, b.radius * 1.4);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-trailLen, 0);
      ctx.lineTo(0, 0);
      ctx.stroke();

      // Core projectile
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      if (b.tankClass === 'sniper') {
        ctx.ellipse(0, 0, b.radius * 2.1, b.radius * 0.75, 0, 0, Math.PI * 2);
      } else {
        ctx.arc(0, 0, b.radius, 0, Math.PI * 2);
      }
      ctx.fill();

      ctx.strokeStyle = b.apEnhanced ? '#fb7185' : b.teamColor;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.restore();
    }
  }

  private drawTanks(
    ctx: CanvasRenderingContext2D,
    tanks: ReadonlyArray<TankEntity>,
    elapsed: number,
    followedId: string | null,
    hoveredId: string | null,
  ): void {
    for (const tank of tanks) {
      if (!tank.alive) continue;
      this.drawSingleTank(ctx, tank, elapsed, tank.id === followedId, tank.id === hoveredId);
    }
  }

  private drawSingleTank(
    ctx: CanvasRenderingContext2D,
    tank: TankEntity,
    elapsed: number,
    isFollowed: boolean,
    isHovered: boolean,
  ): void {
    const r = tank.radius;
    ctx.save();
    ctx.translate(tank.x, tank.y);

    // 1. Team identification ring underneath tank
    ctx.save();
    ctx.strokeStyle = tank.teamColor;
    ctx.globalAlpha = isFollowed || tank.isHuman ? 0.9 : 0.42;
    ctx.lineWidth = isFollowed || tank.isHuman ? 2.4 : 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, r + 5, 0, Math.PI * 2);
    ctx.stroke();

    if (isFollowed || isHovered) {
      ctx.strokeStyle = '#f8fafc';
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(0, 0, r + 9 + Math.sin(elapsed * 7) * 1.2, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();

    // 2. Buff auras (overclock / turbo)
    if (tank.overclockTimer > 0) {
      ctx.save();
      ctx.strokeStyle = '#facc15';
      ctx.globalAlpha = 0.7;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(0, 0, r + 7, elapsed * 5, elapsed * 5 + Math.PI * 1.2);
      ctx.stroke();
      ctx.restore();
    }
    if (tank.turboTimer > 0) {
      ctx.save();
      ctx.strokeStyle = '#fb923c';
      ctx.globalAlpha = 0.7;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(0, 0, r + 8.5, -elapsed * 6, -elapsed * 6 + Math.PI);
      ctx.stroke();
      ctx.restore();
    }

    // 3. Hull (oriented by hullAngle)
    ctx.save();
    ctx.rotate(tank.hullAngle);

    // Shadow
    ctx.fillStyle = 'rgba(2, 6, 23, 0.55)';
    ctx.fillRect(-r + 2, -r + 3, r * 2, r * 2);

    // Treads
    const treadH = Math.max(4, r * 0.38);
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(-r * 1.02, -r * 0.98, r * 2.04, treadH);
    ctx.fillRect(-r * 1.02, r * 0.98 - treadH, r * 2.04, treadH);

    // Animated tread notches
    ctx.fillStyle = '#334155';
    const step = 5;
    const phase = ((tank.treadPhase % step) + step) % step;
    for (let tx = -r + phase; tx < r - 1; tx += step) {
      ctx.fillRect(tx, -r * 0.96, 2, treadH - 1);
      ctx.fillRect(tx, r * 0.98 - treadH + 1, 2, treadH - 1);
    }

    // Class-distinct armored hull silhouette
    ctx.fillStyle = '#1e293b';
    ctx.strokeStyle = tank.teamColor;
    ctx.lineWidth = 2;

    if (tank.tankClass === 'heavy') {
      // Wide octagonal reinforced hull
      ctx.beginPath();
      ctx.moveTo(r * 1.05, -r * 0.55);
      ctx.lineTo(r * 1.05, r * 0.55);
      ctx.lineTo(r * 0.65, r * 0.85);
      ctx.lineTo(-r * 0.85, r * 0.85);
      ctx.lineTo(-r * 1.05, r * 0.5);
      ctx.lineTo(-r * 1.05, -r * 0.5);
      ctx.lineTo(-r * 0.85, -r * 0.85);
      ctx.lineTo(r * 0.65, -r * 0.85);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      // Front armor plate
      ctx.fillStyle = tank.teamColor;
      ctx.fillRect(r * 0.65, -r * 0.52, r * 0.34, r * 1.04);
    } else if (tank.tankClass === 'scout') {
      // Sleek pointed agile diamond-front hull
      ctx.beginPath();
      ctx.moveTo(r * 1.18, 0);
      ctx.lineTo(r * 0.45, r * 0.72);
      ctx.lineTo(-r * 0.9, r * 0.65);
      ctx.lineTo(-r * 0.9, -r * 0.65);
      ctx.lineTo(r * 0.45, -r * 0.72);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (tank.tankClass === 'sniper') {
      // Long streamlined hull with rear stabilizer fins
      ctx.beginPath();
      ctx.moveTo(r * 1.05, -r * 0.48);
      ctx.lineTo(r * 1.05, r * 0.48);
      ctx.lineTo(-r * 1.08, r * 0.7);
      ctx.lineTo(-r * 1.08, -r * 0.7);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (tank.tankClass === 'demolisher') {
      // Stout siege hull with caution accent bars
      ctx.fillRect(-r * 0.92, -r * 0.82, r * 1.84, r * 1.64);
      ctx.strokeRect(-r * 0.92, -r * 0.82, r * 1.84, r * 1.64);
      ctx.fillStyle = '#f59e0b';
      ctx.fillRect(-r * 0.85, -r * 0.72, 4, r * 1.44);
    } else {
      // Assault chamfered medium hull
      ctx.beginPath();
      ctx.moveTo(r * 0.98, -r * 0.52);
      ctx.lineTo(r * 0.98, r * 0.52);
      ctx.lineTo(r * 0.55, r * 0.75);
      ctx.lineTo(-r * 0.92, r * 0.75);
      ctx.lineTo(-r * 0.92, -r * 0.75);
      ctx.lineTo(r * 0.55, -r * 0.75);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    // Team color inner racing stripe
    ctx.fillStyle = tank.teamColor;
    ctx.globalAlpha = 0.35;
    ctx.fillRect(-r * 0.65, -r * 0.35, r * 1.25, r * 0.7);
    ctx.restore();

    // 4. Independent Turret & Barrel (oriented by turretAngle)
    ctx.save();
    ctx.rotate(tank.turretAngle);
    const kick = tank.recoil * 3.5;

    const barrelColor = tank.apTimer > 0 ? '#fb7185' : '#cbd5e1';
    ctx.fillStyle = barrelColor;
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 1.2;

    if (tank.tankClass === 'sniper') {
      // Extra-long glowing rail barrel
      ctx.fillRect(2 - kick, -2.2, r * 1.75, 4.4);
      ctx.strokeRect(2 - kick, -2.2, r * 1.75, 4.4);
      ctx.fillStyle = tank.teamColor;
      ctx.fillRect(6 - kick, -0.9, r * 1.45, 1.8);
    } else if (tank.tankClass === 'scout') {
      // Twin rapid barrels
      ctx.fillRect(2 - kick, -4.4, r * 1.2, 2.6);
      ctx.fillRect(2 - kick, 1.8, r * 1.2, 2.6);
    } else if (tank.tankClass === 'heavy') {
      // Thick cannon + muzzle brake
      ctx.fillRect(2 - kick, -3.6, r * 1.28, 7.2);
      ctx.strokeRect(2 - kick, -3.6, r * 1.28, 7.2);
      ctx.fillStyle = tank.teamColor;
      ctx.fillRect(r * 1.15 - kick, -4.8, 4, 9.6);
    } else if (tank.tankClass === 'demolisher') {
      // Short wide-bore siege mortar
      ctx.fillRect(1 - kick, -4.8, r * 1.05, 9.6);
      ctx.strokeRect(1 - kick, -4.8, r * 1.05, 9.6);
      ctx.fillStyle = '#f97316';
      ctx.fillRect(r * 0.82 - kick, -5.2, 4, 10.4);
    } else {
      // Assault balanced barrel
      ctx.fillRect(2 - kick, -2.6, r * 1.32, 5.2);
      ctx.strokeRect(2 - kick, -2.6, r * 1.32, 5.2);
    }

    // Turret dome
    ctx.fillStyle = tank.teamColor;
    ctx.strokeStyle = '#09111f';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.56, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Inner hatch specular dot
    ctx.fillStyle = '#f8fafc';
    ctx.globalAlpha = 0.7;
    ctx.beginPath();
    ctx.arc(-1.5, -1.5, r * 0.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 5. Energy shield bubble
    if (tank.shield > 0) {
      ctx.save();
      ctx.strokeStyle = '#38bdf8';
      ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
      ctx.lineWidth = 2;
      drawOctagon(ctx, 0, 0, r + 6);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // 6. Overhead HP Bar & Crisp Unit Tag (Team + Algorithm/Player)
    const barW = 30;
    const barH = 4;
    const barY = -r - 12;
    const hpFrac = Math.max(0, Math.min(1, tank.hp / Math.max(1, tank.maxHp)));

    ctx.fillStyle = 'rgba(2, 6, 23, 0.85)';
    ctx.fillRect(-barW / 2 - 1, barY - 1, barW + 2, barH + 2);
    ctx.fillStyle = tank.teamColor;
    ctx.fillRect(-barW / 2, barY, barW * hpFrac, barH);

    if (tank.shield > 0) {
      const shFrac = Math.min(1, tank.shield / Math.max(1, tank.maxHp * 0.5));
      ctx.fillStyle = '#e0f2fe';
      ctx.fillRect(-barW / 2, barY - 2.5, barW * shFrac, 2);
    }

    // Compact unit label above HP bar
    const classCode =
      tank.tankClass === 'assault'
        ? '突'
        : tank.tankClass === 'heavy'
          ? '重'
          : tank.tankClass === 'sniper'
            ? '狙'
            : tank.tankClass === 'scout'
              ? '游'
              : '爆';
    const tag = `${tank.algorithmLabel}·${classCode}`;
    ctx.font = 'bold 8.5px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = 'rgba(2, 6, 23, 0.78)';
    const tw = ctx.measureText(tag).width + 6;
    ctx.fillRect(-tw / 2, barY - 13, tw, 10.5);
    ctx.fillStyle = tank.isHuman ? '#fef08a' : '#f1f5f9';
    ctx.fillText(tag, 0, barY - 3);

    ctx.restore();
  }

  private drawSafeZone(ctx: CanvasRenderingContext2D, snapshot: GameSnapshot): void {
    const z = snapshot.safeZone;
    if (!z.enabled) return;

    // Show subtle warning ring 10s before shrinking begins
    const preWarn = !z.active && snapshot.elapsedTime >= z.startTime - 10;
    if (!z.active && !preWarn) return;

    ctx.save();
    if (z.active) {
      // Translucent danger zone OUTSIDE the circle using even-odd fill rule
      ctx.beginPath();
      ctx.rect(0, 0, snapshot.width, snapshot.height);
      ctx.arc(z.cx, z.cy, Math.max(8, z.currentRadius), 0, Math.PI * 2, true);
      ctx.fillStyle = 'rgba(225, 29, 72, 0.14)';
      ctx.fill('evenodd');

      // Pulsing glowing zone border
      const pulse = 0.65 + Math.sin(snapshot.elapsedTime * 5) * 0.25;
      ctx.strokeStyle = `rgba(251, 113, 133, ${pulse})`;
      ctx.lineWidth = 3;
      ctx.setLineDash([12, 6]);
      ctx.beginPath();
      ctx.arc(z.cx, z.cy, Math.max(8, z.currentRadius), 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (preWarn) {
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.4)';
      ctx.lineWidth = 2;
      ctx.setLineDash([8, 8]);
      ctx.beginPath();
      ctx.arc(z.cx, z.cy, z.currentRadius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();
  }

  private drawHumanCrosshair(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    ctx.save();
    ctx.translate(x, y);
    ctx.strokeStyle = '#fef08a';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(0, 0, 9, 0, Math.PI * 2);
    ctx.moveTo(-14, 0);
    ctx.lineTo(-5, 0);
    ctx.moveTo(5, 0);
    ctx.lineTo(14, 0);
    ctx.moveTo(0, -14);
    ctx.lineTo(0, -5);
    ctx.moveTo(0, 5);
    ctx.lineTo(0, 14);
    ctx.stroke();
    ctx.restore();
  }
}

function drawOctagon(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4 + Math.PI / 8;
    const px = cx + Math.cos(a) * r;
    const py = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

const PREVIEW_COLORS: Record<TileKind, string> = {
  empty: '#0b1424',
  road: '#1a2f4a',
  mud: '#3b2c1e',
  brick: '#c25915',
  reinforced: '#64748b',
  steel: '#94a3b8',
  water: '#0ea5e9',
};

/**
 * Renders a crisp miniature tactical preview of a MapDefinition for the pre-match Lobby.
 */
export function renderMapPreview(
  canvas: HTMLCanvasElement,
  mapDef: MapDefinition,
  spawnColors: ReadonlyArray<string>,
  spawnIndices: ReadonlyArray<number>,
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const cw = w / mapDef.cols;
  const ch = h / mapDef.rows;

  ctx.fillStyle = '#070d18';
  ctx.fillRect(0, 0, w, h);

  for (let r = 0; r < mapDef.rows; r++) {
    for (let c = 0; c < mapDef.cols; c++) {
      const kind = mapDef.tiles[r * mapDef.cols + c];
      if (kind === 'empty') continue;
      ctx.fillStyle = PREVIEW_COLORS[kind];
      ctx.fillRect(c * cw, r * ch, Math.ceil(cw), Math.ceil(ch));
    }
  }

  // Draw team spawn markers
  spawnIndices.forEach((anchorIdx, teamIdx) => {
    const a = mapDef.spawnAnchors[anchorIdx % mapDef.spawnAnchors.length];
    const color = spawnColors[teamIdx] ?? '#38bdf8';
    const px = (a.col + 0.5) * cw;
    const py = (a.row + 0.5) * ch;

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(px, py, Math.max(4, cw * 1.45), 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#020617';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  });
}
