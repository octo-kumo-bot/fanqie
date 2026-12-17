import { signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Book, ChapterStatus, Counts } from "../api";
import { t, type Key } from "../i18n";
import { coverPalette, cx } from "../util";
import { IconAlert, IconCheck, IconX } from "./Icons";

// ------------------------------------------------------------------ toasts

export interface Toast {
  id: number;
  kind: "info" | "success" | "error" | "warn";
  text: string;
  detail?: string;
  action?: { label: string; run: () => void };
}
export const toasts = signal<Toast[]>([]);
let toastSeq = 1;

export function toast(kind: Toast["kind"], text: string, opts: Partial<Omit<Toast, "id" | "kind" | "text">> = {}) {
  const id = toastSeq++;
  toasts.value = [...toasts.value.slice(-3), { id, kind, text, ...opts }];
  const ttl = kind === "error" ? 9000 : opts.action ? 7000 : 4200;
  setTimeout(() => dismissToast(id), ttl);
}

export function dismissToast(id: number) {
  toasts.value = toasts.value.filter((x) => x.id !== id);
}

export function Toasts() {
  return (
    <div class="toasts" role="region" aria-label="Notifications">
      <div aria-live="polite" aria-atomic="false">
        {toasts.value.map((x) => (
          <div key={x.id} class={cx("toast", `toast-${x.kind}`)} role={x.kind === "error" ? "alert" : "status"}>
            <span class="toast-icon">
              {x.kind === "error" || x.kind === "warn" ? <IconAlert size={16} /> : <IconCheck size={16} />}
            </span>
            <div class="toast-body">
              <div>{x.text}</div>
              {x.detail ? <div class="toast-detail">{x.detail}</div> : null}
            </div>
            {x.action ? (
              <button
                class="btn btn-ghost btn-sm"
                onClick={() => {
                  x.action!.run();
                  dismissToast(x.id);
                }}
              >
                {x.action.label}
              </button>
            ) : null}
            <button class="icon-btn icon-btn-sm" aria-label={t("close")} onClick={() => dismissToast(x.id)}>
              <IconX size={14} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ dialog

export function Dialog(props: {
  open: boolean;
  onClose: () => void;
  labelledBy: string;
  class?: string;
  children: ComponentChildren;
  dismissable?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { open, onClose } = props;
  useLayoutEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      document.documentElement.classList.add("modal-open");
    } else if (!open && d.open) {
      d.close();
    }
    if (!open) document.documentElement.classList.remove("modal-open");
  }, [open]);
  useEffect(() => () => document.documentElement.classList.remove("modal-open"), []);
  return (
    <dialog
      ref={ref}
      class={cx("dialog", props.class)}
      aria-labelledby={props.labelledBy}
      onCancel={(e) => {
        e.preventDefault();
        if (props.dismissable !== false) onClose();
      }}
      onClick={(e) => {
        // Backdrop click: the dialog element itself receives the event.
        if (e.target === ref.current && props.dismissable !== false) onClose();
      }}
    >
      {open ? <div class="dialog-inner">{props.children}</div> : null}
    </dialog>
  );
}

// ------------------------------------------------------------------ cover

export function Cover(props: { book: Pick<Book, "id" | "title" | "author" | "coverUrl">; size?: "sm" | "md" | "lg"; eager?: boolean }) {
  const { book } = props;
  const [state, setState] = useState<{ url: string | null; failed: boolean; loaded: boolean }>({
    url: book.coverUrl,
    failed: false,
    loaded: false,
  });
  // Reset only when the URL actually changes (cached images may fire onLoad before effects run).
  const cur = state.url === book.coverUrl ? state : { url: book.coverUrl, failed: false, loaded: false };
  const failed = cur.failed;
  const loaded = cur.loaded;
  const setFailed = (v: boolean) => setState({ ...cur, failed: v });
  const setLoaded = (v: boolean) => setState({ ...cur, loaded: v });
  const [c1, c2, ink] = coverPalette(book.id);
  const showImg = !!book.coverUrl && !failed && /^https?:\/\//i.test(book.coverUrl);
  const title = book.title || book.id;
  const style = { "--c1": c1, "--c2": c2, "--ink": ink } as Record<string, string>;
  return (
    <div class={cx("cover", `cover-${props.size ?? "md"}`, loaded && "cover-loaded")} style={style}>
      <div class="cover-art" aria-hidden="true">
        <div class="cover-band" />
        <div class="cover-title">{title.length > 14 ? title.slice(0, 14) + "…" : title}</div>
        <div class="cover-author">{book.author}</div>
        <div class="cover-seal">番</div>
      </div>
      {showImg ? (
        <img
          src={book.coverUrl!}
          alt=""
          loading={props.eager ? "eager" : "lazy"}
          decoding="async"
          referrerpolicy="no-referrer"
          ref={(el) => {
            if (el && el.complete && el.naturalWidth > 0 && !loaded) queueMicrotask(() => setLoaded(true));
          }}
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
        />
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ progress

const SEGMENTS: ChapterStatus[] = ["done", "downloading", "queued", "pending", "failed"];

export function ProgressBar(props: { counts: Counts; thick?: boolean; label?: string }) {
  const { counts } = props;
  const total = Math.max(counts.total, 1);
  return (
    <div
      class={cx("pbar", props.thick && "pbar-thick")}
      role="progressbar"
      aria-label={props.label ?? t("progress")}
      aria-valuemin={0}
      aria-valuemax={counts.total}
      aria-valuenow={counts.done}
      aria-valuetext={t("chaptersShort", { done: counts.done, total: counts.total })}
    >
      {SEGMENTS.map((s) =>
        counts[s] > 0 ? <span key={s} class={`pbar-seg st-${s}`} style={{ width: `${(counts[s] / total) * 100}%` }} /> : null,
      )}
    </div>
  );
}

export function StatusDot(props: { status: ChapterStatus }) {
  return <span class={cx("sdot", `st-${props.status}`)} aria-hidden="true" />;
}

export function Legend(props: { counts: Counts; onPick?: (s: ChapterStatus) => void; active?: ChapterStatus | "all" }) {
  return (
    <ul class="legend">
      {SEGMENTS.map((s) =>
        props.counts[s] > 0 || s === "done" ? (
          <li key={s}>
            <button
              type="button"
              class={cx("legend-item", props.active === s && "is-active")}
              onClick={() => props.onPick?.(s)}
              title={t(`stHelp_${s}` as Key)}
              aria-pressed={props.active === s}
            >
              <StatusDot status={s} />
              <span>{t(`st_${s}` as Key)}</span>
              <b>{props.counts[s]}</b>
            </button>
          </li>
        ) : null,
      )}
    </ul>
  );
}

// ------------------------------------------------------------------ switch

export function Switch(props: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  hint?: string;
  disabled?: boolean;
  id: string;
}) {
  return (
    <label class={cx("switch-row", props.disabled && "is-disabled")} for={props.id}>
      <span class="switch-text">
        <span class="switch-label">{props.label}</span>
        {props.hint ? <span class="switch-hint">{props.hint}</span> : null}
      </span>
      <input
        id={props.id}
        type="checkbox"
        role="switch"
        class="switch"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(e) => props.onChange((e.currentTarget as HTMLInputElement).checked)}
      />
    </label>
  );
}

// ------------------------------------------------------------------ menu

export function Menu(props: {
  label: ComponentChildren;
  ariaLabel?: string;
  buttonClass?: string;
  items: Array<{ label: string; hint?: string; icon?: ComponentChildren; onSelect: () => void; danger?: boolean; disabled?: boolean }>;
  align?: "start" | "end";
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const id = useRef(`menu-${Math.random().toString(36).slice(2, 8)}`).current;

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: Event) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDoc);
    const first = wrap.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])');
    first?.focus();
    return () => document.removeEventListener("pointerdown", onDoc);
  }, [open]);

  const onKey = (e: KeyboardEvent) => {
    const items = Array.from(wrap.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? []);
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.stopPropagation();
      setOpen(false);
      btn.current?.focus();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(i + 1) % items.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(i - 1 + items.length) % items.length]?.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <div class="menu-wrap" ref={wrap} onKeyDown={open ? onKey : undefined}>
      <button
        ref={btn}
        type="button"
        class={props.buttonClass ?? "btn"}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={id}
        aria-label={props.ariaLabel}
        disabled={props.disabled}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {props.label}
      </button>
      {open ? (
        <div class={cx("menu", props.align === "end" && "menu-end")} role="menu" id={id}>
          {props.items.map((it, i) => (
            <button
              key={i}
              type="button"
              role="menuitem"
              class={cx("menu-item", it.danger && "is-danger")}
              disabled={it.disabled}
              onClick={() => {
                setOpen(false);
                btn.current?.focus();
                it.onSelect();
              }}
            >
              {it.icon ? <span class="menu-icon">{it.icon}</span> : null}
              <span class="menu-text">
                <span>{it.label}</span>
                {it.hint ? <small>{it.hint}</small> : null}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function Spinner(props: { size?: number; label?: string }) {
  const s = props.size ?? 16;
  return (
    <span class="spinner" style={{ width: s, height: s }} role={props.label ? "status" : undefined} aria-label={props.label}>
      <span />
    </span>
  );
}

export function Empty(props: { icon?: ComponentChildren; title: string; children?: ComponentChildren }) {
  return (
    <div class="empty">
      {props.icon ? <div class="empty-icon">{props.icon}</div> : null}
      <h2 class="empty-title">{props.title}</h2>
      {props.children}
    </div>
  );
}
