/**
 * Tank Team Battle — Official Pluggable Algorithm SDK
 *
 * Every tank control algorithm (built-in or added by future models) implements
 * the `TankAlgorithm` interface from this module and receives an immutable
 * `TankObservation` snapshot every simulation tick (60Hz).
 *
 * Engine guarantees:
 * - Strict physics fairness: move speed, turret turn rate, fire cooldown, range,
 *   and collision are enforced identically for all algorithms and human players.
 * - Fault isolation: exceptions inside `update()` are caught and counted without
 *   crashing the match.
 * - Per-team memory: `teamMemory` is shared ONLY among tanks on the same team
 *   running the same `algorithmId`, enabling fair team coordination.
 */

export type {
  AlgorithmContext,
  AlgorithmMeta,
  BalanceConfig,
  BulletView,
  MapView,
  MatchRulesView,
  PowerUpKind,
  PowerUpView,
  SafeZoneState,
  SelfTankView,
  TankAlgorithm,
  TankClassId,
  TankClassStats,
  TankCommand,
  TankController,
  TankDebugOverlay,
  TankObservation,
  TankView,
  TileKind,
  Vec2,
} from '../engine/types';
