import { zoneLabel } from '../time.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import RichText, { renderCloze } from '../components/Markdown.jsx';
import PrivateImage, { Images } from './PrivateImage.jsx';
import { renderField, reviewPlan } from './model.js';

function Markdown(props) { return <RichText {...props} imageComponent={PrivateImage}/>; }

function Point({ point }) {
  const [open, setOpen] = useState(false);
  return <details className="point" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary style={{cursor:'pointer'}}>{point.title}</summary>
    {open && ['content','formula','proof','examples','pitfalls','notes'].map(k =>
      point[k] && <Markdown key={k} formula={k==='formula'}>{point[k]}</Markdown>)}
  </details>;
}

function useCardTimer(id, reps, paused) {
  const elapsed = useRef(0);
  const start = useRef(null);
  useEffect(() => { elapsed.current = 0; }, [id, reps]);
  useEffect(() => {
    if (!id || paused) return;
    function stop() {
      if (start.current !== null) elapsed.current += performance.now() - start.current;
      start.current = null;
    }
    function update() {
      stop();
      if (!document.hidden) start.current = performance.now();
    }
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      stop();
    };
  }, [id, reps, paused]);
  return () => Math.min(1800000, Math.round(elapsed.current + (start.current === null ? 0 : performance.now() - start.current)));
}

export default function Review({ row, rate, busy, client, tick }) {
  const [query, search] = useState('');
  const [library, browse] = useState(false);
  const [shown, reveal] = useState(null);
  const plan = useMemo(() => reviewPlan(row, new Date()), [row,tick]);
  const {queue} = plan;
  const c = queue[0];
  const duration = useCardTimer(c?.card_id, c?.reps, library || busy);
  const show = c && shown === c.card_id;
  const field = key => renderField(c[key], c.point);
  const points = row.snapshot.points.filter(p => [p.title,p.content,p.notes].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  return <Images.Provider value={{client, owner:row.owner_id, library:row.library, images:row.snapshot.images}}>
    <nav className="cloud-tabs" aria-label="学习方式">
      <button className="btn" aria-pressed={!library} onClick={()=>browse(false)}>{plan.legacy ? '可复习' : '今日待复习'} · {queue.length}</button>
      <button className="btn" aria-pressed={library} onClick={()=>browse(true)}>知识库 · {row.snapshot.points.length}</button>
    </nav>
    <div className="cloud-meta"><span>{row.snapshot.cards.length} 张卡片</span>
      <strong>{busy ? '提交中…' : row.events.length ? '已存云端 · 待电脑接收 ' + row.events.length + ' 条' : '暂无待接收评分'}</strong></div>
    {!library ? <section className="card card-pad stack question">
      {plan.legacy ? <div className="muted">尚未收到电脑的每日计划，当前包含所有可学习的新卡。请用新版桌面端同步。</div>
        : <details className="muted">
          <summary>今日已复习 {plan.done} 次 · 剩余 {queue.length} 张{plan.estimated ? '（预计）' : ''}</summary>
          {row.snapshot.daily.timeZone && <>{zoneLabel(row.snapshot.daily.timeZone)} · 每日 {row.snapshot.daily.startHour}:00 换日。</>}每日预算 {plan.minutes} 分钟。另有 {plan.deferred} 张到期卡片顺延，{plan.unplanned} 张新卡未安排。
          {plan.untimed > 0 && ` 其中 ${plan.untimed} 次复习未计时。`}
          {plan.estimated && ' 电脑同步后会更新计划。'}
        </details>}
      {c ? <>
        <h2>{c.point.title}</h2>
        <Markdown>{c.type === 'cloze' ? renderCloze(field('prompt'), !show) : field('prompt') || '回忆这个知识点'}</Markdown>
        {!show && field('hint') && <details key={c.card_id}><summary>提示</summary><Markdown>{field('hint')}</Markdown></details>}
        {show ? <>
          <div className="cloud-answer"><div className="cloud-caption">参考答案</div>
            <Markdown>{field('answer') || c.point.content}</Markdown></div>
          <div className="cloud-ratings">
            {['忘记','困难','掌握','轻松'].map((label,i) => <button className="btn" disabled={busy} key={label}
              onClick={() => rate(c,i+1,duration()).then(ok => { if (ok) { reveal(null); window.scrollTo(0,0); } })}>{label}</button>)}
          </div>
        </> : <button className="btn primary" onClick={() => reveal(c.card_id)}>查看答案</button>}
      </> : <h2>{plan.legacy ? '暂时没有到期的卡片' : '今日计划已完成'}</h2>}
    </section> : <section className="card card-pad stack">
      <input className="input" type="search" aria-label="搜索知识库" placeholder="搜索标题、正文或笔记" value={query} onChange={e=>search(e.target.value)} />
      {query && <span className="muted">找到 {points.length} 个知识点</span>}
      {points.map(p => <Point key={p.id} point={p} />)}
    </section>}
  </Images.Provider>;
}
