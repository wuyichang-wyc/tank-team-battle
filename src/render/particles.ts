import type { GameEvent } from '../engine/types';

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  color: string;
  life: number;
  maxLife: number;
  drag: number;
  kind: 'spark' | 'smoke' | 'debris';
}

interface ShockRing {
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  color: string;
  life: number;
  maxLife: number;
  lineWidth: number;
}

interface ScorchMark {
  x: number;
  y: number;
  radius: number;
  alpha: number;
}

interface FloatingTag {
  x: number;
  y: number;
  vy: number;
  text: string;
  color: string;
  life: number;
  maxLife: number;
}

export class ParticleSystem {
  private particles: Particle[] = [];
  private rings: ShockRing[] = [];
  private scorches: ScorchMark[] = [];
  private tags: FloatingTag[] = [];

  clear(): void {
    this.particles.length = 0;
    this.rings.length = 0;
    this.scorches.length = 0;
    this.tags.length = 0;
  }

  ingestEvents(events: ReadonlyArray<GameEvent>): { shakeIntensity: number } {
    let maxShake = 0;
    for (const ev of events) {
      switch (ev.type) {
        case 'fire':
          this.spawnMuzzleFlash(ev.x, ev.y, ev.angle, ev.teamColor, ev.tankClass === 'sniper' ? 1.3 : 1);
          break;
        case 'hit_wall':
          this.spawnWallHit(ev.x, ev.y, ev.tileKind === 'steel', ev.destroyed);
          if (ev.destroyed) maxShake = Math.max(maxShake, 2.2);
          break;
        case 'hit_tank':
          this.spawnTankHit(ev.x, ev.y, ev.teamColor, ev.shieldBlocked, ev.friendlyFire, ev.damage);
          break;
        case 'explosion':
          this.spawnExplosion(ev.x, ev.y, ev.radius, ev.color, ev.kind === 'tank');
          maxShake = Math.max(maxShake, ev.kind === 'tank' ? 7.5 : 4.5);
          break;
        case 'powerup_pickup':
          this.rings.push({
            x: ev.x,
            y: ev.y,
            radius: 6,
            maxRadius: 34,
            color: '#38bdf8',
            life: 0.35,
            maxLife: 0.35,
            lineWidth: 2.5,
          });
          break;
      }
    }
    return { shakeIntensity: maxShake };
  }

  private spawnMuzzleFlash(x: number, y: number, angle: number, color: string, scale: number): void {
    const count = 5;
    for (let i = 0; i < count; i++) {
      const a = angle + (Math.random() - 0.5) * 0.65;
      const spd = (60 + Math.random() * 110) * scale;
      this.particles.push({
        x,
        y,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        size: (2 + Math.random() * 2.5) * scale,
        color: i === 0 ? '#fef08a' : color,
        life: 0.14 + Math.random() * 0.08,
        maxLife: 0.22,
        drag: 5,
        kind: 'spark',
      });
    }
  }

  private spawnWallHit(x: number, y: number, isSteel: boolean, destroyed: boolean): void {
    const count = destroyed ? 14 : 6;
    const baseColor = isSteel ? '#cbd5e1' : '#d97706';
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const spd = 40 + Math.random() * (destroyed ? 155 : 95);
      this.particles.push({
        x,
        y,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        size: destroyed ? 3 + Math.random() * 3.5 : 2 + Math.random() * 2,
        color: i % 3 === 0 ? '#fbbf24' : baseColor,
        life: 0.25 + Math.random() * 0.28,
        maxLife: 0.53,
        drag: 4.5,
        kind: isSteel ? 'spark' : 'debris',
      });
    }
  }

  private spawnTankHit(
    x: number,
    y: number,
    color: string,
    shieldBlocked: boolean,
    friendlyFire: boolean,
    damage: number,
  ): void {
    const sparkColor = shieldBlocked ? '#38bdf8' : friendlyFire ? '#fbbf24' : color;
    for (let i = 0; i < 8; i++) {
      const a = Math.random() * Math.PI * 2;
      const spd = 55 + Math.random() * 115;
      this.particles.push({
        x,
        y,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        size: 2.2 + Math.random() * 2.2,
        color: i % 2 === 0 ? '#ffffff' : sparkColor,
        life: 0.18 + Math.random() * 0.18,
        maxLife: 0.36,
        drag: 4,
        kind: 'spark',
      });
    }

    if (shieldBlocked) {
      this.rings.push({
        x,
        y,
        radius: 5,
        maxRadius: 22,
        color: '#38bdf8',
        life: 0.22,
        maxLife: 0.22,
        lineWidth: 2,
      });
    }

    if (friendlyFire && damage >= 4) {
      this.tags.push({
        x,
        y: y - 14,
        vy: -28,
        text: `友伤 -${Math.round(damage)}`,
        color: '#fbbf24',
        life: 0.85,
        maxLife: 0.85,
      });
    }
  }

  private spawnExplosion(x: number, y: number, radius: number, color: string, isTank: boolean): void {
    this.rings.push({
      x,
      y,
      radius: 6,
      maxRadius: radius,
      color: isTank ? color : '#fb923c',
      life: isTank ? 0.42 : 0.3,
      maxLife: isTank ? 0.42 : 0.3,
      lineWidth: isTank ? 3.5 : 2.5,
    });

    if (isTank) {
      this.rings.push({
        x,
        y,
        radius: 4,
        maxRadius: radius * 0.65,
        color: '#fef08a',
        life: 0.26,
        maxLife: 0.26,
        lineWidth: 2.5,
      });
    }

    this.scorches.push({
      x,
      y,
      radius: isTank ? 22 : Math.min(26, radius * 0.48),
      alpha: isTank ? 0.45 : 0.28,
    });
    if (this.scorches.length > 60) {
      this.scorches.shift();
    }

    const sparkCount = isTank ? 24 : 14;
    for (let i = 0; i < sparkCount; i++) {
      const a = Math.random() * Math.PI * 2;
      const spd = 45 + Math.random() * (isTank ? 210 : 150);
      this.particles.push({
        x,
        y,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        size: (isTank ? 3 : 2.2) + Math.random() * 3.5,
        color: i % 3 === 0 ? '#fef08a' : i % 3 === 1 ? '#f97316' : color,
        life: 0.28 + Math.random() * 0.35,
        maxLife: 0.63,
        drag: 3.4,
        kind: 'spark',
      });
    }

    const smokeCount = isTank ? 8 : 4;
    for (let i = 0; i < smokeCount; i++) {
      const a = Math.random() * Math.PI * 2;
      const spd = 15 + Math.random() * 45;
      this.particles.push({
        x: x + (Math.random() - 0.5) * 10,
        y: y + (Math.random() - 0.5) * 10,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        size: 7 + Math.random() * 9,
        color: '#1e293b',
        life: 0.5 + Math.random() * 0.45,
        maxLife: 0.95,
        drag: 2.2,
        kind: 'smoke',
      });
    }
  }

  update(dt: number): void {
    const aliveParticles: Particle[] = [];
    for (const p of this.particles) {
      p.life -= dt;
      if (p.life <= 0) continue;
      const damp = Math.exp(-p.drag * dt);
      p.vx *= damp;
      p.vy *= damp;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      aliveParticles.push(p);
    }
    this.particles = aliveParticles;

    const aliveRings: ShockRing[] = [];
    for (const r of this.rings) {
      r.life -= dt;
      if (r.life <= 0) continue;
      const progress = 1 - r.life / r.maxLife;
      r.radius = r.maxRadius * (0.15 + 0.85 * Math.sqrt(progress));
      aliveRings.push(r);
    }
    this.rings = aliveRings;

    const aliveTags: FloatingTag[] = [];
    for (const t of this.tags) {
      t.life -= dt;
      if (t.life <= 0) continue;
      t.y += t.vy * dt;
      aliveTags.push(t);
    }
    this.tags = aliveTags;
  }

  renderGroundMarks(ctx: CanvasRenderingContext2D): void {
    for (const s of this.scorches) {
      const grad = ctx.createRadialGradient(s.x, s.y, 1, s.x, s.y, s.radius);
      grad.addColorStop(0, `rgba(2, 6, 14, ${s.alpha})`);
      grad.addColorStop(0.65, `rgba(15, 23, 42, ${s.alpha * 0.45})`);
      grad.addColorStop(1, 'rgba(15, 23, 42, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.radius, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  renderEffects(ctx: CanvasRenderingContext2D): void {
    for (const r of this.rings) {
      const alpha = Math.max(0, r.life / r.maxLife);
      ctx.save();
      ctx.globalAlpha = alpha * 0.85;
      ctx.strokeStyle = r.color;
      ctx.lineWidth = r.lineWidth;
      ctx.beginPath();
      ctx.arc(r.x, r.y, r.radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    for (const p of this.particles) {
      const alpha = Math.max(0, p.life / p.maxLife);
      ctx.save();
      ctx.globalAlpha = p.kind === 'smoke' ? alpha * 0.42 : alpha;
      ctx.fillStyle = p.color;
      if (p.kind === 'debris') {
        ctx.fillRect(p.x - p.size * 0.5, p.y - p.size * 0.5, p.size, p.size);
      } else {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * (p.kind === 'smoke' ? 1.2 - alpha * 0.3 : 1), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    if (this.tags.length > 0) {
      ctx.save();
      ctx.font = 'bold 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      for (const t of this.tags) {
        const alpha = Math.min(1, (t.life / t.maxLife) * 1.4);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = '#020617';
        ctx.fillText(t.text, t.x + 1, t.y + 1);
        ctx.fillStyle = t.color;
        ctx.fillText(t.text, t.x, t.y);
      }
      ctx.restore();
    }
  }
}
