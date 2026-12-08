import type { GameEvent } from '../engine/types';

export class SoundManager {
  private ctx: AudioContext | null = null;
  private muted = false;
  private lastFireTime = 0;
  private lastHitTime = 0;

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  toggleMute(): boolean {
    this.muted = !this.muted;
    return this.muted;
  }

  private ensureContext(): AudioContext | null {
    if (this.muted || typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      try {
        this.ctx = new AudioCtx();
      } catch {
        return null;
      }
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  playEvents(events: ReadonlyArray<GameEvent>): void {
    if (this.muted || events.length === 0) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    let playedFire = false;
    let playedHit = false;

    for (const ev of events) {
      switch (ev.type) {
        case 'fire':
          if (!playedFire && now - this.lastFireTime > 0.045) {
            playedFire = true;
            this.lastFireTime = now;
            const pitch =
              ev.tankClass === 'sniper'
                ? 540
                : ev.tankClass === 'heavy' || ev.tankClass === 'demolisher'
                  ? 135
                  : ev.tankClass === 'scout'
                    ? 360
                    : 230;
            this.beep(ctx, pitch, pitch * 0.42, 0.08, 'triangle', 0.045);
          }
          break;
        case 'hit_tank':
          if (!playedHit && now - this.lastHitTime > 0.05) {
            playedHit = true;
            this.lastHitTime = now;
            if (ev.friendlyFire) {
              this.beep(ctx, 210, 150, 0.09, 'sawtooth', 0.06);
            } else {
              this.beep(ctx, ev.shieldBlocked ? 620 : 280, 110, 0.07, 'square', 0.038);
            }
          }
          break;
        case 'explosion':
          this.noiseBurst(ctx, ev.kind === 'tank' ? 0.24 : 0.14, ev.kind === 'tank' ? 0.11 : 0.07);
          break;
        case 'powerup_pickup':
          this.beep(ctx, 520, 880, 0.14, 'sine', 0.07);
          break;
        case 'zone_accelerated':
          this.beep(ctx, 520, 740, 0.12, 'triangle', 0.055);
          break;
        case 'match_end':
          this.beep(ctx, 440, 660, 0.16, 'triangle', 0.08);
          setTimeout(() => {
            if (!this.muted && this.ctx) {
              this.beep(this.ctx, 660, 880, 0.24, 'triangle', 0.08);
            }
          }, 140);
          break;
      }
    }
  }

  private beep(
    ctx: AudioContext,
    startFreq: number,
    endFreq: number,
    duration: number,
    type: OscillatorType,
    volume: number,
  ): void {
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(startFreq, t);
    osc.frequency.exponentialRampToValueAtTime(Math.max(30, endFreq), t + duration);

    gain.gain.setValueAtTime(volume, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t);
    osc.stop(t + duration);
  }

  private noiseBurst(ctx: AudioContext, duration: number, volume: number): void {
    const sampleCount = Math.floor(ctx.sampleRate * duration);
    const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) {
      data[i] = (Math.random() * 2 - 1) * (1 - i / sampleCount);
    }

    const src = ctx.createBufferSource();
    src.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 520;

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(volume, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start();
  }
}
