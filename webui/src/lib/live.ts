// Everything that talks to the router repeatedly goes through here, so nothing keeps
// polling or streaming while nobody is looking at the page.
import { useEffect, useRef, type Inputs } from 'preact/hooks';
import { apiFetch, AuthError, wsUrl } from '../api';

type Stop = () => void;

/** Runs `start` while the page is visible and undoes it while it is hidden. */
export function whileVisible(start: () => Stop): Stop {
  let stop: Stop | null = null;
  const sync = () => {
    if (document.hidden) {
      stop?.();
      stop = null;
    } else if (!stop) {
      stop = start();
    }
  };
  document.addEventListener('visibilitychange', sync);
  sync();
  return () => {
    document.removeEventListener('visibilitychange', sync);
    stop?.();
    stop = null;
  };
}

/** Polls a JSON endpoint. The next request only starts once the previous one is done. */
export function poll<T>(
  path: string,
  intervalMs: number,
  onData: (data: T) => void,
  onError?: (error: Error) => void
): Stop {
  return whileVisible(() => {
    const ctrl = new AbortController();
    let timer = 0;
    const tick = async () => {
      const startedAt = performance.now();
      let wait = intervalMs;
      try {
        const data = await apiFetch<T>(path, { signal: ctrl.signal });
        if (ctrl.signal.aborted) return;
        onData(data);
      } catch (e) {
        if (ctrl.signal.aborted) return;
        if (!(e instanceof AuthError)) onError?.(e as Error);
        wait = Math.max(intervalMs, 3000);
      }
      timer = window.setTimeout(tick, Math.max(200, wait - (performance.now() - startedAt)));
    };
    tick();
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  });
}

/** A WebSocket of JSON messages that reconnects with back-off. */
export function stream<T>(path: string, params: Record<string, string>, onData: (data: T) => void): Stop {
  return whileVisible(() => {
    let socket: WebSocket | null = null;
    let timer = 0;
    let retry = 1000;
    const connect = () => {
      const ws = new WebSocket(wsUrl(path, params));
      socket = ws;
      ws.onmessage = (ev) => {
        retry = 1000;
        let data: T;
        try {
          data = JSON.parse(ev.data) as T;
        } catch {
          return;
        }
        onData(data);
      };
      ws.onclose = () => {
        timer = window.setTimeout(connect, retry);
        retry = Math.min(retry * 2, 15000);
      };
    };
    connect();
    return () => {
      clearTimeout(timer);
      if (socket) {
        socket.onclose = null;
        socket.onmessage = null;
        socket.close();
      }
    };
  });
}

/** Keeps a subscription alive for as long as the component is mounted. */
export function useLive(subscribe: () => Stop | void, inputs: Inputs): void {
  const ref = useRef(subscribe);
  ref.current = subscribe;
  useEffect(() => ref.current() || undefined, inputs);
}
