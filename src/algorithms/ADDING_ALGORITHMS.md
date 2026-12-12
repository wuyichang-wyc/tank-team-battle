English | [简体中文](./ADDING_ALGORITHMS.zh-CN.md)

# Tank Control Algorithm Integration Guide & SDK Reference

This project cleanly decouples the **headless game engine (`src/engine/`)** from **control algorithms (`src/algorithms/`)**. Any developer or AI model only needs to implement the standard `TankAlgorithm` interface to enter the arena under strictly fair physics rules and compete against existing bots and human players.

---

## Table of Contents

1. [3-Step Quick Start](#1-3-step-quick-start)
2. [Coordinate System and Core Physics Order](#2-coordinate-system-and-core-physics-order)
3. [Entry Interfaces and Lifecycle Parameters](#3-entry-interfaces-and-lifecycle-parameters)
4. [Input Snapshot `TankObservation` Reference](#4-input-snapshot-tankobservation-reference)
5. [Output `TankCommand` and `TankDebugOverlay` Reference](#5-output-tankcommand-and-tankdebugoverlay-reference)
6. [Built-in Utility Library `helpers.ts` API Reference](#6-built-in-utility-library-helpersts-api-reference)
7. [Fairness, Safety Rules, and Automated Evaluation](#7-fairness-safety-rules-and-automated-evaluation)

---

## 1. 3-Step Quick Start

1. **Copy the starter template**
   Copy [`_template.ts`](./_template.ts) inside `src/algorithms/` to your own algorithm file (e.g., `myModelBot.ts`).
   - **Recommended dependency boundary**: Import all types from `./sdk`; optionally import pure geometry/raycast/pathfinding helpers from `./helpers` or build your own. Never rely on DOM APIs, browser `window`, or private engine internals so your algorithm runs reliably in headless Node/Vitest simulations.

2. **Implement `TankAlgorithm` and `TankController`**
   Export a constant implementing `TankAlgorithm` (with `meta` metadata and a `createController(ctx)` factory), and implement `update(obs, teamMemory): TankCommand` called every tick.

3. **Register in the central registry**
   Open [`src/algorithms/registry.ts`](./registry.ts), import your algorithm object, and add it to `REGISTERED_ALGORITHMS`:
   ```ts
   const REGISTERED_ALGORITHMS: TankAlgorithm[] = [
     opusBotAlgorithm,
     carbonBotAlgorithm,
     neonBotAlgorithm,
     dsBotAlgorithm,
     astraBotAlgorithm,
     solBotAlgorithm,
     astra63BotAlgorithm,
     myModelBotAlgorithm, // <-- Add this line
     basicBotAlgorithm,
     humanAlgorithm,
   ];
   ```
   > Tip: `registry.ts` also exports `registerAlgorithm(algorithm)` for dynamically registering temporary algorithms in test scripts. Once registered, the pre-match lobby dropdown, battlefield nameplates, and post-match scoreboard pick it up automatically without any UI edits.

---

## 2. Coordinate System and Core Physics Order

Understanding exact world coordinates and the intra-tick execution order is essential for accurate lead aiming and wall-safe bullet dodging.

### 2.1 Coordinate System & Angle Conventions
- **World Coordinates**: Origin `(0, 0)` is at the top-left; **+X points right, +Y points down**. Default arena size is `1536 × 1024 px` (`48 × 32` grid, `tileSize = 32 px`).
- **Grid Indexing**: `map.tiles` and `map.tileHp` are row-major 1D arrays. Tile `(col, row)` is at index `row * map.cols + col`, with world center `((col + 0.5) * tileSize, (row + 0.5) * tileSize)`.
- **Angle Convention**: All angles are in **radians (`rad`)**, matching `Math.atan2(dy, dx)`: `0` points right (`+X`), `+π/2` points down (`+Y`), `±π` points left (`-X`), and `-π/2` points up (`-Y`)—**clockwise positive**.

### 2.2 Strict Per-Tick Execution Order (60Hz, `dt = 1/60s`)
Each `step(dt)` resolves in this fixed sequence:
1. **Safe Zone Update (`updateSafeZone`)**: Updates countdown, no-kill acceleration checks, and current radius, then applies continuous out-of-zone damage to surviving tanks outside the ring.
2. **Timer Decay (`updateTimers`)**: Decrements `fireCooldown`, `overclockTimer`, `turboTimer`, `apTimer`, and `shieldTimer` by `dt` for all living tanks (when `shieldTimer` expires, `shield` resets to `0`).
3. **Tank Decisions & Actions (`stepTanks`)**:
   - The engine constructs shared read-only views for the current tick, then calls `controller.update(obs, teamMemory)` for each living tank.
   - **① Turret rotates first**: `turretAngle` rotates toward `cmd.aimAngle`, capped at `effectiveTurretTurnSpeed * dt` per tick.
   - **② Hull moves second**: `(cmd.moveX, cmd.moveY)` is clamped to magnitude `<= 1` (magnitudes `< 1` scale speed proportionally for fine control). Effective speed is `effectiveMoveSpeed * terrainMult` (`road` boosts / `mud` slows), resolved via circle-vs-grid wall sliding, and actual displacement updates `(vx, vy)`.
   - **③ Fire check last**: If `cmd.fire === true` and `fireCooldown <= 0`, a shell spawns **along the updated `turretAngle` from step ①**!
     - Shell spawn point: `startX = tank.x + cos(turretAngle) * (tank.radius * 0.55)`, `startY = tank.y + sin(turretAngle) * (tank.radius * 0.55)` (slightly inset inside the hull so point-blank wall breaching reliably hits adjacent bricks).
     - Spawn protection: All tanks spawn with a brief initial `fireCooldown = 0.35s`.
4. **Tank Overlap Resolution (`resolveTankOverlaps`)**: Runs 2 iterations of elastic separation between touching living tanks and re-checks wall collisions.
5. **Bullet Stepping & Hits (`stepBullets`)**:
   - Shells travel linearly along `(vx, vy)` while decrementing `remainingRange`.
   - Within each tick, the engine compares distance to wall impact vs. distance to tank impact (continuous point-to-segment sweep with hit radius `tank.radius + bullet.radius`) and resolves whichever comes first.
   - **Demolisher Splash Rule (Important)**: Shells with `splashRadius > 0` trigger area splash **only when directly hitting a tank or a bullet-blocking wall (`brick` / `reinforced` / `steel`)**; **shells that expire mid-air when `remainingRange <= 0` do NOT explode!**
   - Splash damage formula: Deals damage to other tanks within `d <= splashRadius + tank.radius` from the blast point with `falloff = max(0.35, 1 - d / (splashRadius + tank.radius + 6))`, `dmg = splashDamage * falloff`. Direct-hit targets do not take duplicate splash, and the shooter is immune to self-splash—**but teammates DO take splash damage when `friendlyFire = true`**.
6. **Power-Up Spawns & Pickups (`stepPowerUps`)**: A power-up with `ready === true` is picked up immediately when `dist(tank, powerUp) <= tank.radius + powerUp.radius + 2`. Re-picking the same timed buff refreshes its duration to `max(remaining, standardDuration)` (shield also resets shield amount and timer).
7. **Win Condition (`checkWinCondition`)**: If only 1 team has living tanks, it wins; if all die simultaneously, it is a draw; on the `300s` hard timeout, the winner is decided by surviving tank count → total remaining HP → total damage dealt to enemies.

---

## 3. Entry Interfaces and Lifecycle Parameters

All types are re-exported from [`src/algorithms/sdk.ts`](./sdk.ts).

### 3.1 `TankAlgorithm` & `AlgorithmMeta`

```ts
export interface TankAlgorithm {
  meta: AlgorithmMeta;
  createController(ctx: AlgorithmContext): TankController;
}
```

| Field | Type | Required | Description |
| :--- | :--- | :---: | :--- |
| `meta.id` | `string` | Yes | **Globally unique ID** (kebab-case recommended, e.g., `'my-bot'`), used as registry key, config storage ID, and `teamMemory` isolation key. Must be non-empty and unique. |
| `meta.name` | `string` | Yes | Full display name shown in the lobby dropdown and post-match scoreboard (e.g., `'Carbon Tank'`). |
| `meta.shortLabel` | `string` | Yes | Short nameplate label rendered above tanks on the battlefield (2–4 uppercase letters recommended, e.g., `'CARB'`, `'NEON'`). |
| `meta.version` | `string` | Yes | Version string (e.g., `'1.0.0'`, `'2.0.0'`) for iteration tracking and test verification. |
| `meta.author` | `string` | Yes | Author or model name (e.g., `'Claude'`, `'Gemini'`, `'Custom'`). |
| `meta.description` | `string` | Yes | One- or two-sentence tactical summary shown in lobby tooltips. |
| `meta.badgeColor` | `string` | Yes | UI badge accent color (CSS hex, e.g., `'#f59e0b'`). |
| `meta.isHuman` | `boolean` | No | Whether this is a human-controlled algorithm. **Keep omitted or `false` for AI bots**; at most 1 `isHuman: true` tank is allowed per match. |
| `createController(ctx)` | `(ctx: AlgorithmContext) => TankController` | Yes | Factory function called once **per tank using this algorithm** at match start, returning that tank's dedicated controller instance. |

### 3.2 `AlgorithmContext` (Controller Initialization Context)

| Parameter | Type | Description |
| :--- | :--- | :--- |
| `tankId` | `string` | Unique tank ID for this match (typically `${teamId}_u${index}`, e.g., `'t1_u1'`). |
| `teamId` | `string` | Team ID (e.g., `'t1'`, `'team_carbon'`). |
| `tankClass` | `TankClassId` | Final assigned class: `'assault' \| 'heavy' \| 'sniper' \| 'scout' \| 'demolisher'` (if `'random'` was selected in lobby, the engine resolves it before calling `createController`). |
| `seed` | `number` | Per-tank positive integer RNG seed (`1 ~ 2147483647`) derived from `matchSeed`. Use it to initialize per-tank phases or your own PRNG—**avoid `Math.random()`** to keep seeded matches 100% deterministic. |

### 3.3 `TankController.update(obs, teamMemory)`

```ts
export interface TankController {
  update(obs: TankObservation, teamMemory: Map<string, unknown>): TankCommand;
}
```

| Parameter | Type | Description |
| :--- | :--- | :--- |
| `obs` | `TankObservation` | Read-only full-map observation snapshot for the current tick (see Section 4). Treat as immutable; never mutate its arrays or properties. |
| `teamMemory` | `Map<string, unknown>` | **Shared blackboard for same-team, same-algorithm tanks**. Keyed by `${teamId}::${algorithmId}`: all tanks on the same team running the same algorithm share this `Map` (useful for focus-fire assignment, power-up claiming, enemy tracking, etc.). **Completely isolated across different teams and across different algorithms on the same team.** Freshly created per match. |

---

## 4. Input Snapshot `TankObservation` Reference

### 4.1 Top-Level `TankObservation`

| Field | Type | Unit / Range | Description |
| :--- | :--- | :--- | :--- |
| `tick` | `number` | Positive integer (starts at `1`) | Current simulation tick; increments by 60 per second at 60Hz. Often used to deduplicate per-tick team coordination (e.g., `nexus.lastTick !== obs.tick`). |
| `dt` | `number` | Seconds (`s`) | Fixed physics timestep (`1 / 60`, approx. `0.01667s`). Max turret turn per tick is `self.effectiveTurretTurnSpeed * dt`. |
| `elapsedTime` | `number` | Seconds (`s`) | Total elapsed simulation time (`tick * dt`). |
| `self` | `SelfTankView` | — | Full state, remaining buff timers, and active effective stats of the tank making this decision. |
| `teammates` | `ReadonlyArray<TankView>` | — | Other **living** allied tanks on the same team (**excludes `self` and dead allies**). |
| `enemies` | `ReadonlyArray<TankView>` | — | All **living** enemy tanks across all opposing teams (in 3–6 team brawls, distinguish factions via `enemy.teamId`). |
| `bullets` | `ReadonlyArray<BulletView>` | — | All active shells in flight (**includes enemy, allied, and your own shells**; filter using `ownerId` and `teamId`). |
| `powerUps` | `ReadonlyArray<PowerUpView>` | — | All power-ups currently on the map (**includes both `ready: true` pickups and `ready: false` incoming drop warnings**). |
| `map` | `MapView` | — | Arena dimensions, live tile grid, destructible wall HP, and safe-zone state. |
| `rules` | `MatchRulesView` | — | Friendly-fire flag and full active balance configuration (including custom lobby overrides). |

---

### 4.2 Self View `SelfTankView`

> **Important**: Because the pre-match Balance Config can customize any class stat and power-ups dynamically buff stats mid-match, **always use `effective*` fields rather than hardcoded constants**.

| Field | Type | Unit / Range | Description |
| :--- | :--- | :--- | :--- |
| `id` | `string` | — | Unique tank ID (matches `AlgorithmContext.tankId`). |
| `teamId` | `string` | — | Team ID. |
| `teamIndex` | `number` | `0 ~ 5` | Team slot index in the current match. |
| `tankClass` | `TankClassId` | 1 of 5 | Tank class: `'assault' \| 'heavy' \| 'sniper' \| 'scout' \| 'demolisher'`. |
| `algorithmId` | `string` | — | Running algorithm ID (`meta.id`). |
| `x`, `y` | `number` | `px` | World coordinates of hull center. |
| `vx`, `vy` | `number` | `px/s` | Actual velocity vector from the previous tick (already reflects wall sliding and terrain speed multipliers). |
| `hullAngle` | `number` | `rad` (`-π ~ π`) | Visual hull heading (movement is omnidirectional 360° and unconstrained by `hullAngle`). |
| `turretAngle` | `number` | `rad` (`-π ~ π`) | Current turret angle. Note that firing this tick uses the turret angle *after* rotating up to `effectiveTurretTurnSpeed * dt`. |
| `radius` | `number` | `px` (`11 ~ 14` default) | Circular collision radius (used for walls, bullet hits, and power-up pickups). |
| `hp` | `number` | `0 ~ maxHp` | Current remaining HP; tank is destroyed at `0`. |
| `maxHp` | `number` | HP | Maximum HP from the active `balance` config. |
| `shield` | `number` | `>= 0` | Current energy shield points. Incoming damage hits `shield` first before reducing `hp`. |
| `fireCooldown` | `number` | Seconds (`s`), `>= 0` | Remaining cooldown until the next shot. `cmd.fire = true` only fires when `fireCooldown <= 0`. |
| `maxFireCooldown` | `number` | Seconds (`s`) | Current effective full reload time (equals `effectiveFireCooldown`, reduced while `overclock` is active). |
| `alive` | `boolean` | — | Alive state (always `true` when `update` is called). |
| `overclockTimer` | `number` | Seconds (`s`), `>= 0` | Remaining Overclock buff time (`> 0` boosts fire rate & bullet speed, already applied to `effective*`). |
| `turboTimer` | `number` | Seconds (`s`), `>= 0` | Remaining Turbo buff time (`> 0` boosts move speed & turret turn speed, already applied to `effective*`). |
| `apTimer` | `number` | Seconds (`s`), `>= 0` | Remaining AP Rounds buff time (`> 0` boosts damage, splash damage & wall damage, already applied to `effective*`). |
| `shieldTimer` | `number` | Seconds (`s`), `>= 0` | Remaining Shield buff time. Any leftover `shield` expires to `0` when this hits `0`. |
| `baseStats` | `Readonly<TankClassStats>` | — | Unbuffed base stats for this class under the active balance config. |
| `effectiveMoveSpeed` | `number` | `px/s` | Hull speed including `turbo`. **Note: excludes underfoot `road` / `mud` terrain multipliers**—multiply by current tile multiplier for exact per-tick speed. |
| `effectiveTurretTurnSpeed` | `number` | `rad/s` | Turret angular speed including `turbo`. |
| `effectiveFireCooldown` | `number` | Seconds (`s`) | Fire interval including `overclock` (`base.fireCooldown / overclockFireRateMult`). |
| `effectiveBulletSpeed` | `number` | `px/s` | Bullet speed including `overclock`. |
| `effectiveDamage` | `number` | HP | Direct-hit damage including `ap_rounds`. |
| `effectiveWallDamage` | `number` | Wall HP | Wall damage per shot including `ap_rounds` (compare with `map.tileHp` to count shots needed to breach). |
| `effectiveSplashRadius` | `number` | `px` | Splash explosion radius (`0` for non-Demolisher classes by default). |
| `effectiveSplashDamage` | `number` | HP | Peak splash damage including `ap_rounds`. |
| `effectiveRange` | `number` | `px` | Max shell travel range (measured from shell spawn at `radius * 0.55`). |
| `effectiveBulletRadius` | `number` | `px` | Collision radius of fired shells (combined with target `radius` for hit detection). |

---

### 4.3 Ally / Enemy View `TankView`

Provided for each **living** tank in `obs.teammates` and `obs.enemies`:

| Field | Type | Unit | Description |
| :--- | :--- | :--- | :--- |
| `id` | `string` | — | Unique tank ID (useful for tracking velocity history, acceleration, angular rate, or team focus-fire assignment). |
| `teamId` | `string` | — | Team ID. **In multi-team matches, distinguish enemy factions via `teamId`** to avoid walking into crossfire. |
| `teamIndex` | `number` | `0 ~ 5` | Team slot index. |
| `tankClass` | `TankClassId` | — | Class ID. Cross-reference `obs.rules.balance.classes[tank.tankClass]` to infer enemy range, bullet speed, cooldown, and splash. |
| `algorithmId` | `string` | — | Algorithm ID controlling this tank. |
| `x`, `y` | `number` | `px` | World coordinates of hull center. |
| `vx`, `vy` | `number` | `px/s` | Actual velocity vector from the previous tick (directly usable for linear/arc lead prediction). |
| `hullAngle` | `number` | `rad` | Visual hull angle. |
| `turretAngle` | `number` | `rad` | Current turret angle (combine with `fireCooldown` to anticipate imminent enemy firing lines). |
| `radius` | `number` | `px` | Hull collision radius. |
| `hp` | `number` | HP | Current HP. |
| `maxHp` | `number` | HP | Maximum HP. |
| `shield` | `number` | Shield | Current shield points (total effective health is `hp + shield`). |
| `fireCooldown` | `number` | Seconds (`s`) | Remaining reload time (`<= 0.2s` means the tank can fire almost immediately). |
| `alive` | `boolean` | — | Alive status (always `true` in observation arrays). |

---

### 4.4 Active Bullet View `BulletView`

Provided for each shell in `obs.bullets`:

| Field | Type | Unit | Description |
| :--- | :--- | :--- | :--- |
| `id` | `string` | — | Unique bullet ID (e.g., `'b_42'`), passable to `debug.threatBulletIds` for red threat lines. |
| `ownerId` | `string` | — | Shooter tank ID. Self-fired shells never hit their owner, so dodging can skip `b.ownerId === self.id`. |
| `teamId` | `string` | — | Shooter's team ID. **When `obs.rules.friendlyFire === true`, allied shells can also damage you**—factor them into dodge logic when needed. |
| `tankClass` | `TankClassId` | — | Tank class that fired the shell. |
| `x`, `y` | `number` | `px` | Current world position. |
| `vx`, `vy` | `number` | `px/s` | Constant velocity vector (no gravity or drag; straight-line uniform motion). |
| `speed` | `number` | `px/s` | Scalar speed (`Math.hypot(vx, vy)`). |
| `radius` | `number` | `px` | Bullet collision radius. Exact direct-hit threshold against `self` is `self.radius + b.radius`. |
| `damage` | `number` | HP | Direct-hit damage (already includes `ap_rounds` multiplier from launch time). |
| `splashRadius` | `number` | `px` | Area blast radius on wall/tank impact; `0` means no splash. |
| `splashDamage` | `number` | HP | Peak splash damage at blast center. |
| `wallDamage` | `number` | Wall HP | Damage dealt to `brick` / `reinforced` walls. |
| `remainingRange` | `number` | `px` | Remaining flight distance. Max remaining flight time is `remainingRange / speed`; expires mid-air at `0` (**no splash**). |

---

### 4.5 Power-Up View `PowerUpView`

Provided for each item in `obs.powerUps`:

| Field | Type | Unit | Description |
| :--- | :--- | :--- | :--- |
| `id` | `string` | — | Unique power-up ID (e.g., `'pu_3'`), usable in `teamMemory` to claim pickups and prevent teammates from chasing the same drop. |
| `kind` | `PowerUpKind` | 1 of 5 | `'repair'` (heal), `'shield'` (temp shield), `'overclock'` (fire rate + bullet speed), `'turbo'` (move + turret speed), `'ap_rounds'` (damage + wall breach). |
| `x`, `y` | `number` | `px` | World coordinates of power-up center. |
| `radius` | `number` | `px` (`14` default) | Pickup radius. Collected when `ready === true` and distance `<= tank.radius + radius + 2`. |
| `ready` | `boolean` | — | Whether it has landed and can be collected. `false` means it is still in airdrop warning phase. |
| `spawnEta` | `number` | Seconds (`s`) | Seconds remaining until landing (`0` when `ready === true`); useful for pre-positioning. |
| `ttl` | `number` | Seconds (`s`) | Remaining lifetime on the ground before despawning if unclaimed. |

---

### 4.6 Map & Safe Zone Views (`MapView` & `SafeZoneState`)

#### `MapView`

| Field | Type | Unit / Range | Description |
| :--- | :--- | :--- | :--- |
| `cols`, `rows` | `number` | `48`, `32` default | Grid column and row counts. |
| `tileSize` | `number` | `32 px` default | Tile side length in pixels. |
| `width`, `height` | `number` | `1536`, `1024 px` default | World dimensions (`cols * tileSize`, `rows * tileSize`). |
| `tiles` | `ReadonlyArray<TileKind>` | Length `cols * rows` | Live terrain array (destroyed walls dynamically become `'empty'`), indexed by `row * cols + col`. |
| `tileHp` | `ReadonlyArray<number>` | Length `cols * rows` | Remaining wall HP per tile: remaining breach HP for `brick` / `reinforced`, `Infinity` for `steel`, `0` otherwise. |
| `safeZone` | `Readonly<SafeZoneState>` | — | Current safe-zone shrink snapshot. |

#### Terrain Behavior Cheat Sheet (`TileKind`)

| `TileKind` | Tanks Passable | Blocks Shells | Destructible | Default Speed Mult | Default `tileHp` |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `'empty'` | Yes | No | — | `1.0x` | `0` |
| `'road'` | Yes | No | — | `roadSpeedMult` (`1.22x`) | `0` |
| `'mud'` | Yes | No | — | `mudSpeedMult` (`0.68x`) | `0` |
| `'brick'` | No | Yes | Yes | — | `brickHp` (`2`) |
| `'reinforced'` | No | Yes | Yes | — | `reinforcedHp` (`5`) |
| `'steel'` | No | Yes | No | — | `Infinity` |
| `'water'` | No | **No (shootable across)** | No | — | `0` |

#### `SafeZoneState` (All Fields)

| Field | Type | Unit | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | — | Whether safe-zone shrinking is enabled. Note: spectators can enable it mid-match, so never cache this only at tick 1. |
| `active` | `boolean` | — | Whether shrinking and out-of-zone damage are **actively running**. `false` means still in countdown (no damage yet). |
| `cx`, `cy` | `number` | `px` | Safe-zone center world coordinates (usually map center `768, 512`; **note that in `iron-core-ring` / `twin-canals` the exact center may be impassable, so snap pathfinding goals to the nearest walkable tile**). |
| `currentRadius` | `number` | `px` | Current safe radius. Tanks beyond `currentRadius` take continuous damage while `active === true`. |
| `initialRadius` | `number` | `px` | Starting radius covering the entire battlefield diagonal. |
| `minRadius` | `number` | `px` | Final minimum radius after full shrink (`120px` default). |
| `startTime` | `number` | Seconds (`s`) | Scheduled or actual shrink start time on the `obs.elapsedTime` timeline (updates dynamically on no-kill acceleration or manual control). |
| `damagePerSec` | `number` | `HP/s` | Damage per second outside the ring (`16 HP/s` default; drains shield before HP). |
| `shrinkDuration` | `number \| undefined` | Seconds (`s`) | Nominal full shrink duration at `1x` speed (`75s` default). |
| `remainingCountdown` | `number \| undefined` | Seconds (`s`) | Nominal countdown remaining before shrink starts (`0` once active). |
| `remainingShrinkTime` | `number \| undefined` | Seconds (`s`) | Remaining shrink time adjusted by current `shrinkSpeedMult`. |
| `shrinkSpeedMult` | `number \| undefined` | Multiplier | Current shrink speed multiplier (`0` = paused by spectator, `1` = normal, `2 ~ 8` = accelerated). |
| `noKillAccelEnabled` | `boolean \| undefined` | — | Whether anti-stalemate no-kill countdown acceleration is active. |
| `noKillInterval` | `number \| undefined` | Seconds (`s`) | Consecutive seconds without a kill required to trigger one countdown reduction (`15s` default). |
| `noKillReduction` | `number \| undefined` | Seconds (`s`) | Seconds deducted from countdown per trigger (`15s` default). |
| `timeSinceLastKill` | `number \| undefined` | Seconds (`s`) | Seconds elapsed since the last tank death (useful to anticipate imminent zone acceleration). |
| `noKillTriggerCount` | `number \| undefined` | Count | Total times no-kill acceleration has triggered in this match. |
| `lastAccelTime` | `number \| null \| undefined` | Seconds (`s`) | Timestamp of the most recent acceleration or manual zone event. |
| `lastAccelLabel` | `string \| null \| undefined` | — | Human-readable label of the last zone event (for HUD display). |

---

### 4.7 Rules & Balance Views (`MatchRulesView` & `BalanceConfig`)

| Field | Type | Description |
| :--- | :--- | :--- |
| `rules.friendlyFire` | `boolean` | Whether friendly fire is enabled (`true` default). When `true`, direct hits and splash on teammates deal real damage and count toward `shotsHitFriendly` / `damageDealtFriendly` / `friendlyKills`. |
| `rules.balance.classes` | `Record<TankClassId, TankClassStats>` | Complete base stats table for all 5 classes (`maxHp`, `moveSpeed`, `turretTurnSpeed`, `fireCooldown`, `bulletDamage`, `bulletSpeed`, `bulletRadius`, `bulletRange`, `wallDamage`, `splashRadius`, `splashDamage`, `tankRadius`). |
| `rules.balance.powerUps` | `PowerUpBalanceConfig` | Power-up settings: `enabled`, `spawnInterval`, `maxActive`, `warningDuration`, `lifetime`, `repairPercent`, `shieldAmount`, `shieldDuration`, `overclockDuration`, `overclockFireRateMult`, `overclockBulletSpeedMult`, `turboDuration`, `turboMoveSpeedMult`, `turboTurretSpeedMult`, `apDuration`, `apDamageMult`, `apWallDamageMult`. |
| `rules.balance.terrain` | `TerrainBalanceConfig` | Terrain settings: `brickHp`, `reinforcedHp`, `roadSpeedMult`, `mudSpeedMult`. |
| `rules.balance.suddenDeath` | `SuddenDeathConfig` | Default safe-zone settings: `enabled`, `startTime`, `shrinkDuration`, `minRadius`, `damagePerSec`, `noKillAccelEnabled`, `noKillInterval`, `noKillReduction`. |

---

## 5. Output `TankCommand` and `TankDebugOverlay` Reference

### 5.1 Control Command `TankCommand`

```ts
export interface TankCommand {
  moveX: number;
  moveY: number;
  aimAngle: number;
  fire: boolean;
  debug?: TankDebugOverlay;
}
```

| Field | Type | Range / Constraint | Description |
| :--- | :--- | :--- | :--- |
| `moveX` | `number` | `[-1, 1]` recommended | Desired horizontal movement component (`+` right, `-` left). |
| `moveY` | `number` | `[-1, 1]` recommended | Desired vertical movement component (`+` down, `-` up). **Engine behavior**: If `hypot(moveX, moveY) > 1`, normalized to unit length; magnitudes in `(0, 1)` move at proportional speed (useful for fine micro-dodging); `(0, 0)` or non-finite values (`NaN`/`Infinity`) stop movement. |
| `aimAngle` | `number` | Radians (`rad`) | Desired turret heading. The engine rotates along the shortest angular arc up to `self.effectiveTurretTurnSpeed * obs.dt` per tick. Non-finite values keep the current `turretAngle`. |
| `fire` | `boolean` | `true \| false` | Whether to fire this tick. Only executes when `self.fireCooldown <= 0`, firing **after** this tick's turret rotation. Always verify turret alignment and friendly-fire clearance before setting `true`. |
| `debug` | `TankDebugOverlay` | Optional | Visualizes internal algorithm decisions when pressing `G` in-game; has zero effect on physics simulation. |

### 5.2 Debug Overlay `TankDebugOverlay`

| Field | Type | In-Game Canvas Rendering (`src/render/debugOverlay.ts`) |
| :--- | :--- | :--- |
| `stateLabel` | `string` (optional) | Short state badge below the tank (e.g., `'ENGAGE'`, `'FLANK'`, `'LOOT'`). Highlight colors are built in for `'HOLD_ALLY'` (amber), `'DODGE'` (magenta), and `'BREACH'` (brick red). |
| `path` | `ReadonlyArray<Vec2>` (optional) | Dashed planned path and waypoint dots in team color (e.g., A* route). |
| `aimPoint` | `Vec2` (optional) | Dashed aim line from the tank to a diamond reticle at the predicted aim point (turns yellow when `friendlyFireBlocked` is set). |
| `targetId` | `string` (optional) | Currently locked primary target tank ID (useful for logs and debugging). |
| `dodgeVector` | `Vec2` (optional) | When magnitude `> 0.05`, draws a magenta dodge direction arrow from tank center (scaled by `38px`). |
| `moveVector` | `Vec2` (optional) | Records desired movement vector for custom diagnostics or extended rendering. |
| `friendlyFireBlocked` | `boolean` (optional) | When `true`, draws a prominent yellow `×` warning marker in front of the barrel to show friendly-fire suppression in action. |
| `threatBulletIds` | `ReadonlyArray<string>` (optional) | Array of high-threat bullet IDs; draws red dashed warning lines between each listed bullet and the tank. |

---

## 6. Built-in Utility Library `helpers.ts` API Reference

Developers can import these side-effect-free, DOM-free pure functions directly from `./helpers`:

| Function Signature | Purpose & Parameter Notes |
| :--- | :--- |
| `wrapAngle(a: number): number` | Wraps any angle in radians into `[-π, π]`. |
| `angleDiff(from: number, to: number): number` | Signed shortest angular difference from `from` to `to` (`[-π, π]`). |
| `dist(ax, ay, bx, by): number` | Euclidean distance between two points. |
| `normalize(x, y): Vec2` | Normalizes a vector; safely returns `{ x: 0, y: 0 }` for zero-length input. |
| `isPassableTile(kind: TileKind): boolean` | Returns `true` for tank-passable tiles (`empty` / `road` / `mud`). |
| `isDestructibleTile(kind: TileKind): boolean` | Returns `true` for destructible walls (`brick` / `reinforced`). |
| `isBulletBlockingTile(kind: TileKind): boolean` | Returns `true` for bullet-blocking walls (`brick` / `reinforced` / `steel`; `water` returns `false`). |
| `getTileAt(map, col, row): TileKind` | Safely reads tile kind; returns `'steel'` if out of bounds. |
| `getTileHpAt(map, col, row): number` | Safely reads tile HP; returns `Infinity` if out of bounds. |
| `worldToTile(map, x, y): { col, row }` | Converts world coordinates to clamped grid `(col, row)`. |
| `tileCenter(map, col, row): Vec2` | Returns world pixel center of a given grid tile. |
| `isCircleWalkable(map, x, y, radius): boolean` | Checks whether a circle centered at `(x, y)` with `radius` is completely clear of map bounds and impassable tiles. |
| `raycastBulletWalls(map, x0, y0, x1, y1, bulletRadius = 3): WallRayResult` | Steps every `6px` along a segment with bullet radius against blocking walls (ignoring `water`), returning `{ blocked, hitKind, hitCol, hitRow, hitX, hitY, distance }`. |
| `computeLeadAim(sx, sy, tx, ty, tvx, tvy, bulletSpeed, maxLeadTime = 1.4)` | Analytically solves intercept lead aim for a constant-velocity target, returning `{ x, y, angle, timeToHit }`. |
| `checkFriendlyFireRisk(sx, sy, fireAngle, bulletSpeed, bulletRadius, maxDist, splashRadius, teammates, map, safetyMargin = 9, predictMotion = true)` | Checks direct line-of-fire and terminal splash zone (including current and short-term predicted ally positions) for friendly-fire risk, returning `{ unsafe, blockingAlly, impactX, impactY }`. |
| `findTacticalPath(map, startX, startY, goalX, goalY, tileCost, maxExpanded = 900): Vec2[]` | 8-directional weighted A* with corner-cutting prevention. Custom `tileCost(kind, col, row, hp)` lets Heavy/Demolisher tanks weigh detouring vs. breaching brick walls. If the goal tile is impassable, snap to a nearby walkable tile and raise `maxExpanded` (e.g. `1536`). |

---

## 7. Fairness, Safety Rules, and Automated Evaluation

### 7.1 Competitive Rules & Engine Guarantees
- **Do Not Harm Teammates**: Matches default to `friendlyFire: true` (including the Demolisher's `54px` splash radius). Always run both line-of-fire and splash-zone friendly-fire checks before firing (including when breaching walls).
- **Strictly Fair Physics**: Move speed, turret rotation, reload cooldowns, range, collision, and damage are enforced entirely by the engine; algorithms cannot mutate engine state or access hidden information.
- **Performance Budget**: At 60Hz, keep average per-tank tick time **well below `1.0 ms`** (strong bots typically take `0.05 ~ 0.25 ms`) to prevent frame drops during 30-tank battles at `4x` spectator speed.
- **Exception Isolation**: If `update()` throws, the engine catches it silently, holds movement and fire for that tick, and increments that tank's `thinkErrors` counter (without crashing the match). Always assert `thinkErrors === 0` in tests.

### 7.2 Headless Verification & Benchmarking
After integrating your algorithm, write Vitest headless simulations using `TankBattleEngine` to verify stability and strength:
1. **Unit Checks**: Verify registry registration, friendly-fire suppression (`friendlyFireBlocked === true`), and win rate / low friendly-fire rate vs. `basic-bot` across maps.
2. **Symmetric Multi-Map Evaluation**: Run 5v5 side-swapped matches and multi-team brawls across `crossfire-arena`, `shattered-district`, `twin-canals`, `foundry-labyrinth`, and `iron-core-ring`, evaluating win rate, accuracy, friendly fire, think time, and safe-zone survival.
3. **Pre-Commit Checks**:
   ```bash
   npm test       # Ensure all tests pass with thinkErrors === 0
   npm run build  # Ensure strict TypeScript checks and Vite build succeed
   ```
