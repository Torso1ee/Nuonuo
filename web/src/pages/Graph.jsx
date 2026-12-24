import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api.js';
import { useLoad, useMeta, useToast, DirSelect, ErrorBox, Icon, MasteryPill, fmtDate, fmtRelative } from '../components/ui.jsx';
import GraphCanvas from '../components/GraphCanvas.jsx';
import StudyMap from './StudyMap.jsx';
import Markdown from '../components/Markdown.jsx';
import { KpPicker, PROVENANCE, RelationModal, RelationsSection, SuggestionRow, SuggestionsModal, useDeleteRelation, useRevision } from '../components/Relations.jsx';
import { LEVELS, LEVEL_FILL, buildView, dirName, shapePath } from '../lib/graphView.js';

const PAGE = 200;
const EMPTY = { nodes: [], edges: [], suggestions: [] };
const toggle = (set, v) => {
  const n = new Set(set);
  n.has(v) ? n.delete(v) : n.add(v);
  return n;
};

/** 载入图谱：局部视图为某个知识点的邻域，否则按筛选条件逐页载入 */
async function loadGraph({ center, depth, expanded, pages, filters }) {
  if (center) {
    const g = await api.get(`/graph/neighbors/${center}${qs({ depth, types: filters.types, expand: expanded.join(','), limit: 300, include_suggestions: true })}`);
    return { ...g, total: g.nodes.length, more: false };
  }
  const out = { nodes: [], edges: [], suggestions: [], total: 0, more: false, edges_truncated: false };
  let cursor = 0;
  for (let i = 0; i < pages && cursor !== null; i++) {
    const g = await api.get(`/graph${qs({ ...filters, cursor, limit: PAGE, include_suggestions: true })}`);
    out.nodes.push(...g.nodes);
    out.edges.push(...g.edges);
    out.suggestions.push(...g.suggestions);
    out.total = g.total_nodes;
    out.edges_truncated ||= g.edges_truncated;
    cursor = g.next_cursor;
  }
  out.more = cursor !== null;
  return out;
}

export default function Graph() {
  const [sp] = useSearchParams();
  const center = Number(sp.get('center'));
  if (!center && sp.get('view') !== 'global' && !sp.has('dir') && !sp.has('tag')) {
    return <StudyMap weak={sp.get('view') === 'weak'} />;
  }
  return <Network key={center || 'global'} />;
}

function Network() {
  const [sp, setSp] = useSearchParams();
  const meta = useMeta();
  const canvas = useRef(null);
  const revision = useRevision();

  const center = Number(sp.get('center')) || null;
  const depth = Number(sp.get('depth')) || 1;
  const dir = sp.get('dir') || '';
  const tag = sp.get('tag') || '';
  const [types, setTypes] = useState(new Set());
  const [levels, setLevels] = useState(new Set());
  const [status, setStatus] = useState('');
  const [pages, setPages] = useState(1);
  const [expanded, setExpanded] = useState([]);
  const [collapsed, setCollapsed] = useState(new Set());
  const [showSug, setShowSug] = useState(true);
  const [list, setList] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [selected, setSelected] = useState(center ? {kind:'node',id:center} : null);
  const [modal, setModal] = useState(null); // 'new' | 'suggestions'

  const tags = useLoad(() => api.get('/tags'), [revision]);
  const relTypes = useLoad(() => api.get('/graph/types'), [revision]);
  const filters = { directory_id: dir, tag, types: [...types].join(','), levels: [...levels].join(','), review_status: status };
  const viewKey = JSON.stringify([center, center ? depth : 0, center ? filters.types : filters]);
  const graph = useLoad(() => loadGraph({ center, depth, expanded, pages, filters }).then((g) => ({ ...g, key: viewKey })), [viewKey, pages, expanded, revision]);
  const raw = graph.data || EMPTY;

  // 局部视图的其他筛选在本地进行，中心知识点始终保留
  const data = useMemo(() => {
    if (!center) return raw;
    const ok = (n) =>
      n.id === center ||
      ((!levels.size || levels.has(n.mastery.level)) &&
        (!tag || n.tags.includes(tag)) &&
        (status !== 'due' || n.mastery.due_cards > 0) &&
        (status !== 'new' || n.mastery.new_cards > 0) &&
        (status !== 'reviewed' || n.mastery.reviewed_cards > 0) &&
        (status !== 'none' || n.mastery.cards === 0));
    return { ...raw, nodes: raw.nodes.filter(ok) };
  }, [raw, center, levels, tag, status]);
  const view = useMemo(() => buildView(data, collapsed, showSug), [data, collapsed, showSug]);
  const dirs = useMemo(() => {
    const m = new Map();
    for (const n of data.nodes) m.set(dirName(n), (m.get(dirName(n)) || 0) + 1);
    return [...m].sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'));
  }, [data]);

  const setParams = (patch) => {
    const n = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(patch)) v ? n.set(k, String(v)) : n.delete(k);
    setSp(n);
    setPages(1);
    setExpanded([]);
  };
  const openLocal = (id) => {
    setSelected({ kind: 'node', id });
    setCollapsed(new Set());
    setParams({ center: id });
  };
  /** 定位到知识点：已在图中则居中，否则打开它的局部视图 */
  const locate = (id) => {
    const n = data.nodes.find((x) => x.id === id);
    if (!n) return openLocal(id);
    setSelected({ kind: 'node', id });
    if (collapsed.has(dirName(n))) {
      setCollapsed(toggle(collapsed, dirName(n)));
      setTimeout(() => canvas.current?.focus(id), 50);
    } else canvas.current?.focus(id);
  };
  const selectNode = (n) => {
    if (n?.group) setCollapsed(toggle(collapsed, n.directory_path));
    else setSelected(n ? { kind: 'node', id: n.id } : null);
  };
  const selectEdge = (e) => setSelected({ kind: 'edge', key: e.key, id: e.rel.id, suggested: e.suggested });
  const edge = selected?.kind === 'edge' && (selected.suggested ? raw.suggestions : raw.edges).find((e) => e.id === selected.id);
  const centerNode = center && raw.nodes.find((n) => n.id === center);
  const activeFilters = types.size + levels.size + (status ? 1 : 0) + (tag ? 1 : 0) + (!center && dir ? 1 : 0);

  return (
    <div className={`graph-page ${selected ? 'has-panel' : ''}`}>
      <header className="graph-bar">
        <Link className="btn sm" to="/graph"><Icon name="back" size={14}/>知识地图</Link>
        <h1>{center ? '局部关联' : '全局图谱'}</h1>
        <div style={{ width: 230 }}>
          <KpPicker onPick={(k) => locate(k.id)} placeholder="搜索并定位知识点…" />
        </div>
        {center ? (
          <div className="row">
            <span className="tag">
              以「{centerNode?.title || '…'}」为中心
              <button onClick={() => setParams({ center: null, depth: null, view:'global' })} aria-label="返回全局图谱">
                ×
              </button>
            </span>
            <select className="select" style={{ width: 'auto' }} value={depth} onChange={(e) => setParams({ depth: e.target.value === '1' ? null : e.target.value })} aria-label="邻域层数">
              {[1, 2, 3, 4, 5].map((d) => (
                <option key={d} value={d}>
                  {d} 层
                </option>
              ))}
            </select>
          </div>
        ) : (
          <div style={{ width: 190 }}>
            <DirSelect value={Number(dir) || null} onChange={(v) => setParams({ dir: v })} placeholder="全部目录" />
          </div>
        )}
        <button className={`btn ${activeFilters ? 'on' : ''}`} onClick={() => setFiltersOpen(!filtersOpen)} aria-expanded={filtersOpen}>
          筛选{activeFilters > 0 && ` · ${activeFilters}`}
        </button>
        <span className="spacer" />
        <button className="btn" onClick={() => setModal('suggestions')}>
          关系建议{raw.suggestions?.length > 0 && <span className="badge-count">{raw.suggestions.length}</span>}
        </button>
        <button className="btn" onClick={() => setModal('new')}>
          <Icon name="plus" size={14} /> 添加关系
        </button>
        <div className="seg" role="group" aria-label="视图">
          <button className={list ? '' : 'on'} aria-pressed={!list} onClick={() => setList(false)}>
            图形
          </button>
          <button className={list ? 'on' : ''} aria-pressed={list} onClick={() => setList(true)}>
            列表
          </button>
        </div>
      </header>

      {filtersOpen && (
        <div className="graph-filters">
          <fieldset>
            <legend>关系类型</legend>
            {(relTypes.data || []).map((t) => (
              <label key={t.key} className="check">
                <input type="checkbox" checked={types.has(t.key)} onChange={() => setTypes(toggle(types, t.key))} /> {t.label}
                <span className="faint">{t.count}</span>
              </label>
            ))}
          </fieldset>
          <fieldset>
            <legend>掌握等级</legend>
            {LEVELS.map((l) => (
              <label key={l} className="check">
                <input type="checkbox" checked={levels.has(l)} onChange={() => setLevels(toggle(levels, l))} /> {l}
              </label>
            ))}
          </fieldset>
          <fieldset>
            <legend>复习状态与标签</legend>
            <select className="select" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="复习状态">
              <option value="">全部复习状态</option>
              <option value="due">有到期卡片</option>
              <option value="new">有未学卡片</option>
              <option value="reviewed">已复习过</option>
              <option value="none">没有卡片</option>
            </select>
            <select className="select" value={tag} onChange={(e) => setParams({ tag: e.target.value })} aria-label="标签">
              <option value="">全部标签</option>
              {(tags.data || []).map((t) => (
                <option key={t.name} value={t.name}>
                  #{t.name}
                </option>
              ))}
            </select>
            <label className="check">
              <input type="checkbox" checked={showSug} onChange={(e) => setShowSug(e.target.checked)} /> 显示待确认建议
            </label>
          </fieldset>
          <fieldset>
            <legend>
              按目录折叠
              <button className="link" onClick={() => setCollapsed(collapsed.size ? new Set() : new Set(dirs.map((d) => d[0])))}>
                {collapsed.size ? '全部展开' : '全部折叠'}
              </button>
            </legend>
            <div className="dir-list">
              {dirs.map(([d, n]) => (
                <label key={d} className="check">
                  <input type="checkbox" checked={collapsed.has(d)} onChange={() => setCollapsed(toggle(collapsed, d))} /> {d} <span className="faint">{n}</span>
                </label>
              ))}
            </div>
          </fieldset>
          {activeFilters > 0 && (
            <button
              className="btn sm"
              onClick={() => {
                setTypes(new Set());
                setLevels(new Set());
                setStatus('');
                setParams({ tag: null, ...(center ? {} : { dir: null }) });
              }}
            >
              清除筛选
            </button>
          )}
        </div>
      )}

      <div className="graph-body">
        <div className="graph-main">
          <ErrorBox error={graph.error} />
          {graph.data && !data.nodes.length && <div className="empty" style={{ paddingTop: 100 }}>{activeFilters ? '没有符合筛选条件的知识点' : '还没有知识点。新建知识点后，可以在这里建立它们之间的联系。'}</div>}
          {centerNode && !raw.edges.length && !list ? (
            <div className="map-isolated card card-pad stack">
              <span className="muted small">{centerNode.directory_path || '未归类'}</span>
              <h2>{centerNode.title}</h2>
              <p>{centerNode.degree ? '当前筛选下没有相邻知识点。' : '还没有确认过的关联。可以先查找建议，或手动添加前置、应用和易混淆关系。'}</p>
              <div className="row">
                <button className="btn primary" onClick={() => setModal('suggestions')}>查找关联</button>
                <button className="btn" onClick={() => locate(center)}>查看详情</button>
              </div>
            </div>
          ) : list ? (
            <NodeList data={data} showSug={showSug} onOpen={(id) => setSelected({ kind: 'node', id })} onEdge={selectEdge} />
          ) : (
            graph.data && data.nodes.length > 0 && <GraphCanvas ref={canvas} view={view} viewKey={graph.data.key} centerId={center} selected={selected} onSelectNode={selectNode} onSelectEdge={selectEdge} />
          )}
          {!list && data.nodes.length > 0 && (!center || raw.edges.length > 0) && <Legend nodes={data.nodes} templates={meta.templates} />}
          {graph.data && data.nodes.length > 0 && (
            <div className="graph-status small muted">
              {data.nodes.length}
              {raw.more && ` / ${raw.total}`} 个知识点 · {raw.edges.length} 条关系
              {raw.more && (
                <button className="btn sm" onClick={() => setPages(pages + 1)} disabled={graph.loading}>
                  {graph.loading ? '载入中…' : '载入更多'}
                </button>
              )}
              {(raw.truncated || raw.edges_truncated) && ' · 数量过多，未全部显示，可减少层数或使用筛选'}
            </div>
          )}
        </div>
        {selected && (
          <aside className="graph-panel" aria-label="详情">
            {selected.kind === 'node' ? (
              <NodePanel
                key={selected.id}
                id={selected.id}
                refreshKey={revision}
                types={filters.types}
                isCenter={center === selected.id}
                expanded={expanded.includes(selected.id)}
                canExpand={!!center && center !== selected.id && raw.nodes.some((n) => n.id === selected.id)}
                onExpand={() => setExpanded(expanded.includes(selected.id) ? expanded.filter((x) => x !== selected.id) : [...expanded, selected.id])}
                onCenter={() => openLocal(selected.id)}
                onOpen={locate}
                onChanged={graph.reload}
                onClose={() => setSelected(null)}
              />
            ) : edge ? (
              <EdgePanel key={selected.key} e={edge} onOpen={locate} onChanged={graph.reload} onClose={() => setSelected(null)} />
            ) : (
              <div className="panel-body muted">
                这条关系已不存在。
                <button className="btn sm" onClick={() => setSelected(null)}>
                  关闭
                </button>
              </div>
            )}
          </aside>
        )}
      </div>

      {modal === 'new' && <RelationModal source={selected?.kind === 'node' ? pickNode(raw.nodes, selected.id) : null} onClose={() => setModal(null)} onDone={() => (setModal(null), graph.reload())} />}
      {modal === 'suggestions' && <SuggestionsModal scopeIds={data.nodes.map((n) => n.id)} onClose={() => setModal(null)} onChanged={graph.reload} />}
    </div>
  );
}

const pickNode = (nodes, id) => {
  const n = nodes.find((x) => x.id === id);
  return n ? { id, title: n.title } : null;
};

function Legend({ nodes, templates }) {
  const used = new Set(nodes.map((n) => n.template));
  return (
    <details className="graph-legend" open={window.innerWidth > 860}>
      <summary>图例</summary>
      <div className="lg">
        {LEVELS.map((l) => (
          <span key={l}>
            <svg width="14" height="14" viewBox="-8 -8 16 16" aria-hidden="true">
              <circle r="6" fill={LEVEL_FILL[l]} className={`g-shape${l === '无卡片' ? ' hollow' : ''}`} />
            </svg>
            {l}
          </span>
        ))}
        <span>
          <svg width="14" height="14" viewBox="-8 -8 16 16" aria-hidden="true">
            <circle r="5" className="g-due" />
          </svg>
          有到期卡片
        </span>
      </div>
      <div className="lg">
        {templates
          .filter((t) => used.has(t.key))
          .map((t) => (
            <span key={t.key}>
              <svg width="16" height="16" viewBox="-9 -9 18 18" aria-hidden="true">
                <path d={shapePath(t.key, 6)} className="g-shape" fill="var(--surface-3)" />
              </svg>
              {t.name}
            </span>
          ))}
      </div>
      <div className="lg">
        <span>
          <svg width="26" height="10" aria-hidden="true">
            <path d="M0,5H18" stroke="var(--text-3)" strokeWidth="1.5" />
            <path d="M17,1L25,5L17,9Z" fill="var(--text-3)" />
          </svg>
          已确认（箭头由源指向目标）
        </span>
        <span>
          <svg width="26" height="10" aria-hidden="true">
            <path d="M0,5H26" stroke="var(--series-2)" strokeWidth="1.5" strokeDasharray="5 4" />
          </svg>
          待确认建议
        </span>
      </div>
    </details>
  );
}

/** 列表视图：图形过密或使用读屏软件时浏览图谱 */
function NodeList({ data, showSug, onOpen, onEdge }) {
  const rels = useMemo(() => {
    const m = new Map(data.nodes.map((n) => [n.id, []]));
    const add = (e, suggested) => {
      const item = { key: `${suggested ? 's' : 'r'}${e.id}`, rel: e, suggested };
      m.get(e.source_id)?.push({ ...item, text: `${e.symmetric ? '↔' : '→'} ${e.type_label} ${e.target_title}` });
      m.get(e.target_id)?.push({ ...item, text: `${e.symmetric ? '↔' : '←'} ${e.inverse_label} ${e.source_title}` });
    };
    data.edges.forEach((e) => add(e, false));
    if (showSug) data.suggestions?.forEach((e) => add(e, true));
    return m;
  }, [data, showSug]);
  const sorted = useMemo(() => [...data.nodes].sort((a, b) => dirName(a).localeCompare(dirName(b), 'zh-CN') || a.title.localeCompare(b.title, 'zh-CN')), [data]);
  if (!sorted.length) return null;
  return (
    <div className="table-wrap graph-list">
      <table className="table">
        <thead>
          <tr>
            <th>知识点</th>
            <th>掌握情况</th>
            <th>关系</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((n) => (
            <tr key={n.id}>
              <td>
                <button className="link" onClick={() => onOpen(n.id)}>
                  {n.title}
                </button>
                <div className="small faint">{dirName(n)}</div>
              </td>
              <td style={{ whiteSpace: 'nowrap' }}>
                <MasteryPill m={n.mastery} />
                {n.mastery.due_cards > 0 && <div className="small muted">{n.mastery.due_cards} 张到期</div>}
              </td>
              <td>
                {rels.get(n.id).map((r) => (
                  <div key={r.key}>
                    <button className="link" onClick={() => onEdge(r)}>
                      {r.text}
                    </button>
                    {r.suggested && <span className="small faint">（待确认）</span>}
                  </div>
                ))}
                {!rels.get(n.id).length && <span className="faint">—</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PanelHead({ title, sub, onClose }) {
  return (
    <div className="panel-head">
      <div style={{ minWidth: 0 }}>
        <div className="small faint">{sub}</div>
        <h2>{title}</h2>
      </div>
      <button className="btn ghost icon" onClick={onClose} aria-label="关闭详情">
        <Icon name="x" />
      </button>
    </div>
  );
}

const FIELDS = ['content', 'formula', 'proof', 'examples', 'pitfalls', 'notes'];

function NodePanel({ id, refreshKey, types, isCenter, canExpand, expanded, onExpand, onCenter, onOpen, onChanged, onClose }) {
  const meta = useMeta();
  const kp = useLoad(() => api.get(`/knowledge/${id}`), [id, refreshKey]);
  const pending = useLoad(() => api.get('/questions' + qs({kp_id:id,status:'pending',limit:1})), [id,refreshKey]);
  const [full, setFull] = useState(false);
  if (kp.error) return <><PanelHead title="无法载入" onClose={onClose} /><div className="panel-body"><ErrorBox error={kp.error} /></div></>;
  if (!kp.data) return <div className="panel-body muted">加载中…</div>;
  const k = kp.data;
  const tpl = meta.templates.find((t) => t.key === k.template) || meta.templates[0];
  const filled = FIELDS.filter((f) => k[f]?.trim());
  const shown = full ? filled : filled.slice(0, 2);
  return (
    <>
      <PanelHead title={k.title} sub={`${k.directory_path || '未归类'} · ${tpl.name}`} onClose={onClose} />
      <div className="panel-body">
        <div className="row">
          <MasteryPill m={k.mastery} />
          <span className="small muted">
            {k.mastery.due_cards > 0 ? `${k.mastery.due_cards} 张卡片到期` : k.mastery.next_review ? `下次复习：${fmtRelative(k.mastery.next_review)}` : k.mastery.cards ? '尚未复习' : '没有复习卡片'}
          </span>
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <Link className="btn sm" to={`/kb/${id}`}>
            打开
          </Link>
          <Link className="btn sm" to={`/questions?kp_id=${id}`}>关联题目</Link>
          {!!pending.data?.total && <Link className="btn sm primary" to={`/questions/redo?status=pending&kp_id=${id}`}>重做 {pending.data.total} 道</Link>}
          <Link className="btn sm" to={`/kb/${id}/edit`}>
            <Icon name="edit" size={13} /> 编辑
          </Link>
          {!isCenter && (
            <button className="btn sm" onClick={onCenter}>
              以此为中心
            </button>
          )}
          {canExpand && (
            <button className="btn sm" onClick={onExpand}>
              {expanded ? '收起相邻' : '展开相邻'}
            </button>
          )}
        </div>

        <div className="section">
          {shown.map((f) => (
            <div key={f} style={{ marginBottom: 12 }}>
              <div className="answer-label">{tpl.labels[f] || f}</div>
              <Markdown formula={f === 'formula'}>{k[f]}</Markdown>
            </div>
          ))}
          {!filled.length && <div className="faint small">（暂无内容）</div>}
          {filled.length > 2 && (
            <button className="link small" onClick={() => setFull(!full)}>
              {full ? '收起' : '显示全部内容'}
            </button>
          )}
        </div>

        <div className="section">
          <RelationsSection id={id} title={k.title} refreshKey={refreshKey} onChanged={onChanged} onOpen={onOpen} />
        </div>
        <LearningPath id={id} refreshKey={refreshKey} relations={k.relationships} onOpen={onOpen} />
        <GraphReview id={id} types={types} />

        <div className="section">
          <h3>复习卡片 · {k.cards.length}</h3>
          {k.cards.map((c) => (
            <div key={c.id} className="rel-row">
              <span className="rel-kind">{c.type_label}</span>
              <span style={{ flex: 1, minWidth: 0 }} className="clamp2">
                {c.prompt_rendered.replace(/[#*`$\\]/g, '').replace(/\{\{(?:c\d+::)?(.+?)\}\}/g, '[$1]') || `回忆「${k.title}」`}
              </span>
              <span className="small muted" style={{ whiteSpace: 'nowrap' }}>
                {c.suspended ? '已暂停' : !c.memory.state ? '待学习' : new Date(c.memory.due) <= new Date() ? '已到期' : fmtRelative(c.memory.due)}
              </span>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

/** 前置知识链与建议学习顺序 */
function LearningPath({ id, refreshKey, relations, onOpen }) {
  const has = relations.some((r) => r.type === 'prerequisite_of' && r.direction === 'incoming');
  const chain = useLoad(() => (has ? api.get(`/graph/prerequisites/${id}`) : null), [id, has, refreshKey]);
  if (!has || !chain.data) return null;
  const { suggested_order: order, warnings, truncated } = chain.data;
  return (
    <div className="section">
      <h3>学习路径</h3>
      {warnings.map((w, i) => (
        <div key={i} className="alert warn">
          {w.message}。请修改其中一条关系后再查看学习顺序。
        </div>
      ))}
      {order && (
        <ol className="path">
          {order.map((s) => (
            <li key={s.id}>
              {s.id === id ? (
                <b>{s.title}</b>
              ) : (
                <button className="link" onClick={() => onOpen(s.id)}>
                  {s.title}
                </button>
              )}{' '}
              <MasteryPill m={s.mastery} />
            </li>
          ))}
        </ol>
      )}
      {truncated && <div className="small faint">前置知识较多，仅显示一部分。</div>}
    </div>
  );
}

function GraphReview({ id, types }) {
  const navigate = useNavigate();
  const [f, setF] = useState({ scope: 'item', depth: 1, limits: true });
  const start = () =>
    navigate(`/review${qs({ graph: 1, item_id: id, scope: f.scope, order: 'prerequisite', ...(f.scope === 'neighborhood' && { depth: f.depth, types }), ...(!f.limits && { respect_limits: 'false' }) })}`);
  return (
    <div className="section">
      <h3>专项复习</h3>
      <div className="row">
        <select className="select" style={{ width: 'auto' }} value={f.scope} onChange={(e) => setF({ ...f, scope: e.target.value })} aria-label="复习范围">
          <option value="item">仅此知识点</option>
          <option value="prerequisites">连同全部前置知识</option>
          <option value="neighborhood">连同相邻知识点{types && '（按当前关系筛选）'}</option>
        </select>
        {f.scope === 'neighborhood' && (
          <select className="select" style={{ width: 'auto' }} value={f.depth} onChange={(e) => setF({ ...f, depth: Number(e.target.value) })} aria-label="层数">
            {[1, 2, 3, 4, 5].map((d) => (
              <option key={d} value={d}>
                {d} 层
              </option>
            ))}
          </select>
        )}
        <button className="btn primary" onClick={start}>
          <Icon name="play" size={13} /> 开始
        </button>
      </div>
      <label className="check small" style={{ marginTop: 6 }}>
        <input type="checkbox" checked={f.limits} onChange={(e) => setF({ ...f, limits: e.target.checked })} /> 遵守每日复习上限
      </label>
    </div>
  );
}

function EdgePanel({ e, onOpen, onChanged, onClose }) {
  const toast = useToast();
  const del = useDeleteRelation();
  const [edit, setEdit] = useState(false);
  const types = useLoad(() => api.get('/graph/types'), []);
  const suggested = e.status === 'pending';
  const done = () => {
    onChanged();
    onClose();
  };
  const reverse = () =>
    api.patch(`/graph/relationships/${e.id}`, { source_id: e.target_id, target_id: e.source_id, expected_version: e.version }).then((r) => {
      if (r.warnings.length) toast(new Error(r.warnings[0].message));
      onChanged();
    }, toast);
  return (
    <>
      <PanelHead title={e.type_label} sub={suggested ? '待确认的关系建议' : '关系'} onClose={onClose} />
      <div className="panel-body">
        <div className="edge-ends">
          <button className="link" onClick={() => onOpen(e.source_id)}>
            {e.source_title}
          </button>
          <div className="muted">{e.symmetric ? `↕ ${e.type_label}（不分方向）` : `↓ ${e.type_label}`}</div>
          <button className="link" onClick={() => onOpen(e.target_id)}>
            {e.target_title}
          </button>
        </div>
        <p className="small muted">{types.data?.find((t) => t.key === e.type)?.description}</p>
        {suggested ? (
          <SuggestionRow s={e} onChanged={done} />
        ) : (
          <>
            {e.explanation ? <Markdown>{e.explanation}</Markdown> : <p className="faint small">（没有说明）</p>}
            <dl className="facts">
              <dt>来源</dt>
              <dd>
                {PROVENANCE[e.provenance]}
                {e.created_by.startsWith('token:') && ` · ${e.created_by.slice(6)}`}
              </dd>
              {e.evidence && (
                <>
                  <dt>依据</dt>
                  <dd>{e.evidence}</dd>
                </>
              )}
              {e.confidence !== null && (
                <>
                  <dt>置信度</dt>
                  <dd>{Math.round(e.confidence * 100)}%</dd>
                </>
              )}
              <dt>创建</dt>
              <dd>{fmtDate(e.created_at, true)}</dd>
              {e.version > 1 && (
                <>
                  <dt>修改</dt>
                  <dd>{fmtDate(e.updated_at, true)}</dd>
                </>
              )}
            </dl>
            <div className="row">
              <button className="btn sm" onClick={() => setEdit(true)}>
                <Icon name="edit" size={13} /> 编辑
              </button>
              {!e.symmetric && (
                <button className="btn sm" onClick={reverse}>
                  反转方向
                </button>
              )}
              <button className="btn sm danger" onClick={async () => (await del(e)) && done()}>
                <Icon name="trash" size={13} /> 删除
              </button>
            </div>
          </>
        )}
      </div>
      {edit && <RelationModal relation={e} onClose={() => setEdit(false)} onDone={() => (setEdit(false), onChanged())} />}
    </>
  );
}
