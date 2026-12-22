export interface Stage {
  /** Ask for another frame. */
  wake(): void;
  dispose(): void;
}

/**
 * Drives a canvas: sharp on any display, sized by CSS, and drawing only while it is on
 * screen and `draw` says there is still something moving.
 */
export function createStage(
  canvas: HTMLCanvasElement,
  draw: (ctx: CanvasRenderingContext2D, width: number, height: number, dt: number, now: number) => boolean
): Stage {
  const ctx = canvas.getContext('2d')!;
  let raf = 0;
  let last = 0;
  let onScreen = true;
  let width = 0;
  let height = 0;

  const frame = (now: number) => {
    raf = 0;
    if (!width || !height) return;
    const dt = last ? Math.min(now - last, 64) : 16;
    last = now;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(width * dpr);
    const h = Math.round(height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (draw(ctx, width, height, dt, now)) wake();
    else last = 0;
  };
  const wake = () => {
    if (!raf && onScreen) raf = requestAnimationFrame(frame);
  };

  const resize = new ResizeObserver(([entry]) => {
    ({ width, height } = entry.contentRect);
    wake();
  });
  resize.observe(canvas);
  const seen = new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting;
    if (onScreen) wake();
    else {
      cancelAnimationFrame(raf);
      raf = 0;
      last = 0;
    }
  });
  seen.observe(canvas);

  return {
    wake,
    dispose() {
      cancelAnimationFrame(raf);
      resize.disconnect();
      seen.disconnect();
    },
  };
}

export const calmMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

export function cssColors<K extends string>(names: Record<K, string>): Record<K, string> {
  const style = getComputedStyle(document.documentElement);
  const out = {} as Record<K, string>;
  for (const key in names) out[key] = style.getPropertyValue(names[key]).trim();
  return out;
}
