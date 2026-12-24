import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, qs } from '../api.js';
import { useLoad, useMeta, useToast, useDialog, ErrorBox, Icon, Modal } from './ui.jsx';
import Markdown from './Markdown.jsx';

export const PROVENANCE = { manual: '手动创建', ai: 'AI 生成', rule: '规则匹配' };

/** 数据被 AI 工具、其他窗口等修改时返回值变化（窗口可见时每 5 秒检查一次） */
export function useRevision() {
  const [n, setN] = useState(0);
  useEffect(() => {
    let last = null;
    let stopped = false;
    const check = () => {
      if (document.hidden) return;
      api.get('/graph/revision').then(
        (r) => {
          if (stopped) return;
          if (last !== null && last !== r.revision) setN((x) => x + 1);
          last = r.revision;
        },
        () => {},
      );
    };
    check();
    const t = setInterval(check, 5000);
    document.addEventListener('visibilitychange', check);
    return () => {
      stopped = true;
      clearInterval(t);
      document.removeEventListener('visibilitychange', check);
    };
  }, []);
  return n;
}

/** 搜索并选择一个知识点 */
export function KpPicker({ onPick, exclude = [], placeholder = '搜索知识点…', autoFocus }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const skip = exclude.join(',');
  useEffect(() => {
    if (!q.trim()) return setResults([]);
    let live = true;
    const hidden = new Set(skip.split(',').map(Number));
    const t = setTimeout(() => api.get(`/knowledge${qs({ q, limit: 12 })}`).then((r) => live && setResults(r.items.filter((k) => !hidden.has(k.id)).slice(0, 8)), () => {}), 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, skip]);
  const pick = (k) => {
    onPick({ id: k.id, title: k.title });
    setQ('');
  };
  return (
    <div style={{ position: 'relative' }}>
      <input
        className="input"
        placeholder={placeholder}
        aria-label={placeholder}
        autoFocus={autoFocus}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            if (results[0]) pick(results[0]);
          } else if (e.key === 'Escape' && q) {
            e.stopPropagation();
            setQ('');
          }
        }}
      />
      {results.length > 0 && (
        <div className="card picker-results">
          {results.map((r) => (
            <button type="button" key={r.id} className="kp-item" onClick={() => pick(r)}>
              <div className="t">{r.title}</div>
              <div className="p">{r.directory_path || '未归类'}</div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Endpoint({ label, value, onChange, exclude }) {
  return (
    <div className="field">
      <label>{label}</label>
      {value ? (
        <div className="row">
          <span className="tag">
            {value.title}
            <button type="button" onClick={() => onChange(null)} aria-label={`更换${label}`}>
              ×
            </button>
          </span>
        </div>
      ) : (
        <KpPicker onPick={onChange} exclude={exclude} />
      )}
    </div>
  );
}

/**
 * 新建 / 编辑关系，或修改后接受建议。
 * relation 为已有关系或待确认建议；onDraft 提供时只返回内容、不保存（新建知识点时使用）。
 */
export function RelationModal({ relation, source, onClose, onDone, onDraft }) {
  const toast = useToast();
  const types = useLoad(() => api.get('/graph/types'), []);
  const isSuggestion = relation?.status === 'pending';
  const [f, setF] = useState(() =>
    relation
      ? { source: { id: relation.source_id, title: relation.source_title }, target: { id: relation.target_id, title: relation.target_title }, type: relation.type, explanation: relation.explanation, evidence: relation.evidence }
      : { source: source || null, target: null, type: 'related_to', explanation: '', evidence: '' },
  );
  const [custom, setCustom] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (p) => setF((x) => ({ ...x, ...p }));
  const type = types.data?.find((t) => t.key === f.type);

  const addType = async () => {
    try {
      const t = await api.post('/graph/types', custom);
      await types.reload();
      set({ type: t.key });
      setCustom(null);
    } catch (e) {
      toast(e);
    }
  };
  const save = async () => {
    if (onDraft) return onDraft({ ...f, type_label: type.label });
    setBusy(true);
    const body = { source_id: f.source.id, target_id: f.target.id, type: f.type, explanation: f.explanation, evidence: f.evidence };
    try {
      let r;
      if (isSuggestion) r = await api.post(`/graph/suggestions/${relation.id}/review`, { ...body, decision: 'accept' });
      else if (relation) r = await api.patch(`/graph/relationships/${relation.id}`, { ...body, expected_version: relation.version });
      else r = await api.post('/graph/relationships', body);
      if (r.warnings?.length) toast(new Error(`已保存。${r.warnings.map((w) => w.message).join('；')}`));
      else toast(r.status === 'existing' ? '已存在相同的关系，未重复创建' : '关系已保存');
      onDone(r.relationship);
    } catch (e) {
      toast(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={isSuggestion ? '修改并接受建议' : relation ? '编辑关系' : '添加关系'}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn primary" onClick={save} disabled={busy || !f.source || !f.target || !type || !!custom}>
            {isSuggestion ? '接受' : '保存'}
          </button>
        </>
      }
    >
      <div className="stack">
        <ErrorBox error={types.error} />
        <Endpoint label="源知识点" value={f.source} onChange={(v) => set({ source: v })} exclude={f.target ? [f.target.id] : []} />
        <div className="field">
          <label htmlFor="rel-type">关系类型</label>
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <select id="rel-type" className="select" value={f.type} onChange={(e) => (e.target.value === '+' ? setCustom({ key: '', label: '', inverse_label: '', symmetric: false }) : set({ type: e.target.value }))}>
              {(types.data || []).map((t) => (
                <option key={t.key} value={t.key}>
                  {t.label}
                  {t.description && ` — ${t.description}`}
                </option>
              ))}
              <option value="+">＋ 自定义类型…</option>
            </select>
            <button type="button" className="btn" onClick={() => set({ source: f.target, target: f.source })} title="交换源与目标">
              ⇅ 交换
            </button>
          </div>
        </div>
        {custom && (
          <div className="card card-pad stack" style={{ background: 'var(--surface-2)', boxShadow: 'none' }}>
            <div className="grid grid-2">
              <input className="input" placeholder="名称，如 证明于" aria-label="类型名称" value={custom.label} onChange={(e) => setCustom({ ...custom, label: e.target.value })} />
              <input className="input" placeholder="反向名称，如 用于证明" aria-label="反向名称" disabled={custom.symmetric} value={custom.inverse_label} onChange={(e) => setCustom({ ...custom, inverse_label: e.target.value })} />
              <input className="input" placeholder="英文标识，如 proved_by" aria-label="英文标识" value={custom.key} onChange={(e) => setCustom({ ...custom, key: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} />
              <label className="check">
                <input type="checkbox" checked={custom.symmetric} onChange={(e) => setCustom({ ...custom, symmetric: e.target.checked })} /> 对称（不分方向）
              </label>
            </div>
            <div className="row">
              <button type="button" className="btn sm primary" onClick={addType} disabled={!custom.key || !custom.label.trim()}>
                创建类型
              </button>
              <button type="button" className="btn sm" onClick={() => setCustom(null)}>
                取消
              </button>
            </div>
          </div>
        )}
        <Endpoint label="目标知识点" value={f.target} onChange={(v) => set({ target: v })} exclude={f.source ? [f.source.id] : []} />
        {f.source && f.target && type && (
          <div className="alert info">
            {f.source.title} <b>{type.symmetric ? `↔ ${type.label} ↔` : `— ${type.label} →`}</b> {f.target.title}
          </div>
        )}
        <div className="field">
          <label htmlFor="rel-why">说明（可选，支持 Markdown 和 LaTeX）</label>
          <textarea id="rel-why" className="textarea" rows={3} value={f.explanation} onChange={(e) => set({ explanation: e.target.value })} />
          {/[$*`\\]/.test(f.explanation) && <Markdown className="small">{f.explanation}</Markdown>}
        </div>
        <div className="field">
          <label htmlFor="rel-src">依据或来源（可选）</label>
          <input id="rel-src" className="input" value={f.evidence} onChange={(e) => set({ evidence: e.target.value })} placeholder="教材章节、网址…" />
        </div>
      </div>
    </Modal>
  );
}

/** 删除关系（先确认），成功时返回 true */
export function useDeleteRelation() {
  const toast = useToast();
  const dialog = useDialog();
  return async (r) => {
    if (!(await dialog.confirm(`删除关系"${r.source_title} ${r.type_label} ${r.target_title}"？两端的知识点和复习记录不受影响。`, { title: '删除关系', okText: '删除', danger: true }))) return false;
    try {
      await api.del(`/graph/relationships/${r.id}?expected_version=${r.version}`);
      toast('关系已删除');
      return true;
    } catch (e) {
      toast(e);
      return false;
    }
  };
}

const arrow = (r) => (r.direction === 'symmetric' ? '↔' : r.direction === 'outgoing' ? '→' : '←');
const relText = (r) => (r.direction === 'incoming' ? r.inverse_label : r.type_label);

/** 一条待确认建议 */
export function SuggestionRow({ s, onChanged, checked, onCheck }) {
  const toast = useToast();
  const [edit, setEdit] = useState(false);
  const decide = (decision) =>
    api.post(`/graph/suggestions/${s.id}/review`, { decision }).then((r) => {
      if (r.warnings.length) toast(new Error(r.warnings[0].message));
      onChanged();
    }, toast);
  return (
    <div className="sug-row">
      {onCheck && <input type="checkbox" checked={checked} onChange={(e) => onCheck(e.target.checked)} aria-label={`选择建议 ${s.source_title} ${s.type_label} ${s.target_title}`} />}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div>
          {s.source_title} <b>{s.symmetric ? `↔ ${s.type_label} ↔` : `— ${s.type_label} →`}</b> {s.target_title}
        </div>
        <div className="small faint">
          {PROVENANCE[s.provenance]}
          {s.confidence !== null && ` · 置信度 ${Math.round(s.confidence * 100)}%`}
          {s.evidence && ` · 依据：${s.evidence}`}
        </div>
        {s.explanation && <Markdown className="small">{s.explanation}</Markdown>}
      </div>
      <div className="row" style={{ flexWrap: 'nowrap', gap: 4 }}>
        <button type="button" className="btn sm primary" onClick={() => decide('accept')}>
          接受
        </button>
        <button type="button" className="btn sm" onClick={() => setEdit(true)}>
          修改
        </button>
        <button type="button" className="btn sm" onClick={() => decide('reject')}>
          拒绝
        </button>
      </div>
      {edit && <RelationModal relation={s} onClose={() => setEdit(false)} onDone={() => (setEdit(false), onChanged())} />}
    </div>
  );
}

/** 某个知识点的全部关系与建议：查看、添加、编辑、删除、发现 */
export function RelationsSection({ id, title, onChanged, onOpen, refreshKey = 0 }) {
  const meta = useMeta();
  const toast = useToast();
  const del = useDeleteRelation();
  const load = useLoad(
    () => Promise.all([api.get(`/graph/relationships?item_id=${id}&limit=500`), api.get(`/graph/suggestions?item_id=${id}`)]).then(([r, s]) => ({ relations: r.relationships, suggestions: s.suggestions })),
    [id, refreshKey],
  );
  const [edit, setEdit] = useState(null); // 'new' | 关系
  const [finding, setFinding] = useState(false);
  const changed = () => {
    load.reload();
    onChanged?.();
  };
  const discover = async (use_ai) => {
    setFinding(true);
    try {
      const r = await api.post('/graph/suggestions/generate', { item_id: id, use_ai });
      toast(r.suggestions.length ? `有 ${r.suggestions.length} 条待确认建议` : '没有发现新的关联');
      changed();
    } catch (e) {
      toast(e);
    } finally {
      setFinding(false);
    }
  };
  return (
    <div>
      <div className="row-between" style={{ flexWrap: 'wrap' }}>
        <h3>关联知识点{load.data && ` · ${load.data.relations.length}`}</h3>
        <div className="row" style={{ gap: 4 }}>
          <button type="button" className="btn sm" onClick={() => discover(false)} disabled={finding} title="根据正文提及、标签和相似度查找可能相关的知识点">
            <Icon name="search" size={13} /> 发现关联
          </button>
          {meta.ai.enabled && (
            <button type="button" className="btn sm" onClick={() => discover(true)} disabled={finding}>
              <Icon name="sparkle" size={13} /> {finding ? '分析中…' : 'AI 分析'}
            </button>
          )}
          <button type="button" className="btn sm" onClick={() => setEdit('new')}>
            <Icon name="plus" size={13} /> 添加关系
          </button>
        </div>
      </div>
      <ErrorBox error={load.error} />
      {load.data?.relations.map((r) => (
        <div key={r.id} className="rel-row">
          <span className="rel-kind" title={PROVENANCE[r.provenance]}>
            {arrow(r)} {relText(r)}
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            {onOpen ? (
              <button type="button" className="link" onClick={() => onOpen(r.other_id)}>
                {r.other_title}
              </button>
            ) : (
              <Link to={`/kb/${r.other_id}`}>{r.other_title}</Link>
            )}
            {r.explanation && <Markdown className="small muted">{r.explanation}</Markdown>}
          </div>
          <button type="button" className="btn ghost icon" onClick={() => setEdit(r)} aria-label={`编辑与 ${r.other_title} 的关系`} title="编辑">
            <Icon name="edit" size={14} />
          </button>
          <button type="button" className="btn ghost icon" onClick={async () => (await del(r)) && changed()} aria-label={`删除与 ${r.other_title} 的关系`} title="删除">
            <Icon name="trash" size={14} />
          </button>
        </div>
      ))}
      {load.data && !load.data.relations.length && <div className="faint small" style={{ padding: '6px 0' }}>还没有与其他知识点建立关系</div>}
      {load.data?.suggestions.length > 0 && (
        <div className="sug-box">
          <div className="small muted">待确认的建议</div>
          {load.data.suggestions.map((s) => (
            <SuggestionRow key={s.id} s={s} onChanged={changed} />
          ))}
        </div>
      )}
      {edit && <RelationModal relation={edit === 'new' ? null : edit} source={{ id, title }} onClose={() => setEdit(null)} onDone={() => (setEdit(null), changed())} />}
    </div>
  );
}

/** 新建知识点时暂存的关系，保存知识点后一并创建 */
export function RelationDrafts({ value, onChange, title }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const self = { id: 0, title: title || '当前知识点' };
  return (
    <div className="stack" style={{ gap: 6 }}>
      {value.map((d, i) => (
        <div key={i} className="rel-row">
          <span style={{ flex: 1 }}>
            {d.source.id ? d.source.title : self.title} <b>— {d.type_label} →</b> {d.target.id ? d.target.title : self.title}
          </span>
          <button type="button" className="btn ghost sm" onClick={() => onChange(value.filter((_, j) => j !== i))}>
            移除
          </button>
        </div>
      ))}
      <div>
        <button type="button" className="btn sm" onClick={() => setOpen(true)}>
          <Icon name="link" size={13} /> 添加关系
        </button>
      </div>
      {open && (
        <RelationModal
          source={self}
          onClose={() => setOpen(false)}
          onDraft={(d) => {
            // 必须有一端是正在新建的知识点
            if (d.source.id !== 0 && d.target.id !== 0) return toast(new Error('关系的一端必须是正在新建的知识点'));
            onChange([...value, d]);
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}

/** 全部待确认建议：批量处理，并可为一批已有知识点补充发现 */
export function SuggestionsModal({ scopeIds, onClose, onChanged }) {
  const toast = useToast();
  const meta = useMeta();
  const dialog = useDialog();
  const load = useLoad(() => api.get('/graph/suggestions?limit=200'), []);
  const [sel, setSel] = useState(new Set());
  const [progress, setProgress] = useState(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const list = load.data?.suggestions || [];
  const chosen = list.filter((s) => sel.has(s.id)).map((s) => s.id);
  const refresh = () => {
    load.reload();
    onChanged();
  };
  const decide = async (decision) => {
    try {
      const r = await api.post('/graph/suggestions/review', { ids: chosen, decision });
      const failed = r.results.length - r.processed;
      const cycles = r.results.filter((x) => x.warnings?.length).length;
      const msg = `已${decision === 'accept' ? '接受' : '拒绝'} ${r.processed} 条${failed ? `，${failed} 条失败` : ''}${cycles ? `，其中 ${cycles} 条使前置关系形成循环` : ''}`;
      toast(failed || cycles ? new Error(msg) : msg);
      setSel(new Set());
      refresh();
    } catch (e) {
      toast(e);
    }
  };
  const discover = async (ai = false) => {
    if (ai && !(await dialog.confirm(`将向已配置的 AI 服务发送所选 ${scopeIds.length} 个知识点的内容及候选摘要，每个知识点最多调用一次，可能产生费用。结果需要你确认后才会建立关系。`, {title:'批量分析关联',okText:'开始分析'}))) return;
    const size = ai ? 5 : 50;
    let found = 0;
    try {
      for (let i = 0; i < scopeIds.length && alive.current; i += size) {
        setProgress(`${i} / ${scopeIds.length}`);
        found += (await api.post('/graph/suggestions/generate', { item_ids: scopeIds.slice(i, i + size), limit: 5, use_ai:ai })).suggestions.length;
      }
      toast(found ? '已更新待确认建议' : '没有发现新的关联');
    } catch (e) {
      toast(e);
    } finally {
      setProgress(null);
      refresh();
    }
  };
  return (
    <Modal
      title={`关系建议${load.data ? `（${load.data.total}）` : ''}`}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={() => decide('reject')} disabled={!chosen.length}>
            拒绝所选
          </button>
          <button className="btn primary" onClick={() => decide('accept')} disabled={!chosen.length}>
            接受所选{chosen.length > 0 && `（${chosen.length}）`}
          </button>
        </>
      }
    >
      <div className="row-between" style={{ flexWrap: 'wrap' }}>
        <label className="check">
          <input type="checkbox" checked={list.length > 0 && chosen.length === list.length} onChange={(e) => setSel(new Set(e.target.checked ? list.map((s) => s.id) : []))} /> 全选
        </label>
        <div className="row">
          <span className="small muted">{progress ? '分析中 ' + progress : '选定 ' + scopeIds.length + ' 个知识点'}</span>
          <button className="btn sm" onClick={() => discover()} disabled={!!progress || !scopeIds.length}>本机匹配</button>
          {meta.ai.enabled ? <button className="btn sm primary" onClick={() => discover(true)} disabled={!!progress || !scopeIds.length}>AI 分析</button>
            : <Link to="/settings?tab=ai" onClick={onClose}>配置 AI 服务</Link>}
        </div>
      </div>
      <p className="small muted">上方按选定范围查找，全库待确认建议列在下方。本机匹配依据内容、标签和目录。接受前请核对关系类型和方向。</p>
      <ErrorBox error={load.error} />
      {list.map((s) => (
        <SuggestionRow
          key={s.id}
          s={s}
          onChanged={refresh}
          checked={sel.has(s.id)}
          onCheck={(on) => {
            const n = new Set(sel);
            on ? n.add(s.id) : n.delete(s.id);
            setSel(n);
          }}
        />
      ))}
      {load.data && !list.length && <div className="empty">没有待确认的建议</div>}
      {load.data?.next_cursor && <p className="small faint">仅显示前 200 条，处理后会显示其余建议。</p>}
    </Modal>
  );
}
