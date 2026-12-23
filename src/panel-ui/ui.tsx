import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  Info,
  Inbox,
  KeyRound,
  Loader2,
  Search,
  XCircle,
} from 'lucide-react';
import { errorMessage } from './api';

// ---- toasts ----
type ToastKind = 'success' | 'error' | 'info';
interface Toast {
  id: number;
  kind: ToastKind;
  msg: string;
}

interface ToastApi {
  success: (msg: string) => void;
  error: (err: unknown) => void;
  info: (msg: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast outside ToastProvider');
  return ctx;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(0);

  const push = useCallback((kind: ToastKind, msg: string) => {
    const id = next.current++;
    setToasts((t) => [...t, { id, kind, msg }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 7000 : 4000);
  }, []);

  const api = useMemo<ToastApi>(
    () => ({
      success: (msg) => push('success', msg),
      info: (msg) => push('info', msg),
      // Takes the error itself, not a string: a caught ApiError already carries the server's
      // message, and re-deriving one at each catch site is how they drift.
      error: (err) => push('error', errorMessage(err)),
    }),
    [push],
  );

  const icon = { success: CheckCircle2, error: XCircle, info: Info };

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => {
          const Icon = icon[t.kind];
          return (
            <div key={t.id} className={`toast toast-${t.kind}`}>
              <Icon size={15} />
              <span className="toast-msg">{t.msg}</span>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

// ---- dialog ----
/**
 * Native <dialog> driven by showModal(). React renders the markup; the browser supplies the
 * focus trap, Escape-to-close, the inert background and top-layer stacking. `onClose` fires
 * for Escape too, so the parent's open-state stays in sync however it was dismissed.
 */
export function Modal({
  title,
  icon,
  onClose,
  children,
  footer,
  wide,
  dismissable = true,
}: {
  title: string;
  icon?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** 'json' is wider still: names, types and values side by side, a few levels deep. */
  wide?: boolean | 'json';
  /** false = backdrop clicks and Escape are both refused; only the footer closes it. */
  dismissable?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const el = ref.current;
    if (el && !el.open) el.showModal();
  }, []);

  return (
    <dialog
      ref={ref}
      className={wide === 'json' ? 'dialog-json' : wide ? 'dialog-wide' : undefined}
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(e) => {
        // Escape's default action CLOSES the dialog. Handing it a no-op onClose does not stop
        // that — it just means React never learns, so the element stays closed and the effect
        // (deps: []) never reopens it. For a non-dismissable modal that is an invisible page
        // and, for the secret modal, a key destroyed by a keystroke. preventDefault is the
        // only thing that actually refuses Escape.
        if (!dismissable) e.preventDefault();
        else onClose();
      }}
      onClick={(e) => {
        // <dialog> counts backdrop clicks as clicks on the element itself; the inner div
        // stops them, so a target of the dialog means the backdrop.
        if (dismissable && e.target === ref.current) onClose();
      }}
    >
      <div className="dialog-head">
        {icon}
        <h2 className="dialog-title" id={titleId}>
          {title}
        </h2>
      </div>
      {children}
      {footer ? <div className="dialog-foot">{footer}</div> : null}
    </dialog>
  );
}

/**
 * A secret the server will never show again.
 *
 * Deliberately awkward to dismiss: no backdrop-close, no Escape-close, and the acknowledgement
 * checkbox gates the only exit. The value exists solely in this component's props — it was
 * never stored, and closing this drops the last copy. That is worth one extra click.
 */
export function SecretModal({
  title,
  label,
  secret,
  note,
  onClose,
}: {
  title: string;
  label: string;
  secret: string;
  note?: ReactNode;
  onClose: () => void;
}) {
  const [ack, setAck] = useState(false);
  return (
    <Modal
      title={title}
      wide
      dismissable={false}
      icon={<KeyRound size={18} style={{ color: 'var(--warn)' }} />}
      onClose={onClose}
      footer={
        <>
          <label className="check">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            I have saved this somewhere safe
          </label>
          <div className="spacer" />
          <button className="btn btn-primary" disabled={!ack} onClick={onClose}>
            Done
          </button>
        </>
      }
    >
      <div className="dialog-body">
        <Alert kind="warn">
          This is shown once and cannot be retrieved later. Copy it now — if you lose it you will have to generate a
          new one.
        </Alert>
        <div className="field">
          <span className="label">{label}</span>
          <div className="secret">
            <code>{secret}</code>
            <CopyButton value={secret} />
          </div>
        </div>
        {note ? <div className="hint">{note}</div> : null}
      </div>
    </Modal>
  );
}

/**
 * Destructive confirmation. `confirmText` turns this into the purge variant: the operator must
 * type the key name back, which is the difference between "are you sure" (a reflex click) and
 * an act that cannot be undone.
 */
/** Whether an outbound integration (Discord webhook, Open Cloud) is landing, from its last attempt. */
export function DeliveryBadge({ status }: { status: { lastAttemptAt: string | null; lastError: string | null } }) {
  if (!status.lastAttemptAt) return <span className="badge badge-muted">untested</span>;
  if (status.lastError) return <span className="badge badge-danger">failing</span>;
  return <span className="badge badge-ok">delivering</span>;
}

export function ConfirmModal({
  title,
  verb = 'Delete',
  danger = true,
  purge = false,
  confirmText,
  busy,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  verb?: string;
  danger?: boolean;
  purge?: boolean;
  confirmText?: string;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const [typed, setTyped] = useState('');
  const armed = confirmText === undefined || typed === confirmText;

  return (
    <Modal
      title={title}
      icon={<AlertTriangle size={18} style={{ color: danger ? 'var(--danger)' : 'var(--warn)' }} />}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className={`btn ${purge ? 'btn-purge' : danger ? 'btn-danger' : 'btn-primary'}`}
            onClick={onConfirm}
            disabled={busy || !armed}
          >
            {busy ? <Spinner size={14} /> : null}
            {verb}
          </button>
        </>
      }
    >
      <div className="dialog-body">
        {children}
        {confirmText !== undefined ? (
          <div className="field">
            <label className="label" htmlFor="confirm-type">
              Type <code className="mono">{confirmText}</code> to confirm
            </label>
            <input
              id="confirm-type"
              className="input mono"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

/** The impact line on a delete: which serials point at the thing being removed. */
export function LinkedSerials({ keys }: { keys: string[] }) {
  if (keys.length === 0) return null;
  return (
    <Alert kind="warn">
      <strong>
        {keys.length} linked serial{keys.length === 1 ? '' : 's'}
      </strong>{' '}
      will be affected:{' '}
      <span className="mono">{keys.join(', ')}</span>
    </Alert>
  );
}

// ---- states ----
export function Spinner({ size = 16 }: { size?: number }) {
  return <Loader2 size={size} className="spin" aria-hidden />;
}

/**
 * Placeholder rows the size of the real ones, so nothing jumps when the data lands. They fade in
 * late: a fast response shows no loading state at all. `spinner` is for waits with no shape yet.
 */
export function LoadingState({ label = 'Loading…', spinner }: { label?: string; spinner?: boolean }) {
  if (spinner) {
    return (
      <div className="state" role="status">
        <Spinner size={20} />
        <div className="state-msg">{label}</div>
      </div>
    );
  }
  return (
    <div className="skeleton" role="status">
      <span className="sr-only">{label}</span>
      {[62, 48, 70, 40, 56].map((w) => (
        <div key={w} className="skeleton-row" aria-hidden>
          <span style={{ width: `${w / 2}%` }} />
          <span style={{ width: `${(100 - w) / 3}%` }} />
          <span style={{ width: '9%' }} />
        </div>
      ))}
    </div>
  );
}

/**
 * The frame around every table. While the table fits, it adds nothing, so the header can stick to
 * the top of the page. When it does not fit, this scrolls sideways inside the card, with the
 * first column pinned — measured, because the content decides the width, not the screen.
 */
export function TableWrap({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  const ref = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);

  useEffect(() => {
    const el = ref.current;
    const table = el?.querySelector('table');
    if (!el || !table) return;
    const measure = () => setOverflow(table.offsetWidth > el.clientWidth + 1);
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(table);
    return () => ro.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      className={`table-wrap${overflow ? ' is-overflowing' : ''}${style?.maxHeight ? ' is-capped' : ''}`}
      style={style}
      // A keyboard needs a way to scroll what a mouse can drag.
      tabIndex={overflow ? 0 : undefined}
      role={overflow ? 'region' : undefined}
      aria-label={overflow ? 'Table, scrolls sideways' : undefined}
    >
      {children}
    </div>
  );
}

/** The browser tab's title, so several open panels can be told apart. */
export function useTitle(title: string | undefined) {
  useEffect(() => {
    if (!title) return;
    document.title = `${title} · GameApi`;
    return () => {
      document.title = 'GameApi Panel';
    };
  }, [title]);
}

export function EmptyState({ title, msg, action }: { title: string; msg?: string; action?: ReactNode }) {
  return (
    <div className="state">
      <Inbox size={24} className="state-icon" aria-hidden />
      <div className="state-title">{title}</div>
      {msg ? <div className="state-msg">{msg}</div> : null}
      {action}
    </div>
  );
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  return (
    <div className="state">
      <AlertTriangle size={24} className="state-icon" aria-hidden />
      <div className="state-title">Could not load this</div>
      <div className="state-msg">{errorMessage(error)}</div>
      {retry ? (
        <button className="btn btn-sm" onClick={retry} type="button">
          Try again
        </button>
      ) : null}
    </div>
  );
}

/**
 * A card whose body starts collapsed: setup guides and example scripts. They are reference
 * material read once, and left open they push the tab's actual data below the fold.
 * `actions` sits outside the toggle, so Copy works without expanding (and a button inside a
 * button is invalid HTML anyway).
 */
export function CollapsibleCard({
  title,
  subtitle,
  icon,
  actions,
  children,
  defaultOpen = false,
}: {
  title: ReactNode;
  /** One line under the title, shown open or closed. */
  subtitle?: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  return (
    <div className="card">
      <div className="card-head">
        <button
          type="button"
          className="card-toggle"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-controls={bodyId}
        >
          <ChevronRight size={15} className="card-chevron" aria-hidden />
          {icon}
          <span className="card-title-wrap">
            <span className="card-title">{title}</span>
            {subtitle ? <span className="card-subtitle">{subtitle}</span> : null}
          </span>
        </button>
        {actions}
      </div>
      {open ? (
        <div id={bodyId} className="card-body stack">
          {children}
        </div>
      ) : null}
    </div>
  );
}

export function Alert({ kind = 'danger', children }: { kind?: 'danger' | 'warn' | 'info'; children: ReactNode }) {
  const Icon = kind === 'info' ? Info : AlertTriangle;
  return (
    <div className={`alert alert-${kind}`} role={kind === 'danger' ? 'alert' : undefined}>
      <Icon size={14} />
      <div>{children}</div>
    </div>
  );
}

// ---- bits ----
export function RoleBadge({ role }: { role: string }) {
  return <span className={`badge badge-${role === 'owner' ? 'owner' : role === 'member' ? 'member' : 'admin'}`}>{role}</span>;
}

export function SearchInput({
  value,
  onChange,
  placeholder = 'Search…',
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <div className="search">
      <Search size={14} />
      <input
        className="input"
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

export function Pager({
  total,
  limit,
  offset,
  onOffset,
}: {
  total: number;
  limit: number;
  offset: number;
  onOffset: (n: number) => void;
}) {
  const from = total === 0 ? 0 : offset + 1;
  const to = Math.min(offset + limit, total);
  return (
    <div className="pager">
      <span>
        {from}–{to} of {total.toLocaleString(LOCALE)}
      </span>
      <div className="row">
        <button className="btn btn-sm" disabled={offset === 0} onClick={() => onOffset(Math.max(0, offset - limit))}>
          Previous
        </button>
        <button className="btn btn-sm" disabled={to >= total} onClick={() => onOffset(offset + limit)}>
          Next
        </button>
      </div>
    </div>
  );
}

/** Copy that degrades honestly: clipboard writes fail under permission policy, and a secret
 *  shown once must never leave the user believing they have it when they do not. */
export function CopyButton({ value, label = 'Copy', iconOnly }: { value: string; label?: string; iconOnly?: boolean }) {
  const [done, setDone] = useState(false);
  const toast = useToast();
  return (
    <button
      type="button"
      className={iconOnly ? 'btn btn-sm btn-icon btn-ghost' : 'btn btn-sm'}
      title={iconOnly ? label : undefined}
      aria-label={iconOnly ? label : undefined}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          toast.error(new Error('Could not copy — select the text and copy it manually.'));
        }
      }}
    >
      {done ? <Check size={13} /> : <Copy size={13} />}
      {iconOnly ? null : done ? 'Copied' : label}
    </button>
  );
}

/** The panel is written in English, so its dates and numbers are too, whatever the browser speaks. */
const LOCALE = 'en-US';

export function relTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '—';
  const secs = Math.round((Date.now() - then) / 1000);
  const table: [number, Intl.RelativeTimeFormatUnit][] = [
    [60, 'second'],
    [3600, 'minute'],
    [86400, 'hour'],
    [2592000, 'day'],
    [31536000, 'month'],
    [Infinity, 'year'],
  ];
  const fmt = new Intl.RelativeTimeFormat(LOCALE, { numeric: 'auto' });
  let prev = 1;
  for (const [limit, unit] of table) {
    if (Math.abs(secs) < limit) return fmt.format(-Math.round(secs / prev), unit);
    prev = limit;
  }
  return '—';
}

export function absTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(LOCALE, { dateStyle: 'medium', timeStyle: 'medium' }) : '';
}

/** Relative in the cell, exact on hover — a list is scanned, an incident is investigated. */
export function TimeCell({ iso }: { iso: string | null | undefined }) {
  return <span title={absTime(iso)}>{relTime(iso)}</span>;
}

export function num(n: number | null | undefined): string {
  return n === null || n === undefined ? '—' : n.toLocaleString(LOCALE);
}

// ---- shared form chrome ----
/** A form in a dialog: error line on top, Cancel + submit in the footer. */
export function FormDialog({
  title,
  submitLabel,
  busy,
  error,
  disabled,
  onSubmit,
  onClose,
  danger,
  wide,
  children,
}: {
  title: string;
  submitLabel: string;
  busy: boolean;
  error: unknown;
  disabled?: boolean;
  onSubmit: (e: FormEvent) => void;
  onClose: () => void;
  danger?: boolean;
  wide?: boolean;
  children: ReactNode;
}) {
  const formId = useId();
  return (
    <Modal
      title={title}
      wide={wide}
      onClose={onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`} type="submit" form={formId} disabled={busy || disabled}>
            {busy ? <Spinner size={14} /> : null}
            {submitLabel}
          </button>
        </>
      }
    >
      <form className="dialog-body" id={formId} onSubmit={onSubmit}>
        {error ? <Alert>{errorMessage(error)}</Alert> : null}
        {children}
      </form>
    </Modal>
  );
}

/** Runs a submit with busy/error state, so each dialog is only its fields. */
export function useSubmit(fn: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, submit };
}

export function IconBtn({
  title,
  onClick,
  danger,
  disabled,
  children,
}: {
  title: string;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`btn btn-sm btn-icon btn-ghost${danger ? ' btn-ghost-danger' : ''}`}
      title={title}
      aria-label={title}
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </button>
  );
}

/** Page title block: optional eyebrow (breadcrumb), title, subtitle and actions on the right. */
export function PageHeader({
  eyebrow,
  title,
  sub,
  actions,
}: {
  eyebrow?: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  actions?: ReactNode;
}) {
  useTitle(typeof title === 'string' ? title : undefined);
  return (
    <div className="page-head">
      <div style={{ minWidth: 0 }}>
        {eyebrow ? <div className="eyebrow">{eyebrow}</div> : null}
        <h1 className="page-title">{title}</h1>
        {sub ? <div className="page-sub">{sub}</div> : null}
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </div>
  );
}

export function StatCard({
  label,
  value,
  icon,
  hint,
  tone = 'accent',
}: {
  label: string;
  value: ReactNode;
  icon?: ReactNode;
  hint?: ReactNode;
  tone?: 'accent' | 'ok' | 'warn' | 'violet' | 'muted';
}) {
  return (
    <div className="stat">
      <div className="stat-top">
        <div className="stat-label">{label}</div>
        {icon ? <span className={`stat-icon stat-icon-${tone}`}>{icon}</span> : null}
      </div>
      <div className="stat-value">{value}</div>
      {hint ? <div className="stat-hint">{hint}</div> : null}
    </div>
  );
}

/** A permission or scope string as a compact chip. */
export function PermChip({ p }: { p: string }) {
  return <span className={`chip${p === '*' ? ' chip-accent' : ''}`}>{p === '*' ? 'everything' : p}</span>;
}

/** One block of a settings page: what it is on the left, the controls on the right. */
export function SettingsSection({ title, about, children }: { title: string; about?: ReactNode; children: ReactNode }) {
  return (
    <section className="settings-section">
      <div>
        <h2 className="settings-title">{title}</h2>
        {about ? <p className="settings-about">{about}</p> : null}
      </div>
      <div className="stack">{children}</div>
    </section>
  );
}
