import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { createStore, useStore } from '../lib/store';
import { busy, reloadCore, report, status, toast, updateSubscription } from '../state';

interface Option<T extends string> {
  value: T;
  label: string;
}

/** A row of mutually exclusive choices, built on real radio buttons. */
export function Segmented<T extends string>(props: {
  name: string;
  label: string;
  value: T;
  options: Array<Option<T>>;
  onChange: (value: T) => void;
}) {
  return (
    <fieldset class="segmented">
      <legend class="sr-only">{props.label}</legend>
      {props.options.map((o) => (
        <label key={o.value}>
          <input
            type="radio"
            name={props.name}
            checked={o.value === props.value}
            onChange={() => props.onChange(o.value)}
          />
          <span>{o.label}</span>
        </label>
      ))}
    </fieldset>
  );
}

export function Switch(props: { on: boolean; label: string; showLabel?: boolean; disabled?: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      class="switch"
      aria-checked={props.on}
      aria-label={props.showLabel ? undefined : props.label}
      disabled={props.disabled}
      onClick={props.onToggle}
    >
      <span class="switch-track" />
      {props.showLabel && <span>{props.label}</span>}
    </button>
  );
}

export function Dialog(props: {
  open: boolean;
  label: string;
  class?: string;
  /** False for questions that have to be answered. */
  dismissable?: boolean;
  onClose: () => void;
  children: ComponentChildren;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const dismissable = props.dismissable !== false;
  useEffect(() => {
    const el = ref.current!;
    if (props.open && !el.open) el.showModal();
    else if (!props.open && el.open) el.close();
  }, [props.open]);
  return (
    <dialog
      ref={ref}
      class={`dialog ${props.class ?? ''}`}
      aria-label={props.label}
      {...{ closedby: dismissable ? 'any' : 'none' }}
      onCancel={(ev) => !dismissable && ev.preventDefault()}
      onClose={props.onClose}
      onClick={(ev) => {
        // Browsers without `closedby`: a click that lands on the backdrop closes the dialog.
        if (dismissable && ev.target === ref.current) ref.current?.close();
      }}
    >
      {props.open && <div class="dialog-body">{props.children}</div>}
    </dialog>
  );
}

interface Question {
  title: string;
  detail: string;
  action: string;
  resolve: (yes: boolean) => void;
}
const question = createStore<Question | null>(null);

/** Asks before something that cannot be undone. */
export function confirmAction(title: string, detail: string, action: string): Promise<boolean> {
  question.get()?.resolve(false);
  return new Promise((resolve) => question.set({ title, detail, action, resolve }));
}

export function ConfirmHost() {
  const q = useStore(question);
  const answer = (yes: boolean) => {
    q?.resolve(yes);
    question.set(null);
  };
  return (
    <Dialog open={!!q} label={q?.title ?? '确认'} class="confirm" onClose={() => answer(false)}>
      <h2>{q?.title}</h2>
      <p>{q?.detail}</p>
      <div class="dialog-actions">
        <button type="button" class="btn" autofocus onClick={() => answer(false)}>取消</button>
        <button type="button" class="btn danger solid" onClick={() => answer(true)}>{q?.action}</button>
      </div>
    </Dialog>
  );
}

export function ToastHost() {
  const t = useStore(toast);
  useEffect(() => {
    if (!t) return;
    const timer = setTimeout(() => toast.set(null), t.bad ? 7000 : 3200);
    return () => clearTimeout(timer);
  }, [t]);
  return (
    <div class="toast-host" role="status" aria-live="polite">
      {t && (
        <div key={t.id} class={`toast ${t.bad ? 'bad' : ''}`}>
          {t.text}
        </div>
      )}
    </div>
  );
}

/** Output of the last update, reload or save. */
export function Report() {
  const r = useStore(report);
  if (!r) return null;
  return (
    <div class={`report ${r.ok ? '' : 'bad'}`}>
      <pre>{r.text}</pre>
      <button type="button" class="btn icon-only quiet" aria-label="关闭输出" onClick={() => report.set(null)}>
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}

export function CoreActions() {
  const s = useStore(status);
  const b = useStore(busy);
  return (
    <div class="row">
      <button
        type="button"
        class="btn primary"
        disabled={b !== '' || !s?.update_available}
        title={s && !s.update_available ? '没有配置 update_script' : '拉取最新配置并热重载'}
        onClick={() => updateSubscription()}
      >
        {b === 'update' ? '正在更新…' : '更新订阅'}
      </button>
      <button type="button" class="btn" disabled={b !== ''} onClick={reloadCore}>
        {b === 'reload' ? '正在重载…' : '重载配置'}
      </button>
    </div>
  );
}

export function Empty({ children }: { children: ComponentChildren }) {
  return <p class="empty">{children}</p>;
}
