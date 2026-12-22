import type { FlowLayout, Ribbon } from '../lib/flow';
import { calmMotion, createStage, cssColors, type Stage } from './canvas';

export interface Focus {
  node?: string;
  client?: string;
}

interface Stream {
  node: string;
  client: string;
  proxied: boolean;
  up: number;
  down: number;
  y0: number;
  y1: number;
  w: number;
  /** Presence 0–1: streams fade in and out instead of popping. */
  a: number;
  /** Emphasis 0–1, lowered while something else is focused. */
  e: number;
  goal: Ribbon | null;
  /** Distance travelled by the droplets in each direction, in pixels. */
  sDown: number;
  sUp: number;
}

/** Opacity along a droplet's tail, from its end to its head. */
const TAIL = [0.05, 0.12, 0.22, 0.36, 0.56, 0.95];

const ease = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);

/**
 * Height of the stream's centre at x (0–1 of the width). On either side streams run level
 * under the names for the share of the width given by `bank`.
 */
function centre(s: { y0: number; y1: number }, x: number, bank: number): number {
  if (x <= bank) return s.y0;
  if (x >= 1 - bank) return s.y1;
  return s.y0 + (s.y1 - s.y0) * ease((x - bank) / (1 - 2 * bank));
}

/** A fixed pseudo-random number between 0 and 1. */
const scatter = (i: number, salt: number) => {
  const v = Math.sin((i + 1) * salt) * 43758.5453;
  return v - Math.floor(v);
};

const pace = (rate: number) => Math.min(460, 46 + 44 * Math.log2(1 + rate / 24000));

/**
 * The moving part of the flow map. Droplets run left to right for downloads (exit node to
 * device) and right to left for uploads.
 */
export class FlowScene {
  private streams = new Map<string, Stream>();
  private focus: Focus | null = null;
  private stage: Stage;
  private bank = 0.3;
  private colors!: Record<'proxy' | 'direct' | 'proxyGlow' | 'directGlow', string>;

  constructor(canvas: HTMLCanvasElement) {
    this.stage = createStage(canvas, (ctx, w, h, dt) => this.draw(ctx, w, h, dt));
    this.recolor();
  }

  recolor(): void {
    this.colors = cssColors({
      proxy: '--proxy',
      direct: '--direct',
      proxyGlow: '--proxy-glow',
      directGlow: '--direct-glow',
    });
    this.stage.wake();
  }

  show(layout: FlowLayout): void {
    for (const s of this.streams.values()) s.goal = null;
    for (const r of layout.ribbons) {
      let s = this.streams.get(r.id);
      if (!s) {
        s = { ...r, w: 0, a: 0, e: 1, goal: r, sDown: 0, sUp: 0 };
        this.streams.set(r.id, s);
      }
      s.goal = r;
      s.proxied = r.proxied;
      s.up = r.up;
      s.down = r.down;
    }
    this.stage.wake();
  }

  setFocus(focus: Focus | null): void {
    this.focus = focus;
    this.stage.wake();
  }

  /** The stream under a point, with some slack for thin ones. */
  hit(x: number, y: number): Focus | null {
    let best: Stream | null = null;
    let bestGap = 7;
    for (const s of this.streams.values()) {
      if (!s.goal) continue;
      const gap = Math.abs(y - centre(s, x, this.bank)) - s.w / 2;
      if (gap < bestGap) {
        best = s;
        bestGap = gap;
      }
    }
    return best && { node: best.node, client: best.client };
  }

  dispose(): void {
    this.stage.dispose();
  }

  private draw(ctx: CanvasRenderingContext2D, width: number, height: number, dt: number): boolean {
    this.bank = width < 600 ? 0.36 : 0.3;
    const calm = calmMotion.matches;
    const k = calm ? 1 : 1 - Math.exp(-dt / 240);
    const f = this.focus;
    let moving = false;
    const toward = (from: number, to: number) => {
      const next = from + (to - from) * k;
      if (Math.abs(to - next) < 0.02) return to;
      moving = true;
      return next;
    };

    const steps = Math.max(24, Math.min(72, Math.round(width / 16)));
    for (const [id, s] of this.streams) {
      const g = s.goal;
      if (g) {
        s.y0 = toward(s.y0, g.y0);
        s.y1 = toward(s.y1, g.y1);
      }
      s.w = toward(s.w, g ? g.w : 0);
      s.a = toward(s.a, g ? 1 : 0);
      const lit = !f || ((f.node ?? s.node) === s.node && (f.client ?? s.client) === s.client);
      s.e = toward(s.e, lit ? 1 : 0.16);
      if (!g && s.a === 0) {
        this.streams.delete(id);
        continue;
      }
      ctx.fillStyle = s.proxied ? this.colors.proxy : this.colors.direct;
      const idle = s.up + s.down < 1;
      // Two washes over each other: pale edges and a deeper channel, like pigment in water.
      this.band(ctx, s, width, steps, s.w, s.a * s.e * (idle ? 0.34 : 0.26));
      if (s.w > 5) this.band(ctx, s, width, steps, s.w * 0.56, s.a * s.e * 0.2);
    }
    if (calm) return moving;

    // Droplets, collected per colour and opacity so a frame needs only a handful of strokes.
    const batches = new Map<string, Path2D>();
    const batch = (color: string, alpha: number) => {
      const key = `${color}|${alpha.toFixed(2)}`;
      let path = batches.get(key);
      if (!path) batches.set(key, (path = new Path2D()));
      return path;
    };
    for (const s of this.streams.values()) {
      if (!s.goal) continue;
      const total = s.up + s.down;
      if (total < 64) continue;
      moving = true;
      const color = s.proxied ? this.colors.proxyGlow : this.colors.directGlow;
      const dim = s.e > 0.6 ? 1 : 0.2;
      s.sDown += (pace(s.down) * dt) / 1000;
      s.sUp += (pace(s.up) * dt) / 1000;
      const crowd = 2 + s.w * 0.42 * (width / 900);
      this.droplets(s, s.down, s.sDown, 1, crowd, width, (i) => batch(color, TAIL[i] * dim));
      this.droplets(s, s.up, s.sUp, -1, crowd, width, (i) => batch(color, TAIL[i] * dim));
    }
    ctx.lineWidth = 1.7;
    for (const [key, path] of batches) {
      const [color, alpha] = key.split('|');
      ctx.strokeStyle = color;
      ctx.globalAlpha = Number(alpha);
      ctx.stroke(path);
    }
    ctx.globalAlpha = 1;
    return moving;
  }

  private band(ctx: CanvasRenderingContext2D, s: Stream, width: number, steps: number, w: number, alpha: number): void {
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    for (let i = 0; i <= steps; i++) ctx.lineTo((i / steps) * width, centre(s, i / steps, this.bank) - w / 2);
    for (let i = steps; i >= 0; i--) ctx.lineTo((i / steps) * width, centre(s, i / steps, this.bank) + w / 2);
    ctx.fill();
  }

  private droplets(
    s: Stream,
    rate: number,
    travelled: number,
    dir: 1 | -1,
    crowd: number,
    width: number,
    path: (segment: number) => Path2D
  ): void {
    if (rate < 64) return;
    const count = Math.max(1, Math.min(26, Math.round((crowd * rate) / (s.up + s.down))));
    const length = 16 + pace(rate) * 0.17;
    const lap = width + length * 2;
    for (let i = 0; i < count; i++) {
      // Evenly spaced starts, then a scattered lane and pace so no pattern shows. All of it
      // depends on the index alone, so droplets stay put when their number changes.
      const start = ((i + 1) * 0.6180339887) % 1;
      const lane = (scatter(i, 12.9898) - 0.5) * Math.max(0, s.w - 3);
      const along = ((start * lap + travelled * (0.8 + 0.4 * scatter(i, 78.233))) % lap) - length;
      const head = dir === 1 ? along : width - along;
      for (let seg = 0; seg < TAIL.length; seg++) {
        const x0 = head - dir * length * (1 - seg / TAIL.length);
        const x1 = head - dir * length * (1 - (seg + 1) / TAIL.length);
        const p = path(seg);
        p.moveTo(x0, centre(s, x0 / width, this.bank) + lane);
        p.lineTo(x1, centre(s, x1 / width, this.bank) + lane);
      }
    }
  }
}
