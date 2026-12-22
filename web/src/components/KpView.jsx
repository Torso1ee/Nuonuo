import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { useLoad, useMeta, useToast, useDialog, Icon, MasteryPill, Dots, ErrorBox, DirSelect, Modal, fmtDate, fmtRelative, pct } from './ui.jsx';
import Markdown from './Markdown.jsx';
import CardEditor from './CardEditor.jsx';
import { RelationsSection } from './Relations.jsx';
import { ForgettingCurves } from './Charts.jsx';

const FIELDS = ['content', 'formula', 'proof', 'examples', 'pitfalls', 'notes'];

export default function KpView({ id, onChanged, onDeleted, onEdit }) {
  const meta = useMeta();
  const toast = useToast();
  const dialog = useDialog();
  const navigate = useNavigate();
  const questions = useLoad(() => api.get(`/questions?kp_id=${id}&limit=5`), [id]);
  const kp = useLoad(() => api.get(`/knowledge/${id}`), [id]);
  const [cardEdit, setCardEdit] = useState(null); // card | 'new'
  const [moving, setMoving] = useState(false);

  if (kp.error) return <div className="detail"><ErrorBox error={kp.error} /></div>;
  if (!kp.data) return <div className="detail muted">加载中…</div>;
  const k = kp.data;
  const tpl = meta.templates.find((t) => t.key === k.template) || meta.templates[0];

  const toggleFav = async () => {
    try {
      await api.post(`/knowledge/${id}/favorite`, {});
      kp.reload();
      onChanged();
    } catch (e) {
      toast(e);
    }
  };
  const remove = async () => {
    if (!(await dialog.confirm(`永久删除"${k.title}"及其 ${k.cards.length} 张卡片和所有复习记录？此操作无法撤销。`, { title: '删除知识点', okText: '删除', danger: true }))) return;
    try {
      await api.del(`/knowledge/${id}`);
      toast('已删除');
      onDeleted();
    } catch (e) {
      toast(e);
    }
  };
  const cardAction = async (c, action) => {
    try {
      if (action === 'suspend') await api.patch(`/cards/${c.id}`, { suspended: !c.suspended });
      if (action === 'reset') {
        if (!(await dialog.confirm('重置这张卡片的记忆状态？复习记录会保留，但它将作为新卡片重新开始。', { title: '重置卡片' }))) return;
        await api.patch(`/cards/${c.id}`, { reset: true });
      }
      if (action === 'delete') {
        if (!(await dialog.confirm('删除这张卡片及其复习记录？', { title: '删除卡片', okText: '删除', danger: true }))) return;
        await api.del(`/cards/${c.id}`);
      }
      kp.reload();
    } catch (e) {
      toast(e);
    }
  };

  return (
    <div className="detail">
      <div className="row-between" style={{ alignItems: 'flex-start' }}>
        <div style={{ minWidth: 0 }}>
          <div className="small faint">{k.directory_path || '未归类'}</div>
          <h1 style={{ marginTop: 4 }}>{k.title}</h1>
        </div>
        <div className="row" style={{ flexShrink: 0 }}>
          <button className="btn ghost icon" onClick={toggleFav} title={k.favorite ? '取消收藏' : '收藏'} aria-label={k.favorite ? '取消收藏' : '收藏'}>
            <Icon name="star" fill={k.favorite} className={k.favorite ? 'star' : ''} />
          </button>
          <button className="btn" onClick={() => navigate(`/review?custom=1&kp_id=${id}&mode=all`)}>
            <Icon name="play" size={14} /> 复习
          </button>
          <button className="btn" onClick={() => navigate(`/graph?center=${id}`)}>
            <Icon name="graph" size={14} /> 图谱
          </button>
          <button className="btn" onClick={() => onEdit(id)}>
            <Icon name="edit" size={14} /> 编辑
          </button>
        </div>
      </div>

      <div className="meta-row">
        <span>{tpl.name}</span>
        <span>
          难度 <Dots n={k.difficulty} label="难度" />
        </span>
        <span>
          重要 <Dots n={k.importance} label="重要程度" />
        </span>
        <MasteryPill m={k.mastery} />
        {k.mastery.next_review && <span>下次复习：{new Date(k.mastery.next_review) <= new Date() ? '已到期' : fmtRelative(k.mastery.next_review)}</span>}
      </div>
      {(k.tags.length > 0 || k.source) && (
        <div className="row" style={{ marginTop: 10 }}>
          {k.tags.map((t) => (
            <Link key={t} className="tag" to={`/kb?tag=${encodeURIComponent(t)}`}>
              #{t}
            </Link>
          ))}
          {k.source && <span className="small muted">来源：{/^https?:\/\//.test(k.source) ? <a href={k.source} target="_blank" rel="noreferrer">{k.source}</a> : k.source}</span>}
        </div>
      )}

      <div className="card card-pad" style={{ marginTop: 18 }}>
        {FIELDS.filter((f) => k[f]?.trim()).map((f, i) => (
          <div key={f} style={{ marginTop: i ? 20 : 0 }}>
            <h3 style={{ fontSize: 13, color: 'var(--text-3)', marginBottom: 6 }}>{tpl.labels[f] || f}</h3>
            <Markdown formula={f === 'formula'}>{k[f]}</Markdown>
          </div>
        ))}
        {!FIELDS.some((f) => k[f]?.trim()) && <div className="faint">（暂无内容）</div>}
      </div>

      <div className="section">
        <div className="row-between">
          <h3>复习卡片 · {k.cards.length}</h3>
          <button className="btn sm" onClick={() => setCardEdit('new')}>
            <Icon name="plus" size={13} /> 添加卡片
          </button>
        </div>
        <div className="card table-wrap" style={{ marginTop: 8 }}>
          <table className="table cards-table">
            <thead>
              <tr>
                <th>类型</th>
                <th>问题</th>
                <th>状态</th>
                <th>保持率</th>
                <th>下次复习</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {k.cards.map((c) => (
                <tr key={c.id} style={c.suspended ? { opacity: 0.5 } : undefined}>
                  <td style={{ whiteSpace: 'nowrap' }}>{c.type_label}</td>
                  <td>
                    <div className="prompt">{c.prompt_rendered.replace(/[#*`$\\]/g, '').replace(/\{\{(?:c\d+::)?(.+?)\}\}/g, '[$1]') || `回忆「${k.title}」`}</div>
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {c.suspended ? '已暂停' : c.memory.state_label}
                    {c.memory.lapses > 0 && <div className="small faint">遗忘 {c.memory.lapses} 次</div>}
                  </td>
                  <td>{c.memory.state ? pct(c.memory.retrievability) : '—'}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>{!c.memory.state ? '待学习' : new Date(c.memory.due) <= new Date() ? '已到期' : fmtRelative(c.memory.due)}</td>
                  <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>
                    <button className="btn ghost icon" title="编辑" aria-label="编辑卡片" onClick={() => setCardEdit(c)}>
                      <Icon name="edit" size={14} />
                    </button>
                    <button className="btn ghost icon" title={c.suspended ? '恢复' : '暂停复习'} aria-label="暂停或恢复" onClick={() => cardAction(c, 'suspend')}>
                      <Icon name={c.suspended ? 'play' : 'pause'} size={14} />
                    </button>
                    <button className="btn ghost icon" title="重置记忆状态" aria-label="重置" onClick={() => cardAction(c, 'reset')}>
                      <Icon name="reset" size={14} />
                    </button>
                    <button className="btn ghost icon" title="删除" aria-label="删除卡片" onClick={() => cardAction(c, 'delete')}>
                      <Icon name="trash" size={14} />
                    </button>
                  </td>
                </tr>
              ))}
              {!k.cards.length && (
                <tr>
                  <td colSpan="6" className="faint">
                    还没有卡片。添加卡片后才会进入复习计划。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="section">
        <div className="row-between">
          <h3>关联题目 · {questions.data?.total ?? '…'}</h3>
          <Link to={`/training?kp_id=${k.id}`}>方法与辨析</Link>
          <Link to={`/questions?kp_id=${k.id}`}>查看全部或录题 →</Link>
        </div>
        <ErrorBox error={questions.error} />
        {questions.data?.items.map((q) => <p key={q.id}><Link to={`/questions/${q.id}?kp_id=${k.id}`}>{q.title}</Link></p>)}
      </div>
      <div className="section">
        <RelationsSection id={k.id} title={k.title} />
      </div>

      {k.curves?.length > 0 && (
        <div className="section">
          <h3>个人遗忘曲线</h3>
          <div className="card" style={{ paddingTop: 10 }}>
            <ForgettingCurves curves={k.curves} typeLabels={meta.card_types} />
            <p className="small faint" style={{ margin: '0 20px 12px' }}>
              曲线表示自上次复习后，回忆成功概率随时间的下降；越平缓说明记得越牢。虚线为 90% 保持率。{k.curves.length > 3 && '仅显示最容易遗忘的 3 张卡片。'}
            </p>
          </div>
        </div>
      )}

      {k.history?.length > 0 && (
        <div className="section">
          <h3>复习历史</h3>
          <div className="card table-wrap" style={{ maxHeight: 280, overflow: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>卡片</th>
                  <th>评分</th>
                  <th>用时</th>
                </tr>
              </thead>
              <tbody>
                {k.history.map((h) => (
                  <tr key={h.id}>
                    <td>{fmtDate(h.review_at, true)}</td>
                    <td>
                      #{h.card_id} {meta.card_types[h.type]?.name}
                    </td>
                    <td>{h.rating_label}</td>
                    <td>{Math.round(h.duration_ms / 1000)} 秒</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="section row">
        <button className="btn sm" onClick={() => setMoving(true)}>
          <Icon name="folder" size={13} /> 移动到…
        </button>
        <span className="spacer" />
        <span className="small faint">
          创建于 {fmtDate(k.created_at, true)} · 修改于 {fmtDate(k.updated_at, true)}
        </span>
        <button className="btn sm danger" onClick={remove}>
          <Icon name="trash" size={13} /> 删除知识点
        </button>
      </div>

      {cardEdit && (
        <CardEditor
          kp={k}
          card={cardEdit === 'new' ? null : cardEdit}
          onClose={() => setCardEdit(null)}
          onSaved={() => {
            setCardEdit(null);
            kp.reload();
          }}
        />
      )}
      {moving && <MoveDialog kp={k} onClose={() => setMoving(false)} onDone={() => (setMoving(false), kp.reload(), onChanged())} />}
    </div>
  );
}

function MoveDialog({ kp, onClose, onDone }) {
  const [dir, setDir] = useState(kp.directory_id);
  const toast = useToast();
  return (
    <Modal
      title="移动知识点"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button
            className="btn primary"
            onClick={() =>
              api.post('/knowledge/move', { ids: [kp.id], directory_id: dir }).then(onDone, (e) => toast(e))
            }
          >
            移动
          </button>
        </>
      }
    >
      <div className="field">
        <label>目标目录</label>
        <DirSelect value={dir} onChange={setDir} />
      </div>
    </Modal>
  );
}
