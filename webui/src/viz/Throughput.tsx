import { useEffect, useRef, useState } from 'preact/hooks';
import { formatSpeed } from '../lib/format';
import { useStore } from '../lib/store';
import { speed, SPEED_WINDOW, type SpeedSample } from '../state';
import { theme } from '../theme';
import { calmMotion, createStage, cssColors, type Stage } from './canvas';

/** Rounds up to 1, 2 or 5 times a power of 1024/10, so grid labels stay readable. */
function niceCeil(value: number): number {
  const base = 1024 ** Math.floor(Math.log(Math.max(value, 1)) / Math.log(1024));
  const n = value / base;
  for (const step of [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000]) if (n <= step) return step * base;
  return 1024 * base;
}

interface Hover {
  x: number;
  sample: SpeedSample;
  ago: number;
}

/** Two minutes of throughput: downloads above the waterline, uploads below it. */
export function Throughput() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<Stage | null>(null);
  const samplesRef = useRef<SpeedSample[]>(speed.get());
  const pointerRef = useRef<number | null>(null);
  const [hover, setHover] = useState<Hover | null>(null);
  const currentTheme = useStore(theme);

  // Drawn one second behind, so new samples slide in from the edge rather than pop up.
  const timeAt = (now: number) => {
    const last = samplesRef.current.at(-1);
    return last ? Math.min(now - 1000, last.at) : now;
  };

  useEffect(() => {
    const colors = cssColors({ ink: '--stream', line: '--line', text: '--ink-3', bg: '--ground' });
    let top = 0;
    let bottom = 0;
    const stage = createStage(canvasRef.current!, (ctx, width, height, dt, now) => {
      const samples = samplesRef.current;
      const end = timeAt(now);
      const px = width / (SPEED_WINDOW * 1000);
      const xOf = (at: number) => width - (end - at) * px;
      let maxUp = 0;
      let maxDown = 0;
      for (const s of samples) {
        maxUp = Math.max(maxUp, s.up);
        maxDown = Math.max(maxDown, s.down);
      }
      // One scale for both directions: equal heights mean equal speeds.
      const goalTop = niceCeil(Math.max(maxDown, 64 * 1024));
      const goalBottom = Math.max(maxUp * 1.15, goalTop * 0.16);
      const k = calmMotion.matches || !top ? 1 : 1 - Math.exp(-dt / 260);
      top += (goalTop - top) * k;
      bottom += (goalBottom - bottom) * k;
      const settling = Math.abs(goalTop - top) > goalTop * 0.004 || Math.abs(goalBottom - bottom) > goalTop * 0.004;

      const head = 16;
      const scale = (height - head - 2) / (top + bottom);
      const zero = head + top * scale;

      ctx.lineWidth = 1;
      ctx.strokeStyle = colors.line;
      ctx.fillStyle = colors.text;
      ctx.font = '12px "Sofia Sans Semi Condensed", system-ui, sans-serif';
      ctx.textBaseline = 'bottom';
      for (const part of [1, 0.5]) {
        const y = Math.round(zero - goalTop * part * scale) + 0.5;
        if (y < head - 1) continue;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
        ctx.fillText(formatSpeed(goalTop * part).replace(/\.0+(?= )/, ''), 0, y - 2);
      }

      if (samples.length > 1) {
        const curve = (key: 'up' | 'down', sign: 1 | -1) => {
          const path = new Path2D();
          let x = xOf(samples[0].at);
          let y = zero - sign * samples[0][key] * scale;
          path.moveTo(x, y);
          for (let i = 1; i < samples.length; i++) {
            const nx = xOf(samples[i].at);
            const ny = zero - sign * samples[i][key] * scale;
            const mid = (x + nx) / 2;
            path.bezierCurveTo(mid, y, mid, ny, nx, ny);
            x = nx;
            y = ny;
          }
          return path;
        };
        ctx.fillStyle = colors.ink;
        ctx.strokeStyle = colors.ink;
        for (const [key, sign, alpha] of [['down', 1, 0.2], ['up', -1, 0.1]] as const) {
          const line = curve(key, sign);
          const area = new Path2D(line);
          area.lineTo(xOf(samples[samples.length - 1].at), zero);
          area.lineTo(xOf(samples[0].at), zero);
          ctx.globalAlpha = alpha;
          ctx.fill(area);
          ctx.globalAlpha = key === 'down' ? 1 : 0.62;
          ctx.lineWidth = key === 'down' ? 2 : 1.5;
          ctx.lineJoin = 'round';
          ctx.stroke(line);
        }
        ctx.globalAlpha = 1;
      }
      ctx.strokeStyle = colors.text;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, Math.round(zero) + 0.5);
      ctx.lineTo(width, Math.round(zero) + 0.5);
      ctx.stroke();

      if (pointerRef.current !== null && samples.length) {
        const at = end - (width - pointerRef.current) / px;
        const near = samples.reduce((a, b) => (Math.abs(b.at - at) < Math.abs(a.at - at) ? b : a));
        const x = Math.max(0, Math.min(width, xOf(near.at)));
        ctx.beginPath();
        ctx.moveTo(x, head);
        ctx.lineTo(x, height);
        ctx.stroke();
        for (const y of [zero - near.down * scale, zero + near.up * scale]) {
          ctx.beginPath();
          ctx.arc(x, y, 4, 0, Math.PI * 2);
          ctx.fillStyle = colors.ink;
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = colors.bg;
          ctx.stroke();
        }
        setHover((prev) =>
          prev && prev.sample === near && Math.abs(prev.x - x) < 0.5
            ? prev
            : { x, sample: near, ago: Math.round((now - near.at) / 1000) }
        );
      }
      const last = samples.at(-1);
      return !calmMotion.matches && (settling || (!!last && now - 1000 < last.at));
    });
    stageRef.current = stage;
    const unsubscribe = speed.subscribe((samples) => {
      samplesRef.current = samples;
      stage.wake();
    });
    return () => {
      unsubscribe();
      stage.dispose();
    };
  }, [currentTheme]);

  return (
    <figure class="throughput">
      <figcaption>
        <h2>最近两分钟</h2>
        <span class="muted">水线以上是下行，以下是上行</span>
      </figcaption>
      <div class="throughput-plot">
        <canvas
          ref={canvasRef}
          role="img"
          aria-label="最近两分钟的下行与上行速度"
          onPointerMove={(ev) => {
            pointerRef.current = ev.offsetX;
            stageRef.current?.wake();
          }}
          onPointerLeave={() => {
            pointerRef.current = null;
            setHover(null);
            stageRef.current?.wake();
          }}
        />
        {hover && (
          <div class="tip" style={{ left: `${hover.x}px` }} data-flip={hover.x > (canvasRef.current?.clientWidth ?? 0) / 2}>
            <strong>{formatSpeed(hover.sample.down)}</strong> 下行
            <br />
            <strong>{formatSpeed(hover.sample.up)}</strong> 上行
            <br />
            <span class="muted">{hover.ago} 秒前</span>
          </div>
        )}
      </div>
    </figure>
  );
}
