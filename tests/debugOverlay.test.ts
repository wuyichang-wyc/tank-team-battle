import { describe, expect, it } from 'vitest';
import { resolveDebugStateBadge } from '../src/render/debugOverlay';

describe('resolveDebugStateBadge', () => {
  it('translates single English state labels to Chinese with proper highlight tones', () => {
    expect(resolveDebugStateBadge('ZONE')).toEqual({ text: '进圈', tone: 'default' });
    expect(resolveDebugStateBadge('DODGE')).toEqual({ text: '躲避来弹', tone: 'dodge' });
    expect(resolveDebugStateBadge('EVADE')).toEqual({ text: '躲避来弹', tone: 'dodge' });
    expect(resolveDebugStateBadge('HOLD_ALLY')).toEqual({ text: '防误伤停火', tone: 'hold_ally' });
    expect(resolveDebugStateBadge('BREACH')).toEqual({ text: '破墙开路', tone: 'breach' });
    expect(resolveDebugStateBadge('PLAYER')).toEqual({ text: '玩家操控', tone: 'default' });
  });

  it('translates composite MODE:ACTION labels and deduplicates identical parts', () => {
    expect(resolveDebugStateBadge('VULTURE:DODGE')).toEqual({
      text: '收割·躲避来弹',
      tone: 'dodge',
    });
    expect(resolveDebugStateBadge('PUSH:BREACH')).toEqual({
      text: '强推·破墙开路',
      tone: 'breach',
    });
    expect(resolveDebugStateBadge('HOLD_FFA:SIDESTEP_FF')).toEqual({
      text: '混战稳守·防误伤让线',
      tone: 'hold_ally',
    });
    expect(resolveDebugStateBadge('ZONE:ZONE_IN')).toEqual({
      text: '进圈',
      tone: 'default',
    });
  });

  it('preserves Chinese labels and resolves highlight tones properly', () => {
    expect(resolveDebugStateBadge('躲避来弹')).toEqual({ text: '躲避来弹', tone: 'dodge' });
    expect(resolveDebugStateBadge('避开队友射线')).toEqual({
      text: '避开队友射线',
      tone: 'hold_ally',
    });
    expect(resolveDebugStateBadge('清理砖墙')).toEqual({ text: '清理砖墙', tone: 'breach' });
    expect(resolveDebugStateBadge('向安全区转移')).toEqual({
      text: '向安全区转移',
      tone: 'default',
    });
  });

  it('elevates default tone to hold_ally when friendlyFireBlocked is true', () => {
    expect(resolveDebugStateBadge('ENGAGE', { friendlyFireBlocked: true })).toEqual({
      text: '交火',
      tone: 'hold_ally',
    });
    expect(resolveDebugStateBadge('VULTURE:DODGE', { friendlyFireBlocked: true })).toEqual({
      text: '收割·躲避来弹',
      tone: 'dodge',
    });
  });
});
