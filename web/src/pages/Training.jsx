import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import { Icon, ErrorBox, useLoad, useToast, useDialog, fmtDate, pct } from '../components/ui.jsx';
import Markdown from '../components/Markdown.jsx';
import { MdField } from '../components/KpEditor.jsx';
import { KnowledgePicker } from './Questions.jsx';
import './training.css';

const tabs = { method: '解题方法库', claim: '易混淆命题', practice: '开始训练', history: '训练记录' };
const modes = { choice: '题型识别', recall: '自由回忆', judgment: '判断辨析' };
const instructions = {
  choice: '先看题干，选出一种已关联的可用解法，无需计算。',
  recall: '不看选项，写下第一步，再对照方法自评。',
  judgment: '判断命题真假，尝试写出证明、反例或缺少的条件。',
};

function shuffle(items) {
  const a = [...items];
  for (let i = a.length - 1; i > 0; --i) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function Editor({ initial, close, saved }) {
  const [draft, set] = useState(initial);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const method = draft.kind === 'method';
  const field = key => ({ value: draft[key] || '', onChange: value => set(d => ({ ...d, [key]: value })) });
  const save = async () => {
    setBusy(true);
    const { kind, title, cues, explanation, pitfalls, truth, questions, knowledge_points } = draft;
    const body = { kind, title, cues, explanation, pitfalls, truth: method ? undefined : truth,
      question_ids: questions.map(q => q.id), kp_ids: knowledge_points.map(k => k.id) };
    try {
      if (draft.id) await api.put('/training/' + draft.id, body);
      else await api.post('/training', body);
      saved();
    } catch (e) { toast(e); } finally { setBusy(false); }
  };
  return <div className="stack">
    <h1>{draft.id ? '编辑' : '新建'}{method ? '解题方法' : '辨析命题'}</h1>
    <div className="card card-pad stack">
      {method ? <label className="field">方法名称 *
        <input className="input" placeholder="例如：用导数定义求极限" value={draft.title} onChange={e => field('title').onChange(e.target.value)} />
      </label> : <>
        <MdField label="待判断的命题 *" rows={3} placeholder="只写命题，答案在下方选择" {...field('title')} />
        <div className="row"><b>标准答案 *</b>{[true, false].map(flag =>
          <button key={String(flag)} className={'btn' + (draft.truth === flag ? ' primary' : '')} onClick={() => field('truth').onChange(flag)}>{flag ? '正确' : '错误'}</button>)}</div>
      </>}
      <MdField rows={3} label={method ? '识别特征与适用条件 *' : '容易混淆的条件'} {...field('cues')} />
      <MdField rows={5} label={method ? '解题步骤与典型变式 *' : '证明、反例或正确表述 *'} {...field('explanation')} />
      <MdField rows={3} label={method ? '不适用情形与易错点' : '逆命题与辨析要点'} {...field('pitfalls')} />
      <KnowledgePicker {...field('knowledge_points')} />
      <KnowledgePicker question {...field('questions')} />
      {method && <span className="muted small">关联的题目将加入题型识别和自由回忆。同一题可以关联多种有效方法。</span>}
    </div>
    <div className="row">
      <button className="btn primary" disabled={busy || !draft.title.trim() || !draft.explanation?.trim() || (method ? !draft.cues?.trim() : typeof draft.truth !== 'boolean')} onClick={save}>保存</button>
      <button className="btn" disabled={busy} onClick={close}>取消</button>
    </div>
  </div>;
}

function Entry({ item, edit, remove, practice }) {
  const method = item.kind === 'method';
  return <article className="card card-pad stack">
    <div className="row">
      <span className="pill lv-良好">{method ? item.questions.length + ' 道关联题' : '判断题'}</span>
      <span className="spacer" />
      {(!method || item.questions.length > 0) && <button className="btn sm" onClick={practice}><Icon name="play" />练习</button>}
      <button className="btn sm ghost" onClick={edit}>编辑</button>
      <button className="btn sm ghost danger" onClick={remove}>删除</button>
    </div>
    <div className="tr-title"><Markdown>{item.title}</Markdown></div>
    {method && <Markdown>{item.cues}</Markdown>}
    <details>
      <summary>{method ? '步骤与易错点' : '查看答案与解析'}</summary>
      {!method && <><b>{item.truth ? '正确' : '错误'}</b><Markdown>{item.cues}</Markdown></>}
      <Markdown>{item.explanation}</Markdown>
      {item.pitfalls && <><h3>辨析要点</h3><Markdown>{item.pitfalls}</Markdown></>}
    </details>
    <div className="row">
      {item.knowledge_points.map(k => <Link className="tag" key={k.id} to={'/kb/' + k.id}>{k.title}</Link>)}
      {item.questions.map(q => <Link className="btn sm" key={q.id} to={'/questions/' + q.id}>{q.title}</Link>)}
    </div>
  </article>;
}

function Result({ log }) {
  return <div className="stack">
    <div className="row">
      <span className={'pill ' + (log.correct ? 'lv-牢固' : 'lv-薄弱')}>{log.correct ? '答对' : '需巩固'}</span>
      <span className="muted small">{modes[log.mode]} · {log.seconds} 秒 · {fmtDate(log.created_at, true)}</span>
    </div>
    <b>我的回答</b><Markdown>{log.response}</Markdown>
    <b>参考解析</b><Markdown>{log.reference}</Markdown>
    {log.question_id && <Link to={'/questions/' + log.question_id}>回到原题查看完整解答 →</Link>}
  </div>;
}

function Round({ mode, target, limit, methods, linked, last, next }) {
  const toast = useToast();
  const [options] = useState(() => {
    const valid = shuffle(linked);
    const other = shuffle(methods.filter(m => !valid.some(v => v.id === m.id)));
    return shuffle([...valid.slice(0, 1), ...other.slice(0, 3)]);
  });
  const [start] = useState(Date.now);
  const [elapsed, setElapsed] = useState(0);
  const [note, setNote] = useState('');
  const [revealed, reveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const seconds = () => Math.min(86400, Math.floor((Date.now() - start) / 1000));
  useEffect(() => {
    if (result || revealed || busy) return;
    const timer = setInterval(() => setElapsed(seconds()), 500);
    return () => clearInterval(timer);
  }, [result, revealed, busy]);
  const submit = async answer => {
    setBusy(true);
    const duration = revealed ? elapsed : seconds();
    setElapsed(duration);
    try {
      setResult(await api.post('/training/submit', { mode, id: target.id, note, seconds: duration, ...answer }));
    } catch (e) { toast(e); } finally { setBusy(false); }
  };
  return <div className="card card-pad stack">
    <div className="row">
      <span className="muted">{instructions[mode]}</span><span className="spacer" />
      <strong className={limit && elapsed > limit ? 'tr-over' : ''}>{elapsed} 秒{limit > 0 && ' / ' + limit + ' 秒'}</strong>
    </div>
    <div className="tr-prompt"><Markdown>{target.stem}</Markdown></div>
    {result ? <>
      <Result log={result} />
      <button className="btn primary" onClick={() => next(result)}>{last ? '查看本轮结果' : '下一题 →'}</button>
    </> : <>
      {mode === 'choice' ? <div className="grid grid-2">
        {options.map((option, i) => <button className="btn tr-option" key={option.id} disabled={busy} onClick={() => submit({ method_id: option.id })}>
          <b>{'ABCD'[i]}</b><Markdown>{option.title}</Markdown>
        </button>)}
      </div> : <textarea className="textarea" aria-label="我的思路" disabled={busy || revealed} placeholder={mode === 'recall' ? '写下方法与第一步…' : '可选，尝试写出证明或构造反例…'} value={note} onChange={e => setNote(e.target.value)} />}
      {mode === 'recall' && revealed && linked.map(m => <div className="stack" key={m.id}>
        <b>{m.title}</b><Markdown>{m.cues}</Markdown><Markdown>{m.explanation}</Markdown><Markdown>{m.pitfalls}</Markdown>
      </div>)}
      <div className="row">
        {mode === 'judgment' && [true, false].map(truth => <button className="btn" key={String(truth)} disabled={busy} onClick={() => submit({ truth })}>{truth ? '正确' : '错误'}</button>)}
        {mode === 'recall' && (!revealed ?
          <button className="btn primary" disabled={!note.trim() || busy} onClick={() => { setElapsed(seconds()); reveal(true); }}>对照解题方法</button> :
          [true, false].map(flag => <button key={String(flag)} className="btn" disabled={busy} onClick={() => submit({ self_correct: flag })}>{flag ? '思路正确' : '仍需练习'}</button>))}
        {!revealed && <button className="btn ghost" disabled={busy} onClick={() => submit({ skip: true })}>没有思路</button>}
      </div>
    </>}
  </div>;
}

function Session({ batch, methods, items, exit }) {
  const [targets, setTargets] = useState(batch.targets);
  const [logs, setLogs] = useState([]);
  const missed = targets.filter((_, i) => logs[i]?.correct === 0);
  const current = targets[logs.length];
  const linked = items.filter(i => i.kind === 'method' && i.questions.some(q => q.id === current?.id));
  return <div className="stack">
    <div className="row">
      <h1>{modes[batch.mode]}</h1><span className="muted">{Math.min(logs.length + 1, targets.length)} / {targets.length}</span>
      <span className="spacer" /><button className="btn" onClick={exit}>结束训练</button>
    </div>
    <progress value={logs.length} max={targets.length} />
    {current ? <Round key={current.id} mode={batch.mode} target={current} limit={batch.limit} methods={methods} linked={linked}
      last={logs.length + 1 === targets.length} next={r => setLogs([...logs, r])} /> :
      <div className="card card-pad stack">
        <h2>本轮答对 {logs.length - missed.length} / {logs.length} 道</h2>
        <span className="muted">用时 {logs.reduce((s, l) => s + l.seconds, 0)} 秒 · {missed.length} 道需要巩固</span>
        <div className="row">
          {missed.length > 0 && <button className="btn primary" onClick={() => { setTargets(shuffle(missed)); setLogs([]); }}>只练本轮错题</button>}
          <button className="btn" onClick={exit}>返回训练中心</button>
        </div>
        {logs.map(l => <details key={l.id}><summary>{l.correct ? '答对' : '需巩固'} · 第 {logs.indexOf(l) + 1} 题</summary>
          <Markdown>{l.prompt}</Markdown><Result log={l} /></details>)}
      </div>}
  </div>;
}

function Setup({ questions, claims, methods, start }) {
  const [mode, setMode] = useState(!questions.length && claims.length ? 'judgment' : methods.length < 2 ? 'recall' : 'choice');
  const [limit, setLimit] = useState(15);
  const [count, setCount] = useState(10);
  const [wrong, setWrong] = useState(false);
  const pool = (mode === 'judgment' ? claims : questions).filter(t => !wrong || t.last_correct === 0);
  const blocked = mode === 'choice' && methods.length < 2;
  return <div className="stack">
    <div className="grid grid-3">
      {Object.entries(modes).map(([key, label]) => <button key={key} className="card card-pad tr-mode stack" aria-pressed={key === mode} onClick={() => setMode(key)}>
        <b>{label}</b><span className="muted">{instructions[key]}</span>
      </button>)}
    </div>
    <div className="card card-pad stack">
      <div className="row">
        <label className="row">本轮题量<select className="select" value={count} onChange={e => setCount(+e.target.value)}>
          {[5, 10, 20, 50].map(n => <option key={n} value={n}>{n} 道</option>)}</select></label>
        <label className="row">每题目标<select className="select" value={limit} onChange={e => setLimit(+e.target.value)}>
          {[0, 15, 30, 60, 120].map(n => <option key={n} value={n}>{n ? n + ' 秒' : '不限时'}</option>)}</select></label>
        <label className="check"><input type="checkbox" checked={wrong} onChange={e => setWrong(e.target.checked)} />只练上次未答对的题</label>
      </div>
      <p className="muted">超时会提示，可继续思考。题型识别与自由回忆共用最近一次识别结果，均不影响原题的重做安排。</p>
      {blocked && <span className="muted">选择模式至少需要两种方法。也可先用自由回忆练习。</span>}
      {!pool.length && <span className="muted">{wrong ? '没有符合条件的错题。' : mode === 'judgment' ? '请先在易混淆命题中添加判断题。' : '编辑解题方法并关联题目后即可训练。'}</span>}
      <div><button className="btn primary" disabled={blocked || !pool.length} onClick={() => start({ mode, limit, targets: shuffle(pool).slice(0, count) })}>
        <Icon name="play" /> 开始训练 · {Math.min(count, pool.length)} 道
      </button></div>
    </div>
  </div>;
}

function History({ queue }) {
  return <div className="stack">
    <div className="grid grid-3">
      {Object.entries(modes).map(([key, label]) => {
        const s = queue.stats.find(r => r.mode === key);
        return <div key={key} className="card card-pad stack"><b>{label}</b>
          <h2>{s ? pct(s.hits / s.total) : '暂无记录'}</h2>
          {s && <span className="muted">答对 {s.hits} / {s.total} 次 · 平均 {s.seconds} 秒</span>}
        </div>;
      })}
    </div>
    <div className="card card-pad stack">
      <h3>最近 50 次作答</h3>
      {!queue.history.length && <p className="muted">完成首次训练后，可在这里回看每次的回答和解析。</p>}
      {queue.history.map(r => <details key={r.id}>
        <summary>{fmtDate(r.created_at, true)} · {modes[r.mode]} · {r.correct ? '答对' : '需巩固'} · {r.seconds} 秒</summary>
        <Markdown>{r.prompt}</Markdown><Result log={r} />
      </details>)}
    </div>
  </div>;
}

export default function Training() {
  const [params, setParams] = useSearchParams();
  const tab = Object.hasOwn(tabs, params.get('tab')) ? params.get('tab') : 'method';
  const kp = Number(params.get('kp_id'));
  const question = Number(params.get('question_id'));
  const [draft, setDraft] = useState(null);
  const [batch, setBatch] = useState(null);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const dialog = useDialog();
  const data = useLoad(() => Promise.all([
    api.get('/training'), api.get('/training/queue'),
    kp ? api.get('/knowledge/' + kp) : null, question ? api.get('/questions/' + question) : null,
  ]), [kp, question]);
  useEffect(() => { document.querySelector('.main')?.scrollTo(0, 0); }, [draft, batch, tab]);
  const go = key => {
    const next = new URLSearchParams(params);
    next.set('tab', key);
    setParams(next);
    setQuery('');
  };
  const action = async (fn, msg) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); await data.reload(); toast(msg); } catch (e) { toast(e); } finally { setBusy(false); }
  };
  const remove = async item => {
    if (await dialog.confirm('删除后会移除关联。删除命题还会清除该命题的训练记录。题库与知识点不受影响。', { title: '删除条目', danger: true, okText: '删除' }))
      action(() => api.del('/training/' + item.id), '条目已删除');
  };
  const examples = async () => {
    if (await dialog.confirm('将添加 3 道极限题、3 种方法与 4 道判断题。同名条目已存在时会取消全部导入。', { title: '导入高数示例', okText: '导入' }))
      action(() => api.post('/training/examples'), '已导入，点击开始训练即可练习');
  };
  if (data.error) return <div className="page"><ErrorBox error={data.error} /><Link to="/training">返回全部条目</Link></div>;
  if (!data.data || data.loading) return <div className="page muted">加载中…</div>;
  const [{ items }, queue, point, source] = data.data;
  const scoped = items.filter(i => (!kp || i.knowledge_points.some(k => k.id === kp)) && (!question || i.questions.some(q => q.id === question)));
  const pool = i => queue.questions.filter(q => (!question || q.id === question) && i.questions.some(t => t.id === q.id));
  const available = new Set(scoped.filter(i => i.kind === 'method').flatMap(i => i.questions.map(q => q.id)));
  const questions = queue.questions.filter(q => available.has(q.id) && (!question || q.id === question));
  const claimIds = new Set(scoped.filter(i => i.kind === 'claim').map(i => i.id));
  const claims = queue.claims.filter(t => claimIds.has(t.id));
  const entries = scoped.filter(i => i.kind === tab && [i.title, i.explanation, i.cues, i.pitfalls, ...i.questions.map(q => q.title), ...i.knowledge_points.map(k => k.title)]
    .join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const method = tab === 'method';
  const create = () => setDraft({ kind: tab, title: '', explanation: method ? source?.method || '' : '', knowledge_points: point ? [point] : source?.knowledge_points || [], questions: source ? [source] : [] });
  const scopedIds = new Set(scoped.map(i => i.id));
  const linkable = items.filter(i => i.kind === tab && !scopedIds.has(i.id));
  const link = id => {
    const i = linkable.find(r => r.id === id);
    if (!i) return;
    const add = (rows, target) => target && !rows.some(r => r.id === target.id) ? [...rows, target] : rows;
    setDraft({ ...i, questions: add(i.questions, source), knowledge_points: add(i.knowledge_points, point) });
  };
  return <div className="page questions training">
    {draft ? <Editor initial={draft} close={() => setDraft(null)} saved={() => { setDraft(null); setQuery(''); data.reload(); toast('已保存'); }} /> :
      batch ? <Session batch={batch} methods={queue.methods} items={items} exit={() => { setBatch(null); data.reload(); }} /> : <>
        <div className="page-head">
          <div><h1>方法与辨析</h1><p>{questions.length} 道识别题 · {claims.length} 道辨析题</p></div>
          <div className="row">
            {!kp && !question && !items.length && <button className="btn" disabled={busy} onClick={examples}>导入高数示例</button>}
            {(method || tab === 'claim') && <button className="btn primary" onClick={create}><Icon name="plus" />{method ? '新建方法' : '新建命题'}</button>}
          </div>
        </div>
        <div className="row q-tabs">
          {Object.entries(tabs).map(([key, label]) => <button key={key} aria-pressed={tab === key} onClick={() => go(key)}>{label}</button>)}
        </div>
        {(point || source) && <div className="row tr-scope">
          <Link to={point ? '/kb/' + kp : '/questions/' + question}>{point?.title || source.title}</Link>
          <Link className="btn sm" to={'/training?tab=' + tab}>取消筛选</Link>
          {tab === 'history' && <span className="muted">记录统计覆盖全部训练</span>}
          {linkable.length > 0 && <select className="select" aria-label="关联已有条目" value="" onChange={e => link(+e.target.value)}>
            <option value="">关联已有{method ? '方法' : '命题'}…</option>
            {linkable.map(i => <option key={i.id} value={i.id}>{i.title}</option>)}
          </select>}
        </div>}
        {tab === 'history' ? <History queue={queue} /> :
          tab === 'practice' ? <Setup questions={questions} claims={claims} methods={queue.methods} start={setBatch} /> :
          <div className="stack">
            <input className="input" type="search" aria-label="搜索条目" placeholder="搜索名称、识别特征、解析、关联题目或知识点" value={query} onChange={e => setQuery(e.target.value)} />
            {!entries.length && <div className="card card-pad stack">
              <h2>{query ? '暂无匹配结果' : method ? '从一道题整理出解题方法' : '把容易混淆的条件写成判断题'}</h2>
              <p className="muted">{method ? '写下看到什么条件会想到这种方法，再关联一道题，即可练习识别。' : '记录真假和依据，作答后再查看证明、反例或遗漏条件。'}</p>
            </div>}
            {entries.map(i => <Entry key={i.id} item={i} edit={() => setDraft(i)} remove={() => remove(i)}
              practice={() => setBatch({ mode: method ? 'recall' : 'judgment', limit: 0, targets: method ? shuffle(pool(i)) : claims.filter(t => t.id === i.id) })} />)}
          </div>}
      </>}
  </div>;
}
