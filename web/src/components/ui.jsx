import { clock } from '../time.js';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api.js';

// ---------- 全局元数据（模板、卡片类型等） ----------
export const MetaContext = createContext(null);
export const useMeta = () => useContext(MetaContext);

// ---------- 提示消息 ----------
const ToastContext = createContext(() => {});
export const useToast = () => useContext(ToastContext);

export function ToastProvider({ children }) {
  const [items, setItems] = useState([]);
  const push = useCallback((msg, type = 'info') => {
    const id = Math.random();
    setItems((x) => [...x, { id, msg: msg instanceof Error ? msg.message : String(msg), type: msg instanceof Error ? 'error' : type }]);
    setTimeout(() => setItems((x) => x.filter((i) => i.id !== id)), type === 'error' || msg instanceof Error ? 6000 : 3000);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toast-wrap" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast ${t.type}`}>
            {t.msg}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

// ---------- 数据加载 ----------
export function useLoad(fn, deps = []) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const seq = useRef(0);
  const reload = useCallback(() => {
    const n = ++seq.current;
    setState((s) => ({ ...s, loading: true }));
    return Promise.resolve()
      .then(fn)
      .then(
        (data) => n === seq.current && setState({ data, error: null, loading: false }),
        (error) => n === seq.current && setState({ data: null, error, loading: false }),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => {
    reload();
  }, [reload]);
  return { ...state, reload, setData: (d) => setState((s) => ({ ...s, data: typeof d === 'function' ? d(s.data) : d })) };
}

// ---------- 弹窗 ----------
const openModals = []; // 叠放的弹窗，Esc 只关闭最上层
export function Modal({ title, children, onClose, footer, wide }) {
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    const me = {};
    openModals.push(me);
    const h = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || openModals.at(-1) !== me) return;
      e.preventDefault();
      close.current?.();
    };
    window.addEventListener('keydown', h);
    return () => {
      openModals.splice(openModals.indexOf(me), 1);
      window.removeEventListener('keydown', h);
    };
  }, []);
  // 渲染到 body：在表单中打开弹窗时，弹窗里的按钮和回车不会提交外层表单
  return createPortal(
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="btn ghost icon" onClick={onClose} aria-label="关闭">
            <Icon name="x" />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/** 简单的确认 / 输入对话框（Promise 形式） */
const DialogContext = createContext(null);
export const useDialog = () => useContext(DialogContext);
export function DialogProvider({ children }) {
  const [d, setD] = useState(null);
  const [val, setVal] = useState('');
  const open = useCallback(
    (opts) =>
      new Promise((resolve) => {
        setVal(opts.defaultValue || '');
        setD({ ...opts, resolve });
      }),
    [],
  );
  const close = (v) => {
    d?.resolve(v);
    setD(null);
  };
  const api_ = { confirm: (message, opts = {}) => open({ kind: 'confirm', message, ...opts }), prompt: (message, opts = {}) => open({ kind: 'prompt', message, ...opts }) };
  return (
    <DialogContext.Provider value={api_}>
      {children}
      {d && (
        <Modal
          title={d.title || (d.kind === 'confirm' ? '确认' : '输入')}
          onClose={() => close(d.kind === 'confirm' ? false : null)}
          footer={
            <>
              <button className="btn" onClick={() => close(d.kind === 'confirm' ? false : null)}>
                取消
              </button>
              <button className={`btn ${d.danger ? 'danger' : 'primary'}`} onClick={() => close(d.kind === 'confirm' ? true : val.trim() || null)} autoFocus={d.kind === 'confirm'}>
                {d.okText || '确定'}
              </button>
            </>
          }
        >
          <div className="stack">
            {d.message && <div>{d.message}</div>}
            {d.kind === 'prompt' && (
              <input className="input" autoFocus value={val} onChange={(e) => setVal(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && close(val.trim() || null)} placeholder={d.placeholder} />
            )}
          </div>
        </Modal>
      )}
    </DialogContext.Provider>
  );
}

// ---------- 图标 ----------
const PATHS = {
  today: 'M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
  book: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5v14zM4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5',
  brain: 'M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18zM12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18z',
  chart: 'M3 3v18h18M7 15l4-4 3 3 5-6',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  graph: 'M5 8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM19 11.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM9 20.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM7.5 6.5l9 2M5.8 8.4l2.4 7.2M17.2 10.8l-6.4 5.4',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  fit: 'M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5',
  x: 'M18 6 6 18M6 6l12 12',
  edit: 'M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z',
  trash: 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6',
  star: 'M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.35-4.35',
  folder: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
  caret: 'M9 18l6-6-6-6',
  play: 'M5 3l14 9-14 9V3z',
  back: 'M19 12H5M12 19l-7-7 7-7',
  link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  image: 'M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2zM8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM21 15l-5-5L5 21',
  sparkle: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9z',
  bell: 'M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0',
  reset: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
  pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
};
export function Icon({ name, size = 16, fill = false, ...p }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={fill ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}>
      <path d={PATHS[name]} />
    </svg>
  );
}

// ---------- 小部件 ----------
export function MasteryPill({ m }) {
  if (!m) return null;
  return (
    <span className={`pill lv-${m.level}`} title={`掌握度 ${Math.round(m.mastery * 100)}%`}>
      {m.level}
      {m.reviewed_cards ? ` ${Math.round(m.mastery * 100)}%` : ''}
    </span>
  );
}

export function Dots({ n, max = 5, label }) {
  return (
    <span className="dots" title={`${label} ${n}/${max}`} aria-label={`${label} ${n}/${max}`}>
      {Array.from({ length: max }, (_, i) => (
        <span key={i} className={i < n ? '' : 'off'}>
          ●
        </span>
      ))}
    </span>
  );
}

export function LevelPick({ value, onChange, labels }) {
  return (
    <div className="level-pick" role="radiogroup">
      {[1, 2, 3, 4, 5].map((n) => (
        <button type="button" key={n} className={value === n ? 'on' : ''} onClick={() => onChange(n)} title={labels?.[n - 1]} role="radio" aria-checked={value === n}>
          {n}
        </button>
      ))}
    </div>
  );
}

export function TagInput({ value, onChange, suggestions = [] }) {
  const [text, setText] = useState('');
  const add = (t) => {
    t = t.trim().replace(/^#/, '');
    if (t && !value.includes(t)) onChange([...value, t]);
    setText('');
  };
  return (
    <div className="input row" style={{ height: 'auto', minHeight: 34, padding: '4px 6px', gap: 4 }}>
      {value.map((t) => (
        <span key={t} className="tag">
          {t}
          <button type="button" onClick={() => onChange(value.filter((x) => x !== t))} aria-label={`移除标签 ${t}`}>
            ×
          </button>
        </span>
      ))}
      <input
        list="tag-suggestions"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
            e.preventDefault();
            add(text);
          } else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1));
        }}
        onBlur={() => text && add(text)}
        placeholder={value.length ? '' : '输入标签后按回车'}
        style={{ border: 0, outline: 0, background: 'none', flex: 1, minWidth: 100, font: 'inherit', color: 'inherit', height: 24 }}
      />
      <datalist id="tag-suggestions">
        {suggestions.map((s) => (
          <option key={s.name} value={s.name} />
        ))}
      </datalist>
    </div>
  );
}

export function DirSelect({ value, onChange, allowNone = true, placeholder = '（未归类）' }) {
  const { data } = useLoad(() => api.get('/directories/flat'), []);
  return (
    <select className="select" value={value ?? ''} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}>
      {allowNone && <option value="">{placeholder}</option>}
      {(data || [])
        .slice()
        .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'))
        .map((d) => (
          <option key={d.id} value={d.id}>
            {d.path}
          </option>
        ))}
    </select>
  );
}

// ---------- 格式化 ----------
export function fmtInterval(ms) {
  const m = ms / 60000;
  if (m < 1) return '<1 分钟';
  if (m < 60) return `${Math.round(m)} 分钟`;
  const h = m / 60;
  if (h < 24) return `${Math.round(h)} 小时`;
  const d = h / 24;
  if (d < 30) return `${Math.round(d)} 天`;
  if (d < 365) return `${Math.round(d / 30 * 10) / 10} 个月`;
  return `${Math.round(d / 365 * 10) / 10} 年`;
}

export function fmtRelative(iso) {
  if (!iso) return '—';
  const diff = new Date(iso) - new Date();
  const abs = Math.abs(diff);
  const s = fmtInterval(abs);
  if (abs < 60000) return '现在';
  return diff > 0 ? `${s}后` : `${s}前`;
}

let displayClock = clock();
export function setDisplayZone(zone) { displayClock = clock(zone); }
export const fmtDate = (iso, withTime = false) => {
  if (!iso) return '—';
  return displayClock.format(new Date(iso)).slice(0, withTime ? 16 : 10);
};

export const pct = (x, d = 0) => `${(x * 100).toFixed(d)}%`;

export function ErrorBox({ error }) {
  if (!error) return null;
  return <div className="alert error">{error.message || String(error)}</div>;
}
