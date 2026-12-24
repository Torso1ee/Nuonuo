import { zoneLabel } from '../time.js';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, qs } from '../api.js';
import { useLoad, ErrorBox, Icon, Modal, DirSelect, pct } from '../components/ui.jsx';
import { ForecastChart } from '../components/Charts.jsx';

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

export default function Today() {
  const navigate = useNavigate();
  const [scope, setScope] = useState({ directory_id: null, tag: '' });
  const due = useLoad(() => api.get('/questions?status=due&limit=1'), []);
  const plan = useLoad(() => api.get(`/review/plan${qs(scope)}`), [scope.directory_id, scope.tag]);
  const side = useLoad(() => Promise.all([api.get('/review/forecast?days=14'), api.get('/stats/weak?limit=8'), api.get('/tags'), api.get('/stats/overview')]), []);
  const [custom, setCustom] = useState(false);
  useEffect(() => {
    const refresh = () => { plan.reload(); side.reload(); due.reload(); };
    window.addEventListener('nuonuo:reviews', refresh);
    return () => window.removeEventListener('nuonuo:reviews', refresh);
  }, [plan.reload, side.reload, due.reload]);

  const p = plan.data;
  const now = p && new Date(p.study_date);
  const [forecast, weak, tags, overview] = side.data || [];
  // 计划内已没有卡片，但还有到期或未学的卡片可以继续
  const more = p && !p.counts.remaining ? p.counts.deferred + p.counts.deferred_new : 0;
  const total = p ? p.done.reviews + p.counts.remaining : 0;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>
            {now && <>{now.getUTCMonth() + 1} 月 {now.getUTCDate()} 日 · 星期{WEEK[now.getUTCDay()]}</>}
          </h1>
          <p>{overview ? `知识库共 ${overview.knowledge_points} 个知识点、${overview.cards} 张卡片 · 估计记忆保持率 ${pct(overview.estimated_retention)}${overview.streak ? ` · 已连续学习 ${overview.streak} 天` : ''}` : ' '}</p>
        </div>
        <div className="row">
          <button className="btn" onClick={() => setCustom(true)}>
            自定义复习
          </button>
          <button className="btn" onClick={() => navigate('/kb/new')}>
            <Icon name="plus" /> 新建知识点
          </button>
        </div>
      </div>

      <ErrorBox error={plan.error} />
      {due.data?.total > 0 && (
        <div className="card card-pad row-between" style={{ marginBottom: 16 }}>
          <strong>到期错题 · {due.data.total} 道</strong>
          <Link className="btn primary" to="/questions/redo?status=due" state={{ fromToday: true }}>开始重做</Link>
        </div>
      )}

      {p?.exam && !p.exam.passed && (
        <div className="alert info" style={{ marginBottom: 16 }}>
          距离考试（{p.exam.exam_date}）还有 <b>{p.exam.days_left}</b> 天
          {p.exam.new_cards_remaining > 0 && `，还有 ${p.exam.new_cards_remaining} 张新卡片未学习，建议每天学习 ${p.exam.suggested_new_per_day} 张`}
          。复习间隔已自动调整，确保考试前至少复习一次。
        </div>
      )}

      <div className="card hero">
        <div>
          <div className="row" style={{ marginBottom: 6 }}>
            <span className="muted">今日复习{p && ` · ${zoneLabel(p.time_zone)} · 每日 ${p.limits.day_start_hour}:00 换日`}</span>
            <span className="spacer" />
            <div style={{ width: 220 }}>
              <DirSelect value={scope.directory_id} onChange={(v) => setScope((s) => ({ ...s, directory_id: v }))} placeholder="全部目录" />
            </div>
            <select className="select" style={{ width: 140 }} value={scope.tag} onChange={(e) => setScope((s) => ({ ...s, tag: e.target.value }))}>
              <option value="">全部标签</option>
              {(tags || []).map((t) => (
                <option key={t.name} value={t.name}>
                  #{t.name}
                </option>
              ))}
            </select>
          </div>
          {p && (
            <>
              <div className="hero-num">
                {p.done.reviews} <small>次已完成 · 计划剩余 {p.counts.remaining} 张</small>
              </div>
              <div className="progress" style={{ margin: '12px 0 4px', maxWidth: 520 }}>
                <div style={{ width: `${total ? (p.done.reviews / total) * 100 : 0}%` }} />
              </div>
              <div className="chips">
                <span className="chip">
                  待复习 <b>{p.counts.planned_review}</b>
                </span>
                <span className="chip">
                  新卡片 <b>{p.counts.planned_new}</b>
                </span>
                {p.counts.overdue > 0 && (
                  <span className="chip">
                    已逾期 <b>{p.counts.overdue}</b>
                  </span>
                )}
                <span className="chip">
                  预计用时 <b>{p.estimated_minutes}</b> 分钟
                </span>
                <span className="chip">
                  {p.done.untimed && p.done.untimed === p.done.reviews ? '今日未计时' : `已计时 ${p.done.minutes} 分钟`}
                </span>
              </div>
              {p.done.untimed > 0 && <p className="small muted">{p.done.untimed} 次复习未计时，按历史平均用时估算计划额度，不计入学习时长。</p>}
              {more > 0 && (
                <p className="small muted" style={{ marginBottom: 0 }}>
                  {p.limits.remaining_capacity === 0
                    ? `今日计划已完成（${p.limits.daily_minutes} 分钟预算，最多 ${p.limits.daily_capacity} 次），`
                    : '今日计划已完成，'}
                  还有 {[p.counts.deferred && `${p.counts.deferred} 张到期卡片`, p.counts.deferred_new && `${p.counts.deferred_new} 张新卡片`].filter(Boolean).join('、')}，可以继续复习。
                </p>
              )}
              {!more && p.counts.deferred > 0 && (
                <p className="small muted" style={{ marginBottom: 0 }}>
                  受每日上限（{p.limits.daily_capacity} 次 / {p.limits.daily_minutes} 分钟）限制，另有 {p.counts.deferred} 张到期卡片顺延到之后，优先安排最容易遗忘的卡片。
                </p>
              )}
            </>
          )}
        </div>
        <div className="stack" style={{ alignItems: 'stretch', minWidth: 180 }}>
          <button className="btn primary lg" disabled={!p?.counts.remaining && !more} onClick={() => navigate(`/review${qs({ ...scope, extra: more ? 1 : null })}`)}>
            <Icon name="play" /> {more ? '继续复习' : !p || p.counts.remaining ? '开始复习' : '今日已完成'}
          </button>
          {p && !p.counts.remaining && (
            <button className="btn" onClick={() => navigate(`/review${qs({ ...scope, custom: 1, mode: 'weak', limit: 20 })}`)}>
              再巩固薄弱卡片
            </button>
          )}
        </div>
      </div>

      {p?.queue?.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="card-head">
            <h3>今日队列</h3>
            <span className="small faint">按遗忘风险 × 重要程度排序</span>
          </div>
          <div className="table-wrap" style={{ maxHeight: 300, overflow: 'auto' }}>
            <table className="table">
              <tbody>
                {p.queue.slice(0, 50).map((q, i) => (
                  <tr key={`${q.card_id}-${i}`}>
                    <td style={{ width: 30 }} className="faint">
                      {i + 1}
                    </td>
                    <td>
                      <Link to={`/kb/${q.kp_id}`}>{q.title}</Link>
                      <div className="small faint">{q.directory_path || '未归类'}</div>
                    </td>
                    <td>
                      <span className={`kind-badge ${q.kind === 'new' ? 'new' : ''}`}>{q.kind === 'new' ? `新 · ${q.type_label}` : q.type_label}</span>
                    </td>
                    <td className="small muted" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {q.kind === 'new' ? '首次学习' : `保持率 ${pct(q.retrievability)}${q.overdue_days >= 1 ? ` · 逾期 ${Math.floor(q.overdue_days)} 天` : ''}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="grid grid-2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="card-head">
            <h3>未来 14 天复习量</h3>
            <Link to="/stats" className="small">
              查看统计 →
            </Link>
          </div>
          {forecast && (
            <>
              <ForecastChart data={forecast.days} limit={forecast.daily_limit} height={190} />
              <div className="legend" style={{ paddingBottom: 12 }}>
                <span>
                  <span className="sw" style={{ background: 'var(--series-1)' }} />
                  到期卡片
                </span>
                <span>
                  <span className="sw" style={{ background: 'var(--series-2)' }} />
                  超过每日上限
                </span>
                <span>
                  <span className="ln" />
                  每日上限 {forecast.daily_limit}
                </span>
              </div>
            </>
          )}
        </div>
        <div className="card">
          <div className="card-head">
            <h3>容易遗忘的知识点</h3>
            {weak?.length > 0 && (
              <button className="btn sm" onClick={() => navigate('/review?custom=1&mode=weak&limit=30')}>
                专项复习
              </button>
            )}
          </div>
          {weak?.length ? (
            <table className="table">
              <tbody>
                {weak.map((w) => (
                  <tr key={w.id}>
                    <td>
                      <Link to={`/kb/${w.id}`}>{w.title}</Link>
                      <div className="small faint">{w.directory_path || '未归类'}</div>
                    </td>
                    <td className="small muted" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      保持率 {pct(w.retrievability)}
                      <br />
                      遗忘 {w.lapses} 次
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="empty">暂无。复习一段时间后，这里会列出最需要加强的知识点。</div>
          )}
        </div>
      </div>

      {custom && <CustomReview tags={tags || []} onClose={() => setCustom(false)} />}
    </div>
  );
}

function CustomReview({ tags, onClose }) {
  const navigate = useNavigate();
  const [f, setF] = useState({ directory_id: null, tag: '', mode: 'all', limit: 30, include_sub: true });
  return (
    <Modal
      title="自定义复习"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" onClick={() => navigate(`/review${qs({ custom: 1, ...f })}`)}>
            开始
          </button>
        </>
      }
    >
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>
          临时复习不受每日计划限制。评分同样会更新卡片的记忆状态（提前复习时，FSRS 会根据实际间隔合理调整）。
        </p>
        <div className="field">
          <label>目录</label>
          <DirSelect value={f.directory_id} onChange={(v) => setF({ ...f, directory_id: v })} placeholder="全部目录" />
          {f.directory_id && (
            <label className="check small">
              <input type="checkbox" checked={f.include_sub} onChange={(e) => setF({ ...f, include_sub: e.target.checked })} /> 包含子目录
            </label>
          )}
        </div>
        <div className="field">
          <label>标签</label>
          <select className="select" value={f.tag} onChange={(e) => setF({ ...f, tag: e.target.value })}>
            <option value="">全部标签</option>
            {tags.map((t) => (
              <option key={t.name} value={t.name}>
                #{t.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>范围</label>
          <select className="select" value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}>
            <option value="all">全部卡片（保持率低的优先）</option>
            <option value="due">仅到期卡片</option>
            <option value="weak">最容易遗忘的卡片</option>
            <option value="new">仅新卡片</option>
          </select>
        </div>
        <div className="field">
          <label>数量上限</label>
          <input className="input" type="number" min="1" max="500" value={f.limit} onChange={(e) => setF({ ...f, limit: Number(e.target.value) })} />
        </div>
      </div>
    </Modal>
  );
}
