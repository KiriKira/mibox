import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { formatSpeed } from '../lib/format';
import {
  compareAddress,
  type FlowLayout,
  type FlowRate,
  type FlowSnapshot,
  FlowTracker,
  layoutFlows,
  OTHER,
  Roster,
  type Slot,
} from '../lib/flow';
import { type Device, deviceQuery } from '../lib/devices';
import { poll, useLive } from '../lib/live';
import { useStore } from '../lib/store';
import { deviceName, devices } from '../state';
import { theme } from '../theme';
import { type Focus, FlowScene } from './flowScene';

const EMPTY: FlowLayout = { nodes: [], clients: [], ribbons: [] };

/** Keeps who-is-shown and the counters' baseline between two polls. */
class FlowModel {
  private tracker = new FlowTracker();
  private proxied = new Map<string, boolean>();
  private nodes = new Roster(
    (a, b) => Number(this.proxied.get(b) ?? true) - Number(this.proxied.get(a) ?? true) || a.localeCompare(b, 'zh-CN')
  );
  private clients = new Roster(compareAddress);
  rates: FlowRate[] = [];

  push(snap: FlowSnapshot, names: ReadonlyMap<string, Device>): void {
    const primary = (ip: string) => names.get(ip)?.primary ?? ip;
    this.rates = this.tracker.push(snap).map((r) => ({ ...r, client: primary(r.client) }));
    for (const r of this.rates) this.proxied.set(r.node, r.proxied);
    const sum = (key: 'node' | 'client') => {
      const map = new Map<string, { rate: number; connections: number }>();
      for (const r of this.rates) {
        const e = map.get(r[key]) ?? { rate: 0, connections: 0 };
        e.rate += r.up + r.down;
        e.connections += r.connections;
        map.set(r[key], e);
      }
      return map;
    };
    this.nodes.update(sum('node'), this.tracker.elapsed);
    this.clients.rename(primary);
    this.clients.update(sum('client'), this.tracker.elapsed);
  }

  pick(limit: number): [nodes: string[], clients: string[]] {
    return [this.nodes.pick(limit), this.clients.pick(limit)];
  }
}

export function FlowMap({ onPick }: { onPick: (query: string) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sceneRef = useRef<FlowScene | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const model = useMemo(() => new FlowModel(), []);
  const [layout, setLayout] = useState<FlowLayout | null>(null);
  const [focus, setFocus] = useState<Focus | null>(null);
  const [problem, setProblem] = useState('');
  const names = useStore(devices);
  const currentTheme = useStore(theme);

  const arrange = () => {
    const box = boxRef.current;
    if (!box) return;
    const height = box.clientHeight;
    const limit = Math.max(3, Math.floor(height / 58));
    const [nodes, clients] = model.pick(limit);
    const next = layoutFlows(model.rates, nodes, clients, { height: height - 8, label: 25, gap: 30 });
    setLayout(next);
    sceneRef.current?.show(next);
  };

  useEffect(() => {
    const scene = new FlowScene(canvasRef.current!);
    sceneRef.current = scene;
    const observer = new ResizeObserver(() => model.rates.length > 0 && arrange());
    observer.observe(boxRef.current!);
    return () => {
      observer.disconnect();
      scene.dispose();
      sceneRef.current = null;
    };
  }, []);

  useLive(
    () =>
      poll<FlowSnapshot>(
        '/api/stats/flows',
        1000,
        (snap) => {
          model.push(snap, devices.get());
          setProblem('');
          arrange();
        },
        (e) => setProblem(/404/.test(e.message) ? '内核版本较旧，没有实时流向数据。用 install.sh 更新内核后即可看到。' : '暂时取不到实时流向，正在重试。')
      ),
    []
  );

  useEffect(() => sceneRef.current?.recolor(), [currentTheme]);
  useEffect(() => sceneRef.current?.setFocus(focus), [focus]);

  const { nodes, clients, ribbons } = layout ?? EMPTY;

  /** While something is focused, the names on the other side show their share of it. */
  const rateOf = (slot: Slot, side: 'node' | 'client'): number | null => {
    if (!focus) return slot.up + slot.down;
    let rate = 0;
    let linked = false;
    for (const r of ribbons) {
      if (r[side] !== slot.id) continue;
      if ((focus.node ?? r.node) !== r.node || (focus.client ?? r.client) !== r.client) continue;
      rate += r.up + r.down;
      linked = true;
    }
    return linked ? rate : null;
  };

  const label = (slot: Slot, side: 'node' | 'client') => {
    const other = slot.id === OTHER;
    const name = other
      ? `其他 ${slot.members} ${side === 'node' ? '个出口' : '台设备'}`
      : side === 'client'
      ? deviceName(names, slot.id)
      : slot.id;
    const rate = rateOf(slot, side);
    const here: Focus = side === 'node' ? { node: slot.id } : { client: slot.id };
    const total = `下行 ${formatSpeed(slot.down)}，上行 ${formatSpeed(slot.up)}，${slot.connections} 个连接`;
    return (
      <li
        key={slot.id}
        class={`flow-name ${rate === null ? 'is-dim' : ''} ${slot.up + slot.down < 1 ? 'is-idle' : ''}`}
        style={{ transform: `translateY(${slot.y.toFixed(1)}px)` }}
      >
        <button
          type="button"
          disabled={other}
          onClick={() => onPick(side === 'client' ? deviceQuery(names, slot.id) : slot.id)}
          onMouseEnter={() => setFocus(here)}
          onMouseLeave={() => setFocus(null)}
          onFocus={() => setFocus(here)}
          onBlur={() => setFocus(null)}
          title={`${name}${side === 'client' && name !== slot.id && !other ? `（${slot.id}）` : ''}\n${total}`}
          aria-label={`${name}，${total}${other ? '' : '，查看连接'}`}
        >
          <span class="flow-name-text">{name}</span>
          <span class="flow-name-rate num">{rate ? formatSpeed(rate) : rate === 0 ? '空闲' : ''}</span>
        </button>
      </li>
    );
  };

  const onMove = (ev: PointerEvent) => {
    if (ev.pointerType !== 'mouse') return;
    const rect = canvasRef.current!.getBoundingClientRect();
    const hit = sceneRef.current?.hit((ev.clientX - rect.left) / rect.width, ev.clientY - rect.top) ?? null;
    setFocus((prev) => (prev?.node === hit?.node && prev?.client === hit?.client ? prev : hit));
  };

  return (
    <div class="flow" ref={boxRef}>
      <canvas ref={canvasRef} aria-hidden="true" onPointerMove={onMove} onPointerLeave={() => setFocus(null)} />
      <div class="flow-names">
        <ul aria-label="出口节点">{nodes.map((s) => label(s, 'node'))}</ul>
        <ul aria-label="家里的设备">{clients.map((s) => label(s, 'client'))}</ul>
      </div>
      {layout && ribbons.length === 0 && !problem && (
        <p class="flow-empty">现在没有流量经过内核。随便打开一个网页，这里就会流动起来。</p>
      )}
      {problem && <p class="flow-empty">{problem}</p>}
    </div>
  );
}
