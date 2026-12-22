import { useState } from 'preact/hooks';
import type { DailyPoint } from '../api';
import { formatBytes } from '../lib/format';

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function dayLabel(date: string, dense: boolean): string {
  const [y, m, d] = date.split('-').map(Number);
  return dense ? `${m}/${d}` : WEEKDAYS[new Date(y, m - 1, d).getDay()];
}

export function Legend() {
  return (
    <span class="legend">
      <span><i class="swatch proxy" />代理</span>
      <span><i class="swatch direct" />直连</span>
    </span>
  );
}

/** One stacked bar a day: proxied traffic at the bottom, direct on top. */
export function DayBars({ daily, height = 132 }: { daily: DailyPoint[]; height?: number }) {
  const [active, setActive] = useState<number | null>(null);
  const days = daily.slice(-60);
  const rows = days.map((d) => ({
    date: d.date,
    proxied: d.proxied_upload + d.proxied_download,
    direct: d.direct_upload + d.direct_download,
  }));
  const max = Math.max(1, ...rows.map((r) => r.proxied + r.direct));
  const dense = rows.length > 8;
  const every = Math.ceil(rows.length / 10);
  const shown = active === null ? null : rows[active];

  return (
    <div class="bars" onPointerLeave={() => setActive(null)}>
      <p class="bars-readout" aria-live="off">
        {shown ? (
          <>
            {shown.date}，代理 <strong>{formatBytes(shown.proxied)}</strong>，直连 <strong>{formatBytes(shown.direct)}</strong>
          </>
        ) : (
          <>最多的一天 {formatBytes(max)}</>
        )}
      </p>
      <ol class="bars-plot" style={{ height: `${height}px` }}>
        {rows.map((r, i) => (
          <li
            key={r.date}
            tabIndex={0}
            class={active !== null && active !== i ? 'is-dim' : ''}
            aria-label={`${r.date}，代理 ${formatBytes(r.proxied)}，直连 ${formatBytes(r.direct)}`}
            onPointerEnter={() => setActive(i)}
            onFocus={() => setActive(i)}
            onBlur={() => setActive(null)}
          >
            <span class="bar">
              {r.direct > 0 && <i class="direct" style={{ height: `${(r.direct / max) * 100}%` }} />}
              {r.proxied > 0 && <i class="proxy" style={{ height: `${(r.proxied / max) * 100}%` }} />}
            </span>
          </li>
        ))}
      </ol>
      <div class="bars-axis" aria-hidden="true">
        {rows.map((r, i) => (
          <span key={r.date}>{(rows.length - 1 - i) % every === 0 ? dayLabel(r.date, dense) : ''}</span>
        ))}
      </div>
    </div>
  );
}
