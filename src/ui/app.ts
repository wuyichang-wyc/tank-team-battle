import { humanInputState, resetHumanInput } from '../algorithms/humanController';
import { getAlgorithmById } from '../algorithms/registry';
import { SoundManager } from '../audio/sound';
import { FIXED_DT, MAX_FRAME_DT, WORLD_HEIGHT, WORLD_WIDTH } from '../engine/balance';
import { TankBattleEngine } from '../engine/engine';
import type { DebugRenderOptions, GameSnapshot, MatchConfig } from '../engine/types';
import { BattleCamera } from '../render/camera';
import { ParticleSystem } from '../render/particles';
import { BattleRenderer } from '../render/renderer';
import { BattleHud, toggleDebugMaster } from './hud';
import { LobbyView } from './lobby';
import { createScoreboardModal } from './scoreboard';
import { loadBalanceConfig, loadLobbyState } from './storage';

export class TankTeamBattleApp {
  private readonly root: HTMLElement;
  private readonly sound = new SoundManager();
  private readonly renderer = new BattleRenderer();
  private readonly particles = new ParticleSystem();

  private mode: 'lobby' | 'battle' = 'lobby';
  private lobbyView: LobbyView | null = null;

  // Battle runtime state
  private currentConfig: MatchConfig | null = null;
  private engine: TankBattleEngine | null = null;
  private camera: BattleCamera | null = null;
  private hud: BattleHud | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private scoreboardEl: HTMLElement | null = null;
  private scoreboardShown = false;

  private simSpeed = 1;
  private paused = false;
  private accumulator = 0;
  private rafId: number | null = null;
  private lastFrameMs = 0;

  private debugOpts: DebugRenderOptions = {
    enabled: false,
    showPaths: true,
    showAim: true,
    showDodge: true,
    showStates: true,
    showFriendlyWarn: true,
  };

  // Pointer interaction state
  private hoveredTankId: string | null = null;
  private isDraggingPan = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragMoved = false;
  private cleanupBattleListeners: (() => void) | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    this.showLobby();
  }

  private showLobby(): void {
    this.teardownBattle();
    this.mode = 'lobby';
    this.root.innerHTML = '';

    const savedLobby = loadLobbyState();
    const savedBalance = loadBalanceConfig();
    this.lobbyView = new LobbyView(savedLobby, savedBalance, {
      onStartMatch: (config) => this.startBattle(config),
    });
    this.root.appendChild(this.lobbyView.getElement());
  }

  private startBattle(config: MatchConfig): void {
    this.teardownBattle();
    this.mode = 'battle';
    this.currentConfig = structuredClone(config);
    this.scoreboardShown = false;
    this.paused = false;
    this.accumulator = 0;
    this.particles.clear();
    resetHumanInput();

    this.engine = new TankBattleEngine(config, getAlgorithmById);
    this.camera = new BattleCamera(WORLD_WIDTH, WORLD_HEIGHT);

    // If a human tank is playing, keep overview initially (player can press F to follow)
    const humanTank = this.engine.getHumanTank();
    if (humanTank) {
      this.simSpeed = 1;
    }

    // Build Battle DOM shell
    this.root.innerHTML = '';
    const shell = document.createElement('div');
    shell.className = 'battle-shell';

    this.hud = new BattleHud(this.debugOpts, {
      onSetSpeed: (s) => {
        this.simSpeed = s;
        this.syncHudControls();
      },
      onTogglePause: () => {
        this.paused = !this.paused;
        this.syncHudControls();
      },
      onStepFrame: () => this.stepSingleFrame(),
      onAdjustZoneCountdown: (deltaSeconds) => {
        if (!this.engine) return;
        this.engine.adjustSafeZoneCountdown(deltaSeconds);
        this.sound.playEvents([
          {
            type: 'zone_accelerated',
            reason: 'manual_adjust',
            reductionSeconds: Math.max(0, -deltaSeconds),
            speedMult: 1,
          },
        ]);
      },
      onSetZoneSpeed: (speedMult) => {
        if (!this.engine) return;
        const res = this.engine.setSafeZoneSpeed(speedMult);
        this.sound.playEvents([
          {
            type: 'zone_accelerated',
            reason: 'manual_speed',
            reductionSeconds: 0,
            speedMult: res.speedMult,
          },
        ]);
      },
      onTriggerZoneNow: () => {
        if (!this.engine) return;
        this.engine.triggerSafeZoneNow();
        this.sound.playEvents([
          {
            type: 'zone_accelerated',
            reason: 'manual_trigger',
            reductionSeconds: 0,
            speedMult: 1,
          },
        ]);
      },
      onResetOverview: () => this.camera?.resetOverview(),
      onFollowTank: (id) => this.camera?.followTank(id, 1.75),
      onDebugChange: (next) => {
        this.debugOpts = next;
        this.syncHudControls();
      },
      onToggleMute: () => {
        this.sound.toggleMute();
        this.syncHudControls();
      },
      onRematch: () => this.rematchCurrentConfig(),
      onBackToLobby: () => this.showLobby(),
      onShowScoreboard: () => this.openScoreboardModal(),
    });
    this.syncHudControls();

    const body = document.createElement('div');
    body.className = 'battle-body';

    const stageWrap = document.createElement('div');
    stageWrap.className = 'battle-stage';

    const canvas = document.createElement('canvas');
    canvas.className = 'battle-canvas';
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    stageWrap.append(canvas, this.hud.getStageOverlay());

    body.append(stageWrap, this.hud.getSideBar());
    shell.append(this.hud.getTopBar(), body);
    this.root.appendChild(shell);

    this.bindBattleInputs(canvas);

    this.lastFrameMs = performance.now();
    this.rafId = window.requestAnimationFrame((t) => this.loop(t));
  }

  private teardownBattle(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.cleanupBattleListeners) {
      this.cleanupBattleListeners();
      this.cleanupBattleListeners = null;
    }
    if (this.scoreboardEl) {
      this.scoreboardEl.remove();
      this.scoreboardEl = null;
    }
    resetHumanInput();
    this.hud?.destroy();
    this.engine = null;
    this.camera = null;
    this.hud = null;
    this.canvas = null;
    this.ctx = null;
  }

  private syncHudControls(): void {
    this.hud?.setControlsState(this.simSpeed, this.paused, this.sound.isMuted(), this.debugOpts);
  }

  private rematchCurrentConfig(): void {
    if (!this.currentConfig) return;
    this.startBattle({
      ...this.currentConfig,
      matchSeed: Math.floor(Math.random() * 1_000_000_000) + 1,
    });
  }

  private stepSingleFrame(): void {
    if (!this.engine || !this.camera) return;
    const events = this.engine.step(FIXED_DT);
    const { shakeIntensity } = this.particles.ingestEvents(events);
    if (shakeIntensity > 0) this.camera.addShake(shakeIntensity);
    this.particles.update(FIXED_DT);
  }

  private bindBattleInputs(canvas: HTMLCanvasElement): void {
    const onKeyDown = (e: KeyboardEvent) => {
      if (this.mode !== 'battle') return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

      const code = e.code;
      if (code === 'KeyW' || code === 'ArrowUp') {
        humanInputState.up = true;
        if (this.hasActiveHuman()) e.preventDefault();
      } else if (code === 'KeyS' || code === 'ArrowDown') {
        humanInputState.down = true;
        if (this.hasActiveHuman()) e.preventDefault();
      } else if (code === 'KeyA' || code === 'ArrowLeft') {
        humanInputState.left = true;
        if (this.hasActiveHuman()) e.preventDefault();
      } else if (code === 'KeyD' || code === 'ArrowRight') {
        humanInputState.right = true;
        if (this.hasActiveHuman()) e.preventDefault();
      } else if (code === 'Space') {
        if (this.hasActiveHuman()) {
          humanInputState.fire = true;
          e.preventDefault();
        } else {
          this.paused = !this.paused;
          this.syncHudControls();
          e.preventDefault();
        }
      } else if (code === 'Escape') {
        if (this.hud?.isDebugPopoverOpen()) {
          this.hud.closeDebugPopover();
          return;
        }
        this.paused = !this.paused;
        this.syncHudControls();
      } else if (code === 'KeyP') {
        this.paused = !this.paused;
        this.syncHudControls();
      } else if (code === 'Period') {
        if (this.paused) this.stepSingleFrame();
      } else if (code === 'KeyG') {
        this.debugOpts = toggleDebugMaster(this.debugOpts);
        this.syncHudControls();
      } else if (code === 'KeyZ') {
        if (this.engine) {
          const z = this.engine.getSnapshot().safeZone;
          if (!z.enabled) {
            this.engine.triggerSafeZoneNow();
          } else if (!z.active) {
            this.engine.adjustSafeZoneCountdown(-10);
          } else {
            const cycle = [1, 2, 4, 6];
            const cur = z.shrinkSpeedMult ?? 1;
            const next = cycle.find((s) => s > cur) ?? 1;
            this.engine.setSafeZoneSpeed(next);
          }
          this.sound.playEvents([
            {
              type: 'zone_accelerated',
              reason: 'manual_speed',
              reductionSeconds: 0,
              speedMult: 1,
            },
          ]);
        }
      } else if (code === 'KeyM') {
        this.sound.toggleMute();
        this.syncHudControls();
      } else if (
        code === 'KeyR' &&
        e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.repeat
      ) {
        e.preventDefault();
        this.rematchCurrentConfig();
      } else if (code === 'KeyF') {
        const human = this.engine?.getHumanTank();
        if (human && human.alive && this.camera?.getFollowTankId() !== human.id) {
          this.camera?.followTank(human.id, 1.65);
        } else {
          this.camera?.resetOverview();
        }
      } else if (code === 'Digit1') {
        this.simSpeed = 0.5;
        this.syncHudControls();
      } else if (code === 'Digit2') {
        this.simSpeed = 1;
        this.syncHudControls();
      } else if (code === 'Digit3') {
        this.simSpeed = 2;
        this.syncHudControls();
      } else if (code === 'Digit4') {
        this.simSpeed = 4;
        this.syncHudControls();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const code = e.code;
      if (code === 'KeyW' || code === 'ArrowUp') humanInputState.up = false;
      if (code === 'KeyS' || code === 'ArrowDown') humanInputState.down = false;
      if (code === 'KeyA' || code === 'ArrowLeft') humanInputState.left = false;
      if (code === 'KeyD' || code === 'ArrowRight') humanInputState.right = false;
      if (code === 'Space') humanInputState.fire = false;
    };

    const getCanvasPos = (e: MouseEvent | WheelEvent) => {
      const rect = canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };

    const onMouseMove = (e: MouseEvent) => {
      if (!this.camera || !this.engine) return;
      const pos = getCanvasPos(e);
      const world = this.camera.screenToWorld(pos.x, pos.y);
      humanInputState.mouseWorldX = world.x;
      humanInputState.mouseWorldY = world.y;
      humanInputState.hasMouseTarget = true;

      if (this.isDraggingPan) {
        const dx = pos.x - this.dragStartX;
        const dy = pos.y - this.dragStartY;
        if (Math.hypot(dx, dy) > 6) this.dragMoved = true;
        this.camera.panBy(dx, dy);
        this.dragStartX = pos.x;
        this.dragStartY = pos.y;
        return;
      }

      // Hover detection for click-to-follow
      const snap = this.engine.getSnapshot();
      let hovered: string | null = null;
      for (const t of snap.tanks) {
        if (!t.alive) continue;
        if (Math.hypot(t.x - world.x, t.y - world.y) <= t.radius + 16) {
          hovered = t.id;
          break;
        }
      }
      this.hoveredTankId = hovered;
      canvas.style.cursor = this.hasActiveHuman()
        ? 'crosshair'
        : hovered
          ? 'pointer'
          : this.camera.getZoom() > 1.02
            ? 'grab'
            : 'default';
    };

    const onMouseDown = (e: MouseEvent) => {
      if (!this.camera || !this.engine) return;
      const pos = getCanvasPos(e);
      const world = this.camera.screenToWorld(pos.x, pos.y);
      humanInputState.mouseWorldX = world.x;
      humanInputState.mouseWorldY = world.y;
      humanInputState.hasMouseTarget = true;

      if (e.button === 0 && this.hasActiveHuman()) {
        humanInputState.fire = true;
        return;
      }

      if (e.button === 0 || e.button === 1 || e.button === 2) {
        this.isDraggingPan = true;
        this.dragStartX = pos.x;
        this.dragStartY = pos.y;
        this.dragMoved = false;
      }
    };

    const onMouseUp = (e: MouseEvent) => {
      if (e.button === 0) {
        humanInputState.fire = false;
      }
      if (!this.isDraggingPan) return;
      const wasDrag = this.dragMoved;
      this.isDraggingPan = false;

      if (!wasDrag && e.button === 0 && this.camera && this.engine && !this.hasActiveHuman()) {
        const pos = getCanvasPos(e);
        const world = this.camera.screenToWorld(pos.x, pos.y);
        const snap = this.engine.getSnapshot();
        for (const t of snap.tanks) {
          if (!t.alive) continue;
          if (Math.hypot(t.x - world.x, t.y - world.y) <= t.radius + 18) {
            this.camera.followTank(t.id, 1.75);
            return;
          }
        }
      }
    };

    const onDblClick = () => {
      if (!this.hasActiveHuman()) {
        this.camera?.resetOverview();
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (!this.camera) return;
      e.preventDefault();
      const pos = getCanvasPos(e);
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      this.camera.zoomAt(pos.x, pos.y, factor);
    };

    const onContextMenu = (e: MouseEvent) => {
      if (this.hasActiveHuman()) e.preventDefault();
    };

    const onBlur = () => {
      resetHumanInput();
      this.isDraggingPan = false;
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('blur', onBlur);
    canvas.addEventListener('mousemove', onMouseMove);
    canvas.addEventListener('mousedown', onMouseDown);
    canvas.addEventListener('dblclick', onDblClick);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', onContextMenu);

    this.cleanupBattleListeners = () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('blur', onBlur);
      canvas.removeEventListener('mousemove', onMouseMove);
      canvas.removeEventListener('mousedown', onMouseDown);
      canvas.removeEventListener('dblclick', onDblClick);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', onContextMenu);
    };
  }

  private hasActiveHuman(): boolean {
    const h = this.engine?.getHumanTank();
    return Boolean(h && h.alive);
  }

  private loop(now: number): void {
    if (this.mode !== 'battle' || !this.engine || !this.camera || !this.canvas || !this.ctx) {
      return;
    }

    const rawDt = Math.min(MAX_FRAME_DT, Math.max(0, (now - this.lastFrameMs) / 1000));
    this.lastFrameMs = now;

    if (!this.paused && this.engine.getPhase() === 'playing') {
      const scaledDt = rawDt * this.simSpeed;
      this.accumulator += scaledDt;
      let subSteps = 0;
      const maxSubSteps = Math.ceil(this.simSpeed * 4) + 2;

      while (this.accumulator >= FIXED_DT && subSteps < maxSubSteps) {
        const events = this.engine.step(FIXED_DT);
        const { shakeIntensity } = this.particles.ingestEvents(events);
        if (shakeIntensity > 0) this.camera.addShake(shakeIntensity);
        this.sound.playEvents(events);
        this.particles.update(FIXED_DT);
        this.accumulator -= FIXED_DT;
        subSteps++;
        if (this.engine.getPhase() === 'finished') {
          this.accumulator = 0;
          break;
        }
      }
    } else if (this.engine.getPhase() === 'finished') {
      // Keep explosions settling gracefully after match finish
      this.particles.update(rawDt);
    }

    const snapshot = this.engine.getSnapshot();
    this.camera.update(rawDt, snapshot);

    const humanActive = this.hasActiveHuman();
    const humanAim =
      humanActive && humanInputState.hasMouseTarget
        ? { x: humanInputState.mouseWorldX, y: humanInputState.mouseWorldY }
        : null;

    this.renderer.render(
      this.ctx,
      this.canvas,
      snapshot,
      this.camera,
      this.particles,
      this.debugOpts,
      this.hoveredTankId,
      humanAim,
    );

    const camLabel = this.formatCameraLabel(snapshot);
    this.hud?.update(snapshot, camLabel, this.camera.getFollowTankId());

    if (snapshot.phase === 'finished' && !this.scoreboardShown) {
      this.scoreboardShown = true;
      window.setTimeout(() => {
        if (this.mode === 'battle') {
          this.openScoreboardModal();
        }
      }, 650);
    }

    this.rafId = window.requestAnimationFrame((t) => this.loop(t));
  }

  private formatCameraLabel(snapshot: GameSnapshot): string {
    if (!this.camera) return '全图总览';
    const mode = this.camera.getMode();
    if (mode === 'follow') {
      const fid = this.camera.getFollowTankId();
      const tank = snapshot.tanks.find((t) => t.id === fid);
      return tank ? `跟随: ${tank.name}` : '跟随模式';
    }
    if (mode === 'free') {
      return `自由视角 ${this.camera.getZoom().toFixed(1)}x`;
    }
    return '全图总览';
  }

  private openScoreboardModal(): void {
    if (!this.engine || !this.currentConfig) return;
    if (this.scoreboardEl) {
      this.scoreboardEl.remove();
      this.scoreboardEl = null;
    }
    const snap = this.engine.getSnapshot();
    const cfg = this.currentConfig;
    this.scoreboardEl = createScoreboardModal(snap, {
      onRematchSame: () => {
        this.startBattle({
          ...cfg,
          matchSeed: Math.floor(Math.random() * 1_000_000_000) + 1,
        });
      },
      onRematchNewSeed: () => {
        this.startBattle({
          ...cfg,
          mapSeed: Math.floor(Math.random() * 89999) + 10000,
          matchSeed: Math.floor(Math.random() * 1_000_000_000) + 1,
        });
      },
      onBackToLobby: () => this.showLobby(),
      onDismissInspect: () => {
        this.scoreboardEl = null;
      },
    });
    document.body.appendChild(this.scoreboardEl);
  }
}
