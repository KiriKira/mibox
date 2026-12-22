import { useState } from 'preact/hooks';
import type { StatsSummary } from '../api';
import { formatBytes, formatCount, formatDuration, splitBytes } from '../lib/format';
import { poll, useLive } from '../lib/live';
import { useStore } from '../lib/store';
import { go } from '../route';
import { setRecording, speed, startSpeed, status } from '../state';
import { CoreActions, Empty, Report, Switch } from '../ui/controls';
import { DayBars, Legend } from '../viz/DayBars';
import { FlowMap } from '../viz/FlowMap';
import { Throughput } from '../viz/Throughput';

function Speed({ label, rate, big }: { label: string; rate: number | undefined; big?: boolean }) {
  const [value, unit] = splitBytes(rate ?? 0);
  return (
    <p class={big ? 'speed big' : 'speed'}>
      <span class="speed-label">{label}</span>
      <span class="speed-value">{rate === undefined ? '–' : value}</span>
      <span class="speed-unit">{unit}/s</span>
    </p>
  );
}

function Headline() {
  const now = useStore(speed).at(-1);
  return (
    <div class="headline">
      <Speed label="下行" rate={now?.down} big />
      <Speed label="上行" rate={now?.up} />
    </div>
  );
}

export function Overview() {
  const s = useStore(status);
  const [week, setWeek] = useState<StatsSummary | null>(null);
  useLive(() => startSpeed(), []);
  useLive(() => poll<StatsSummary>('/api/stats/summary?range=7d', 10000, setWeek), [s?.stats_enabled]);

  const today = week?.daily.at(-1); // the core always ends the list with its own today
  const proxied = today ? today.proxied_upload + today.proxied_download : 0;
  const direct = today ? today.direct_upload + today.direct_download : 0;

  return (
    <>
      <section class="hero" aria-label="实时流向">
        <div class="wrap hero-head">
          <Headline />
          <div class="hero-note">
            <Legend />
            <span>{s ? `${formatCount(s.active_connections)} 个连接` : ''}</span>
          </div>
        </div>
        <FlowMap onPick={(id) => go('connections', id)} />
      </section>

      <div class="wrap stack">
        <Throughput />

        <div class="split">
          <section>
            <header class="section-head">
              <h2>最近七天</h2>
              <Legend />
            </header>
            {week && week.daily.some((d) => d.upload + d.download > 0) ? (
              <DayBars daily={week.daily} />
            ) : (
              <Empty>{week ? '还没有流量记录。' : '正在读取…'}</Empty>
            )}
          </section>

          <section>
            <header class="section-head">
              <h2>今天</h2>
              {s && (
                <Switch
                  on={s.stats_enabled}
                  label={s.stats_enabled ? '正在记录' : '已暂停记录'}
                  showLabel
                  onToggle={() => setRecording(!s.stats_enabled)}
                />
              )}
            </header>
            <dl class="facts">
              <div><dt>代理流量</dt><dd>{formatBytes(proxied)}</dd></div>
              <div><dt>直连流量</dt><dd>{formatBytes(direct)}</dd></div>
              <div><dt>内核内存</dt><dd>{s ? formatBytes(s.memory_inuse) : '–'}</dd></div>
              <div><dt>协程</dt><dd>{s ? formatCount(s.goroutines) : '–'}</dd></div>
              <div><dt>已运行</dt><dd>{s ? formatDuration(s.uptime_seconds) : '–'}</dd></div>
            </dl>
            <CoreActions />
            <Report />
          </section>
        </div>
      </div>
    </>
  );
}
