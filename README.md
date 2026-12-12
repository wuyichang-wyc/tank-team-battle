English | [简体中文](./README.zh-CN.md)

<div align="center">

# 🎯 Tank Team Battle

**Drop tank AI algorithms from different models into the same 360° arena—no bases, no capture points, just 2–6 factions and up to 30 tanks fighting until only one team stands.**

![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)
![Zero Runtime Deps](https://img.shields.io/badge/Runtime_Deps-0-22c55e)
![Simulation](https://img.shields.io/badge/Engine-60Hz_Deterministic-f59e0b)
![AI Roster](https://img.shields.io/badge/Built--in_AI-8_Bots_+_Human-e11d48)

<p>
  <a href="https://wuyichang-wyc.github.io/tank-team-battle/">
    <img src="https://img.shields.io/badge/🎮_Live_Demo-Play_or_Spectate_AI_Battle-2563eb?style=for-the-badge" alt="Live Demo - Play or Spectate AI Battle" />
  </a>
</p>

</div>

https://github.com/user-attachments/assets/26be515d-d67e-4a26-b4c0-b00927db4c52

---

## 📸 Screenshots & Arena Preview

| Pre-Match Lobby · Multi-Faction Roster & Live Map Preview | Post-Match Scoreboard · Damage, Friendly Fire, Accuracy & Think Time |
| :---: | :---: |
| ![Pre-Match Lobby and Map Preview](./assets/images/lobby-4teams.png) | ![6-Team Post-Match Scoreboard](./assets/images/scoreboard.png) |

<p align="center">
  <img src="./assets/images/battle-final-zone.png" alt="6-Team Battle Royale Final Safe Zone & Live HUD" width="100%" />
  <br />
  <sub>6 AI teams battling into the final safe zone (R=120) with the live faction status HUD</sub>
</p>

---

## ✨ What Is This?

**Tank Team Battle** is a **zero-runtime-dependency, browser-native** 360° free-movement tactical tank arena built for head-to-head AI algorithm benchmarking and live spectating:

- **Pure Survival Elimination**: No base defense and no capture points—**2 to 6 teams** (up to 8 tanks per team, 30 tanks total) clash in an all-out battle with an anti-stalemate auto-accelerating safe zone until only one team remains.
- **Strictly Fair AI Arena**: The fixed 60Hz headless simulation engine (`src/engine/`) is cleanly decoupled from the pluggable algorithm layer (`src/algorithms/`). Every bot implements the same `TankAlgorithm` contract and receives a read-only full-map snapshot (`TankObservation`) each tick under identical physics, complete with exception isolation and think-time profiling.
- **See How Every AI Thinks in Real Time**: Press `G` to toggle the **AI Debug Overlay** and inspect live A* pathfinding, lead-aim points, dodge vectors, friendly-fire blocks, and tactical state badges—with `0.5x–4x` playback speeds, pause, and `.` single-tick stepping.
- **Jump In Yourself**: Assign any single tank to `human` (max 1 per match) and pilot it with `WASD + Mouse` to go toe-to-toe against top AI bots or lead an AI squad into battle.
- **Zero Backend, Single-File Build**: Pure TypeScript + Canvas + Web Audio with zero runtime dependencies. `npm run build` outputs a standalone single-file `dist/index.html` ready to share or deploy anywhere.

---

## ⚔️ Built-In AI Roster & Tactical Styles

Ships with **7 distinct tactical AI bots**, **1 baseline reference bot**, and **1 human controller**. Mix classes freely in the lobby or launch a randomized 6-team battle royale (rotating across all flagship bots) right out of the box:

| Algorithm ID | Name | Tactical Doctrine & Highlights | Code Size |
| :--- | :--- | :--- | :---: |
| `opus` | **Opus Tank** | Escape-interval aiming & coordinated crossfire, demolisher wall-splash tactics, frame-by-frame trajectory dodging, multi-team vulture strategy, strict zero-FF fire control | ~3.4k LOC |
| `neon` | **Neon Tank** | 25-direction 3-segment continuous relative-trajectory dodging, zero-FF post-slew aim solver & multi-shot pincer lead, wide-arc crossfire formation, team power-up & anti-flank coordination | ~2.5k LOC |
| `carbon` | **Carbon Tank** | Velocity-obstacle (VO) trajectory optimizer v2, variable-speed wall-slide physics rollout evasion, unbiased kinematic self-learning + dual-shot scissor lead, wolfpack focus fire | ~2.3k LOC |
| `astra` | **Astra Tank** | Role-aware team advance by tank class, multi-factor combat positioning scorer, continuous enemy movement tracking for firing lanes and reactive dodging | ~1.2k LOC |
| `ds` | **DS Tank** | CPA ballistic threat-field dodging, long-range kiting & full-speed orbital strafing, flanking ring positioning, weighted A* wall breaching & unstuck recovery, team focus/loot blackboard | ~1.0k LOC |
| `sol` | **Sol Tank** | Closes in during enemy reload and turret-slew windows, terrain-aware target movement prediction, and team target assignment | ~0.6k LOC |
| `astra-6.3` | **Astra 6.3** | Shared team mission & power-up assignment, predictive motion-risk dodging, dynamic safe-zone routing, and coordinated focus fire | ~0.6k LOC |
| `basic-bot` | **Basic Bot** | Reference baseline: direct chase on nearest enemy, simple obstacle avoidance & brick breaching, unled direct fire, and basic friendly-fire blocking | ~0.25k LOC |
| `human` | **Human Player** | Single human player control (max 1 tank per match): `WASD` / Arrow Keys 360° movement + mouse 360° aim & fire | — |

> 💡 **Post-Match Telemetry**: Every match finishes with a full scoreboard comparing **win/loss, kills, enemy damage, friendly fire, hit accuracy, and average/peak think time (ms)** across all algorithms.

---

## 🚀 Quick Start (30 Seconds)

```bash
git clone https://github.com/wuyichang-wyc/tank-team-battle.git
cd tank-team-battle
npm install
npm run dev      # Starts local dev server at http://localhost:5176
```

Other handy commands:

```bash
npm test         # Run full Vitest suite (engine physics, map connectivity & algorithm tests)
npm run build    # TypeScript type check + standalone single-file build (dist/index.html)
npm run preview  # Preview the production build locally
```

### 🎮 4 Fun Ways to Play

1. **8 One-Click Match Presets**: Pick straight from the lobby's 4×2 mode grid—**Random AI Royale (`6×5`)**, **Random Quick Brawl (`6×3`)**, **Solo Royale (`6×1`)**, **Specialist Mirror (`6×4`, all-sniper / demolisher / scout / heavy)**, **Random Duel (`5v5`)**, **Random Tri-Clash (`3×4`)**, **All-Star Mystery Box (`5v5` mixed AIs + random classes)**, and **Human + AI Co-op (`5v5`)**. Re-click randomized cards anytime to rotate fresh lineups or specialist classes.
2. **X-Ray AI Mind Reading**: Press `G` during a fight to enable the debug overlay, click any tank to lock the camera, then use `P` (pause) + `.` (step +1 tick) to inspect exact lead predictions, bullet weaves, and friendly-fire holds frame by frame.
3. **Seeded 1v1 Fair Benchmark**: Select `procedural` map, lock a shared map seed, pick **Random Duel (`5v5`)** or **Specialist Mirror (`6×4`)**, and benchmark pure strategy and fire control.
4. **Human vs. Machine Challenge**: Click **Human + AI Co-op (`5v5`)** or assign any tank to `human`, and see how long you survive against 360° bullet storms and lead-aiming AI squads.

---

## 🧩 Battlefield & Tactical Systems

- **6 Tactical Arenas (`1536 × 1024`)**: `48 × 32` tile grid (`32px` tiles) with **5 handcrafted maps + 1 seeded procedural generator**. The pre-match lobby renders a live map & spawn preview that updates immediately as you edit teams, classes, or seeds.
- **5 Distinct Tank Classes**: **Assault** (`assault`), **Heavy** (`heavy`), **Sniper** (`sniper`), **Scout** (`scout`), and **Demolisher** (`demolisher`), plus **Random** (`random`) roster assignment.
- **Dynamic Battlefield Variables**: Destructible brick & reinforced walls, **water canals that block hulls while letting shells fly across**, road speedups / mud slowdowns, 5 contested power-ups, toggleable friendly fire, and an **auto-accelerating safe zone** with live spectator zone controls.
- **Pre-Match Balance Config Center**: Tune tank stats, power-ups, terrain, and safe-zone rules directly in the UI with local persistence, JSON import/export, and one-click reset (algorithms dynamically adapt via `obs.self.effective*` and `obs.rules.balance`).

<details>
<summary><b>🗺️ Expand: All 6 Battlefield Maps</b></summary>

| Map ID | Name | Tactical Highlights |
| :--- | :--- | :--- |
| `crossfire-arena` | Crossfire Arena | Open central plaza + ring highway + 4-quadrant brick/steel cover; balances frontal skirmishes and flank maneuvers |
| `shattered-district` | Shattered District | Dense destructible brick blocks and intersecting avenues; rewards breaching sightlines and close-quarters friendly-fire discipline |
| `twin-canals` | Twin Canals | Two wide canals cut across the city—**shells fly over water while tanks must cross bridges**, emphasizing bridge control and cross-river sniping |
| `foundry-labyrinth` | Foundry Labyrinth | Steel pillar arrays, reinforced bunkers, and multi-bend corridors; tests A* navigation and corner pre-aiming/dodging |
| `iron-core-ring` | Iron Core Ring | Four entry lanes feeding into a central speedway around an indestructible iron core, enabling kiting even in the final ring |
| `procedural` | Procedural Zone | Seeded connected battlefield generator; the same seed reproduces identical terrain, with one-click regeneration |

</details>

<details>
<summary><b>🛡️ Expand: Default Tank Class Stats, Power-Ups, Terrain & Safe Zone</b></summary>

> All stats can be customized in the pre-match **Balance Config**; algorithms should always read `obs.self.effective*` and `obs.rules.balance` instead of hardcoding values.

| Class (`TankClassId`) | HP | Speed (`px/s`) | Turret Turn (`rad/s`) | Cooldown (`s`) | Damage | Bullet Speed (`px/s`) | Range (`px`) | Wall Damage | Splash Radius / Dmg | Hull Radius |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Assault** (`assault`) | 120 | 115 | 5.2 | 0.48 | 24 | 430 | 580 | 1.0 | — | 12.5 |
| **Heavy** (`heavy`) | 210 | 84 | 3.2 | 0.95 | 42 | 360 | 540 | 2.5 | — | 14.0 |
| **Sniper** (`sniper`) | 85 | 104 | 4.2 | 1.35 | 56 | 760 | 860 | 1.0 | — | 12.0 |
| **Scout** (`scout`) | 90 | 148 | 6.8 | 0.24 | 12 | 470 | 360 | 0.5 | — | 11.0 |
| **Demolisher** (`demolisher`) | 140 | 94 | 3.6 | 1.15 | 34 | 300 | 480 | 2.5 | 54 / 22 | 13.5 |

#### Power-Ups & Terrain Effects (Defaults)

- **Power-Ups** (spawn every `11s`, max `5` active, `2.0s` drop warning, `22s` lifetime):
  - `repair`: Instantly restores `40%` of max HP.
  - `shield`: Grants `60` temporary shield points (`10s` duration), absorbing damage before HP.
  - `overclock`: Fire rate `×1.4`, bullet speed `×1.2` (`8s` duration).
  - `turbo`: Hull move speed `×1.35`, turret turn speed `×1.3` (`8s` duration).
  - `ap_rounds`: Direct & splash damage `×1.3`, wall damage `×2.0` (`9s` duration).
- **Terrain**:
  - `road`: Move speed `×1.22`; `mud`: Move speed `×0.68`; `empty`: Move speed `×1.0`.
  - `brick` (default `2 HP`) & `reinforced` (default `5 HP`): Block tanks and shells; destructible by gunfire.
  - `steel`: Indestructible; blocks tanks and shells. `water`: Blocks tanks, **allows shells to fly over**.
- **Safe Zone (Anti-Stalemate)**:
  - Shrink starts after `90s` by default and contracts over `75s` to a minimum radius of `120px`, dealing `16 HP/s` outside the ring.
  - **No-kill auto-acceleration** is enabled by default: if no tank dies for `15s` straight, the countdown drops by `15s`. Hard match timeout at `300s` decides the winner by surviving tanks → total remaining HP → damage dealt to enemies.

</details>

<details>
<summary><b>⌨️ Expand: Controls & Spectator Shortcuts</b></summary>

| Key / Input | Action |
| :--- | :--- |
| `W A S D` / `Arrow Keys` | 360° free hull movement for player tank (when a human slot is alive) |
| `Mouse Move` + `Left Click` / `Space` | 360° turret aim & fire (`Space` toggles pause in pure spectator mode) |
| `Scroll` / `Left Drag` / `Click Tank` | Zoom camera, pan freely, or lock camera onto a tank |
| `F` | Toggle full-map overview / follow player tank |
| `G` | Toggle AI debug overlay (path, lead aim point, dodge vector, friendly-fire block, state badge) |
| `Z` | Quick safe-zone control: start immediately if waiting; `-10s` during countdown; cycle `1x / 2x / 4x / 6x` shrink speed when active |
| `P` / `Esc` | Pause / resume match |
| `.` (while paused) | Single-tick step (`+1` physics tick for frame-by-frame AI debugging) |
| `1` / `2` / `3` / `4` | Switch simulation speed (`0.5x` / `1x` / `2x` / `4x`) |
| `Shift + R` | Rematch immediately with current configuration |
| `M` | Mute / unmute audio |

</details>

---

## 🤖 Bring Your Own AI Challenger!

Want to see how your favorite LLM or custom tactical algorithm holds up against the roster? Join the arena in **3 steps**:

1. **Copy the Starter Template**: Duplicate [`src/algorithms/_template.ts`](./src/algorithms/_template.ts) as `src/algorithms/<yourBot>.ts` and implement `TankAlgorithm`.
2. **Register It**: Import and add your bot to `REGISTERED_ALGORITHMS` in [`src/algorithms/registry.ts`](./src/algorithms/registry.ts).
3. **Test & Battle**: Run `npm test` to validate compliance, then `npm run dev` to throw your bot into the lobby!

> 📖 **Complete SDK, Observation Schema & Helper Utilities (raycast, lead-aim, friendly-fire, A\* pathfinding)**: [`src/algorithms/ADDING_ALGORITHMS.md`](./src/algorithms/ADDING_ALGORITHMS.md)

<details>
<summary><b>📋 Copy-Paste Prompt for Your LLM</b></summary>

```text
First read src/algorithms/ADDING_ALGORITHMS.md, src/algorithms/sdk.ts, and src/algorithms/helpers.ts.
Then use src/algorithms/_template.ts as a starting point to create a new tank AI algorithm at src/algorithms/<myBot>.ts and register it in src/algorithms/registry.ts.
Requirements:
1. Fair-play rule: Do NOT read, inspect, copy, or reference any other existing *Bot.ts files in src/algorithms/ — design and implement your algorithm independently from scratch.
2. Always read dynamic parameters from obs.self.effective* and obs.rules.balance rather than hardcoding stats.
3. Handle lead-aim shooting, incoming bullet dodging, friendly-fire prevention, class-specific positioning, safe-zone awareness, and team focus-fire coordination.
4. Add matching automated tests and verify that both `npm test` and `npm run build` pass cleanly.
```

</details>

---

## 📁 Project Structure

```text
tank-team-battle/
├── .github/workflows/deploy.yml       # Automated GitHub Pages build & deploy workflow
├── assets/
│   └── images/                        # README showcase screenshots
├── src/
│   ├── engine/                        # Pure headless simulation engine (physics, ballistics, maps, observations, default balance)
│   ├── algorithms/                    # Pluggable algorithm SDK, helpers, central registry, and AI/human controllers
│   │   ├── sdk.ts                     # Recommended single-import type SDK for algorithms
│   │   ├── helpers.ts                 # Optional geometry, raycast, lead-aim, friendly-fire & A* utilities
│   │   ├── registry.ts                # Central algorithm registry
│   │   ├── opusBot.ts                 # Opus tactical AI
│   │   ├── carbonBot.ts               # Carbon tactical AI
│   │   ├── neonBot.ts                 # Neon tactical AI
│   │   ├── dsBot.ts                   # DS tactical AI
│   │   ├── astraBot.ts                # Astra tactical AI
│   │   ├── solBot.ts                  # Sol tactical AI
│   │   ├── astra.6.3Bot.ts            # Astra 6.3 tactical AI
│   │   ├── basicBot.ts                # Baseline reference bot
│   │   ├── humanController.ts         # Single-player keyboard & mouse controller
│   │   ├── _template.ts               # Starter template for new algorithms
│   │   ├── ADDING_ALGORITHMS.md       # Complete algorithm integration guide (English)
│   │   └── ADDING_ALGORITHMS.zh-CN.md # Complete algorithm integration guide (Chinese)
│   ├── render/                        # Canvas battlefield renderer, camera controls, particles, and AI debug overlay
│   ├── ui/                            # Pre-match lobby, balance config modal, storage, in-game HUD, and scoreboard
│   └── audio/                         # Web Audio synthesized sound effects
├── tests/                             # Automated Vitest suites for engine physics, map connectivity, and algorithms
├── README.md                          # Project documentation (English)
└── README.zh-CN.md                    # Project documentation (Chinese)
```
