import { DEFAULT_BALANCE_CONFIG } from '../engine/balance';
import type { DebugRenderOptions, GameSnapshot, KillFeedEntry } from '../engine/types';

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

type DebugLayerKey = Exclude<keyof DebugRenderOptions, 'enabled'>;

const DEBUG_LAYER_ITEMS: ReadonlyArray<{ key: DebugLayerKey; label: string }> = [
  { key: 'showPaths', label: 'A* 寻路路径' },
  { key: 'showAim', label: '提前量瞄准线' },
  { key: 'showDodge', label: '子弹威胁与躲避向量' },
  { key: 'showStates', label: 'AI 状态标签' },
  { key: 'showFriendlyWarn', label: '防误伤停火警示' },
];

const TOAST_LIFETIME_MS = 5600;
const TOAST_FADE_MS = 850;
const MAX_STAGE_TOASTS = 4;

export function countSelectedDebugLayers(opts: DebugRenderOptions): number {
  let count = 0;
  for (const item of DEBUG_LAYER_ITEMS) {
    if (opts[item.key]) count++;
  }
  return count;
}

/**
 * Toggle master debug state while preserving the user's layer memory.
 * If re-enabling when zero sub-layers are selected, restore all layers so
 * pressing G or clicking the toggle always produces visible feedback.
 */
export function toggleDebugMaster(opts: DebugRenderOptions): DebugRenderOptions {
  if (opts.enabled) {
    return { ...opts, enabled: false };
  }
  if (countSelectedDebugLayers(opts) === 0) {
    return {
      enabled: true,
      showPaths: true,
      showAim: true,
      showDodge: true,
      showStates: true,
      showFriendlyWarn: true,
    };
  }
  return { ...opts, enabled: true };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

interface UnitChipNodes {
  btn: HTMLButtonElement;
  nameEl: HTMLElement;
  hpEl: HTMLElement;
  barFillEl: HTMLElement;
}

interface TeamCardNodes {
  card: HTMLDivElement;
  headerBtn: HTMLButtonElement;
  nameEl: HTMLElement;
  algoTagEl: HTMLElement;
  metaEl: HTMLElement;
  togglePillEl: HTMLElement;
  bodyWrap: HTMLDivElement;
  hpFillEl: HTMLDivElement;
  unitsWrap: HTMLDivElement;
  chips: Map<string, UnitChipNodes>;
}

export class BattleHud {
  private readonly topBar: HTMLElement;
  private readonly sideBar: HTMLElement;
  private readonly stageToastsEl: HTMLElement;
  private readonly callbacks: BattleHudCallbacks;

  private speed = 1;
  private debugOpts: DebugRenderOptions;
  private debugPopoverOpen = false;
  private debugHoverCloseTimer: number | null = null;
  private lastImmediateSig = '';
  private lastTeamPatchMs = 0;
  private lastTeamOrderKey = '';
  private lastFeedKey = '';
  private lastSnapshot: GameSnapshot | null = null;
  private lastFollowedTankId: string | null = null;

  // Eliminated teams collapsed by default; user can click to expand/collapse
  private readonly expandedEliminatedTeams = new Set<string>();
  private readonly eliminatedTeamIds = new Set<string>();
  private readonly teamCardCache = new Map<string, TeamCardNodes>();

  // Real-time canvas kill toast tracking
  private readonly seenFeedIds = new Set<string>();
  private activeToasts: Array<{ entry: KillFeedEntry; shownAt: number }> = [];
  private lastToastRenderKey = '';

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
  private stepBtnHost!: HTMLElement;
  private stepBtn!: HTMLButtonElement;
  private muteBtn!: HTMLButtonElement;
  private scoreBtn!: HTMLButtonElement;
  private hudTooltipEl!: HTMLElement;
  private activeTipTarget: HTMLElement | null = null;
  private debugSplitWrap!: HTMLElement;
  private debugToggleBtn!: HTMLButtonElement;
  private debugCountBadge!: HTMLElement;
  private debugCaretBtn!: HTMLButtonElement;
  private debugPopover!: HTMLElement;
  private debugStatusEl!: HTMLElement;
  private debugMasterPillBtn!: HTMLButtonElement;
  private debugPanel!: HTMLElement;
  private speedBtns = new Map<number, HTMLButtonElement>();
  private teamsSummaryEl!: HTMLElement;
  private teamsContainer!: HTMLElement;
  private feedCountEl!: HTMLElement;
  private feedContainer!: HTMLElement;
  private humanBanner!: HTMLElement;

  private readonly handleDocumentClick: (e: MouseEvent) => void;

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

    this.stageToastsEl = document.createElement('div');
    this.stageToastsEl.className = 'stage-kill-toasts';
    this.stageToastsEl.setAttribute('aria-live', 'polite');

    this.handleDocumentClick = (e: MouseEvent) => {
      if (!this.debugPopoverOpen) return;
      const target = e.target as Node | null;
      if (target && this.debugSplitWrap.contains(target)) return;
      this.setDebugPopoverOpen(false);
    };
    document.addEventListener('click', this.handleDocumentClick);
  }

  getTopBar(): HTMLElement {
    return this.topBar;
  }

  getSideBar(): HTMLElement {
    return this.sideBar;
  }

  getStageOverlay(): HTMLElement {
    return this.stageToastsEl;
  }

  isDebugPopoverOpen(): boolean {
    return this.debugPopoverOpen;
  }

  closeDebugPopover(): void {
    this.cancelDebugHoverClose();
    this.setDebugPopoverOpen(false);
  }

  destroy(): void {
    this.cancelDebugHoverClose();
    document.removeEventListener('click', this.handleDocumentClick);
  }

  private cancelDebugHoverClose(): void {
    if (this.debugHoverCloseTimer !== null) {
      window.clearTimeout(this.debugHoverCloseTimer);
      this.debugHoverCloseTimer = null;
    }
  }

  private scheduleDebugHoverClose(): void {
    this.cancelDebugHoverClose();
    this.debugHoverCloseTimer = window.setTimeout(() => {
      this.debugHoverCloseTimer = null;
      this.setDebugPopoverOpen(false);
    }, 180);
  }

  private setDebugPopoverOpen(open: boolean): void {
    this.debugPopoverOpen = open;
    if (open) this.hideHudTip();
    this.debugPopover.style.display = open ? 'block' : 'none';
    this.debugCaretBtn.classList.toggle('open', open);
    this.debugCaretBtn.setAttribute('aria-expanded', String(open));
  }

  private setHudTip(el: HTMLElement, label: string, keys?: ReadonlyArray<string>): void {
    el.dataset.hudTip = label;
    el.dataset.hudKeys = keys && keys.length > 0 ? keys.join('|') : '';
    el.setAttribute('aria-label', keys && keys.length > 0 ? `${label} (${keys.join(' / ')})` : label);
    if (this.activeTipTarget === el) {
      this.showHudTip(el);
    }
  }

  private showHudTip(target: HTMLElement): void {
    const label = target.dataset.hudTip;
    if (!label) {
      this.hideHudTip();
      return;
    }
    this.activeTipTarget = target;
    const keys = (target.dataset.hudKeys ?? '')
      .split('|')
      .map((k) => k.trim())
      .filter(Boolean);

    this.hudTooltipEl.innerHTML = '';
    const textSpan = document.createElement('span');
    textSpan.className = 'hud-tip-text';
    textSpan.textContent = label;
    this.hudTooltipEl.appendChild(textSpan);

    if (keys.length > 0) {
      const keysWrap = document.createElement('span');
      keysWrap.className = 'hud-tip-keys';
      for (const k of keys) {
        const kbd = document.createElement('kbd');
        kbd.className = 'hud-tip-kbd mono';
        kbd.textContent = k;
        keysWrap.appendChild(kbd);
      }
      this.hudTooltipEl.appendChild(keysWrap);
    }

    this.hudTooltipEl.classList.add('is-visible');

    const barRect = this.topBar.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const tipRect = this.hudTooltipEl.getBoundingClientRect();
    const targetCenterX = targetRect.left - barRect.left + targetRect.width / 2;
    const rawLeft = targetCenterX - tipRect.width / 2;
    const maxLeft = Math.max(8, barRect.width - tipRect.width - 8);
    const clampedLeft = Math.max(8, Math.min(maxLeft, rawLeft));
    const top = targetRect.bottom - barRect.top + 8;
    const arrowX = Math.max(12, Math.min(tipRect.width - 12, targetCenterX - clampedLeft));

    this.hudTooltipEl.style.left = `${clampedLeft}px`;
    this.hudTooltipEl.style.top = `${top}px`;
    this.hudTooltipEl.style.setProperty('--tip-arrow-x', `${arrowX}px`);
  }

  private hideHudTip(): void {
    this.activeTipTarget = null;
    this.hudTooltipEl.classList.remove('is-visible');
  }

  setControlsState(speed: number, paused: boolean, muted: boolean, debugOpts: DebugRenderOptions): void {
    this.speed = speed;
    this.debugOpts = { ...debugOpts };

    this.speedBtns.forEach((btn, s) => {
      btn.classList.toggle('active', s === speed);
    });
    this.pauseBtn.textContent = paused ? '▶ 继续' : '⏸ 暂停';
    this.setHudTip(
      this.pauseBtn,
      paused ? '继续对局（纯观战可按 Space）' : '暂停对局（纯观战可按 Space）',
      ['P', 'Esc', 'Space'],
    );
    this.stepBtn.disabled = !paused;
    this.stepBtnHost.classList.toggle('is-disabled', !paused);
    this.setHudTip(
      this.stepBtnHost,
      paused ? '推进 1 物理帧，逐帧排查 AI 行为' : '请先暂停对局，再单帧推进 1 物理帧',
      ['.'],
    );
    this.muteBtn.textContent = muted ? '🔇' : '🔊';
    this.setHudTip(this.muteBtn, muted ? '开启战场音效' : '关闭战场音效', ['M']);
    this.syncDebugUi();
  }

  private buildTopBar(): void {
    const left = document.createElement('div');
    left.className = 'topbar-group';

    const backBtn = document.createElement('button');
    backBtn.className = 'btn btn-ghost btn-sm';
    backBtn.textContent = '← 大厅';
    this.setHudTip(backBtn, '返回大厅重新配置阵营与规则');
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
    this.setHudTip(this.enableZoneBtn, '立即开启并开始缩圈', ['Z']);
    this.enableZoneBtn.style.display = 'none';
    this.enableZoneBtn.addEventListener('click', () => this.callbacks.onTriggerZoneNow());

    // Countdown phase controls: -10s | +10s | 立即
    this.countdownControlsEl = document.createElement('div');
    this.countdownControlsEl.className = 'segmented zone-segmented';

    this.minusZoneBtn = document.createElement('button');
    this.minusZoneBtn.type = 'button';
    this.minusZoneBtn.className = 'seg-btn zone-seg-btn zone-seg-minus';
    this.minusZoneBtn.textContent = '-10s';
    this.setHudTip(this.minusZoneBtn, '缩圈倒计时减少 10 秒', ['Z']);
    this.minusZoneBtn.addEventListener('click', () => this.callbacks.onAdjustZoneCountdown(-10));

    this.plusZoneBtn = document.createElement('button');
    this.plusZoneBtn.type = 'button';
    this.plusZoneBtn.className = 'seg-btn zone-seg-btn zone-seg-plus';
    this.plusZoneBtn.textContent = '+10s';
    this.setHudTip(this.plusZoneBtn, '缩圈倒计时增加 10 秒');
    this.plusZoneBtn.addEventListener('click', () => this.callbacks.onAdjustZoneCountdown(10));

    this.triggerZoneBtn = document.createElement('button');
    this.triggerZoneBtn.type = 'button';
    this.triggerZoneBtn.className = 'seg-btn zone-seg-btn zone-seg-now';
    this.triggerZoneBtn.textContent = '立即';
    this.setHudTip(this.triggerZoneBtn, '跳过倒计时，立即开始缩圈');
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

    const zoneSpeedOptions: Array<{
      mult: number;
      label: string;
      tip: string;
      keys?: string[];
    }> = [
      { mult: 0, label: '停', tip: '暂停缩圈，保持当前安全区半径' },
      { mult: 1, label: '1x', tip: '恢复正常缩圈速度 (1x)', keys: ['Z 循环'] },
      { mult: 2, label: '2x', tip: '2 倍速缩圈', keys: ['Z 循环'] },
      { mult: 4, label: '4x', tip: '4 倍速缩圈', keys: ['Z 循环'] },
      { mult: 6, label: '6x', tip: '6 倍速极速缩圈', keys: ['Z 循环'] },
    ];
    for (const opt of zoneSpeedOptions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'seg-btn zone-seg-btn';
      btn.textContent = opt.label;
      this.setHudTip(btn, opt.tip, opt.keys);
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
    this.setHudTip(resetCamBtn, '切换全图总览 / 跟随玩家坦克', ['F']);
    resetCamBtn.addEventListener('click', () => this.callbacks.onResetOverview());

    left.append(backBtn, this.timerEl, zoneGroup, this.camEl, resetCamBtn);

    const center = document.createElement('div');
    center.className = 'topbar-group';

    this.pauseBtn = document.createElement('button');
    this.pauseBtn.className = 'btn btn-outline btn-xs';
    this.pauseBtn.textContent = '⏸ 暂停';
    this.setHudTip(this.pauseBtn, '暂停对局（纯观战可按 Space）', ['P', 'Esc', 'Space']);
    this.pauseBtn.addEventListener('click', () => this.callbacks.onTogglePause());

    this.stepBtnHost = document.createElement('span');
    this.stepBtnHost.className = 'hud-tip-host is-disabled';
    this.setHudTip(this.stepBtnHost, '请先暂停对局，再单帧推进 1 物理帧', ['.']);

    this.stepBtn = document.createElement('button');
    this.stepBtn.className = 'btn btn-ghost btn-xs';
    this.stepBtn.textContent = '+1帧';
    this.stepBtn.disabled = true;
    this.stepBtn.addEventListener('click', () => this.callbacks.onStepFrame());
    this.stepBtnHost.appendChild(this.stepBtn);

    const speedWrap = document.createElement('div');
    speedWrap.className = 'segmented';
    const simSpeedOptions: Array<{ speed: number; key: string; desc: string }> = [
      { speed: 0.5, key: '1', desc: '0.5 倍速慢放' },
      { speed: 1, key: '2', desc: '1 倍速标准速度' },
      { speed: 2, key: '3', desc: '2 倍速快放' },
      { speed: 4, key: '4', desc: '4 倍速极速模拟' },
    ];
    for (const opt of simSpeedOptions) {
      const btn = document.createElement('button');
      btn.className = `seg-btn ${opt.speed === this.speed ? 'active' : ''}`;
      btn.textContent = `${opt.speed}x`;
      this.setHudTip(btn, `切换模拟倍速：${opt.desc}`, [opt.key]);
      btn.addEventListener('click', () => this.callbacks.onSetSpeed(opt.speed));
      this.speedBtns.set(opt.speed, btn);
      speedWrap.appendChild(btn);
    }

    center.append(this.pauseBtn, this.stepBtnHost, speedWrap);

    const right = document.createElement('div');
    right.className = 'topbar-group';

    // Split AI Debug button + Hover/Click Popover
    this.debugSplitWrap = document.createElement('div');
    this.debugSplitWrap.className = 'debug-split-wrap';
    this.debugSplitWrap.addEventListener('mouseenter', () => {
      this.cancelDebugHoverClose();
      this.setDebugPopoverOpen(true);
    });
    this.debugSplitWrap.addEventListener('mouseleave', () => {
      this.scheduleDebugHoverClose();
    });

    this.debugToggleBtn = document.createElement('button');
    this.debugToggleBtn.type = 'button';
    this.debugToggleBtn.className = 'btn btn-outline btn-xs debug-main-btn';
    this.debugToggleBtn.setAttribute(
      'aria-label',
      '一键开启或关闭 AI 调试图层（悬停展开图层配置）[G]',
    );
    const toggleLabel = document.createElement('span');
    toggleLabel.textContent = '🧠 AI调试 [G]';
    this.debugCountBadge = document.createElement('span');
    this.debugCountBadge.className = 'debug-count-badge mono';
    this.debugToggleBtn.append(toggleLabel, this.debugCountBadge);
    this.debugToggleBtn.addEventListener('click', () => {
      this.callbacks.onDebugChange(toggleDebugMaster(this.debugOpts));
    });

    this.debugCaretBtn = document.createElement('button');
    this.debugCaretBtn.type = 'button';
    this.debugCaretBtn.className = 'btn btn-outline btn-xs debug-caret-btn';
    this.debugCaretBtn.textContent = '▾';
    this.debugCaretBtn.setAttribute('aria-label', '展开或收起 AI 调试可视化图层配置');
    this.debugCaretBtn.setAttribute('aria-haspopup', 'true');
    this.debugCaretBtn.setAttribute('aria-expanded', 'false');
    this.debugCaretBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.cancelDebugHoverClose();
      this.setDebugPopoverOpen(!this.debugPopoverOpen);
    });

    this.debugPopover = this.buildDebugPopover();
    this.debugSplitWrap.append(this.debugToggleBtn, this.debugCaretBtn, this.debugPopover);

    this.scoreBtn = document.createElement('button');
    this.scoreBtn.className = 'btn btn-primary btn-xs';
    this.scoreBtn.textContent = '🏆 战报';
    this.scoreBtn.style.display = 'none';
    this.setHudTip(this.scoreBtn, '查看本局详细战报与数据统计');
    this.scoreBtn.addEventListener('click', () => this.callbacks.onShowScoreboard());

    const rematchBtn = document.createElement('button');
    rematchBtn.className = 'btn btn-ghost btn-xs';
    rematchBtn.textContent = '↻ 重开';
    this.setHudTip(rematchBtn, '用当前配置立即重开一局', ['Shift+R']);
    rematchBtn.addEventListener('click', () => this.callbacks.onRematch());

    this.muteBtn = document.createElement('button');
    this.muteBtn.className = 'btn btn-ghost btn-xs';
    this.muteBtn.textContent = '🔊';
    this.setHudTip(this.muteBtn, '关闭战场音效', ['M']);
    this.muteBtn.addEventListener('click', () => this.callbacks.onToggleMute());

    right.append(this.debugSplitWrap, this.scoreBtn, rematchBtn, this.muteBtn);

    this.hudTooltipEl = document.createElement('div');
    this.hudTooltipEl.className = 'hud-tooltip';
    this.hudTooltipEl.setAttribute('role', 'tooltip');

    this.topBar.addEventListener('pointerover', (e) => {
      const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-hud-tip]');
      if (target && this.topBar.contains(target)) {
        this.showHudTip(target);
      } else if (this.activeTipTarget) {
        this.hideHudTip();
      }
    });
    this.topBar.addEventListener('pointerleave', () => this.hideHudTip());
    this.topBar.addEventListener('focusin', (e) => {
      const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-hud-tip]');
      if (target && this.topBar.contains(target)) {
        this.showHudTip(target);
      }
    });
    this.topBar.addEventListener('focusout', () => this.hideHudTip());

    this.topBar.append(left, center, right, this.hudTooltipEl);
  }

  private buildDebugPopover(): HTMLElement {
    const pop = document.createElement('div');
    pop.className = 'debug-popover';
    pop.style.display = 'none';
    pop.addEventListener('click', (e) => e.stopPropagation());

    const head = document.createElement('div');
    head.className = 'debug-popover-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'debug-popover-title-wrap';
    const title = document.createElement('strong');
    title.textContent = 'AI 调试图层';
    this.debugStatusEl = document.createElement('span');
    this.debugStatusEl.className = 'debug-status-text mono';
    titleWrap.append(title, this.debugStatusEl);

    this.debugMasterPillBtn = document.createElement('button');
    this.debugMasterPillBtn.type = 'button';
    this.debugMasterPillBtn.className = 'debug-master-pill';
    this.debugMasterPillBtn.addEventListener('click', () => {
      this.callbacks.onDebugChange(toggleDebugMaster(this.debugOpts));
    });

    head.append(titleWrap, this.debugMasterPillBtn);

    this.debugPanel = document.createElement('div');
    this.debugPanel.className = 'debug-toggles';
    for (const item of DEBUG_LAYER_ITEMS) {
      const lbl = document.createElement('label');
      lbl.className = 'debug-check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.dbgKey = item.key;
      cb.checked = this.debugOpts[item.key];
      cb.addEventListener('change', () => {
        const next: DebugRenderOptions = { ...this.debugOpts, [item.key]: cb.checked };
        if (cb.checked) {
          next.enabled = true;
        } else if (countSelectedDebugLayers(next) === 0) {
          next.enabled = false;
        }
        this.callbacks.onDebugChange(next);
      });
      lbl.append(cb, document.createTextNode(item.label));
      this.debugPanel.appendChild(lbl);
    }

    const foot = document.createElement('div');
    foot.className = 'debug-popover-foot';

    const actions = document.createElement('div');
    actions.className = 'debug-popover-actions';

    const selectAllBtn = document.createElement('button');
    selectAllBtn.type = 'button';
    selectAllBtn.className = 'btn btn-ghost btn-xxs';
    selectAllBtn.textContent = '全选开启';
    selectAllBtn.addEventListener('click', () => {
      this.callbacks.onDebugChange({
        enabled: true,
        showPaths: true,
        showAim: true,
        showDodge: true,
        showStates: true,
        showFriendlyWarn: true,
      });
    });

    const clearAllBtn = document.createElement('button');
    clearAllBtn.type = 'button';
    clearAllBtn.className = 'btn btn-ghost btn-xxs';
    clearAllBtn.textContent = '清空';
    clearAllBtn.addEventListener('click', () => {
      this.callbacks.onDebugChange({
        enabled: false,
        showPaths: false,
        showAim: false,
        showDodge: false,
        showStates: false,
        showFriendlyWarn: false,
      });
    });

    actions.append(selectAllBtn, clearAllBtn);

    const kbdHint = document.createElement('span');
    kbdHint.className = 'muted mono debug-kbd-hint';
    kbdHint.textContent = '快捷键 G';

    foot.append(actions, kbdHint);

    pop.append(head, this.debugPanel, foot);
    return pop;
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

    // Top scrollable section: Teams status
    const teamsSec = document.createElement('div');
    teamsSec.className = 'sidebar-section sidebar-teams-sec';
    const teamsHeader = document.createElement('div');
    teamsHeader.className = 'sidebar-title';
    const teamsTitleText = document.createElement('span');
    teamsTitleText.textContent = '阵营实时战况';
    this.teamsSummaryEl = document.createElement('span');
    this.teamsSummaryEl.className = 'muted small';
    this.teamsSummaryEl.textContent = '点击单位跟随';
    teamsHeader.append(teamsTitleText, this.teamsSummaryEl);
    teamsSec.appendChild(teamsHeader);

    this.teamsContainer = document.createElement('div');
    this.teamsContainer.className = 'hud-teams';
    teamsSec.appendChild(this.teamsContainer);
    this.sideBar.appendChild(teamsSec);

    // Bottom pinned section: Kill feed
    const feedSec = document.createElement('div');
    feedSec.className = 'sidebar-section sidebar-feed-sec';
    const feedHeader = document.createElement('div');
    feedHeader.className = 'sidebar-title';
    const feedTitleText = document.createElement('span');
    feedTitleText.textContent = '战场击杀播报';
    this.feedCountEl = document.createElement('span');
    this.feedCountEl.className = 'muted small mono';
    this.feedCountEl.textContent = '';
    feedHeader.append(feedTitleText, this.feedCountEl);
    feedSec.appendChild(feedHeader);

    this.feedContainer = document.createElement('div');
    this.feedContainer.className = 'kill-feed';
    feedSec.appendChild(this.feedContainer);
    this.sideBar.appendChild(feedSec);
  }

  private syncDebugUi(): void {
    const enabled = this.debugOpts.enabled;
    const total = DEBUG_LAYER_ITEMS.length;
    const selected = countSelectedDebugLayers(this.debugOpts);

    this.debugToggleBtn.classList.toggle('active', enabled);
    this.debugCaretBtn.classList.toggle('active', enabled);
    this.debugCountBadge.textContent = enabled ? `${selected}/${total}` : '关';
    this.debugCountBadge.classList.toggle('is-on', enabled);

    this.debugStatusEl.textContent = enabled
      ? `已开启 · ${selected}/${total} 图层`
      : `已关闭 · 记忆 ${selected}/${total}（按 G 恢复）`;
    this.debugStatusEl.classList.toggle('is-on', enabled);
    this.debugMasterPillBtn.textContent = enabled ? '● 已开启' : '○ 已关闭';
    this.debugMasterPillBtn.classList.toggle('is-on', enabled);
    this.debugPanel.classList.toggle('is-disabled', !enabled);

    const inputs = this.debugPanel.querySelectorAll<HTMLInputElement>('input[data-dbg-key]');
    inputs.forEach((cb) => {
      const key = cb.dataset.dbgKey as DebugLayerKey;
      cb.checked = this.debugOpts[key];
    });
  }

  update(snapshot: GameSnapshot, cameraLabel: string, followedTankId: string | null): void {
    this.lastSnapshot = snapshot;
    this.lastFollowedTankId = followedTankId;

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

    // Real-time canvas kill toasts update smoothly regardless of sim speed
    this.updateStageToasts(snapshot.killFeed);

    // Patch team cards in-place at ~8Hz wall-clock (or immediately on follow/kill/phase change)
    // without wiping DOM nodes so clicks on chips and collapse toggles are never dropped.
    const nowMs = performance.now();
    const latestFeedId = snapshot.killFeed[0]?.id ?? '';
    const aliveTotal = snapshot.teamStats.reduce((sum, ts) => sum + ts.aliveTanks, 0);
    const immediateSig = `${followedTankId ?? ''}_${latestFeedId}_${snapshot.phase}_${aliveTotal}`;
    if (immediateSig !== this.lastImmediateSig || nowMs - this.lastTeamPatchMs >= 120) {
      this.lastImmediateSig = immediateSig;
      this.lastTeamPatchMs = nowMs;
      this.renderTeamCards(snapshot, followedTankId);
      this.renderKillFeed(snapshot);
    }
  }

  private updateStageToasts(killFeed: ReadonlyArray<KillFeedEntry>): void {
    const now = performance.now();

    // killFeed is newest-first; scan newest entries in chronological order
    const newlyArrived: KillFeedEntry[] = [];
    for (let i = Math.min(killFeed.length - 1, 7); i >= 0; i--) {
      const entry = killFeed[i];
      if (!this.seenFeedIds.has(entry.id)) {
        this.seenFeedIds.add(entry.id);
        newlyArrived.push(entry);
      }
    }
    if (newlyArrived.length > 0) {
      for (const entry of newlyArrived) {
        this.activeToasts.unshift({ entry, shownAt: now });
      }
      if (this.activeToasts.length > MAX_STAGE_TOASTS) {
        this.activeToasts = this.activeToasts.slice(0, MAX_STAGE_TOASTS);
      }
    }

    // Drop expired toasts
    this.activeToasts = this.activeToasts.filter((t) => now - t.shownAt < TOAST_LIFETIME_MS);

    const renderKey = this.activeToasts
      .map((t) => `${t.entry.id}:${now - t.shownAt >= TOAST_LIFETIME_MS - TOAST_FADE_MS ? 'f' : 'v'}`)
      .join('|');
    if (renderKey === this.lastToastRenderKey) return;
    this.lastToastRenderKey = renderKey;

    if (this.activeToasts.length === 0) {
      this.stageToastsEl.innerHTML = '';
      return;
    }

    this.stageToastsEl.innerHTML = this.activeToasts
      .map(({ entry: k, shownAt }) => {
        const fading = now - shownAt >= TOAST_LIFETIME_MS - TOAST_FADE_MS;
        if (k.systemMessage) {
          return `
            <div class="stage-toast toast-system ${fading ? 'fading' : ''}">
              <span class="toast-dot toast-dot-warn"></span>
              <span>${escapeHtml(k.systemMessage)}</span>
            </div>
          `;
        }
        const accentColor = k.friendlyFire ? '#fbbf24' : k.killerTeamColor;
        return `
          <div class="stage-toast ${k.friendlyFire ? 'toast-ff' : ''} ${fading ? 'fading' : ''}" style="border-left-color:${accentColor}">
            <span class="toast-actor" style="color:${k.killerTeamColor}">${escapeHtml(k.killerName)}</span>
            <span class="toast-verb">${k.friendlyFire ? '⚠误伤' : '击毁'}</span>
            <span class="toast-actor" style="color:${k.victimTeamColor}">${escapeHtml(k.victimName)}</span>
          </div>
        `;
      })
      .join('');
  }

  private getOrCreateTeamCard(teamId: string): TeamCardNodes {
    const existing = this.teamCardCache.get(teamId);
    if (existing) return existing;

    const card = document.createElement('div');
    card.className = 'hud-team-card';

    const headerBtn = document.createElement('button');
    headerBtn.type = 'button';
    headerBtn.className = 'hud-team-head-btn';

    const nameWrap = document.createElement('span');
    nameWrap.className = 'hud-team-name-wrap';

    const nameEl = document.createElement('strong');
    const algoTagEl = document.createElement('span');
    algoTagEl.className = 'team-algo-tag';
    algoTagEl.style.display = 'none';
    nameWrap.append(nameEl, algoTagEl);

    const rightWrap = document.createElement('span');
    rightWrap.className = 'hud-team-head-right';

    const metaEl = document.createElement('span');
    metaEl.className = 'mono hud-team-meta';

    const togglePillEl = document.createElement('span');
    togglePillEl.className = 'elim-toggle-pill';
    togglePillEl.style.display = 'none';

    rightWrap.append(metaEl, togglePillEl);
    headerBtn.append(nameWrap, rightWrap);

    headerBtn.addEventListener('click', () => {
      if (!this.eliminatedTeamIds.has(teamId)) return;
      if (this.expandedEliminatedTeams.has(teamId)) {
        this.expandedEliminatedTeams.delete(teamId);
      } else {
        this.expandedEliminatedTeams.add(teamId);
      }
      if (this.lastSnapshot) {
        this.renderTeamCards(this.lastSnapshot, this.lastFollowedTankId);
      }
    });

    const bodyWrap = document.createElement('div');
    bodyWrap.className = 'hud-team-body';

    const bar = document.createElement('div');
    bar.className = 'hud-hp-bar';
    const hpFillEl = document.createElement('div');
    bar.appendChild(hpFillEl);

    const unitsWrap = document.createElement('div');
    unitsWrap.className = 'hud-unit-chips';

    bodyWrap.append(bar, unitsWrap);
    card.append(headerBtn, bodyWrap);

    const nodes: TeamCardNodes = {
      card,
      headerBtn,
      nameEl,
      algoTagEl,
      metaEl,
      togglePillEl,
      bodyWrap,
      hpFillEl,
      unitsWrap,
      chips: new Map(),
    };
    this.teamCardCache.set(teamId, nodes);
    return nodes;
  }

  private renderTeamCards(snapshot: GameSnapshot, followedTankId: string | null): void {
    const aliveTeamsCount = snapshot.teamStats.filter((ts) => ts.aliveTanks > 0).length;
    this.teamsSummaryEl.textContent = `${aliveTeamsCount}/${snapshot.teamStats.length} 队存活 · 点单位跟随`;

    // Alive teams stay on top in original order; eliminated teams sink to bottom
    const ordered = snapshot.teamStats
      .map((ts, idx) => ({ ts, idx }))
      .sort((a, b) => {
        const aAlive = a.ts.aliveTanks > 0 ? 0 : 1;
        const bAlive = b.ts.aliveTanks > 0 ? 0 : 1;
        if (aAlive !== bAlive) return aAlive - bAlive;
        if (aAlive === 1) {
          const aTime = a.ts.eliminatedAt ?? 0;
          const bTime = b.ts.eliminatedAt ?? 0;
          if (aTime !== bTime) return bTime - aTime;
        }
        return a.idx - b.idx;
      });

    const orderKey = ordered.map(({ ts }) => ts.teamId).join('|');
    const needsReorder = orderKey !== this.lastTeamOrderKey;

    this.eliminatedTeamIds.clear();

    for (const { ts } of ordered) {
      const isEliminated = ts.aliveTanks === 0;
      if (isEliminated) {
        this.eliminatedTeamIds.add(ts.teamId);
      }
      const isCollapsed = isEliminated && !this.expandedEliminatedTeams.has(ts.teamId);

      const nodes = this.getOrCreateTeamCard(ts.teamId);
      nodes.card.classList.toggle('eliminated', isEliminated);
      nodes.card.classList.toggle('collapsed', isCollapsed);
      nodes.card.style.borderLeftColor = ts.color;

      const members = snapshot.tanks.filter((t) => t.teamId === ts.teamId);
      const allSameAlgo =
        members.length > 0 && members.every((m) => m.algorithmId === members[0].algorithmId);
      const commonAlgoLabel = allSameAlgo ? members[0].algorithmLabel : '';
      const nameAlreadyHasAlgo =
        commonAlgoLabel.length > 0 &&
        ts.teamName
          .toLowerCase()
          .includes(commonAlgoLabel.toLowerCase().slice(0, Math.min(3, commonAlgoLabel.length)));

      nodes.nameEl.textContent = ts.teamName;
      nodes.nameEl.style.color = ts.color;

      if (allSameAlgo && !nameAlreadyHasAlgo) {
        nodes.algoTagEl.textContent = commonAlgoLabel;
        nodes.algoTagEl.style.display = 'inline-block';
      } else {
        nodes.algoTagEl.style.display = 'none';
      }

      nodes.headerBtn.classList.toggle('is-collapsible', isEliminated);
      nodes.headerBtn.setAttribute('aria-expanded', String(!isCollapsed));
      if (isEliminated) {
        nodes.headerBtn.title = isCollapsed ? '点击展开已全灭战队详情' : '点击收起已全灭战队';
        nodes.metaEl.textContent = `全灭 · ${ts.kills} 杀`;
        nodes.togglePillEl.textContent = isCollapsed ? '展开 ▾' : '收起 ▴';
        nodes.togglePillEl.style.display = 'inline-flex';
      } else {
        nodes.headerBtn.title = '';
        const ffHtml =
          ts.damageDealtFriendly > 0
            ? ` · <em class="warn-text">友伤${Math.round(ts.damageDealtFriendly)}</em>`
            : '';
        const metaHtml = `${ts.aliveTanks}/${ts.totalTanks} 存活 · ${ts.kills} 杀${ffHtml}`;
        if (nodes.metaEl.innerHTML !== metaHtml) {
          nodes.metaEl.innerHTML = metaHtml;
        }
        nodes.togglePillEl.style.display = 'none';
      }

      nodes.bodyWrap.style.display = isCollapsed ? 'none' : '';

      const hpPct = ts.maxTotalHp > 0 ? Math.round((ts.totalHp / ts.maxTotalHp) * 100) : 0;
      nodes.hpFillEl.style.width = `${hpPct}%`;
      nodes.hpFillEl.style.background = ts.color;

      nodes.unitsWrap.classList.toggle('is-mixed', !allSameAlgo);
      if (allSameAlgo) {
        const cols = Math.min(5, Math.max(2, members.length));
        nodes.unitsWrap.style.setProperty('--unit-cols', String(cols));
      } else {
        nodes.unitsWrap.style.removeProperty('--unit-cols');
      }

      for (const m of members) {
        let chipNodes = nodes.chips.get(m.id);
        if (!chipNodes) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'unit-chip';

          const nameEl = document.createElement('span');
          nameEl.className = 'unit-chip-name';

          const hpEl = document.createElement('span');
          hpEl.className = 'unit-chip-hp mono';

          const barEl = document.createElement('span');
          barEl.className = 'unit-chip-bar';
          const barFillEl = document.createElement('span');
          barFillEl.className = 'unit-chip-bar-fill';
          barEl.appendChild(barFillEl);

          btn.append(nameEl, hpEl, barEl);
          const tankId = m.id;
          btn.addEventListener('click', () => this.callbacks.onFollowTank(tankId));

          chipNodes = { btn, nameEl, hpEl, barFillEl };
          nodes.chips.set(m.id, chipNodes);
          nodes.unitsWrap.appendChild(btn);
        }

        const { btn, nameEl, hpEl, barFillEl } = chipNodes;
        const clsTag = DEFAULT_BALANCE_CONFIG.classes[m.tankClass]?.shortTag ?? m.tankClass;
        const unitLabel = allSameAlgo ? clsTag : `${m.algorithmLabel}·${clsTag}`;
        const hpStr = m.alive ? `${Math.ceil(m.hp)}` : '阵亡';
        if (nameEl.textContent !== unitLabel) {
          nameEl.textContent = unitLabel;
        }
        if (hpEl.textContent !== hpStr) {
          hpEl.textContent = hpStr;
        }

        const unitHpPct = m.alive && m.maxHp > 0 ? Math.max(0, Math.min(100, (m.hp / m.maxHp) * 100)) : 0;
        barFillEl.style.width = `${unitHpPct.toFixed(0)}%`;
        barFillEl.style.background = unitHpPct > 0 && unitHpPct <= 25 ? '#fb7185' : ts.color;

        const tooltip = `${m.name} (${m.algorithmLabel}·${clsTag}) · ${
          m.alive ? `HP ${Math.ceil(m.hp)}/${Math.ceil(m.maxHp)}（点击跟随）` : '已阵亡'
        }`;
        if (btn.title !== tooltip) {
          btn.title = tooltip;
        }
        btn.disabled = !m.alive;
        btn.classList.toggle('dead', !m.alive);
        btn.classList.toggle('followed', m.id === followedTankId);
        btn.classList.toggle('human-chip', m.isHuman);
        btn.classList.toggle('low-hp', m.alive && unitHpPct <= 25);
      }

      if (needsReorder || nodes.card.parentElement !== this.teamsContainer) {
        this.teamsContainer.appendChild(nodes.card);
      }
    }

    if (needsReorder) {
      this.lastTeamOrderKey = orderKey;
    }
  }

  private renderKillFeed(snapshot: GameSnapshot): void {
    const latestId = snapshot.killFeed[0]?.id ?? '';
    const feedKey = `${snapshot.killFeed.length}_${latestId}`;
    if (feedKey === this.lastFeedKey) return;
    this.lastFeedKey = feedKey;

    this.feedCountEl.textContent = snapshot.killFeed.length > 0 ? `${snapshot.killFeed.length} 条` : '';

    if (snapshot.killFeed.length === 0) {
      this.feedContainer.innerHTML = `<div class="muted small">交火准备中...</div>`;
      return;
    }

    this.feedContainer.innerHTML = snapshot.killFeed
      .slice(0, 30)
      .map((k) => {
        if (k.systemMessage) {
          return `
            <div class="feed-item feed-system">
              <span class="mono muted">${k.time.toFixed(0)}s</span>
              <span>${escapeHtml(k.systemMessage)}</span>
            </div>
          `;
        }
        return `
          <div class="feed-item ${k.friendlyFire ? 'feed-ff' : ''}">
            <span class="mono muted">${k.time.toFixed(0)}s</span>
            <span style="color:${k.killerTeamColor}">${escapeHtml(k.killerName)}</span>
            <span class="muted">${k.friendlyFire ? '⚠误伤击毁' : '击毁'}</span>
            <span style="color:${k.victimTeamColor}">${escapeHtml(k.victimName)}</span>
          </div>
        `;
      })
      .join('');
  }
}
