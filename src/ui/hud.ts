import { DEFAULT_BALANCE_CONFIG } from '../engine/balance';
import type { DebugRenderOptions, GameSnapshot } from '../engine/types';

export interface BattleHudCallbacks {
  onSetSpeed: (speed: number) => void;
  onTogglePause: () => void;
  onStepFrame: () => void;
  onAdjustZoneCountdown: (deltaSeconds: number) => void;
  onSetZoneSpeed: (speedMult: number) => void;
  onTriggerZoneNow: () => void;
  onResetOverview: () => void;
  onFollowTank: (tankId: string) => void;
  onDebugChange: (next: DebugRenderOptions) => void;
  onToggleMute: () => void;
  onRematch: () => void;
  onBackToLobby: () => void;
  onShowScoreboard: () => void;
}

export class BattleHud {
  private readonly topBar: HTMLElement;
  private readonly sideBar: HTMLElement;
  private readonly callbacks: BattleHudCallbacks;

  private speed = 1;
  private debugOpts: DebugRenderOptions;
  private lastSignature = '';

  // Cached DOM nodes for low-overhead live updates
  private timerEl!: HTMLElement;
  private zoneEl!: HTMLElement;
  private enableZoneBtn!: HTMLButtonElement;
  private countdownControlsEl!: HTMLElement;
  private minusZoneBtn!: HTMLButtonElement;
  private plusZoneBtn!: HTMLButtonElement;
  private triggerZoneBtn!: HTMLButtonElement;
  private speedControlsEl!: HTMLElement;
  private zoneSpeedBtns = new Map<number, HTMLButtonElement>();
  private camEl!: HTMLElement;
  private pauseBtn!: HTMLButtonElement;
  private stepBtn!: HTMLButtonElement;
  private muteBtn!: HTMLButtonElement;
  private scoreBtn!: HTMLButtonElement;
  private debugToggleBtn!: HTMLButtonElement;
  private speedBtns = new Map<number, HTMLButtonElement>();
  private teamsContainer!: HTMLElement;
  private feedContainer!: HTMLElement;
  private debugPanel!: HTMLElement;
  private humanBanner!: HTMLElement;

  constructor(
    initialDebug: DebugRenderOptions,
    callbacks: BattleHudCallbacks,
  ) {
    this.debugOpts = { ...initialDebug };
    this.callbacks = callbacks;

    this.topBar = document.createElement('header');
    this.topBar.className = 'battle-topbar';
    this.buildTopBar();

    this.sideBar = document.createElement('aside');
    this.sideBar.className = 'battle-sidebar';
    this.buildSideBar();
  }

  getTopBar(): HTMLElement {
    return this.topBar;
  }

  getSideBar(): HTMLElement {
    return this.sideBar;
  }

  setControlsState(speed: number, paused: boolean, muted: boolean, debugOpts: DebugRenderOptions): void {
    this.speed = speed;
    this.debugOpts = { ...debugOpts };

    this.speedBtns.forEach((btn, s) => {
      btn.classList.toggle('active', s === speed);
    });
    this.pauseBtn.textContent = paused ? '▶ 继续' : '⏸ 暂停';
    this.stepBtn.disabled = !paused;
    this.muteBtn.textContent = muted ? '🔇' : '🔊';
    this.debugToggleBtn.classList.toggle('active', debugOpts.enabled);
    this.syncDebugCheckboxes();
  }

  private buildTopBar(): void {
    const left = document.createElement('div');
    left.className = 'topbar-group';

    const backBtn = document.createElement('button');
    backBtn.className = 'btn btn-ghost btn-sm';
    backBtn.textContent = '← 大厅';
    backBtn.addEventListener('click', () => this.callbacks.onBackToLobby());

    this.timerEl = document.createElement('span');
    this.timerEl.className = 'hud-pill mono';
    this.timerEl.textContent = '00:00';

    const zoneGroup = document.createElement('div');
    zoneGroup.className = 'zone-controls';

    this.zoneEl = document.createElement('span');
    this.zoneEl.className = 'hud-pill';
    this.zoneEl.textContent = '安全区稳定';

    // Button when safe zone is disabled in rules
    this.enableZoneBtn = document.createElement('button');
    this.enableZoneBtn.type = 'button';
    this.enableZoneBtn.className = 'btn btn-zone-accel btn-xs';
    this.enableZoneBtn.textContent = '⚡ 开启缩圈';
    this.enableZoneBtn.title = '立即开启并开始缩圈 [Z]';
    this.enableZoneBtn.style.display = 'none';
    this.enableZoneBtn.addEventListener('click', () => this.callbacks.onTriggerZoneNow());

    // Countdown phase controls: -10s | +10s | 立即
    this.countdownControlsEl = document.createElement('div');
    this.countdownControlsEl.className = 'segmented zone-segmented';

    this.minusZoneBtn = document.createElement('button');
    this.minusZoneBtn.type = 'button';
    this.minusZoneBtn.className = 'seg-btn zone-seg-btn zone-seg-minus';
    this.minusZoneBtn.textContent = '-10s';
    this.minusZoneBtn.title = '缩圈倒计时减少 10 秒 [Z]';
    this.minusZoneBtn.addEventListener('click', () => this.callbacks.onAdjustZoneCountdown(-10));

    this.plusZoneBtn = document.createElement('button');
    this.plusZoneBtn.type = 'button';
    this.plusZoneBtn.className = 'seg-btn zone-seg-btn zone-seg-plus';
    this.plusZoneBtn.textContent = '+10s';
    this.plusZoneBtn.title = '缩圈倒计时增加 10 秒';
    this.plusZoneBtn.addEventListener('click', () => this.callbacks.onAdjustZoneCountdown(10));

    this.triggerZoneBtn = document.createElement('button');
    this.triggerZoneBtn.type = 'button';
    this.triggerZoneBtn.className = 'seg-btn zone-seg-btn zone-seg-now';
    this.triggerZoneBtn.textContent = '立即';
    this.triggerZoneBtn.title = '跳过倒计时，立即开始缩圈';
    this.triggerZoneBtn.addEventListener('click', () => this.callbacks.onTriggerZoneNow());

    this.countdownControlsEl.append(this.minusZoneBtn, this.plusZoneBtn, this.triggerZoneBtn);

    // Active shrinking phase controls: 缩速 [停 | 1x | 2x | 4x | 6x]
    this.speedControlsEl = document.createElement('div');
    this.speedControlsEl.className = 'segmented zone-speed-segmented';
    this.speedControlsEl.style.display = 'none';

    const speedLabel = document.createElement('span');
    speedLabel.className = 'zone-seg-label';
    speedLabel.textContent = '缩速';
    this.speedControlsEl.appendChild(speedLabel);

    const zoneSpeedOptions: Array<{ mult: number; label: string; title: string }> = [
      { mult: 0, label: '停', title: '暂停缩圈，保持当前安全区半径' },
      { mult: 1, label: '1x', title: '恢复正常缩圈速度 (1x)' },
      { mult: 2, label: '2x', title: '2 倍速缩圈' },
      { mult: 4, label: '4x', title: '4 倍速缩圈' },
      { mult: 6, label: '6x', title: '6 倍速极速缩圈' },
    ];
    for (const opt of zoneSpeedOptions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'seg-btn zone-seg-btn';
      btn.textContent = opt.label;
      btn.title = opt.title;
      btn.addEventListener('click', () => this.callbacks.onSetZoneSpeed(opt.mult));
      this.zoneSpeedBtns.set(opt.mult, btn);
      this.speedControlsEl.appendChild(btn);
    }

    zoneGroup.append(
      this.zoneEl,
      this.enableZoneBtn,
      this.countdownControlsEl,
      this.speedControlsEl,
    );

    this.camEl = document.createElement('span');
    this.camEl.className = 'hud-pill';
    this.camEl.textContent = '全图总览';

    const resetCamBtn = document.createElement('button');
    resetCamBtn.className = 'btn btn-ghost btn-xs';
    resetCamBtn.textContent = '全图 [F]';
    resetCamBtn.addEventListener('click', () => this.callbacks.onResetOverview());

    left.append(backBtn, this.timerEl, zoneGroup, this.camEl, resetCamBtn);

    const center = document.createElement('div');
    center.className = 'topbar-group';

    this.pauseBtn = document.createElement('button');
    this.pauseBtn.className = 'btn btn-outline btn-xs';
    this.pauseBtn.textContent = '⏸ 暂停';
    this.pauseBtn.addEventListener('click', () => this.callbacks.onTogglePause());

    this.stepBtn = document.createElement('button');
    this.stepBtn.className = 'btn btn-ghost btn-xs';
    this.stepBtn.textContent = '+1帧';
    this.stepBtn.disabled = true;
    this.stepBtn.title = '暂停状态下按句号 (.) 或点击单帧推进';
    this.stepBtn.addEventListener('click', () => this.callbacks.onStepFrame());

    const speedWrap = document.createElement('div');
    speedWrap.className = 'segmented';
    for (const s of [0.5, 1, 2, 4]) {
      const btn = document.createElement('button');
      btn.className = `seg-btn ${s === this.speed ? 'active' : ''}`;
      btn.textContent = `${s}x`;
      btn.addEventListener('click', () => this.callbacks.onSetSpeed(s));
      this.speedBtns.set(s, btn);
      speedWrap.appendChild(btn);
    }

    center.append(this.pauseBtn, this.stepBtn, speedWrap);

    const right = document.createElement('div');
    right.className = 'topbar-group';

    this.debugToggleBtn = document.createElement('button');
    this.debugToggleBtn.className = `btn btn-outline btn-xs ${this.debugOpts.enabled ? 'active' : ''}`;
    this.debugToggleBtn.textContent = '🧠 AI调试 [G]';
    this.debugToggleBtn.addEventListener('click', () => {
      this.callbacks.onDebugChange({ ...this.debugOpts, enabled: !this.debugOpts.enabled });
    });

    this.scoreBtn = document.createElement('button');
    this.scoreBtn.className = 'btn btn-primary btn-xs';
    this.scoreBtn.textContent = '🏆 战报';
    this.scoreBtn.style.display = 'none';
    this.scoreBtn.addEventListener('click', () => this.callbacks.onShowScoreboard());

    const rematchBtn = document.createElement('button');
    rematchBtn.className = 'btn btn-ghost btn-xs';
    rematchBtn.textContent = '↻ 重开';
    rematchBtn.addEventListener('click', () => this.callbacks.onRematch());

    this.muteBtn = document.createElement('button');
    this.muteBtn.className = 'btn btn-ghost btn-xs';
    this.muteBtn.textContent = '🔊';
    this.muteBtn.title = '静音切换 [M]';
    this.muteBtn.addEventListener('click', () => this.callbacks.onToggleMute());

    right.append(this.debugToggleBtn, this.scoreBtn, rematchBtn, this.muteBtn);

    this.topBar.append(left, center, right);
  }

  private buildSideBar(): void {
    // Human banner (hidden unless human tank is present)
    this.humanBanner = document.createElement('div');
    this.humanBanner.className = 'human-banner';
    this.humanBanner.style.display = 'none';
    this.humanBanner.innerHTML = `
      <strong>🎮 玩家操控已接入</strong>
      <div class="muted small">WASD 360° 移动 · 鼠标瞄准 · 左键/空格开火 · F 切换跟随</div>
    `;
    this.sideBar.appendChild(this.humanBanner);

    // Teams status section
    const teamsSec = document.createElement('div');
    teamsSec.className = 'sidebar-section';
    teamsSec.innerHTML = `<div class="sidebar-title">阵营实时战况 <span class="muted small">点击单位跟随</span></div>`;
    this.teamsContainer = document.createElement('div');
    this.teamsContainer.className = 'hud-teams';
    teamsSec.appendChild(this.teamsContainer);
    this.sideBar.appendChild(teamsSec);

    // Debug overlay controls
    const dbgSec = document.createElement('div');
    dbgSec.className = 'sidebar-section';
    dbgSec.innerHTML = `<div class="sidebar-title">AI 调试可视化图层</div>`;
    this.debugPanel = document.createElement('div');
    this.debugPanel.className = 'debug-toggles';
    const items: Array<{ key: keyof DebugRenderOptions; label: string }> = [
      { key: 'enabled', label: '启用调试总开关' },
      { key: 'showPaths', label: 'A* 寻路路径' },
      { key: 'showAim', label: '提前量瞄准线' },
      { key: 'showDodge', label: '子弹威胁与躲避向量' },
      { key: 'showStates', label: 'AI 状态标签' },
      { key: 'showFriendlyWarn', label: '防误伤停火警示' },
    ];
    for (const item of items) {
      const lbl = document.createElement('label');
      lbl.className = 'debug-check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.dbgKey = item.key;
      cb.checked = this.debugOpts[item.key];
      cb.addEventListener('change', () => {
        const next = { ...this.debugOpts, [item.key]: cb.checked };
        if (item.key !== 'enabled' && cb.checked) next.enabled = true;
        this.callbacks.onDebugChange(next);
      });
      lbl.append(cb, document.createTextNode(item.label));
      this.debugPanel.appendChild(lbl);
    }
    dbgSec.appendChild(this.debugPanel);
    this.sideBar.appendChild(dbgSec);

    // Kill feed
    const feedSec = document.createElement('div');
    feedSec.className = 'sidebar-section sidebar-feed-sec';
    feedSec.innerHTML = `<div class="sidebar-title">战场击杀播报</div>`;
    this.feedContainer = document.createElement('div');
    this.feedContainer.className = 'kill-feed';
    feedSec.appendChild(this.feedContainer);
    this.sideBar.appendChild(feedSec);
  }

  private syncDebugCheckboxes(): void {
    const inputs = this.debugPanel.querySelectorAll<HTMLInputElement>('input[data-dbg-key]');
    inputs.forEach((cb) => {
      const key = cb.dataset.dbgKey as keyof DebugRenderOptions;
      cb.checked = this.debugOpts[key];
    });
  }

  update(snapshot: GameSnapshot, cameraLabel: string, followedTankId: string | null): void {
    const mins = Math.floor(snapshot.elapsedTime / 60);
    const secs = Math.floor(snapshot.elapsedTime % 60);
    this.timerEl.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')} · ${snapshot.mapName}`;

    const z = snapshot.safeZone;
    const mult = z.shrinkSpeedMult ?? 1;
    const finished = snapshot.phase === 'finished';
    const reachedMin = z.active && z.currentRadius <= z.minRadius + 0.5;
    const recentAccel =
      z.lastAccelTime !== null &&
      z.lastAccelTime !== undefined &&
      snapshot.elapsedTime - z.lastAccelTime < 2.4;

    if (!z.enabled) {
      this.zoneEl.textContent = `缩圈关 · ${snapshot.friendlyFire ? '友伤开' : '友伤关'}`;
      this.zoneEl.className = `hud-pill ${snapshot.friendlyFire ? 'pill-amber' : ''}`;
      this.zoneEl.title = '当前对局未开启自动缩圈，可点击右侧按钮手动开启';
      this.enableZoneBtn.style.display = finished ? 'none' : 'inline-flex';
      this.enableZoneBtn.disabled = finished;
      this.countdownControlsEl.style.display = 'none';
      this.speedControlsEl.style.display = 'none';
    } else if (z.active) {
      this.enableZoneBtn.style.display = 'none';
      this.countdownControlsEl.style.display = 'none';

      if (reachedMin) {
        this.zoneEl.textContent = `⚠ 终局毒圈 R=${Math.round(z.currentRadius)}`;
        this.zoneEl.className = 'hud-pill pill-danger';
        this.speedControlsEl.style.display = 'none';
      } else {
        const remShrink = Math.max(0, Math.ceil(z.remainingShrinkTime ?? 0));
        if (mult === 0) {
          this.zoneEl.textContent = `⏸ 缩圈暂停 R=${Math.round(z.currentRadius)}`;
          this.zoneEl.className = `hud-pill pill-amber ${recentAccel ? 'pill-flash' : ''}`;
        } else {
          const multTag = mult > 1 ? ` · ${mult}x` : '';
          this.zoneEl.textContent = `⚠ 缩圈中 R=${Math.round(z.currentRadius)} · 剩${remShrink}s${multTag}`;
          this.zoneEl.className = `hud-pill pill-danger ${recentAccel ? 'pill-flash' : ''}`;
        }
        this.speedControlsEl.style.display = finished ? 'none' : 'inline-flex';
        this.zoneSpeedBtns.forEach((btn, s) => {
          btn.disabled = finished;
          const isMatch = s === mult;
          btn.classList.toggle('active-pause', isMatch && s === 0);
          btn.classList.toggle('active-normal', isMatch && s === 1);
          btn.classList.toggle('active-boost', isMatch && s > 1);
        });
      }
      this.zoneEl.title = `缩圈时长 ${Math.round(z.shrinkDuration ?? 75)}s · 圈外伤害 ${z.damagePerSec} DPS · 当前速率 ${mult === 0 ? '暂停' : `${mult}x`}（点 1x 恢复正常速度，按 Z 循环切换）`;
    } else {
      const rem = Math.max(0, Math.ceil(z.startTime - snapshot.elapsedTime));
      const stallPart = z.noKillAccelEnabled
        ? ` · 无伤亡 ${Math.min(z.noKillInterval ?? 15, Math.floor(z.timeSinceLastKill ?? 0))}/${z.noKillInterval ?? 15}s`
        : '';
      if (recentAccel && z.lastAccelLabel) {
        this.zoneEl.textContent = `⏳ 缩圈 ${rem}s (${z.lastAccelLabel})`;
        this.zoneEl.className = 'hud-pill pill-amber pill-flash';
      } else {
        this.zoneEl.textContent = `⏳ 缩圈 ${rem}s${stallPart}`;
        this.zoneEl.className = `hud-pill ${rem <= 10 ? 'pill-amber' : ''}`;
      }
      this.zoneEl.title = `缩圈时长 ${Math.round(z.shrinkDuration ?? 75)}s · ${
        z.noKillAccelEnabled
          ? `连续 ${z.noKillInterval ?? 15}s 无阵亡减少 ${z.noKillReduction ?? 15}s 倒计时`
          : '未开启无阵亡加速'
      } · ${snapshot.friendlyFire ? '友伤开' : '友伤关'}`;

      this.enableZoneBtn.style.display = 'none';
      this.speedControlsEl.style.display = 'none';
      this.countdownControlsEl.style.display = finished ? 'none' : 'inline-flex';
      this.minusZoneBtn.disabled = finished;
      this.plusZoneBtn.disabled = finished || rem >= 300;
      this.triggerZoneBtn.disabled = finished;
    }

    this.camEl.textContent = cameraLabel;
    this.scoreBtn.style.display = snapshot.phase === 'finished' ? 'inline-flex' : 'none';

    const hasHuman = snapshot.tanks.some((t) => t.isHuman && t.alive);
    this.humanBanner.style.display = hasHuman ? 'block' : 'none';

    // Throttle heavy DOM rebuilds to ~8Hz or when counts/feed/follow change
    const bucket = Math.floor(snapshot.elapsedTime * 8);
    const latestFeedId = snapshot.killFeed[0]?.id ?? '';
    const sig = `${bucket}_${followedTankId ?? ''}_${latestFeedId}_${snapshot.phase}`;
    if (sig === this.lastSignature) return;
    this.lastSignature = sig;

    this.renderTeamCards(snapshot, followedTankId);
    this.renderKillFeed(snapshot);
  }

  private renderTeamCards(snapshot: GameSnapshot, followedTankId: string | null): void {
    this.teamsContainer.innerHTML = '';

    for (const ts of snapshot.teamStats) {
      const card = document.createElement('div');
      card.className = `hud-team-card ${ts.aliveTanks === 0 ? 'eliminated' : ''}`;
      card.style.borderLeftColor = ts.color;

      const hpPct = ts.maxTotalHp > 0 ? Math.round((ts.totalHp / ts.maxTotalHp) * 100) : 0;

      const header = document.createElement('div');
      header.className = 'hud-team-head';
      header.innerHTML = `
        <strong style="color:${ts.color}">${ts.teamName}</strong>
        <span class="mono">${ts.aliveTanks}/${ts.totalTanks} 存活 · ${ts.kills} 杀${
          ts.damageDealtFriendly > 0 ? ` · <em class="warn-text">友伤${Math.round(ts.damageDealtFriendly)}</em>` : ''
        }</span>
      `;
      card.appendChild(header);

      const bar = document.createElement('div');
      bar.className = 'hud-hp-bar';
      bar.innerHTML = `<div style="width:${hpPct}%;background:${ts.color}"></div>`;
      card.appendChild(bar);

      const unitsWrap = document.createElement('div');
      unitsWrap.className = 'hud-unit-chips';
      const members = snapshot.tanks.filter((t) => t.teamId === ts.teamId);
      for (const m of members) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `unit-chip ${!m.alive ? 'dead' : ''} ${m.id === followedTankId ? 'followed' : ''}`;
        const clsTag = DEFAULT_BALANCE_CONFIG.classes[m.tankClass]?.shortTag ?? m.tankClass;
        const hpStr = m.alive ? `${Math.ceil(m.hp)}` : '阵亡';
        chip.textContent = `${m.algorithmLabel}·${clsTag} ${hpStr}`;
        chip.disabled = !m.alive;
        chip.addEventListener('click', () => this.callbacks.onFollowTank(m.id));
        unitsWrap.appendChild(chip);
      }
      card.appendChild(unitsWrap);
      this.teamsContainer.appendChild(card);
    }
  }

  private renderKillFeed(snapshot: GameSnapshot): void {
    if (snapshot.killFeed.length === 0) {
      this.feedContainer.innerHTML = `<div class="muted small">交火准备中...</div>`;
      return;
    }

    this.feedContainer.innerHTML = snapshot.killFeed
      .slice(0, 10)
      .map((k) => {
        if (k.systemMessage) {
          return `
            <div class="feed-item feed-system">
              <span class="mono muted">${k.time.toFixed(0)}s</span>
              <span>${k.systemMessage}</span>
            </div>
          `;
        }
        return `
          <div class="feed-item ${k.friendlyFire ? 'feed-ff' : ''}">
            <span class="mono muted">${k.time.toFixed(0)}s</span>
            <span style="color:${k.killerTeamColor}">${k.killerName}</span>
            <span class="muted">${k.friendlyFire ? '⚠误伤击毁' : '击毁'}</span>
            <span style="color:${k.victimTeamColor}">${k.victimName}</span>
          </div>
        `;
      })
      .join('');
  }
}
