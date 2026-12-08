import type { GameSnapshot, Vec2 } from '../engine/types';

export type CameraMode = 'overview' | 'free' | 'follow';

export class BattleCamera {
  readonly worldWidth: number;
  readonly worldHeight: number;

  private viewportW = 1200;
  private viewportH = 760;
  private mode: CameraMode = 'overview';
  private followTankId: string | null = null;

  /** Camera center in world coordinates */
  private cx: number;
  private cy: number;
  /** User zoom multiplier relative to fit-to-screen overview scale (1.0 = full map) */
  private zoom = 1.0;
  private shakeTime = 0;
  private shakeIntensity = 0;

  constructor(worldWidth: number, worldHeight: number) {
    this.worldWidth = worldWidth;
    this.worldHeight = worldHeight;
    this.cx = worldWidth / 2;
    this.cy = worldHeight / 2;
  }

  setViewport(cssWidth: number, cssHeight: number): void {
    this.viewportW = Math.max(100, cssWidth);
    this.viewportH = Math.max(100, cssHeight);
    this.clampCenter();
  }

  getMode(): CameraMode {
    return this.mode;
  }

  getZoom(): number {
    return this.zoom;
  }

  getFollowTankId(): string | null {
    return this.followTankId;
  }

  /** Base pixel scale that fits the full battlefield cleanly inside the canvas */
  getFitScale(): number {
    const pad = 16;
    const sx = (this.viewportW - pad * 2) / this.worldWidth;
    const sy = (this.viewportH - pad * 2) / this.worldHeight;
    return Math.max(0.15, Math.min(sx, sy));
  }

  getScale(): number {
    return this.getFitScale() * this.zoom;
  }

  resetOverview(): void {
    this.mode = 'overview';
    this.followTankId = null;
    this.zoom = 1.0;
    this.cx = this.worldWidth / 2;
    this.cy = this.worldHeight / 2;
  }

  followTank(tankId: string, preferredZoom = 1.75): void {
    this.mode = 'follow';
    this.followTankId = tankId;
    this.zoom = Math.max(1.2, Math.min(2.6, preferredZoom));
  }

  addShake(intensity: number, duration = 0.18): void {
    // Keep shake subtle when viewing full map
    const scaled = intensity * (this.zoom > 1.2 ? 1.0 : 0.45);
    if (scaled > this.shakeIntensity) {
      this.shakeIntensity = scaled;
      this.shakeTime = Math.max(this.shakeTime, duration);
    }
  }

  zoomAt(screenX: number, screenY: number, factor: number): void {
    const before = this.screenToWorld(screenX, screenY);
    const nextZoom = Math.max(1.0, Math.min(2.8, this.zoom * factor));
    this.zoom = nextZoom;

    if (nextZoom <= 1.01) {
      this.zoom = 1.0;
      if (this.mode !== 'follow') {
        this.mode = 'overview';
      }
      this.cx = this.worldWidth / 2;
      this.cy = this.worldHeight / 2;
      return;
    }

    if (this.mode === 'overview') {
      this.mode = 'free';
    }
    if (this.mode === 'free') {
      const after = this.screenToWorld(screenX, screenY);
      this.cx += before.x - after.x;
      this.cy += before.y - after.y;
      this.clampCenter();
    }
  }

  panBy(screenDx: number, screenDy: number): void {
    if (this.zoom <= 1.01) return;
    if (this.mode === 'follow') {
      this.mode = 'free';
      this.followTankId = null;
    }
    const scale = this.getScale();
    this.cx -= screenDx / scale;
    this.cy -= screenDy / scale;
    this.clampCenter();
  }

  update(dt: number, snapshot: GameSnapshot): void {
    if (this.shakeTime > 0) {
      this.shakeTime = Math.max(0, this.shakeTime - dt);
      if (this.shakeTime <= 0) this.shakeIntensity = 0;
    }

    if (this.mode === 'follow' && this.followTankId) {
      const target = snapshot.tanks.find((t) => t.id === this.followTankId);
      if (target && target.alive) {
        const lerp = 1 - Math.exp(-9 * dt);
        this.cx += (target.x - this.cx) * lerp;
        this.cy += (target.y - this.cy) * lerp;
        this.clampCenter();
      }
    } else if (this.mode === 'overview') {
      const lerp = 1 - Math.exp(-10 * dt);
      this.cx += (this.worldWidth / 2 - this.cx) * lerp;
      this.cy += (this.worldHeight / 2 - this.cy) * lerp;
    }
  }

  private clampCenter(): void {
    const scale = this.getScale();
    const halfVisW = this.viewportW / (2 * scale);
    const halfVisH = this.viewportH / (2 * scale);

    if (halfVisW * 2 >= this.worldWidth) {
      this.cx = this.worldWidth / 2;
    } else {
      const margin = 36;
      this.cx = Math.max(halfVisW - margin, Math.min(this.worldWidth - halfVisW + margin, this.cx));
    }

    if (halfVisH * 2 >= this.worldHeight) {
      this.cy = this.worldHeight / 2;
    } else {
      const margin = 36;
      this.cy = Math.max(halfVisH - margin, Math.min(this.worldHeight - halfVisH + margin, this.cy));
    }
  }

  screenToWorld(sx: number, sy: number): Vec2 {
    const scale = this.getScale();
    return {
      x: (sx - this.viewportW / 2) / scale + this.cx,
      y: (sy - this.viewportH / 2) / scale + this.cy,
    };
  }

  worldToScreen(wx: number, wy: number): Vec2 {
    const scale = this.getScale();
    return {
      x: (wx - this.cx) * scale + this.viewportW / 2,
      y: (wy - this.cy) * scale + this.viewportH / 2,
    };
  }

  applyTransform(ctx: CanvasRenderingContext2D, dpr: number): void {
    const scale = this.getScale();
    let ox = 0;
    let oy = 0;
    if (this.shakeTime > 0 && this.shakeIntensity > 0) {
      const mag = this.shakeIntensity * (this.shakeTime / 0.18);
      ox = (Math.random() - 0.5) * 2 * mag;
      oy = (Math.random() - 0.5) * 2 * mag;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.translate(this.viewportW / 2 + ox, this.viewportH / 2 + oy);
    ctx.scale(scale, scale);
    ctx.translate(-this.cx, -this.cy);
  }
}
