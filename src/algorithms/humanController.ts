import type { TankAlgorithm, TankCommand, TankController, TankObservation } from './sdk';

export interface HumanInputSnapshot {
  up: boolean;
  down: boolean;
  left: boolean;
  right: boolean;
  fire: boolean;
  mouseWorldX: number;
  mouseWorldY: number;
  hasMouseTarget: boolean;
}

/**
 * Shared live input bridge written by the browser input handler and read by the
 * human tank controller. At most one human tank exists per match.
 */
export const humanInputState: HumanInputSnapshot = {
  up: false,
  down: false,
  left: false,
  right: false,
  fire: false,
  mouseWorldX: 0,
  mouseWorldY: 0,
  hasMouseTarget: false,
};

export function resetHumanInput(): void {
  humanInputState.up = false;
  humanInputState.down = false;
  humanInputState.left = false;
  humanInputState.right = false;
  humanInputState.fire = false;
}

class HumanTankController implements TankController {
  update(obs: TankObservation): TankCommand {
    let moveX = 0;
    let moveY = 0;
    if (humanInputState.left) moveX -= 1;
    if (humanInputState.right) moveX += 1;
    if (humanInputState.up) moveY -= 1;
    if (humanInputState.down) moveY += 1;

    const aimAngle = humanInputState.hasMouseTarget
      ? Math.atan2(
          humanInputState.mouseWorldY - obs.self.y,
          humanInputState.mouseWorldX - obs.self.x,
        )
      : obs.self.turretAngle;

    return {
      moveX,
      moveY,
      aimAngle,
      fire: humanInputState.fire,
      debug: {
        stateLabel: 'PLAYER',
        aimPoint: humanInputState.hasMouseTarget
          ? { x: humanInputState.mouseWorldX, y: humanInputState.mouseWorldY }
          : undefined,
        moveVector: { x: moveX, y: moveY },
      },
    };
  }
}

export const humanAlgorithm: TankAlgorithm = {
  meta: {
    id: 'human',
    name: '玩家操控',
    shortLabel: 'YOU',
    version: '1.0.0',
    author: 'Human',
    description: '单人人类玩家控制（全场限 1 辆）：WASD/方向键 360° 移动 + 鼠标 360° 瞄准 + 左键/空格开火。',
    badgeColor: '#f8fafc',
    isHuman: true,
  },
  createController() {
    return new HumanTankController();
  },
};
