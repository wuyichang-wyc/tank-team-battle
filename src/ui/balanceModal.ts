import {
  DEFAULT_BALANCE_CONFIG,
  TANK_CLASS_ORDER,
  cloneBalanceConfig,
  sanitizeBalanceConfig,
} from '../engine/balance';
import type { BalanceConfig, TankClassId, TankClassStats } from '../engine/types';

type BalanceTab = 'classes' | 'powerups' | 'terrain';

interface NumericFieldSpec<T> {
  key: keyof T;
  label: string;
  step: number;
  min: number;
  max: number;
  unit?: string;
}

const CLASS_FIELDS: ReadonlyArray<NumericFieldSpec<TankClassStats>> = [
  { key: 'maxHp', label: '生命值 HP', step: 5, min: 30, max: 600 },
  { key: 'moveSpeed', label: '移速', step: 2, min: 40, max: 260, unit: 'px/s' },
  { key: 'turretTurnSpeed', label: '炮塔转速', step: 0.2, min: 1, max: 15, unit: 'rad/s' },
  { key: 'fireCooldown', label: '射击冷却', step: 0.02, min: 0.1, max: 4.0, unit: 's' },
  { key: 'bulletDamage', label: '单发伤害', step: 2, min: 4, max: 200 },
  { key: 'bulletSpeed', label: '炮弹速度', step: 10, min: 150, max: 1200, unit: 'px/s' },
  { key: 'bulletRange', label: '最大射程', step: 20, min: 180, max: 1400, unit: 'px' },
  { key: 'wallDamage', label: '对墙伤害', step: 0.25, min: 0.25, max: 10 },
  { key: 'splashRadius', label: '溅射半径', step: 4, min: 0, max: 120, unit: 'px' },
  { key: 'splashDamage', label: '溅射伤害', step: 2, min: 0, max: 150 },
];

export class BalanceModal {
  private readonly backdrop: HTMLDivElement;
  private draft: BalanceConfig;
  private activeTab: BalanceTab = 'classes';
  private statusMsg = '';
  private readonly onApply: (cfg: BalanceConfig) => void;
  private readonly onClose: () => void;

  constructor(
    currentConfig: BalanceConfig,
    onApply: (cfg: BalanceConfig) => void,
    onClose: () => void,
  ) {
    this.draft = cloneBalanceConfig(currentConfig);
    this.onApply = onApply;
    this.onClose = onClose;

    this.backdrop = document.createElement('div');
    this.backdrop.className = 'modal-backdrop';
    this.backdrop.addEventListener('click', (e) => {
      if (e.target === this.backdrop) this.close();
    });

    this.render();
  }

  getElement(): HTMLElement {
    return this.backdrop;
  }

  private close(): void {
    this.backdrop.remove();
    this.onClose();
  }

  private render(): void {
    this.backdrop.innerHTML = '';

    const modal = document.createElement('div');
    modal.className = 'modal-card modal-balance';

    // Header
    const header = document.createElement('div');
    header.className = 'modal-header';
    header.innerHTML = `
      <div>
        <h2>⚖️ 数值平衡配置中心</h2>
        <p class="muted">实时调整 5 大兵种、道具与地形参数，防止超模；算法会自动读取最新数值适配</p>
      </div>
      <button class="btn-icon" data-action="close" title="关闭">✕</button>
    `;
    header.querySelector('[data-action="close"]')?.addEventListener('click', () => this.close());
    modal.appendChild(header);

    // Tabs
    const tabBar = document.createElement('div');
    tabBar.className = 'tab-bar';
    const tabs: Array<{ id: BalanceTab; label: string }> = [
      { id: 'classes', label: '兵种属性平衡 (5)' },
      { id: 'powerups', label: '道具数值 (5)' },
      { id: 'terrain', label: '地形与缩圈' },
    ];
    for (const t of tabs) {
      const btn = document.createElement('button');
      btn.className = `tab-btn ${this.activeTab === t.id ? 'active' : ''}`;
      btn.textContent = t.label;
      btn.addEventListener('click', () => {
        this.activeTab = t.id;
        this.render();
      });
      tabBar.appendChild(btn);
    }
    modal.appendChild(tabBar);

    // Body
    const body = document.createElement('div');
    body.className = 'modal-body';
    if (this.activeTab === 'classes') {
      body.appendChild(this.renderClassesTab());
    } else if (this.activeTab === 'powerups') {
      body.appendChild(this.renderPowerUpsTab());
    } else {
      body.appendChild(this.renderTerrainTab());
    }
    modal.appendChild(body);

    // Status message line
    if (this.statusMsg) {
      const msg = document.createElement('div');
      msg.className = 'balance-status';
      msg.textContent = this.statusMsg;
      modal.appendChild(msg);
    }

    // Footer actions
    const footer = document.createElement('div');
    footer.className = 'modal-footer';

    const leftTools = document.createElement('div');
    leftTools.className = 'btn-row';

    const resetBtn = document.createElement('button');
    resetBtn.className = 'btn btn-ghost';
    resetBtn.textContent = '↺ 恢复默认平衡';
    resetBtn.addEventListener('click', () => {
      this.draft = cloneBalanceConfig(DEFAULT_BALANCE_CONFIG);
      this.statusMsg = '已恢复出厂默认平衡数值（点击保存生效）';
      this.render();
    });

    const exportBtn = document.createElement('button');
    exportBtn.className = 'btn btn-ghost';
    exportBtn.textContent = '📋 导出 JSON';
    exportBtn.addEventListener('click', () => {
      const json = JSON.stringify(this.draft, null, 2);
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(json).then(
          () => {
            this.statusMsg = '已将当前平衡配置 JSON 复制到剪贴板！';
            this.render();
          },
          () => {
            this.downloadJson(json);
          },
        );
      } else {
        this.downloadJson(json);
      }
    });

    const importBtn = document.createElement('button');
    importBtn.className = 'btn btn-ghost';
    importBtn.textContent = '📥 导入 JSON';
    importBtn.addEventListener('click', () => {
      const raw = window.prompt('粘贴平衡配置 JSON 内容：');
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw);
        this.draft = sanitizeBalanceConfig(parsed);
        this.statusMsg = 'JSON 导入成功并通过边界校验！';
      } catch {
        this.statusMsg = 'JSON 格式解析失败，请检查内容。';
      }
      this.render();
    });

    leftTools.append(resetBtn, exportBtn, importBtn);

    const rightTools = document.createElement('div');
    rightTools.className = 'btn-row';

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn btn-ghost';
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', () => this.close());

    const saveBtn = document.createElement('button');
    saveBtn.className = 'btn btn-primary';
    saveBtn.textContent = '✓ 保存并应用';
    saveBtn.addEventListener('click', () => {
      const clean = sanitizeBalanceConfig(this.draft);
      this.onApply(clean);
      this.close();
    });

    rightTools.append(cancelBtn, saveBtn);
    footer.append(leftTools, rightTools);
    modal.appendChild(footer);

    this.backdrop.appendChild(modal);
  }

  private renderClassesTab(): HTMLElement {
    const grid = document.createElement('div');
    grid.className = 'balance-class-grid';

    for (const cid of TANK_CLASS_ORDER) {
      const stats = this.draft.classes[cid];
      const card = document.createElement('div');
      card.className = 'balance-class-card';

      const dps = (stats.bulletDamage / Math.max(0.1, stats.fireCooldown)).toFixed(1);
      const head = document.createElement('div');
      head.className = 'balance-class-head';
      head.innerHTML = `
        <div>
          <strong>${stats.name}</strong>
          <span class="pill-mini">${cid.toUpperCase()}</span>
        </div>
        <span class="dps-tag" data-dps="${cid}">DPS ${dps}</span>
      `;
      card.appendChild(head);

      const desc = document.createElement('p');
      desc.className = 'muted small';
      desc.textContent = stats.roleDesc;
      card.appendChild(desc);

      const fieldsWrap = document.createElement('div');
      fieldsWrap.className = 'balance-fields';

      for (const f of CLASS_FIELDS) {
        const row = document.createElement('label');
        row.className = 'field-row';
        const span = document.createElement('span');
        span.textContent = f.unit ? `${f.label} (${f.unit})` : f.label;

        const input = document.createElement('input');
        input.type = 'number';
        input.step = String(f.step);
        input.min = String(f.min);
        input.max = String(f.max);
        input.value = String(stats[f.key]);
        input.addEventListener('input', () => {
          const val = Number.parseFloat(input.value);
          if (!Number.isFinite(val)) return;
          this.updateClassField(cid, f.key, Math.max(f.min, Math.min(f.max, val)));
          const s = this.draft.classes[cid];
          const newDps = (s.bulletDamage / Math.max(0.1, s.fireCooldown)).toFixed(1);
          const tag = card.querySelector(`[data-dps="${cid}"]`);
          if (tag) tag.textContent = `DPS ${newDps}`;
        });

        row.append(span, input);
        fieldsWrap.appendChild(row);
      }

      card.appendChild(fieldsWrap);
      grid.appendChild(card);
    }
    return grid;
  }

  private updateClassField(cid: TankClassId, key: keyof TankClassStats, value: number): void {
    (this.draft.classes[cid] as unknown as Record<string, number>)[key as string] = value;
  }

  private renderPowerUpsTab(): HTMLElement {
    const p = this.draft.powerUps;
    const wrap = document.createElement('div');
    wrap.className = 'balance-two-col';

    const items: Array<{ key: keyof BalanceConfig['powerUps']; label: string; step: number; min: number; max: number }> = [
      { key: 'spawnInterval', label: '刷新间隔 (s)', step: 1, min: 3, max: 45 },
      { key: 'maxActive', label: '场上同时上限 (个)', step: 1, min: 1, max: 15 },
      { key: 'warningDuration', label: '落地预警时间 (s)', step: 0.5, min: 0.5, max: 5 },
      { key: 'lifetime', label: '道具存活时间 (s)', step: 1, min: 5, max: 60 },
      { key: 'repairPercent', label: '维修包回血比例 (0.1~1.0)', step: 0.05, min: 0.1, max: 1.0 },
      { key: 'shieldAmount', label: '护盾吸收值', step: 5, min: 15, max: 250 },
      { key: 'shieldDuration', label: '护盾持续时间 (s)', step: 1, min: 3, max: 30 },
      { key: 'overclockDuration', label: '火力超频时长 (s)', step: 1, min: 3, max: 25 },
      { key: 'overclockFireRateMult', label: '超频射速倍率', step: 0.05, min: 1.1, max: 2.5 },
      { key: 'overclockBulletSpeedMult', label: '超频弹速倍率', step: 0.05, min: 1.0, max: 2.0 },
      { key: 'turboDuration', label: '涡轮加速时长 (s)', step: 1, min: 3, max: 25 },
      { key: 'turboMoveSpeedMult', label: '涡轮移速倍率', step: 0.05, min: 1.1, max: 2.0 },
      { key: 'apDuration', label: '穿甲弹药时长 (s)', step: 1, min: 3, max: 25 },
      { key: 'apDamageMult', label: '穿甲伤害倍率', step: 0.05, min: 1.1, max: 2.5 },
      { key: 'apWallDamageMult', label: '穿甲破墙倍率', step: 0.25, min: 1.0, max: 5.0 },
    ];

    for (const item of items) {
      const row = document.createElement('label');
      row.className = 'field-row card-field';
      const span = document.createElement('span');
      span.textContent = item.label;
      const input = document.createElement('input');
      input.type = 'number';
      input.step = String(item.step);
      input.min = String(item.min);
      input.max = String(item.max);
      input.value = String(p[item.key]);
      input.addEventListener('input', () => {
        const val = Number.parseFloat(input.value);
        if (!Number.isFinite(val)) return;
        (p as unknown as Record<string, number>)[item.key as string] = Math.max(
          item.min,
          Math.min(item.max, val),
        );
      });
      row.append(span, input);
      wrap.appendChild(row);
    }
    return wrap;
  }

  private renderTerrainTab(): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'balance-two-col';

    const t = this.draft.terrain;
    const sd = this.draft.suddenDeath;

    const addField = (
      label: string,
      value: number,
      step: number,
      min: number,
      max: number,
      onChange: (v: number) => void,
    ) => {
      const row = document.createElement('label');
      row.className = 'field-row card-field';
      const span = document.createElement('span');
      span.textContent = label;
      const input = document.createElement('input');
      input.type = 'number';
      input.step = String(step);
      input.min = String(min);
      input.max = String(max);
      input.value = String(value);
      input.addEventListener('input', () => {
        const v = Number.parseFloat(input.value);
        if (!Number.isFinite(v)) return;
        onChange(Math.max(min, Math.min(max, v)));
      });
      row.append(span, input);
      wrap.appendChild(row);
    };

    addField('红砖墙血量', t.brickHp, 0.5, 1, 10, (v) => (t.brickHp = v));
    addField('加固墙血量', t.reinforcedHp, 0.5, 2, 20, (v) => (t.reinforcedHp = v));
    addField('战术路面移速倍率', t.roadSpeedMult, 0.04, 1.0, 1.6, (v) => (t.roadSpeedMult = v));
    addField('泥泞减速倍率', t.mudSpeedMult, 0.04, 0.35, 1.0, (v) => (t.mudSpeedMult = v));
    addField('默认缩圈启动时间 (s)', sd.startTime, 5, 0, 300, (v) => (sd.startTime = v));
    addField('缩圈收缩耗时 (s)', sd.shrinkDuration, 5, 5, 240, (v) => (sd.shrinkDuration = v));
    addField('缩圈最终半径 (px)', sd.minRadius, 10, 60, 400, (v) => (sd.minRadius = v));
    addField('圈外每秒伤害 (DPS)', sd.damagePerSec, 2, 4, 60, (v) => (sd.damagePerSec = v));

    const noKillRow = document.createElement('label');
    noKillRow.className = 'field-row card-field';
    const noKillLabel = document.createElement('span');
    noKillLabel.textContent = '无坦克阵亡自动减倒计时';
    const noKillCb = document.createElement('input');
    noKillCb.type = 'checkbox';
    noKillCb.style.width = '18px';
    noKillCb.style.height = '18px';
    noKillCb.checked = sd.noKillAccelEnabled;
    noKillCb.addEventListener('change', () => {
      sd.noKillAccelEnabled = noKillCb.checked;
    });
    noKillRow.append(noKillLabel, noKillCb);
    wrap.appendChild(noKillRow);

    addField('无阵亡触发间隔 (s)', sd.noKillInterval, 1, 3, 60, (v) => (sd.noKillInterval = v));
    addField('无阵亡减少倒计时 (s)', sd.noKillReduction, 1, 1, 60, (v) => (sd.noKillReduction = v));

    return wrap;
  }

  private downloadJson(json: string): void {
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'tank-team-battle-balance.json';
    a.click();
    URL.revokeObjectURL(url);
    this.statusMsg = '已下载 tank-team-battle-balance.json！';
    this.render();
  }
}
