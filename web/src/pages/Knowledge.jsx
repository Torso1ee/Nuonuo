import { useEffect, useState } from 'react';
import { Route, Routes, useNavigate, useParams, useSearchParams, useLocation } from 'react-router-dom';
import { api, qs } from '../api.js';
import { useLoad, Icon, MasteryPill, ErrorBox } from '../components/ui.jsx';
import DirTree from '../components/DirTree.jsx';
import KpView from '../components/KpView.jsx';
import KpEditor from '../components/KpEditor.jsx';

export default function Knowledge() {
  const [sp, setSp] = useSearchParams();
  const navigate = useNavigate();
  const loc = useLocation();
  const tree = useLoad(() => api.get('/directories'), []);
  const tags = useLoad(() => api.get('/tags'), []);
  const [version, setVersion] = useState(0);

  const dir = sp.get('dir');
  const tag = sp.get('tag') || '';
  const fav = sp.get('fav') === '1';
  const sort = sp.get('sort') || 'updated';
  const [q, setQ] = useState(sp.get('q') || '');
  const [dq, setDq] = useState(q);
  useEffect(() => {
    const t = setTimeout(() => setDq(q), 250);
    return () => clearTimeout(t);
  }, [q]);

  const list = useLoad(
    () => api.get(`/knowledge${qs({ q: dq, directory_id: dir === 'none' ? 'none' : dir, tag, favorite: fav ? 'true' : '', sort, limit: 200 })}`),
    [dq, dir, tag, fav, sort, version],
  );

  const setFilter = (patch) => {
    const n = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(patch)) v ? n.set(k, v) : n.delete(k);
    setSp(n);
  };
  const refresh = () => {
    tree.reload();
    tags.reload();
    setVersion((v) => v + 1);
  };

  const selectedId = Number(loc.pathname.match(/^\/kb\/(\d+)/)?.[1]) || null;
  const hasDetail = loc.pathname !== '/kb' && loc.pathname !== '/kb/';
  const go = (path) => navigate(`${path}${sp.toString() ? `?${sp}` : ''}`);

  return (
    <div className={`kb ${hasDetail ? 'has-detail' : ''}`}>
      <aside className="kb-pane kb-tree" aria-label="目录">
        <div className="tree" style={{ paddingBottom: 0 }}>
          <div className={`tree-item ${!dir && !tag && !fav ? 'active' : ''}`} onClick={() => setFilter({ dir: '', tag: '', fav: '' })}>
            <Icon name="book" size={14} /> <span className="name">全部知识点</span>
          </div>
          <div className={`tree-item ${fav ? 'active' : ''}`} onClick={() => setFilter({ fav: fav ? '' : '1' })}>
            <Icon name="star" size={14} /> <span className="name">收藏</span>
          </div>
          <div className={`tree-item ${dir === 'none' ? 'active' : ''}`} onClick={() => setFilter({ dir: 'none', tag: '' })}>
            <Icon name="folder" size={14} /> <span className="name">未归类</span>
            <span className="count">{tree.data?.unfiled || ''}</span>
          </div>
        </div>
        {tree.data && <DirTree tree={tree.data} selected={Number(dir) || null} onSelect={(id) => setFilter({ dir: id ? String(id) : '' })} onChanged={refresh} />}
        {tags.data?.length > 0 && (
          <div style={{ padding: '4px 12px 16px' }}>
            <div className="tree-section" style={{ paddingLeft: 0 }}>
              标签
            </div>
            <div className="row" style={{ gap: 4 }}>
              {tags.data.map((t) => (
                <button key={t.name} className="tag" style={{ cursor: 'pointer', ...(tag === t.name ? { background: 'var(--accent-soft)', color: 'var(--accent-text)', borderColor: 'var(--accent)' } : {}) }} onClick={() => setFilter({ tag: tag === t.name ? '' : t.name })}>
                  #{t.name} <span className="faint">{t.count}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </aside>

      <section className="kb-pane kb-list" aria-label="知识点列表">
        <div className="kb-pane-head">
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <div style={{ position: 'relative', flex: 1 }}>
              <span style={{ position: 'absolute', left: 9, top: 9, color: 'var(--text-3)' }}>
                <Icon name="search" size={15} />
              </span>
              <input className="input" style={{ paddingLeft: 30 }} placeholder="搜索标题、内容、标签…" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <button className="btn primary icon" style={{ width: 34, height: 34 }} title="新建知识点" aria-label="新建知识点" onClick={() => go('/kb/new')}>
              <Icon name="plus" />
            </button>
          </div>
          <div className="row-between small muted">
            <span>{list.data ? `${list.data.total} 个知识点` : ' '}</span>
            <select className="select" style={{ width: 'auto', height: 28, fontSize: 12 }} value={sort} onChange={(e) => setFilter({ sort: e.target.value === 'updated' ? '' : e.target.value })}>
              <option value="updated">最近修改</option>
              <option value="created">最近创建</option>
              <option value="title">按标题</option>
              <option value="importance">按重要程度</option>
            </select>
          </div>
          {list.data?.total > 0 && (
            <div className="row">
              <button className="btn sm" onClick={() => navigate(`/review${qs({ custom: 1, directory_id: dir && dir !== 'none' ? dir : '', tag, mode: 'all', limit: 50 })}`)}>
                复习此范围
              </button>
              <span className="small faint">可拖动知识点到左侧目录</span>
            </div>
          )}
        </div>
        <ErrorBox error={list.error} />
        <div className="kp-list">
          {list.data?.items.map((k) => (
            <div
              key={k.id}
              className={`kp-item ${selectedId === k.id ? 'active' : ''}`}
              onClick={() => go(`/kb/${k.id}`)}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData('application/x-kb-kp', JSON.stringify([k.id]));
                e.dataTransfer.effectAllowed = 'move';
              }}
            >
              <div className="t">
                {k.favorite && <Icon name="star" size={13} fill className="star" />}
                <span style={{ flex: 1 }}>{k.title}</span>
                <MasteryPill m={k.mastery} />
              </div>
              <div className="p">
                {k.directory_path || '未归类'}
                {k.tags.length > 0 && ` · ${k.tags.map((t) => `#${t}`).join(' ')}`}
              </div>
              {k.snippet && <div className="s">{k.snippet.replace(/[#*$`>\\]/g, '').slice(0, 120)}</div>}
            </div>
          ))}
          {list.data && !list.data.items.length && <div className="empty">{q ? '没有找到匹配的知识点' : '这里还没有知识点'}</div>}
        </div>
      </section>

      <section className="kb-pane" aria-label="详情">
        <Routes>
          <Route index element={<div className="empty" style={{ paddingTop: 120 }}>选择一个知识点查看详情，或点击 + 新建</div>} />
          <Route path="new" element={<KpEditor key="new" onSaved={(id) => (refresh(), go(`/kb/${id}`))} onCancel={() => go('/kb')} defaultDir={dir && dir !== 'none' ? Number(dir) : null} tags={tags.data || []} />} />
          <Route path=":id/edit" element={<EditRoute tags={tags.data || []} onSaved={(id) => (refresh(), go(`/kb/${id}`))} onCancel={(id) => go(`/kb/${id}`)} />} />
          <Route path=":id" element={<ViewRoute onChanged={refresh} onDeleted={() => (refresh(), go('/kb'))} onEdit={(id) => go(`/kb/${id}/edit`)} />} />
        </Routes>
      </section>
    </div>
  );
}

function ViewRoute(props) {
  const { id } = useParams();
  return <KpView key={id} id={Number(id)} {...props} />;
}

function EditRoute({ onSaved, onCancel, tags }) {
  const { id } = useParams();
  const kp = useLoad(() => api.get(`/knowledge/${id}`), [id]);
  if (kp.error) return <div className="detail"><ErrorBox error={kp.error} /></div>;
  if (!kp.data) return null;
  return <KpEditor key={id} initial={kp.data} onSaved={onSaved} onCancel={() => onCancel(id)} tags={tags} />;
}
