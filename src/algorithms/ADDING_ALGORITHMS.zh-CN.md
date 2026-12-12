[English](./ADDING_ALGORITHMS.md) | 简体中文

# 坦克控制算法接入指南与 SDK 接口文档

本项目将 **无头游戏引擎 (`src/engine/`)** 与 **控制算法 (`src/algorithms/`)** 彻底解耦。任何开发者或 AI 模型只需实现标准的 `TankAlgorithm` 接口，即可在绝对公平的物理规则下接入竞技场，与现有算法及单人玩家同台对战。

---

## 目录

1. [3 步快速接入](#1-3-步快速接入)
2. [坐标系与核心物理时序](#2-坐标系与核心物理时序)
3. [入口接口与生命周期参数详解](#3-入口接口与生命周期参数详解)
4. [输入快照 `TankObservation` 全字段注释](#4-输入快照-tankobservation-全字段注释)
5. [输出指令 `TankCommand` 与调试图层 `TankDebugOverlay` 注释](#5-输出指令-tankcommand-与调试图层-tankdebugoverlay-注释)
6. [内置可选工具库 `helpers.ts` API 速查](#6-内置可选工具库-helpersts-api-速查)
7. [公平性、安全规范与自动化评测建议](#7-公平性安全规范与自动化评测建议)

---

## 1. 3 步快速接入

1. **复制起步模板**
   在 `src/algorithms/` 目录下复制 [`_template.ts`](./_template.ts) 为你的算法文件（例如 `myModelBot.ts`）。
   - **推荐依赖边界**：类型全部从 `./sdk` 导入；纯几何/射线/寻路工具可按需从 `./helpers` 导入，或完全自研。严禁依赖 DOM、浏览器的 `window` 或引擎内部私有类，确保算法可在 Node/Vitest 无头仿真中稳定运行。

2. **实现 `TankAlgorithm` 与 `TankController`**
   导出一个符合 `TankAlgorithm` 接口的常量对象（含 `meta` 元数据与 `createController(ctx)` 工厂方法），在控制器中实现每帧被调用的 `update(obs, teamMemory): TankCommand`。

3. **注册到中央注册表**
   打开 [`src/algorithms/registry.ts`](./registry.ts)，导入你的算法对象并加入 `REGISTERED_ALGORITHMS` 数组：
   ```ts
   const REGISTERED_ALGORITHMS: TankAlgorithm[] = [
     opusBotAlgorithm,
     carbonBotAlgorithm,
     neonBotAlgorithm,
     dsBotAlgorithm,
     astraBotAlgorithm,
     solBotAlgorithm,
     astra63BotAlgorithm,
     myModelBotAlgorithm, // <-- 添加这一行
     basicBotAlgorithm,
     humanAlgorithm,
   ];
   ```
   > 提示：`registry.ts` 也导出了 `registerAlgorithm(algorithm)`，可用于测试脚本中动态注入临时算法。注册完成后，赛前大厅下拉菜单、战场铭牌与战后数据面板均会自动识别，无需修改任何 UI 代码。

---

## 2. 坐标系与核心物理时序

理解引擎的精确坐标与帧内执行顺序，是写出高精度瞄准与零穿墙躲弹算法的关键。

### 2.1 坐标系与角度约定
- **世界坐标**：左上角为 `(0, 0)`，**X 轴向右增大，Y 轴向下增大**。默认战场尺寸为 `1536 × 1024 px`（`48 × 32` 网格，每格 `tileSize = 32 px`）。
- **网格索引**：`map.tiles` 与 `map.tileHp` 为行优先一维数组，格子 `(col, row)` 对应下标 `row * map.cols + col`，其世界中心坐标为 `((col + 0.5) * tileSize, (row + 0.5) * tileSize)`。
- **角度约定**：单位均为 **弧度 (`rad`)**，与 `Math.atan2(dy, dx)` 一致：`0` 指向正右 (`+X`)，`+π/2` 指向正下 (`+Y`)，`±π` 指向正左 (`-X`)，`-π/2` 指向正上 (`-Y`)，即**顺时针为正**。

### 2.2 单帧（60Hz，`dt = 1/60s`）严格执行顺序
引擎每次调用 `step(dt)` 按以下固定顺序结算：
1. **安全区结算 (`updateSafeZone`)**：更新倒计时、无阵亡加速检测与当前半径，并对圈外存活坦克施加持续毒圈伤害。
2. **计时器衰减 (`updateTimers`)**：所有存活坦克的 `fireCooldown`、`overclockTimer`、`turboTimer`、`apTimer`、`shieldTimer` 各自减去 `dt`（护盾到期时 `shield` 清零）。
3. **坦克决策与动作执行 (`stepTanks`)**：
   - 引擎先统一构造本帧共享的只读视图，再依次调用每辆存活坦克的 `controller.update(obs, teamMemory)`。
   - **① 炮塔先旋转**：`turretAngle` 向 `cmd.aimAngle` 旋转，单帧最大转角为 `effectiveTurretTurnSpeed * dt`。
   - **② 底盘再移动**：将 `(cmd.moveX, cmd.moveY)` 限制模长不超过 `1`（模长 `< 1` 保留变速效果，允许半速微操），速度为 `effectiveMoveSpeed * terrainMult`（`road` 加速 / `mud` 减速），按圆形碰撞箱与网格做贴墙滑动，最后以实际位移反算本帧 `(vx, vy)`。
   - **③ 最后判断开火**：若 `cmd.fire === true` 且 `fireCooldown <= 0`，则**沿步骤 ① 旋转后的最新 `turretAngle`** 生成炮弹！
     - 炮弹出生点：`startX = tank.x + cos(turretAngle) * (tank.radius * 0.55)`，`startY = tank.y + sin(turretAngle) * (tank.radius * 0.55)`（略微内嵌车体，保证贴墙破障可靠命中相邻砖块）。
     - 开局保护：所有坦克出生时默认带有 `fireCooldown = 0.35s` 短暂开火延迟。
4. **坦克重叠分离 (`resolveTankOverlaps`)**：对互相接触的存活坦克做 2 轮弹性推离并再次校验墙体碰撞。
5. **炮弹步进与命中 (`stepBullets`)**：
   - 炮弹沿 `(vx, vy)` 直线前进，同时扣减 `remainingRange`。
   - 同帧内先比较「命中墙体距离」与「命中坦克距离」（采用点到线段连续扫掠检测，命中半径为 `tank.radius + bullet.radius`），取先碰到的目标。
   - **爆破坦溅射规则（重要）**：具有 `splashRadius > 0` 的炮弹**仅在直接命中坦克或撞击阻挡墙（`brick` / `reinforced` / `steel`）时触发范围爆炸**；**当 `remainingRange <= 0` 在空中自然消散时不会爆炸！**
   - 溅射伤害公式：爆炸点到范围内其他坦克的距离 `d <= splashRadius + tank.radius` 时造成伤害，衰减系数 `falloff = max(0.35, 1 - d / (splashRadius + tank.radius + 6))`，`dmg = splashDamage * falloff`；直击目标不重复吃溅射，发射者本人不吃自身溅射，**但队友会吃溅射（当 `friendlyFire = true`）**。
6. **道具刷新与拾取 (`stepPowerUps`)**：处于 `ready === true` 的道具，只要坦克满足 `dist(tank, powerUp) <= tank.radius + powerUp.radius + 2` 即被立即拾取；同种限时 Buff 再次拾取采用 `max(当前剩余, 标准持续时间)` 刷新（护盾同时重置护盾值与计时）。
7. **胜负判定 (`checkWinCondition`)**：仅剩 1 支队伍有存活坦克即获胜；若全部阵亡为平局；若达到 `300s` 硬超时，依次按「存活坦克数 → 总剩余 HP → 对敌总伤害」决出胜者。

---

## 3. 入口接口与生命周期参数详解

所有类型均由 [`src/algorithms/sdk.ts`](./sdk.ts) 统一 re-export。

### 3.1 `TankAlgorithm` 与 `AlgorithmMeta`

```ts
export interface TankAlgorithm {
  meta: AlgorithmMeta;
  createController(ctx: AlgorithmContext): TankController;
}
```

| 字段 | 类型 | 必填 | 详细说明 |
| :--- | :--- | :---: | :--- |
| `meta.id` | `string` | 是 | **全局唯一标识符**（建议小写 kebab-case，如 `'my-bot'`），用作注册表主键、配置存储 ID 与 `teamMemory` 隔离键。不可为空或与已有算法重复。 |
| `meta.name` | `string` | 是 | 赛前大厅下拉菜单与赛后战报中显示的完整名称（如 `'Carbon 坦克'`）。 |
| `meta.shortLabel` | `string` | 是 | 战场内坦克头顶铭牌的简短标签（建议 2～4 个大写字母，如 `'CARB'`、`'NEON'`）。 |
| `meta.version` | `string` | 是 | 算法版本号（如 `'1.0.0'`、`'2.0.0'`），便于迭代对比与测试校验。 |
| `meta.author` | `string` | 是 | 作者或模型名称（如 `'Claude'`、`'Gemini'`、`'Custom'`）。 |
| `meta.description` | `string` | 是 | 一两句话概括算法核心战术特点，展示在大厅算法提示中。 |
| `meta.badgeColor` | `string` | 是 | UI 徽章主题色（CSS 十六进制色值，如 `'#f59e0b'`）。 |
| `meta.isHuman` | `boolean` | 否 | 是否为人工操控控制器。**AI 算法请勿设置或保持 `false`**；全场最多允许 1 辆 `isHuman: true` 的坦克。 |
| `createController(ctx)` | `(ctx: AlgorithmContext) => TankController` | 是 | 工厂方法。每局比赛开始时，引擎会为**每一辆使用该算法的坦克**独立调用一次，返回该坦克专属的控制器实例。 |

### 3.2 `AlgorithmContext`（控制器初始化上下文）

| 参数 | 类型 | 详细说明 |
| :--- | :--- | :--- |
| `tankId` | `string` | 本辆坦克在当前对局中的唯一 ID（格式通常为 `${teamId}_u${index}`，如 `'t1_u1'`）。 |
| `teamId` | `string` | 所属队伍 ID（如 `'t1'`、`'team_carbon'`）。 |
| `tankClass` | `TankClassId` | 本辆坦克最终分配到的兵种：`'assault' \| 'heavy' \| 'sniper' \| 'scout' \| 'demolisher'`（赛前选 `'random'` 时，引擎已在此处解析为具体兵种）。 |
| `seed` | `number` | 引擎基于 `matchSeed` 为本辆坦克派生的独立正整数随机种子（`1 ~ 2147483647`）。建议用于初始化车体独立的微操相位或自研 PRNG，**避免使用 `Math.random()`** 以确保同种子对局 100% 可复现。 |

### 3.3 `TankController.update(obs, teamMemory)`

```ts
export interface TankController {
  update(obs: TankObservation, teamMemory: Map<string, unknown>): TankCommand;
}
```

| 参数 | 类型 | 详细说明 |
| :--- | :--- | :--- |
| `obs` | `TankObservation` | 当前帧的全图只读观测快照（详见第 4 节）。请视为不可变对象，切勿修改其中的数组或属性。 |
| `teamMemory` | `Map<string, unknown>` | **同队同算法共享黑板**。引擎以 `${teamId}::${algorithmId}` 为键分配独立的 `Map` 实例：同一队伍中运行相同算法的全部坦克共享该 `Map`（可用于集火点名、道具竞拍、共享敌方行为模型等）；**不同队伍之间，以及同队不同算法之间均完全隔离**。每局新建清空。 |

---

## 4. 输入快照 `TankObservation` 全字段注释

### 4.1 顶层结构 `TankObservation`

| 字段 | 类型 | 单位 / 范围 | 详细说明 |
| :--- | :--- | :--- | :--- |
| `tick` | `number` | 正整数（从 `1` 递增） | 当前仿真步数。60Hz 下每过 1 秒递增 60。常用于队内黑板去重（如判断 `nexus.lastTick !== obs.tick` 实现每帧仅执行一次全局聚合）。 |
| `dt` | `number` | 秒 (`s`) | 本帧物理时间步长，固定为 `1 / 60`（约 `0.01667s`）。炮塔单帧最大转角为 `self.effectiveTurretTurnSpeed * dt`。 |
| `elapsedTime` | `number` | 秒 (`s`) | 对局已进行的累计仿真时间（`tick * dt`）。 |
| `self` | `SelfTankView` | — | 当前决策坦克自身的完整状态、Buff 剩余时间与动态生效属性。 |
| `teammates` | `ReadonlyArray<TankView>` | — | 本队其他**存活**友军列表（**不包含 `self` 自身，已阵亡友军自动剔除**）。 |
| `enemies` | `ReadonlyArray<TankView>` | — | 场上所有其他队伍的**存活**敌军列表（在 3～6 队大乱斗中，可通过 `enemy.teamId` 区分不同敌方阵营）。 |
| `bullets` | `ReadonlyArray<BulletView>` | — | 场上所有飞行中炮弹列表（**包含敌方、友军以及 `self` 自己发射的炮弹**，请用 `ownerId` 与 `teamId` 过滤）。 |
| `powerUps` | `ReadonlyArray<PowerUpView>` | — | 场上当前所有道具（**包含已可拾取 `ready: true` 和尚在落地预警中的 `ready: false`**）。 |
| `map` | `MapView` | — | 战场尺寸、网格地形矩阵、可破坏墙剩余血量与安全区缩圈状态。 |
| `rules` | `MatchRulesView` | — | 当前对局的友伤开关与完整平衡配置（含赛前平衡中心自定义改动）。 |

---

### 4.2 自身视图 `SelfTankView`

> **重要提示**：由于赛前数值平衡中心允许自定义任何兵种参数，且战中拾取道具会动态强化属性，**请始终使用 `effective*` 字段而非硬编码常量**。

| 字段 | 类型 | 单位 / 范围 | 详细说明 |
| :--- | :--- | :--- | :--- |
| `id` | `string` | — | 自身唯一坦克 ID（与 `AlgorithmContext.tankId` 一致）。 |
| `teamId` | `string` | — | 所属队伍 ID。 |
| `teamIndex` | `number` | `0 ~ 5` | 所属队伍在当前对局中的序号索引。 |
| `tankClass` | `TankClassId` | 5 选 1 | 自身兵种：`'assault' \| 'heavy' \| 'sniper' \| 'scout' \| 'demolisher'`。 |
| `algorithmId` | `string` | — | 自身运行的算法 ID（即 `meta.id`）。 |
| `x`, `y` | `number` | `px` | 自身车体中心的世界坐标。 |
| `vx`, `vy` | `number` | `px/s` | 上一帧实际生效的移动速度向量（已受贴墙滑动与地形倍率影响）。 |
| `hullAngle` | `number` | `rad` (`-π ~ π`) | 车体视觉朝向角（底盘为全向 360° 移动，移动不受 `hullAngle` 转向限制）。 |
| `turretAngle` | `number` | `rad` (`-π ~ π`) | 当前炮塔实时朝向角。注意本帧开火使用的是旋转 `effectiveTurretTurnSpeed * dt` 之后的炮塔角。 |
| `radius` | `number` | `px`（默认 `11 ~ 14`） | 自身圆形碰撞体半径（同时用于墙体碰撞、炮弹受击与道具拾取）。 |
| `hp` | `number` | `0 ~ maxHp` | 当前剩余生命值。降为 `0` 即阵亡。 |
| `maxHp` | `number` | 血量值 | 最大生命值上限（来自当前 `balance` 配置）。 |
| `shield` | `number` | `>= 0` | 当前剩余能量护盾值。受击时优先由 `shield` 抵扣，耗尽或 `shieldTimer` 归零后扣减 `hp`。 |
| `fireCooldown` | `number` | 秒 (`s`)，`>= 0` | 距离下一次可开火的剩余冷却时间。仅当 `fireCooldown <= 0` 时 `cmd.fire = true` 才会发射炮弹。 |
| `maxFireCooldown` | `number` | 秒 (`s`) | 当前实际生效的单发满冷却时长（等价于 `effectiveFireCooldown`，开启 `overclock` 时自动缩短）。 |
| `alive` | `boolean` | — | 是否存活（调用 `update` 时恒为 `true`）。 |
| `overclockTimer` | `number` | 秒 (`s`)，`>= 0` | 火力超频 Buff 剩余时长（`> 0` 时射速与弹速提升，已体现在 `effective*` 中）。 |
| `turboTimer` | `number` | 秒 (`s`)，`>= 0` | 涡轮加速 Buff 剩余时长（`> 0` 时移速与炮塔转速提升，已体现在 `effective*` 中）。 |
| `apTimer` | `number` | 秒 (`s`)，`>= 0` | 穿甲弹药 Buff 剩余时长（`> 0` 时伤害、溅射伤害与破墙威力提升，已体现在 `effective*` 中）。 |
| `shieldTimer` | `number` | 秒 (`s`)，`>= 0` | 能量护盾 Buff 剩余时长。归零时残留的 `shield` 会自动失效清零。 |
| `baseStats` | `Readonly<TankClassStats>` | — | 当前平衡配置下该兵种的**未加成基础属性**。 |
| `effectiveMoveSpeed` | `number` | `px/s` | 计入 `turbo` 加成后的车体移速。**注意：不含脚下 `road` / `mud` 地形倍率**，精确估算本帧移速需再乘脚下地形倍率。 |
| `effectiveTurretTurnSpeed` | `number` | `rad/s` | 计入 `turbo` 加成后的炮塔角速度。 |
| `effectiveFireCooldown` | `number` | 秒 (`s`) | 计入 `overclock` 加成后的开火间隔（`base.fireCooldown / overclockFireRateMult`）。 |
| `effectiveBulletSpeed` | `number` | `px/s` | 计入 `overclock` 加成后的炮弹飞行速度。 |
| `effectiveDamage` | `number` | 血量值 | 计入 `ap_rounds` 加成后的单发直击伤害。 |
| `effectiveWallDamage` | `number` | 墙体血量值 | 计入 `ap_rounds` 加成后的单发破墙伤害（对比 `map.tileHp` 可精确计算需几炮击穿掩体）。 |
| `effectiveSplashRadius` | `number` | `px` | 炮弹溅射爆炸半径（非爆破坦默认为 `0`）。 |
| `effectiveSplashDamage` | `number` | 血量值 | 计入 `ap_rounds` 加成后的溅射最大伤害。 |
| `effectiveRange` | `number` | `px` | 炮弹最大飞行距离（从炮弹出生点 `radius * 0.55` 处起算，超出即消散）。 |
| `effectiveBulletRadius` | `number` | `px` | 所发射炮弹的碰撞半径（与目标 `radius` 之和构成受击命中半径）。 |

---

### 4.3 友军 / 敌军视图 `TankView`

用于 `obs.teammates` 与 `obs.enemies` 中的每辆**存活**坦克：

| 字段 | 类型 | 单位 | 详细说明 |
| :--- | :--- | :--- | :--- |
| `id` | `string` | — | 该坦克的唯一 ID（可用于追踪历史速度、加速度、角速度或队内集火分配）。 |
| `teamId` | `string` | — | 该坦克所属队伍 ID。**多队混战时务必通过 `teamId` 区分敌方各阵营**，避免误入多队夹角。 |
| `teamIndex` | `number` | `0 ~ 5` | 所属队伍序号。 |
| `tankClass` | `TankClassId` | — | 兵种 ID。可结合 `obs.rules.balance.classes[tank.tankClass]` 反查其射程、弹速、冷却与是否带溅射。 |
| `algorithmId` | `string` | — | 该坦克使用的算法 ID。 |
| `x`, `y` | `number` | `px` | 车体中心世界坐标。 |
| `vx`, `vy` | `number` | `px/s` | 上一帧实际速度向量（可直接用于线性/圆弧提前量预判）。 |
| `hullAngle` | `number` | `rad` | 车体视觉朝向角。 |
| `turretAngle` | `number` | `rad` | 炮塔当前朝向角（配合 `fireCooldown` 可提前预判敌方即将开火的瞄准线威胁）。 |
| `radius` | `number` | `px` | 车体碰撞半径。 |
| `hp` | `number` | 血量值 | 当前剩余生命值。 |
| `maxHp` | `number` | 血量值 | 最大生命值上限。 |
| `shield` | `number` | 护盾值 | 当前剩余护盾值（总有效承伤为 `hp + shield`）。 |
| `fireCooldown` | `number` | 秒 (`s`) | 剩余开火冷却（`<= 0.2s` 表示对方随时可能开火）。 |
| `alive` | `boolean` | — | 存活状态（观测列表中恒为 `true`）。 |

---

### 4.4 飞行中炮弹视图 `BulletView`

用于 `obs.bullets` 中的每发炮弹：

| 字段 | 类型 | 单位 | 详细说明 |
| :--- | :--- | :--- | :--- |
| `id` | `string` | — | 炮弹唯一 ID（如 `'b_42'`），可填入 `debug.threatBulletIds` 在调试图层标红连线。 |
| `ownerId` | `string` | — | 发射者坦克 ID。注意自己发射的炮弹不会击中自己，躲弹时可跳过 `b.ownerId === self.id`。 |
| `teamId` | `string` | — | 发射者所属队伍 ID。**当 `obs.rules.friendlyFire === true` 时，友军炮弹同样可能误伤自己**，躲弹逻辑需酌情纳入考量。 |
| `tankClass` | `TankClassId` | — | 发射该炮弹的兵种类型。 |
| `x`, `y` | `number` | `px` | 炮弹当前帧世界坐标。 |
| `vx`, `vy` | `number` | `px/s` | 炮弹恒定飞行速度向量（炮弹无重力、无阻力，做匀速直线运动）。 |
| `speed` | `number` | `px/s` | 炮弹速率标量（`Math.hypot(vx, vy)`）。 |
| `radius` | `number` | `px` | 炮弹碰撞半径。对自身直击判定的精确接触距离为 `self.radius + b.radius`。 |
| `damage` | `number` | 血量值 | 直击命中伤害（已计入发射时的 `ap_rounds` 倍率）。 |
| `splashRadius` | `number` | `px` | 撞墙或直击坦克时触发的范围爆炸半径；为 `0` 表示无溅射。 |
| `splashDamage` | `number` | 血量值 | 爆炸中心最大溅射伤害。 |
| `wallDamage` | `number` | 墙体血量值 | 对红砖/加固墙造成的破坏值。 |
| `remainingRange` | `number` | `px` | 炮弹剩余可飞行距离。剩余飞行时间上限为 `remainingRange / speed`，归零时在空中消散（**不触发溅射**）。 |

---

### 4.5 战场道具视图 `PowerUpView`

用于 `obs.powerUps` 中的每个道具点：

| 字段 | 类型 | 单位 | 详细说明 |
| :--- | :--- | :--- | :--- |
| `id` | `string` | — | 道具唯一 ID（如 `'pu_3'`），可用于 `teamMemory` 队内竞拍认领，避免多辆队友抢同一个道具。 |
| `kind` | `PowerUpKind` | 5 选 1 | 道具类型：`'repair'`（维修回血）、`'shield'`（临时护盾）、`'overclock'`（射速+弹速）、`'turbo'`（移速+转速）、`'ap_rounds'`（伤害+破墙）。 |
| `x`, `y` | `number` | `px` | 道具中心世界坐标。 |
| `radius` | `number` | `px`（默认 `14`） | 道具半径。当 `ready === true` 且与坦克中心距离 `<= tank.radius + radius + 2` 时即触发拾取。 |
| `ready` | `boolean` | — | 是否已落地可拾取。`false` 表示处于空投预警阶段，此时经过不会拾取。 |
| `spawnEta` | `number` | 秒 (`s`) | 距离落地可拾取的剩余预警时间（`ready === true` 时为 `0`）。可提前走位卡点抢占。 |
| `ttl` | `number` | 秒 (`s`) | 道具落地后的剩余存活时间，归零前无人拾取将自动消失。 |

---

### 4.6 地图与安全区视图 `MapView` & `SafeZoneState`

#### `MapView`

| 字段 | 类型 | 单位 / 范围 | 详细说明 |
| :--- | :--- | :--- | :--- |
| `cols`, `rows` | `number` | 默认 `48`, `32` | 地图网格列数与行数。 |
| `tileSize` | `number` | 默认 `32 px` | 单个网格的像素边长。 |
| `width`, `height` | `number` | 默认 `1536`, `1024 px` | 地图世界像素宽高（`cols * tileSize`, `rows * tileSize`）。 |
| `tiles` | `ReadonlyArray<TileKind>` | 长度 `cols * rows` | 实时网格地形数组（墙体被击碎后会动态变为 `'empty'`），下标为 `row * cols + col`。 |
| `tileHp` | `ReadonlyArray<number>` | 长度 `cols * rows` | 对应格子的剩余血量：`brick` / `reinforced` 为剩余可承受破墙值，`steel` 为 `Infinity`，其余为 `0`。 |
| `safeZone` | `Readonly<SafeZoneState>` | — | 当前安全区缩圈状态快照。 |

#### 7 种地形 `TileKind` 行为速查

| `TileKind` | 坦克可通行 | 阻挡炮弹 | 可被破坏 | 默认移速倍率 | 默认血量 (`tileHp`) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `'empty'`（空地） | 是 | 否 | — | `1.0x` | `0` |
| `'road'`（公路） | 是 | 否 | — | `roadSpeedMult`（默认 `1.22x`） | `0` |
| `'mud'`（泥地） | 是 | 否 | — | `mudSpeedMult`（默认 `0.68x`） | `0` |
| `'brick'`（红砖墙） | 否 | 是 | 是 | — | `brickHp`（默认 `2`） |
| `'reinforced'`（加固墙） | 否 | 是 | 是 | — | `reinforcedHp`（默认 `5`） |
| `'steel'`（钢墙） | 否 | 是 | 否 | — | `Infinity` |
| `'water'`（水域） | 否 | **否（可隔水对射）** | 否 | — | `0` |

#### `SafeZoneState`（安全区缩圈全字段）

| 字段 | 类型 | 单位 | 详细说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | — | 本局是否启用安全区缩圈。注意：观战者战中可能手动开启缩圈，因此不可仅在开局缓存该值。 |
| `active` | `boolean` | — | 是否已进入**正在缩圈并造成圈外伤害**阶段。`false` 表示尚在倒计时中（暂不扣血）。 |
| `cx`, `cy` | `number` | `px` | 安全区圆心世界坐标（通常为地图中心 `768, 512`；**注意 `iron-core-ring` / `twin-canals` 圆心位置可能是不可通行障碍，寻路进圈时应先吸附到最近可通行格**）。 |
| `currentRadius` | `number` | `px` | 当前安全区有效半径。距离圆心超过 `currentRadius` 且 `active === true` 时会持续掉血。 |
| `initialRadius` | `number` | `px` | 初始安全区半径（足以覆盖整个战场对角线）。 |
| `minRadius` | `number` | `px` | 缩圈结束后的最终最小半径（默认 `120px`）。 |
| `startTime` | `number` | 秒 (`s`) | 预计或实际开始缩圈的时间点（与 `obs.elapsedTime` 同一时间轴，会随无阵亡加速或手动调圈动态更新）。 |
| `damagePerSec` | `number` | `HP/s` | 圈外每秒受到的安全区真实伤害（默认 `16 HP/s`，优先扣护盾再扣生命）。 |
| `shrinkDuration` | `number \| undefined` | 秒 (`s`) | 标称的完整缩圈总耗时（`1x` 速率下默认 `75s`）。 |
| `remainingCountdown` | `number \| undefined` | 秒 (`s`) | 距离开始缩圈的标称剩余倒计时（开始后为 `0`）。 |
| `remainingShrinkTime` | `number \| undefined` | 秒 (`s`) | 按当前 `shrinkSpeedMult` 换算的剩余缩圈时间。 |
| `shrinkSpeedMult` | `number \| undefined` | 倍率 | 当前缩圈速率倍率（`0` 为观战暂停缩圈，`1` 为正常，`2 ~ 8` 为手动加速缩圈）。 |
| `noKillAccelEnabled` | `boolean \| undefined` | — | 是否启用「无阵亡自动加速缩圈」防僵局机制。 |
| `noKillInterval` | `number \| undefined` | 秒 (`s`) | 触发一次倒计时扣减所需的连续无阵亡时长（默认 `15s`）。 |
| `noKillReduction` | `number \| undefined` | 秒 (`s`) | 每次触发无阵亡加速时扣减的倒计时秒数（默认 `15s`）。 |
| `timeSinceLastKill` | `number \| undefined` | 秒 (`s`) | 距离上次任意坦克阵亡已累计的秒数（可用于预判即将触发缩圈加速）。 |
| `noKillTriggerCount` | `number \| undefined` | 次数 | 本局已累计触发无阵亡加速的次数。 |
| `lastAccelTime` | `number \| null \| undefined` | 秒 (`s`) | 最近一次触发缩圈加速/手动控圈的对局时间戳。 |
| `lastAccelLabel` | `string \| null \| undefined` | — | 最近一次控圈事件的人类可读说明（供 HUD 展示）。 |

---

### 4.7 规则与平衡配置视图 `MatchRulesView` & `BalanceConfig`

| 字段 | 类型 | 详细说明 |
| :--- | :--- | :--- |
| `rules.friendlyFire` | `boolean` | 是否开启真实友军伤害（默认 `true`）。开启时，己方炮弹直击或溅射队友均会造成真实伤害并计入 `shotsHitFriendly` / `damageDealtFriendly` / `friendlyKills`。 |
| `rules.balance.classes` | `Record<TankClassId, TankClassStats>` | 5 大兵种当前的完整基础参数表（含 `maxHp`, `moveSpeed`, `turretTurnSpeed`, `fireCooldown`, `bulletDamage`, `bulletSpeed`, `bulletRadius`, `bulletRange`, `wallDamage`, `splashRadius`, `splashDamage`, `tankRadius`）。常用于估算敌方各兵种的射程与威胁。 |
| `rules.balance.powerUps` | `PowerUpBalanceConfig` | 道具系统参数：`enabled`, `spawnInterval`, `maxActive`, `warningDuration`, `lifetime`, `repairPercent`, `shieldAmount`, `shieldDuration`, `overclockDuration`, `overclockFireRateMult`, `overclockBulletSpeedMult`, `turboDuration`, `turboMoveSpeedMult`, `turboTurretSpeedMult`, `apDuration`, `apDamageMult`, `apWallDamageMult`。 |
| `rules.balance.terrain` | `TerrainBalanceConfig` | 地形参数：`brickHp`、`reinforcedHp`、`roadSpeedMult`、`mudSpeedMult`。 |
| `rules.balance.suddenDeath` | `SuddenDeathConfig` | 默认缩圈规则配置：`enabled`, `startTime`, `shrinkDuration`, `minRadius`, `damagePerSec`, `noKillAccelEnabled`, `noKillInterval`, `noKillReduction`。 |

---

## 5. 输出指令 `TankCommand` 与调试图层 `TankDebugOverlay` 注释

### 5.1 控制指令 `TankCommand`

```ts
export interface TankCommand {
  moveX: number;
  moveY: number;
  aimAngle: number;
  fire: boolean;
  debug?: TankDebugOverlay;
}
```

| 字段 | 类型 | 取值范围 / 约束 | 详细说明 |
| :--- | :--- | :--- | :--- |
| `moveX` | `number` | 建议 `[-1, 1]` | 期望水平移动分量（正向右、负向左）。 |
| `moveY` | `number` | 建议 `[-1, 1]` | 期望垂直移动分量（正向下、负向上）。**引擎行为**：若 `hypot(moveX, moveY) > 1`，引擎自动将其归一化为单位向量；若模长在 `(0, 1)` 之间则按比例低速行驶（支持半速微调钻弹缝）；为 `(0, 0)` 或非有限数 (`NaN/Infinity`) 时停步。 |
| `aimAngle` | `number` | 弧度 (`rad`) | 期望炮塔朝向角。引擎按最短角差向该角度旋转，单帧最多旋转 `self.effectiveTurretTurnSpeed * obs.dt`。非有限数时保持原 `turretAngle`。 |
| `fire` | `boolean` | `true \| false` | 本帧是否请求开火。仅当 `self.fireCooldown <= 0` 时生效，并在本帧炮塔旋转完成**之后**沿最新炮塔角发射。建议开火前严格检查炮塔对齐误差与友军安全走廊。 |
| `debug` | `TankDebugOverlay` | 可选 | 供战中按 `G` 开启的 **AI 调试可视化图层** 绘制算法内部决策状态，不影响任何物理仿真结果。 |

### 5.2 调试可视化叠加层 `TankDebugOverlay`

| 字段 | 类型 | 战中画布可视化效果 (`src/render/debugOverlay.ts`) |
| :--- | :--- | :--- |
| `stateLabel` | `string`（可选） | 显示在坦克下方的状态徽章短文案（如 `'ENGAGE'`、`'FLANK'`、`'LOOT'`）。引擎对 `'HOLD_ALLY'`（琥珀黄）、`'DODGE'`（洋红）、`'BREACH'`（砖红）提供高亮专属配色。 |
| `path` | `ReadonlyArray<Vec2>`（可选） | 绘制与队伍同色的虚线规划路径及路点圆点（如 A* 寻路结果）。 |
| `aimPoint` | `Vec2`（可选） | 从坦克绘制瞄准虚线并在目标提前量坐标处绘制菱形准星（触发 `friendlyFireBlocked` 时自动变黄）。 |
| `targetId` | `string`（可选） | 当前锁定的主要目标坦克 ID（便于日志与调试追踪）。 |
| `dodgeVector` | `Vec2`（可选） | 当模长 `> 0.05` 时，在坦克中心绘制洋红色躲弹方向箭头（按向量乘以 `38px` 长度绘制）。 |
| `moveVector` | `Vec2`（可选） | 记录算法期望移动向量（供自定义诊断或扩展渲染使用）。 |
| `friendlyFireBlocked` | `boolean`（可选） | 设为 `true` 时，在炮口前方绘制醒目的黄色 `×` 禁射警示标记，直观展示防误伤机制生效。 |
| `threatBulletIds` | `ReadonlyArray<string>`（可选） | 传入当前判定为高威胁的炮弹 `id` 列表，渲染器会在这些炮弹与本坦克之间绘制红色虚线告警连线。 |

---

## 6. 内置可选工具库 `helpers.ts` API 速查

算法开发者可直接从 `./helpers` 按需导入以下零副作用、无 DOM 依赖的纯函数：

| 函数签名 | 核心用途与参数说明 |
| :--- | :--- |
| `wrapAngle(a: number): number` | 将任意弧度归一化到 `[-π, π]`。 |
| `angleDiff(from: number, to: number): number` | 计算从 `from` 转到 `to` 的有符号最短弧度差（`[-π, π]`）。 |
| `dist(ax, ay, bx, by): number` | 两点欧氏距离。 |
| `normalize(x, y): Vec2` | 向量单位化；零向量安全返回 `{ x: 0, y: 0 }`。 |
| `isPassableTile(kind: TileKind): boolean` | 判断地形是否可通行（`empty` / `road` / `mud` 返回 `true`）。 |
| `isDestructibleTile(kind: TileKind): boolean` | 判断地形是否可被击碎（`brick` / `reinforced` 返回 `true`）。 |
| `isBulletBlockingTile(kind: TileKind): boolean` | 判断地形是否阻挡炮弹（`brick` / `reinforced` / `steel` 返回 `true`，`water` 返回 `false`）。 |
| `getTileAt(map, col, row): TileKind` | 安全读取网格类型，越界返回 `'steel'`。 |
| `getTileHpAt(map, col, row): number` | 安全读取网格剩余血量，越界返回 `Infinity`。 |
| `worldToTile(map, x, y): { col, row }` | 将世界坐标换算并钳位为合法网格行列号。 |
| `tileCenter(map, col, row): Vec2` | 返回指定网格中心的世界像素坐标。 |
| `isCircleWalkable(map, x, y, radius): boolean` | 精确检测以 `(x, y)` 为圆心、`radius` 为半径的圆是否完全不与边界或不可通行格重叠。 |
| `raycastBulletWalls(map, x0, y0, x1, y1, bulletRadius = 3): WallRayResult` | 以 `6px` 步进沿线段做带炮弹半径的墙体碰撞检测（忽略 `water`），返回 `{ blocked, hitKind, hitCol, hitRow, hitX, hitY, distance }`。 |
| `computeLeadAim(sx, sy, tx, ty, tvx, tvy, bulletSpeed, maxLeadTime = 1.4)` | 解析求解匀速运动目标的拦截提前量，返回 `{ x, y, angle, timeToHit }`。 |
| `checkFriendlyFireRisk(sx, sy, fireAngle, bulletSpeed, bulletRadius, maxDist, splashRadius, teammates, map, safetyMargin = 9, predictMotion = true)` | 检测沿 `fireAngle` 射击在直击走廊与终点溅射区内（含友军当前与短时预测位置）是否存在误伤风险，返回 `{ unsafe, blockingAlly, impactX, impactY }`。 |
| `findTacticalPath(map, startX, startY, goalX, goalY, tileCost, maxExpanded = 900): Vec2[]` | 8 方向加权 A* 寻路（内置防斜角穿墙角约束）。通过自定义 `tileCost(kind, col, row, hp)` 可让重装/爆破坦权衡「绕路 vs 破砖墙」的代价；若目标格不可通行，建议先吸附到附近可通行格并将 `maxExpanded` 调高至 `1536`。 |

---

## 7. 公平性、安全规范与自动化评测建议

### 7.1 竞技规范与引擎保障
- **严禁误伤队友**：对局默认开启 `friendlyFire: true`（包含爆破坦的 `54px` 范围溅射）。强烈建议在所有开火路径（含破墙射击）前执行友军弹道与溅射区双重校验。
- **物理绝对公平**：移速、炮塔转速、冷却、射程、碰撞与伤害全部由引擎侧强制裁决，算法无法修改引擎状态或越权获取未公开信息。
- **性能预算**：60Hz 仿真下建议单辆坦克每帧平均耗时 **远低于 `1.0 ms`**（优秀算法通常在 `0.05 ~ 0.25 ms`），避免在 30 辆坦克大混战高倍速观战时引起掉帧。
- **异常隔离**：若 `update()` 抛出异常，引擎会静默捕获、该帧执行原地停火指令，并将该坦克的 `thinkErrors` 计数 `+1`（不会导致比赛崩溃）。开发与测试阶段务必断言 `thinkErrors === 0`。

### 7.2 无头快速验证与验收
算法接入后，推荐通过 `TankBattleEngine` 编写 Vitest 无头仿真用例进行回归与强度测试：
1. **单测校验**：验证注册表加载、友军挡枪/溅射区停火 (`friendlyFireBlocked === true`)、以及对阵 `basic-bot` 全地图胜率与低误伤率。
2. **多地图对称评测**：建议在 `crossfire-arena`、`shattered-district`、`twin-canals`、`foundry-labyrinth`、`iron-core-ring` 五张地图上交换左右出生位进行 5v5 对决与多队混战，综合评估胜率、命中率、友军误伤、思考耗时与缩圈存活率。
3. **提交前检查命令**：
   ```bash
   npm test       # 确保全部测试通过且 thinkErrors === 0
   npm run build  # 确保 TypeScript 严格类型检查与 Vite 构建无报错
   ```
