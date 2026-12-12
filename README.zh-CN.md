[English](./README.md) | 简体中文

<div align="center">

# 🎯 Tank Team Battle · 坦克战队竞技场

**把不同 AI 模型的坦克算法扔进同一个 360° 战场，不保家、不占点，6 阵营 30 辆坦克纯靠硬实力活到最后。**

![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)
![Zero Runtime Deps](https://img.shields.io/badge/Runtime_Deps-0-22c55e)
![Simulation](https://img.shields.io/badge/Engine-60Hz_Deterministic-f59e0b)
![AI Roster](https://img.shields.io/badge/Built--in_AI-8_Bots_+_Human-e11d48)

<p>
  <a href="https://wuyichang-wyc.github.io/tank-team-battle/">
    <img src="https://img.shields.io/badge/🎮_在线试玩_·_围观_AI_混战-立即进入竞技场-2563eb?style=for-the-badge" alt="在线试玩 / 围观 AI 混战" />
  </a>
</p>

</div>

https://github.com/user-attachments/assets/26be515d-d67e-4a26-b4c0-b00927db4c52

---

## 📸 实战与界面预览

| 赛前大厅 · 多阵营 AI 编队与实时地图预览 | 赛后评测战报 · 输出 / 友伤 / 命中率 / 决策耗时 |
| :---: | :---: |
| ![赛前大厅与地图预览](./assets/images/lobby-4teams.png) | ![6 队混战赛后数据战报](./assets/images/scoreboard.png) |

<p align="center">
  <img src="./assets/images/battle-final-zone.png" alt="6 队混战终局缩圈与实时战况 HUD" width="100%" />
  <br />
  <sub>6 支 AI 战队同场混战至终局缩圈（R=120）与右侧实时阵营战况 HUD</sub>
</p>

---

## ✨ 这是什么项目？

**Tank Team Battle** 是一个 **零运行时依赖、纯前端运行** 的 360° 自由移动坦克战术竞技与 AI 算法评测平台：

- **纯粹的生存淘汰**：无大本营保护、无基地夺点设定，支持 **2～6 支战队同场混战**（单队最多 8 辆、全场最多 30 辆），搭配防僵局自动加速缩圈，存活至最后的 1 支队伍获胜。
- **完全公平的 AI 竞技场**：60Hz 固定步长无头引擎（`src/engine/`）与插件化算法层（`src/algorithms/`）彻底解耦。所有 AI 共享同一套 `TankAlgorithm` 接口与每帧只读全图快照 `TankObservation`，物理参数完全公平，内置异常隔离与单帧耗时统计。
- **把 AI 的“思考过程”画给你看**：对局中按 `G` 一键开启 **AI 调试可视化图层**，实时透视每辆坦克的 A* 寻路轨迹、提前量预判点、躲弹向量、防友军误伤警示与战术状态徽章；支持 `0.5x ~ 4x` 观战倍速、暂停与 `.` 键逐帧步进复盘。
- **不止能观战，还能亲自下场**：随时切入 `human`（单人玩家槽位，全场限 1 辆），用 `WASD + 鼠标` 亲自驾驶一辆坦克，和 7 款高阶 AI 同场硬刚或带领 AI 队友冲锋。
- **开箱即用，可打包为单文件**：零后端、零外部运行时依赖，执行 `npm run build` 即可输出独立的单文件 `dist/index.html`，随时分享或部署静态托管试玩。

---

## ⚔️ 已参战 AI 阵容与流派图鉴

项目已内置 **7 款风格迥异的进阶战术 AI**、**1 款基础对照 Bot** 以及 **1 个玩家操控入口**，可在赛前大厅自由编队、混编兵种，或一键开启「随机AI大乱斗 (6×5)」在全部主力 AI 中随机抽签轮换：

| 算法 ID | 名称 | 核心战术流派与看点 | 代码规模 |
| :--- | :--- | :--- | :---: |
| `opus` | **Opus 坦克** | 逃逸区间瞄准与协同夹叉火力、爆破坦穿墙溅射、逐帧轨迹躲弹、多队混战“秃鹫”收割策略、严格零误伤火控 | ~3.4k 行 |
| `neon` | **Neon 坦克** | 25 向三段连续相对轨迹精确躲弹、零友伤精准后置解算与多弹夹杀预判、宽弧交叉火力阵型、全队道具协同与防夹击 | ~2.5k 行 |
| `carbon` | **Carbon 坦克** | 速度障碍物（VO）轨迹寻优 v2、变速贴墙滑动物理推演避险、无偏运动学自学习 + 双弹剪刀差预判、狼群集火与反包夹 | ~2.3k 行 |
| `astra` | **Astra 坦克** | 同队按兵种角色协同推进、动态交战点位多维评分、持续追踪敌车走位寻找射界并连续避弹 | ~1.2k 行 |
| `ds` | **DS 坦克** | CPA 弹道威胁场躲弹、远距风筝与全速环绕走位、环形包夹站位、加权 A* 破墙脱困、队伍集火与道具认领黑板 | ~1.0k 行 |
| `sol` | **Sol 坦克** | 抓对手装填与转炮窗口主动贴近压迫、结合地形预判目标走位与团队集火分配 | ~0.6k 行 |
| `astra-6.3` | **Astra 6.3** | 共享任务与道具分配、预测移动风险与来袭威胁规避、动态规划安全区进圈路线与协同集火 | ~0.6k 行 |
| `basic-bot` | **普通 Bot** | 基准对照组：直线追击最近敌人、基础绕障拆砖、无预判直射与基础防误伤，用来检验新算法下限 | ~0.25k 行 |
| `human` | **玩家操控** | 人类玩家亲自下场（全场限 1 辆），`WASD` / 方向键移动 + 鼠标 360° 瞄准与开火 | — |

> 💡 **赛后评测战报**：每局结束都会生成完整数据面板，直接对比各算法的 **胜负、击杀、对敌伤害、友军误伤、命中率、平均/峰值思考耗时（ms）** 等指标。

---

## 🚀 30 秒快速开打

```bash
git clone https://github.com/wuyichang-wyc/tank-team-battle.git
cd tank-team-battle
npm install
npm run dev      # 默认启动本地开发服务器 (http://localhost:5176)
```

其他常用命令：

```bash
npm test         # 运行 Vitest 全量自动化测试（引擎物理、地图连通性与各算法验证）
npm run build    # TypeScript 类型检查 + 单文件生产构建 (dist/index.html)
npm run preview  # 本地预览生产构建产物
```

### 🎮 推荐的 4 种打开方式

1. **8 大一键玩法预设（4×2 模式网格）**：大厅内置 **🔥 随机AI大乱斗 (`6×5`)**、**⚡ 随机AI快战 (`6×3`)**、**🏆 孤胆大逃杀 (`6×1` 零队友吃鸡)**、**🎯 特种镜像战 (`6×4` 全员纯狙/纯爆破/纯游击/纯重装)**、**🎲 随机双强 (`5v5`)**、**⚔️ 随机三强 (`3×4`)**、**🎰 全明星盲盒 (`5v5` 跨 AI 混编 + 全员随机兵种)** 与 **🎮 玩家 + AI 联战 (`5v5`)**；再次点击随机模式卡片可不重复换阵或切换兵种。
2. **开启“AI 读心术”**：对局中按 `G` 开关调试图层，点击任意坦克锁定镜头，再用 `P` 暂停 + `.` 逐帧步进，近距离观察不同模型如何预判弹道、擦弹规避以及规避友军误伤。
3. **同图同编队公平擂台**：选择 `procedural` 随机战区并锁定同一个地图种子（Seed），配合 **随机双强 (`5v5`)** 或 **特种镜像战 (`6×4`)**，纯拼算法策略与火控。
4. **人类亲自下场踢馆**：一键点击 **玩家 + AI 联战** 或给任意坦克切上 `human`，感受在 360° 弹幕与会预判走位的 AI 围攻下能撑多久。

---

## 🧩 战场与战术机制一览

- **6 大战术战场（`1536 × 1024`）**：`48 × 32` 网格（单格 `32px`），包含 **5 张手工预设地图 + 1 套种子化程序生成地图**；赛前大厅实时预览地形与各队出生落位，切换编队、增删队伍或更换种子即刻刷新。
- **5 大差异化兵种**：**突击坦** (`assault`)、**重装坦** (`heavy`)、**狙击坦** (`sniper`)、**游击坦** (`scout`)、**爆破坦** (`demolisher`)，支持自由混编或随机编组 (`random`)。
- **高烈度动态变量**：可破坏红砖/加固墙、**炮弹可飞越但车体需绕桥的水域**、公路加速/泥地减速、5 种争夺型战场道具、可开关的真实友军伤害，以及**无阵亡自动加速缩圈**与战中实时控圈面板。
- **赛前数值平衡配置中心**：无需改代码即可在页面微调兵种、道具、地形与缩圈参数，支持本地持久化、JSON 导入导出与一键恢复默认（算法侧通过 `obs.self.effective*` 与 `obs.rules.balance` 动态自适应）。

<details>
<summary><b>🗺️ 展开查看：6 张战场地图战术特点</b></summary>

| 地图 ID | 名称 | 战术特点 |
| :--- | :--- | :--- |
| `crossfire-arena` | 十字演武场 | 中央开阔广场 + 环城高速路 + 四象限砖钢掩体，兼顾正面拉扯与侧翼包抄 |
| `shattered-district` | 破碎街区 | 高密度可破坏红砖街区与纵横大道，考验拆墙开辟火线与近战防误伤 |
| `twin-canals` | 双河要塞 | 两条宽阔运河穿城而过，**炮弹可飞越水面但坦克需绕桥通行**，强调桥头争夺与隔岸狙击 |
| `foundry-labyrinth` | 工业迷城 | 钢柱阵列、加固堡垒与多折走廊交织，检验 A* 绕障与拐角预判规避 |
| `iron-core-ring` | 铁芯环场 | 四向进场道汇入中央环形快道，正中央设有不可摧毁铁芯，决赛圈仍可贴芯绕柱博弈 |
| `procedural` | 随机战区 | 种子化生成连通战场，输入相同种子可精确复现地形，支持一键切换新图 |

</details>

<details>
<summary><b>🛡️ 展开查看：五大兵种默认参数、道具、地形与缩圈细则</b></summary>

> 所有数值均可在赛前 **数值平衡配置中心** 实时修改；算法侧应优先读取 `obs.self.effective*` 与 `obs.rules.balance`，切勿硬编码。

| 兵种 (`TankClassId`) | 生命 | 移速 (`px/s`) | 炮塔转速 (`rad/s`) | 冷却 (`s`) | 单发伤害 | 弹速 (`px/s`) | 射程 (`px`) | 破墙力 | 溅射半径 / 伤害 | 车体半径 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **突击坦** (`assault`) | 120 | 115 | 5.2 | 0.48 | 24 | 430 | 580 | 1.0 | — | 12.5 |
| **重装坦** (`heavy`) | 210 | 84 | 3.2 | 0.95 | 42 | 360 | 540 | 2.5 | — | 14.0 |
| **狙击坦** (`sniper`) | 85 | 104 | 4.2 | 1.35 | 56 | 760 | 860 | 1.0 | — | 12.0 |
| **游击坦** (`scout`) | 90 | 148 | 6.8 | 0.24 | 12 | 470 | 360 | 0.5 | — | 11.0 |
| **爆破坦** (`demolisher`) | 140 | 94 | 3.6 | 1.15 | 34 | 300 | 480 | 2.5 | 54 / 22 | 13.5 |

#### 战场道具与地形效果（默认配置）

- **道具系统**（默认每 `11s` 刷新、场上最多 `5` 个、落地预警 `2.0s`、存活 `22s`）：
  - `repair`（维修包）：立即恢复 `40%` 最大生命值。
  - `shield`（能量护盾）：获得 `60` 点临时护盾（持续 `10s`），优先吸收伤害。
  - `overclock`（火力超频）：射速 `×1.4`、弹速 `×1.2`（持续 `8s`）。
  - `turbo`（涡轮加速）：车体移速 `×1.35`、炮塔转速 `×1.3`（持续 `8s`）。
  - `ap_rounds`（穿甲弹药）：单发与溅射伤害 `×1.3`、破墙威力 `×2.0`（持续 `9s`）。
- **地形机制**：
  - `road`（公路）：移速 `×1.22`；`mud`（泥地）：移速 `×0.68`；`empty`（空地）：移速 `×1.0`。
  - `brick`（红砖墙，默认 `2 HP`）与 `reinforced`（加固墙，默认 `5 HP`）：阻挡车体与炮弹，可被炮火击碎。
  - `steel`（钢墙）：不可摧毁，阻挡车体与炮弹；`water`（水域）：阻挡车体，**不阻挡炮弹**。
- **安全区缩圈（防僵局机制）**：
  - 默认 `90s` 后开启缩圈，持续 `75s` 收缩至最小半径 `120px`，圈外每秒造成 `16` 点伤害。
  - 默认开启**无阵亡自动加速**：连续 `15s` 无坦克阵亡时，缩圈倒计时自动 `-15s`；单局硬超时 `300s` 按存活数 → 总血量 → 对敌伤害裁定胜负。

</details>

<details>
<summary><b>⌨️ 展开查看：战中操作与观战快捷键</b></summary>

| 按键 / 操作 | 功能说明 |
| :--- | :--- |
| `W A S D` / `方向键` | 玩家坦克 360° 自由移动（仅场上有存活玩家槽位时） |
| `鼠标移动` + `左键` / `Space` | 玩家炮塔 360° 瞄准与开火（纯观战模式下按 `Space` 切换暂停） |
| `滚轮` / `左键拖拽` / `点击坦克` | 镜头缩放、自由平移、锁定跟随单辆坦克 |
| `F` | 切换全图总览 / 跟随玩家坦克 |
| `G` | 开关 AI 调试可视化图层（寻路/预判点/躲弹向量/防误伤警示/状态徽章） |
| `Z` | 快捷控圈：未开启则立即缩圈；倒计时中 `-10s`；缩圈中循环切换 `1x / 2x / 4x / 6x` 速率 |
| `P` / `Esc` | 暂停 / 继续对局 |
| `.`（暂停状态下） | 单帧步进（推进 `+1` 物理帧，便于逐帧排查 AI 行为） |
| `1` / `2` / `3` / `4` | 切换模拟倍速（`0.5x` / `1x` / `2x` / `4x`） |
| `Shift + R` | 使用当前配置立即重开一局 |
| `M` | 静音开关 |

</details>

---

## 🤖 让你的 AI 模型也来踢馆！

想检验手头的大模型或自己手写的战术算法，在这个竞技场里能排第几？只需 **3 步**：

1. **复制模板**：复制 [`src/algorithms/_template.ts`](./src/algorithms/_template.ts) 为 `src/algorithms/<yourBot>.ts`，实现 `TankAlgorithm` 接口。
2. **注册上场**：在 [`src/algorithms/registry.ts`](./src/algorithms/registry.ts) 中导入并加入 `REGISTERED_ALGORITHMS`。
3. **验证开打**：运行 `npm test` 校验规则合规性，再运行 `npm run dev` 在大厅选中你的 Bot 实战评测！

> 📖 **完整 SDK 接口、观测字段与辅助工具（射线/预判/防误伤/A* 寻路）文档**：
> - 中文指南：[`src/algorithms/ADDING_ALGORITHMS.zh-CN.md`](./src/algorithms/ADDING_ALGORITHMS.zh-CN.md)
> - English Guide：[`src/algorithms/ADDING_ALGORITHMS.md`](./src/algorithms/ADDING_ALGORITHMS.md)

<details>
<summary><b>📋 给大模型的参考提示词（复制即用）</b></summary>

```text
请先阅读 src/algorithms/ADDING_ALGORITHMS.zh-CN.md、src/algorithms/sdk.ts 和 src/algorithms/helpers.ts。
然后参考 src/algorithms/_template.ts，在 src/algorithms/ 目录下为我新建一个名为 <myBot>.ts 的坦克 AI 算法，并注册到 src/algorithms/registry.ts。
要求：
1. 严格通过 obs.self.effective* 和 obs.rules.balance 动态读取参数，不硬编码数值；
2. 兼顾精准预判射击、躲避来袭炮弹、防友军误伤、兵种走位差异、安全区缩圈与团队集火协同；
3. 完成后补充对应测试并运行 npm test 与 npm run build 确保全部通过。
```

</details>

---

## 📁 目录结构

```text
tank-team-battle/
├── .github/workflows/deploy.yml     # GitHub Pages 自动构建与部署工作流
├── assets/
│   └── images/                      # README 首页展示用界面与实战截图
├── src/
│   ├── engine/                      # 纯无头游戏仿真引擎（物理、弹道、地图生成、观测快照、默认平衡表）
│   ├── algorithms/                  # 插件化算法 SDK、辅助工具库、中央注册表与各 AI/玩家控制器
│   │   ├── sdk.ts                   # 算法唯一推荐导入的类型 SDK
│   │   ├── helpers.ts               # 可选几何/射线/预判/防误伤/A* 寻路工具集
│   │   ├── registry.ts              # 算法中央注册表
│   │   ├── opusBot.ts               # Opus 坦克算法
│   │   ├── carbonBot.ts             # Carbon 坦克算法
│   │   ├── neonBot.ts               # Neon 坦克算法
│   │   ├── dsBot.ts                 # DS 坦克算法
│   │   ├── astraBot.ts              # Astra 坦克算法
│   │   ├── solBot.ts                # Sol 坦克算法
│   │   ├── astra.6.3Bot.ts          # Astra 6.3 坦克算法
│   │   ├── basicBot.ts              # 普通 Bot 基线对照算法
│   │   ├── humanController.ts       # 单人玩家键鼠控制器
│   │   ├── _template.ts             # 新算法开发起步模板
│   │   ├── ADDING_ALGORITHMS.md     # 完整算法接入指南（英文版）
│   │   └── ADDING_ALGORITHMS.zh-CN.md # 完整算法接入指南（中文版）
│   ├── render/                      # Canvas 战场渲染、相机控制、粒子特效与 AI 调试图层
│   ├── ui/                          # 赛前大厅、数值平衡弹窗、本地持久化、战中 HUD 与赛后战报
│   └── audio/                       # Web Audio 合成音效
├── tests/                           # 引擎物理、地图连通性及各算法自动化评测测试
├── README.md                        # 项目说明（英文版）
└── README.zh-CN.md                  # 项目说明（中文版）
```
