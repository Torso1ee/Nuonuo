import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api.js';
import { ErrorBox, Icon, MasteryPill, useLoad } from '../components/ui.jsx';
import { useRevision, SuggestionsModal } from '../components/Relations.jsx';
import { chapters, practiceList, summarize } from '../lib/studyMap.js';
import './studyMap.css';

async function loadMap() {
  const nodes = [], edges = [];
  let cursor = 0;
  do {
    const page = await api.get('/graph' + qs({ cursor, limit:500 }));
    nodes.push(...page.nodes);
    edges.push(...page.edges);
    cursor = page.next_cursor;
  } while (cursor != null);
  return {nodes, edges};
}

function Point({node, before}) {
  const m = node.mastery;
  return <div className="map-point">
    <div className="map-name">
      <Link to={'/graph?center=' + node.id}>{node.title}</Link>
      {before && <div className="small muted">{node.directory_path || '未归类'}
        {m.lapses > 0 && ' · 遗忘 ' + m.lapses + ' 次'}</div>}
      {!!before?.length && <div className="map-before small">先看 {before.map(n =>
        <Link key={n.id} to={'/graph?center=' + n.id}>{n.title} · {n.mastery.level}</Link>)}</div>}
    </div>
    <MasteryPill m={m} />
    {node.pending_questions > 0 && <Link className="btn sm" to={'/questions/redo?status=pending&kp_id=' + node.id}>
      重做 {node.pending_questions} 道</Link>}
    {!!m.cards && <Link className="btn sm" to={'/review' + qs({graph:1,item_id:node.id,
      scope:before?.length ? 'prerequisites' : 'item',order:'prerequisite',respect_limits:false})}>
      {before?.length ? '连同前置复习' : '复习'}</Link>}
  </div>;
}

function Branch({dir, expand, opened, toggle, searching, discover}) {
  const open = searching || (opened.get(dir.id) ?? expand);
  const tone = !dir.learned ? 'var(--text-3)' : dir.score >= 90 ? 'var(--good)' :
    dir.score >= 75 ? 'var(--accent)' : dir.score >= 50 ? 'var(--warn)' : 'var(--bad)';
  return <div className="map-branch">
    <div className="map-line">
      <button className="map-expand" aria-expanded={open} onClick={() => toggle(dir.id, !open)} disabled={searching}>
        <span className="map-chevron"><Icon name="caret" size={14} /></span>
        <strong>{dir.name}</strong><span className="muted small">已学 {dir.learned} / {dir.count}</span>
        <span className="spacer" />
        {!!dir.weak && <span className="map-warn small">{dir.weak} 个待加强</span>}
        <span className="map-meter" style={{color:tone}}>
          <span className="progress"><span style={{width:(dir.score || 0) + '%'}} /></span>
          {dir.score == null ? '—' : !dir.learned ? '未学' : dir.score + '%'}
        </span>
      </button>
      <button className="btn sm ghost" onClick={() => discover(dir.all)} aria-label={'为' + dir.name + '发现关联'}>找关联</button>
    </div>
    {open && <div className="map-stem">
      {dir.children.map(child => <Branch key={child.id} dir={child} expand={dir.children.length === 1 && !dir.items.length}
        {...{opened,toggle,searching,discover}} />)}
      {dir.items.map(node => <Point key={node.id} node={node} />)}
    </div>}
  </div>;
}

export default function StudyMap({weak}) {
  const revision = useRevision();
  const [, setParams] = useSearchParams();
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState(null);
  const [opened, setOpened] = useState(new Map());
  const load = useLoad(() => Promise.all([loadMap(), api.get('/directories'), api.get('/graph/suggestions?limit=1')])
    .then(([graph,dirs,suggestions]) => ({...graph, roots:dirs.roots, pending:suggestions.total})), [revision]);
  const data = load.data;
  const filter = query.trim().toLowerCase();
  const visible = useMemo(() => {
    if (!data) return null;
    const nodes = data.nodes.filter(n => [n.title,n.directory_path,...n.tags].join(' ').toLowerCase().includes(filter));
    const matching = new Set(nodes);
    const practice = practiceList(data.nodes,data.edges).filter(({node}) => matching.has(node));
    return {nodes, practice, tree:chapters(data.roots,nodes), summary:summarize(nodes)};
  }, [data,filter]);
  if (load.error) return <ErrorBox error={load.error}/>;
  if (!visible) return <div className="page muted">整理知识地图…</div>;
  const {nodes,tree,practice,summary} = visible;
  const discover = points => setScope(points.map(n => n.id));
  const toggle = (id,on) => setOpened(old => new Map(old).set(id,on));
  const toggleAll = on => {
    const next = new Map();
    const visit = d => { next.set(d.id,on); d.children.forEach(visit); };
    tree.forEach(visit);
    setOpened(next);
  };
  return <div className="page study-map">
    <div className="page-head">
      <div><h1>知识图谱</h1><p>已学 {summary.learned} / {nodes.length} 个知识点 · {practice.length} 个待加强</p></div>
      <div className="row">
        <button className="btn" onClick={() => discover(weak ? practice.map(x => x.node) : nodes)}>
          <Icon name="sparkle" size={15}/> 关系建议{data.pending > 0 && ' · ' + data.pending}
        </button>
        <Link className="btn" to="/graph?view=global"><Icon name="graph" size={15}/> 全局图谱</Link>
      </div>
    </div>
    <div className="map-tools row">
      <div className="seg">
        {[['map','知识地图'],['weak','薄弱知识']].map(([v,label]) =>
          <button key={v} aria-pressed={weak === (v === 'weak')} className={weak === (v === 'weak') ? 'on' : ''}
            onClick={() => setParams(v === 'weak' ? {view:v} : {})}>{label}</button>)}
      </div>
      <input className="input" type="search" aria-label="筛选知识地图" placeholder="搜索知识点、章节或标签" value={query} onChange={e=>setQuery(e.target.value)}/>
      <span className="spacer" />
      {!weak && !filter && <><button className="link" onClick={() => toggleAll(true)}>全部展开</button>
        <button className="link" onClick={() => toggleAll(false)}>全部收起</button></>}
    </div>
    {weak ? <>
      <p className="small muted">优先显示有关联待重做题目的知识点，再按掌握度从低到高排列已学但不足 75% 的知识点。专项复习不受每日上限限制。</p>
      <div className="card map-focus">
        {practice.map(({node,before}) => <Point key={node.id} node={node} before={before} />)}
        {!practice.length && <div className="empty">当前范围内没有待加强的知识点。</div>}
      </div>
    </> : <>
      <p className="small muted">章节掌握度按有卡片的知识点取平均，未学计为零。点击知识点查看关联和学习路径。</p>
      {tree.map(dir => <section className="card map-root" key={dir.id ?? 'unfiled'}>
        <Branch dir={dir} expand searching={!!filter} {...{opened,toggle,discover}}/>
      </section>)}
      {!tree.length && <div className="empty">{filter ? '没有匹配的知识点' : '录入知识点后，这里会按目录生成地图。'}</div>}
    </>}
    {scope && <SuggestionsModal scopeIds={scope} onChanged={load.reload} onClose={() => setScope(null)}/>}
  </div>;
}
