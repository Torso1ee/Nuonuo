import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';
import { useLoad, ErrorBox, MasteryPill, pct } from '../components/ui.jsx';
import { ForecastChart, DailyBars, RetentionLine } from '../components/Charts.jsx';

const LEVELS = ['未学习', '薄弱', '一般', '良好', '牢固'];
const LEVEL_COLORS = { 未学习: 'var(--surface-3)', 薄弱: 'var(--bad)', 一般: 'var(--warn)', 良好: 'var(--series-1)', 牢固: 'var(--good)' };

export default function Stats() {
  const d = useLoad(() => api.get('/stats/dashboard'), []);
  useEffect(() => {
    window.addEventListener('nuonuo:reviews', d.reload);
    return () => window.removeEventListener('nuonuo:reviews', d.reload);
  }, [d.reload]);
  if (d.error) return <div className="page"><ErrorBox error={d.error} /></div>;
  if (!d.data) return <div className="page muted">加载中…</div>;
  const { overview: o, history, forecast, directories, weak, graph } = d.data;
  const last30 = history.slice(-30);
  const totalKp = Object.values(o.mastery_distribution).reduce((a, b) => a + b, 0);
  const week = history.slice(-7);
  const weekReviews = week.reduce((s, x) => s + x.reviews, 0);
  const weekMinutes = week.reduce((s, x) => s + x.minutes, 0);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>学习统计</h1>
          <p>了解自己的记忆状况，找出薄弱环节</p>
        </div>
      </div>

      <div className="grid grid-4">
        <div className="card stat">
          <div className="k">知识点总数</div>
          <div className="v">{o.knowledge_points}</div>
          <div className="d">
            {o.cards} 张卡片，{o.new_cards} 张未学习
          </div>
        </div>
        <div className="card stat">
          <div className="k">今日复习</div>
          <div className="v">
            {o.done_today.reviews}
            <small>次 · 剩余 {o.planned_today} 张</small>
          </div>
          <div className="d">
            {o.done_today.untimed === o.done_today.reviews && o.done_today.reviews ? '未计时' : `已计时 ${o.done_today.minutes} 分钟`}{o.done_today.untimed > 0 && o.done_today.minutes > 0 && ` · ${o.done_today.untimed} 次未计时`} · 到期 {o.due_today} 张
          </div>
        </div>
        <div className="card stat">
          <div className="k">估计记忆保持率</div>
          <div className="v">{pct(o.estimated_retention, 1)}</div>
          <div className="d">目标 {pct(o.target_retention)} · 已学卡片当前平均</div>
        </div>
        <div className="card stat">
          <div className="k">掌握率</div>
          <div className="v">{pct(o.mastery_rate)}</div>
          <div className="d">
            {o.streak ? `连续学习 ${o.streak} 天` : '今天开始连续学习吧'} · 近 7 天 {weekReviews} 次 / {Math.round(weekMinutes)} 分钟
          </div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card-head">
          <h3>知识点掌握度分布</h3>
          <span className="small faint">良好与牢固计入掌握率</span>
        </div>
        <div className="card-pad">
          <div style={{ display: 'flex', height: 14, borderRadius: 7, overflow: 'hidden', gap: 2, background: 'var(--surface)' }} role="img" aria-label="掌握度分布">
            {LEVELS.filter((l) => o.mastery_distribution[l]).map((l) => (
              <div key={l} title={`${l}：${o.mastery_distribution[l]}`} style={{ flex: o.mastery_distribution[l], background: LEVEL_COLORS[l] }} />
            ))}
          </div>
          <div className="legend" style={{ padding: '10px 0 0' }}>
            {LEVELS.map((l) => (
              <span key={l}>
                <span className="sw" style={{ background: LEVEL_COLORS[l] }} />
                {l} {o.mastery_distribution[l]}
                {totalKp ? `（${pct(o.mastery_distribution[l] / totalKp)}）` : ''}
              </span>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="card-head">
            <h3>每日复习次数（近 30 天）</h3>
          </div>
          <DailyBars data={last30} dataKey="reviews" name="复习次数" unit=" 次" />
        </div>
        <div className="card">
          <div className="card-head">
            <h3>每日学习时长（近 30 天）</h3>
          </div>
          <DailyBars data={last30} dataKey="minutes" name="学习时长" unit=" 分钟" />
        </div>
        <div className="card">
          <div className="card-head">
            <h3>复习回忆成功率（近 90 天）</h3>
            <span className="small faint">虚线为目标保持率</span>
          </div>
          <RetentionLine data={history} target={o.target_retention} />
        </div>
        <div className="card">
          <div className="card-head">
            <h3>未来 30 天复习量预测</h3>
            <span className="small faint">{forecast.overloaded_days.length ? `${forecast.overloaded_days.length} 天超过每日上限` : '负担均衡'}</span>
          </div>
          <ForecastChart data={forecast.days} limit={forecast.daily_limit} />
        </div>
      </div>

      <div className="grid grid-2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="card-head">
            <h3>各目录掌握度</h3>
          </div>
          <div className="card-pad bar-list">
            {directories.length ? (
              directories
                .filter((x) => x.depth <= 2)
                .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'))
                .map((x) => (
                  <div className="bl" key={x.id} title={`${x.path}：${x.knowledge_points} 个知识点，${x.cards} 张卡片，已学 ${x.reviewed} 张`}>
                    <Link className="nm" to={`/kb?dir=${x.id}`} style={{ paddingLeft: x.depth * 14, color: x.depth ? 'var(--text-2)' : 'var(--text)', fontWeight: x.depth ? 400 : 550 }}>
                      {x.name}
                    </Link>
                    <div className="track">
                      <div className="fill" style={{ width: `${x.mastery * 100}%` }} />
                    </div>
                    <span className="val">{pct(x.mastery)}</span>
                  </div>
                ))
            ) : (
              <div className="empty">暂无数据</div>
            )}
          </div>
        </div>
        <div className="card">
          <div className="card-head">
            <h3>容易遗忘的知识点</h3>
            {weak.length > 0 && (
              <Link className="btn sm" to="/review?custom=1&mode=weak&limit=30">
                专项复习
              </Link>
            )}
          </div>
          {weak.length ? (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>知识点</th>
                    <th style={{ textAlign: 'right' }}>保持率</th>
                    <th style={{ textAlign: 'right' }}>遗忘次数</th>
                  </tr>
                </thead>
                <tbody>
                  {weak.map((w) => (
                    <tr key={w.id}>
                      <td>
                        <Link to={`/kb/${w.id}`}>{w.title}</Link>
                        <div className="small faint">{w.directory_path || '未归类'}</div>
                      </td>
                      <td style={{ textAlign: 'right' }}>{pct(w.retrievability)}</td>
                      <td style={{ textAlign: 'right' }}>{w.lapses}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty">暂无</div>
          )}
        </div>
      </div>

      <GraphStats g={graph} />
    </div>
  );
}

function GraphStats({ g }) {
  return (
    <>
      <div className="row-between" style={{ margin: '28px 0 12px' }}>
        <h2>知识网络</h2>
        <Link className="btn sm" to="/graph">
          打开图谱
        </Link>
      </div>
      {g.prerequisite_cycles.length > 0 && (
        <div className="alert warn" style={{ marginBottom: 16 }}>
          有 {g.prerequisite_cycles.length} 处前置关系形成循环，无法给出学习顺序。请在图谱中修改其中的关系。
        </div>
      )}
      <div className="grid grid-4">
        <div className="card stat">
          <div className="k">已确认关系</div>
          <div className="v">{g.relationships}</div>
          <div className="d">{g.pending_suggestions} 条建议待确认</div>
        </div>
        <div className="card stat">
          <div className="k">关联覆盖率</div>
          <div className="v">{pct(g.coverage)}</div>
          <div className="d">
            {g.connected_items} 个知识点已有关联，{g.isolated_count} 个孤立
          </div>
        </div>
      </div>
      <div className="grid grid-2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="card-head">
            <h3>薄弱的前置知识</h3>
            <span className="small faint">掌握不足，且是其他知识点的基础</span>
          </div>
          {g.weak_prerequisites.length ? (
            <table className="table">
              <tbody>
                {g.weak_prerequisites.map((w) => (
                  <tr key={w.id}>
                    <td>
                      <Link to={`/graph?center=${w.id}`}>{w.title}</Link>
                      <div className="small faint">{w.dependents} 个知识点以它为基础</div>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <MasteryPill m={w.mastery} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="empty">暂无</div>
          )}
        </div>
        <div className="card">
          <div className="card-head">
            <h3>孤立的知识点</h3>
            <span className="small faint">还没有与其他知识点建立关系</span>
          </div>
          {g.isolated.length ? (
            <div className="card-pad">
              {g.isolated.slice(0, 10).map((k) => (
                <div key={k.id}>
                  <Link to={`/graph?center=${k.id}`}>{k.title}</Link>
                </div>
              ))}
              {g.isolated_count > 10 && <div className="small faint">另有 {g.isolated_count - Math.min(10, g.isolated.length)} 个</div>}
            </div>
          ) : (
            <div className="empty">没有孤立的知识点</div>
          )}
        </div>
      </div>
      {g.topics.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="card-head">
            <h3>各主题掌握度</h3>
            <span className="small faint">由关系相连的知识点为一个主题，以关联最多的知识点命名</span>
          </div>
          <div className="card-pad bar-list">
            {g.topics.map((t) => (
              <div className="bl" key={t.id} title={`${t.title}：${t.items} 个知识点，${t.due_items} 个有到期卡片`}>
                <Link className="nm" to={`/graph?center=${t.id}&depth=3`}>
                  {t.title}
                  <span className="faint">（{t.items}）</span>
                </Link>
                <div className="track">
                  <div className="fill" style={{ width: `${t.mastery * 100}%` }} />
                </div>
                <span className="val">{pct(t.mastery)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
