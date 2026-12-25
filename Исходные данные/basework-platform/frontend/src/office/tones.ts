// Звуковые сигналы Офиса без внешних аудиофайлов (WebAudio).

let ctx: AudioContext | null = null;

function audio(): AudioContext | null {
  if (!ctx) {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    ctx = new Ctx();
  }
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
  return ctx;
}

export function unlockAudio() {
  audio();
}

function beep(freqs: number[], start: number, duration: number, volume = 0.06) {
  const a = audio();
  if (!a) return;
  const t0 = a.currentTime + start;
  const gain = a.createGain();
  gain.gain.setValueAtTime(0, t0);
  gain.gain.linearRampToValueAtTime(volume, t0 + 0.02);
  gain.gain.setValueAtTime(volume, t0 + duration - 0.03);
  gain.gain.linearRampToValueAtTime(0, t0 + duration);
  gain.connect(a.destination);
  for (const f of freqs) {
    const osc = a.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = f;
    osc.connect(gain);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }
}

const PATTERNS = {
  ringback: { period: 5000, play: () => beep([425], 0, 1.0, 0.05) },
  ringtone: {
    period: 2400,
    play: () => {
      beep([660, 880], 0, 0.35, 0.07);
      beep([660, 880], 0.5, 0.35, 0.07);
    },
  },
} as const;

export class Tone {
  private readonly pattern: { period: number; play: () => void };
  private timer: number | null = null;

  constructor(kind: keyof typeof PATTERNS) {
    this.pattern = PATTERNS[kind];
  }

  start() {
    this.stop();
    this.pattern.play();
    this.timer = window.setInterval(this.pattern.play, this.pattern.period);
  }

  stop() {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export function hangupBeep() {
  for (let i = 0; i < 3; i++) beep([425], i * 0.4, 0.2, 0.05);
}
