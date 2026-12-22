import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api.js';
import { ErrorBox, Icon, fmtDate, useLoad, useMeta, useDialog, useToast } from '../components/ui.jsx';
import { MdField } from '../components/KpEditor.jsx';
import Markdown from '../components/Markdown.jsx';
import './questions.css';

const outcomes = { wrong: '答错', hinted: '提示后答对', guessed: '猜对', correct: '独立答对' };
const tabs = { all: '全部题目', mistakes: '错题本', pending: '待重做', due: '已到期', new: '未作答', correct: '已答对' };
const blank = { outcome: '', mistakes: [], answer: '', reason: '', duration_seconds: 0 };
const size = 20;

function Bank({ kp }) {
  const [params, setParams] = useSearchParams();
  const { search } = useLocation();
  const { status = 'all', q = '', mistake = '', offset = '0' } = Object.fromEntries(params);
  const [keyword, setKeyword] = useState(q);
  const meta = useMeta();
  const list = useLoad(() => api.get('/questions' + qs({ status, q, mistake, offset, kp_id: kp?.id, limit: size })), [search, kp?.id]);
  const data = list.data;
  const change = (patch) => setParams(qs({ ...Object.fromEntries(params), offset: '', ...patch }));
  useEffect(() => setKeyword(q), [q]);
  useEffect(() => {
    if (data && !list.loading && !data.items.length && +offset > 0) change({ offset: '' });
  }, [data, list.loading]);
  return <>
    <div className="page-head">
      <div><h1>题库与错题</h1><p>独立答对后结束重做，错题本保留历次错因。</p></div>
      <Link className="btn primary" to={'/questions/new' + search}><Icon name="plus" />录入题目</Link>
    </div>
    <div className="row q-tabs">
      {Object.entries(tabs).map(([key, label]) =>
        <button key={key} aria-pressed={status === key} onClick={() => change({ status: key })}>{label}</button>)}
    </div>
    {status === 'mistakes' && data?.recent_mistakes?.length > 0 && <div className="card card-pad stack" style={{ marginBottom: 16 }}>
      <div className="row"><b>近 30 天错因</b><span className="small muted">按筛选结果统计，每类按题去重，单题可有多个错因</span></div>
      <div className="row">{data.recent_mistakes.map(r => <button key={r.mistake} className="btn sm" onClick={() => change({ mistake: r.mistake })}>{r.mistake} · {r.questions} 道</button>)}</div>
    </div>}
    <div className="card">
      <form className="row q-filter" onSubmit={e => { e.preventDefault(); change({ q: keyword.trim() }); }}>
        <input className="input" type="search" aria-label="搜索题目" placeholder="搜索标题、题干、来源或方法" value={keyword} onChange={e => setKeyword(e.target.value)} />
        <button className="btn"><Icon name="search" />搜索</button>
        <select className="select" aria-label="历史错因" value={mistake} onChange={e => change({ mistake: e.target.value })}>
          <option value="">全部历史错因</option>
          {meta.mistake_types.map(m => <option key={m}>{m}</option>)}
        </select>
        {kp && <button type="button" className="btn" onClick={() => change({ kp_id: '' })}>{kp.title} ×</button>}
        {(q || mistake) && <button type="button" className="btn ghost" onClick={() => change({ q: '', mistake: '' })}>清空筛选</button>}
        <span className="spacer" /><span className="muted small">{list.loading ? '查询中…' : data && '共 ' + data.total + ' 道'}</span>
      </form>
      <ErrorBox error={list.error} />
      {data?.items.map(item => (
        <Link className="q-item" key={item.id} to={'/questions/' + item.id + search}>
          <div className="stack">
            <strong>{item.title}</strong>
            <div className="row small muted">
              {item.source && <span>{item.source}</span>}
              <span>作答 {item.attempts} 次</span>
              {item.mistakes.map(m => <span key={m} className="tag">{m}</span>)}
            </div>
          </div>
          <div className="q-state">
            <span className={'pill lv-' + (!item.outcome ? '未学习' : item.outcome === 'correct' ? '牢固' : '一般')}>{outcomes[item.outcome] || '未作答'}</span>
            {item.due_day && <div className="small muted">{item.due ? '已到期' : item.due_day + ' 重做'}</div>}
          </div>
          <Icon name="caret" />
        </Link>
      ))}
      {data?.total === 0 && <div className="empty">{status === 'due' ? '目前没有到期的错题。' : '这里还没有题目。可切换筛选条件，或录入一道题。'}</div>}
      {data?.total > size && <div className="row q-filter">
        <button className="btn" disabled={!+offset} onClick={() => change({ offset: +offset - size })}>上一页</button>
        {1 + Math.floor(+offset / size)} / {Math.ceil(data.total / size)}
        <button className="btn" disabled={+offset + size >= data.total} onClick={() => change({ offset: +offset + size })}>下一页</button>
      </div>}
    </div>
  </>;
}

export function KnowledgePicker({ value, onChange, question = false }) {
  const [query, setQuery] = useState('');
  const results = useLoad(() => query.trim() ? api.get((question ? '/questions' : '/knowledge') + qs({ q: query.trim(), limit: 10 })) : null, [query]);
  return <div className="field">
    <label htmlFor={question ? 'question-query' : 'kp-query'}>{question ? '关联题目' : '关联知识点'}</label>
    <div className="row">{value.map(k => <button key={k.id} className="btn sm" onClick={() => onChange(value.filter(i => i.id !== k.id))}>{k.title} ×</button>)}</div>
    <input id={question ? 'question-query' : 'kp-query'} className="input" value={query} onChange={e => setQuery(e.target.value)} placeholder={question ? '搜索题目标题或题干，可关联多道题' : '输入关键词查找知识点，可关联多个'} />
    <ErrorBox error={results.error} />
    {results.data?.total === 0 && <span className="hint">没有匹配结果</span>}
    {results.data?.items.filter(k => !value.some(i => i.id === k.id)).map(k =>
      <button key={k.id} className="btn ghost" onClick={() => { onChange([...value, k]); setQuery(''); }}>{k.title} · {question ? k.source || '题库' : k.directory_path || '未归类'}</button>)}
  </div>;
}

function Evaluation({ value, update }) {
  const meta = useMeta();
  return <>
    <div className="row"><b>作答结果</b>
      {Object.entries(outcomes).map(([key, label]) =>
        <button key={key} className={'btn sm' + (value.outcome === key ? ' primary' : '')}
          onClick={() => update({ outcome: key, mistakes: key === 'correct' ? [] : value.mistakes })}>{label}</button>)}
    </div>
    {value.outcome && value.outcome !== 'correct' && <>
      <div className="row"><b>错因</b>{meta.mistake_types.map(m =>
        <label className="check" key={m}><input type="checkbox" checked={value.mistakes.includes(m)}
          onChange={e => update({ mistakes: e.target.checked ? [...value.mistakes, m] : value.mistakes.filter(t => t !== m) })} />{m}</label>)}</div>
      <div className="muted small">本题会加入错题本，下一学习日安排重做。</div>
    </>}
    <label className="field">复盘笔记
      <textarea className="textarea" value={value.reason} placeholder="哪里卡住了？下次看到什么条件应当想到这个方法？" onChange={e => update({ reason: e.target.value })} />
    </label>
    <label className="row">用时（秒）<input className="input" style={{ width: 110 }} type="number" min="0" max="86400" value={value.duration_seconds || ''} placeholder="可选" onChange={e => update({ duration_seconds: Number(e.target.value) })} /></label>
  </>;
}

function Editor({ question, kp, submit, busy, cancel }) {
  const [form, setForm] = useState(question || { title: '', source: '', stem: '', solution: '', method: '' });
  const [links, setLinks] = useState(question?.knowledge_points || (kp ? [kp] : []));
  const [log, setLog] = useState(false);
  const [attempt, setAttempt] = useState({ ...blank, outcome: 'wrong' });
  const update = patch => setAttempt(a => ({ ...a, ...patch }));
  const edit = (key, value) => setForm(f => ({ ...f, [key]: value }));
  const save = () => {
    const { title, source, stem, solution, method } = form;
    submit({ title, source, stem, solution, method, kp_ids: links.map(k => k.id), attempt: log ? attempt : undefined });
  };
  return <div className="stack">
    <h1>{question ? '编辑题目' : '录入题目'}</h1>
    <div className="card card-pad stack">
      <div className="grid grid-2">
        <label className="field">标题 *<input className="input" maxLength={200} value={form.title} onChange={e => edit('title', e.target.value)} /></label>
        <label className="field">来源<input className="input" maxLength={500} placeholder="教材页码、年份或题号" value={form.source} onChange={e => edit('source', e.target.value)} /></label>
      </div>
      <MdField label="题干 *" value={form.stem} onChange={v => edit('stem', v)} placeholder="可直接粘贴截图，支持 Markdown 和 $公式$" />
      <MdField label="参考解答" value={form.solution} rows={4} onChange={v => edit('solution', v)} />
      <MdField label="解题方法与易错点" value={form.method} rows={3} onChange={v => edit('method', v)} />
      <KnowledgePicker value={links} onChange={setLinks} />
    </div>
    {!question && <div className="card card-pad stack">
      <label className="check"><input type="checkbox" checked={log} onChange={e => setLog(e.target.checked)} />同时记录本次作答（录入错题）</label>
      {log && <><MdField label="我的作答" value={attempt.answer} rows={3} onChange={answer => update({ answer })} /><Evaluation value={attempt} update={update} /></>}
    </div>}
    <div className="row"><button className="btn primary" onClick={save} disabled={busy || !form.title.trim() || !form.stem.trim()}>保存题目</button>
      <button className="btn" disabled={busy} onClick={cancel}>取消</button></div>
  </div>;
}

function Reference({ question }) {
  return <div className="card card-pad stack">
    <h3>参考解答</h3>
    {question.solution ? <Markdown>{question.solution}</Markdown> : <span className="muted">尚未录入参考解答，可自行核对后评分。</span>}
    {question.method && <><h3>解题方法与易错点</h3><Markdown>{question.method}</Markdown></>}
    <div className="row">{question.knowledge_points.map(k =>
      <Link key={k.id} className="btn sm" to={'/kb/' + k.id}><Icon name="link" />{k.title}</Link>)}</div>
  </div>;
}

function Practice({ question, busy, submit, cancel }) {
  const [attempt, setAttempt] = useState(blank);
  const [start] = useState(Date.now);
  const [shown, setShown] = useState(false);
  const update = patch => setAttempt(a => ({ ...a, ...patch }));
  const reveal = () => {
    update({ duration_seconds: Math.min(86400, Math.round((Date.now() - start) / 1000)) });
    setShown(true);
  };
  return <>
    <div className="card card-pad stack">
      <MdField label="我的作答" value={attempt.answer} onChange={answer => update({ answer })} placeholder="写下思路、粘贴草稿截图，或在纸上完成后直接核对。" />
      {!shown && <div className="row"><button className="btn primary" onClick={reveal}>核对答案并评分</button>
        <button className="btn" onClick={cancel}>退出练习</button></div>}
    </div>
    {shown && <>
      <Reference question={question} />
      <div className="card card-pad stack">
        <Evaluation value={attempt} update={update} />
        <div className="row">
          <button className="btn primary" disabled={!attempt.outcome || busy} onClick={() => submit(attempt)}>保存作答</button>
          <button className="btn" disabled={busy} onClick={cancel}>放弃本次</button>
        </div>
      </div>
    </>}
  </>;
}

function History({ attempts }) {
  return <div className="card">
    <div className="card-head"><h2>作答历史 · {attempts.length} 次</h2></div>
    {!attempts.length && <div className="card-pad muted">还没有作答记录。</div>}
    {attempts.map(a => <article key={a.id} className="card-pad stack">
      <div className="row">
        <b>{outcomes[a.outcome]}</b>
        {a.mistakes.map(m => <span className="tag" key={m}>{m}</span>)}
        <span className="spacer" />
        <span className="small muted">{a.duration_seconds > 0 && a.duration_seconds + ' 秒 · '}{fmtDate(a.attempted_at, true)}</span>
      </div>
      {a.answer && <><span className="label">我的作答</span><Markdown>{a.answer}</Markdown></>}
      {a.reason && <><span className="label">复盘笔记</span><Markdown>{a.reason}</Markdown></>}
    </article>)}
  </div>;
}

function Workspace({ id }) {
  const [params] = useSearchParams();
  const { search } = useLocation();
  const navigate = useNavigate();
  const toast = useToast();
  const dialog = useDialog();
  const fresh = id === 'new';
  const [mode, setMode] = useState(fresh ? 'edit' : 'detail');
  const [busy, setBusy] = useState(false);
  const kpId = params.get('kp_id');
  const kp = useLoad(() => kpId && (!id || fresh) ? api.get('/knowledge/' + kpId) : null, [kpId, id]);
  const detail = useLoad(() => id && !fresh ? api.get('/questions/' + id) : null, [id]);
  const question = detail.data;
  const back = '/questions' + search;
  const run = async action => {
    setBusy(true);
    try { await action(); } catch (e) { toast(e); } finally { setBusy(false); }
  };
  const save = data => run(async () => {
    const result = fresh ? await api.post('/questions', data) : await api.patch('/questions/' + id, data);
    toast('题目已保存');
    if (fresh) navigate('/questions/' + result.id + search, { replace: true });
    else { detail.setData(result); setMode('detail'); }
  });
  const record = attempt => run(async () => {
    const result = await api.post('/questions/' + id + '/attempts', attempt);
    detail.setData(result);
    setMode('detail');
    toast(result.attempts[0].due_day ? '已记录，下一学习日重做' : '已记录独立答对');
  });
  const remove = async () => {
    if (await dialog.confirm('永久删除这道题及其全部作答记录？关联知识点会保留。', { title: '删除题目', okText: '删除', danger: true })) {
      run(async () => { await api.del('/questions/' + id); navigate(back, { replace: true }); });
    }
  };
  useEffect(() => { document.querySelector('.main')?.scrollTo(0, 0); }, [mode, id, search]);
  if (detail.error || kp.error) return <><Link to="/questions">返回题库</Link><ErrorBox error={detail.error || kp.error} /></>;
  if (kp.loading || detail.loading) return <div className="muted">加载中…</div>;
  if (!id) return <Bank kp={kp.data} />;
  if (mode === 'edit') return <Editor question={question} kp={kp.data} submit={save} busy={busy} cancel={() => fresh ? navigate(back) : setMode('detail')} />;
  const latest = question.attempts[0];
  return <div className="stack">
    <div className="row">
      <Link to={back} className="btn ghost"><Icon name="back" />返回题库</Link>
      <span className="spacer" />
      {mode === 'detail' && <>
        <button className="btn danger ghost" disabled={busy} onClick={remove}>删除</button>
        <button className="btn" disabled={busy} onClick={() => setMode('edit')}>编辑</button>
        <button className="btn primary" disabled={busy} onClick={() => setMode('practice')}><Icon name="play" />{latest ? '重新作答' : '开始作答'}</button>
      </>}
    </div>
    <div className="card card-pad stack">
      <h1>{question.title}</h1>
      {question.source && <span className="muted">{question.source}</span>}
      <Markdown>{question.stem}</Markdown>
    </div>
    {mode === 'practice' ? <Practice question={question} busy={busy} submit={record} cancel={() => setMode('detail')} /> : <>
      <div className="row">
        <Link to={'/training?question_id=' + question.id}>关联解题方法或辨析命题 →</Link>
      </div>
      {latest && <div className="muted">上次{outcomes[latest.outcome]} · {latest.due_day ? latest.due_day + ' 安排重做' : '当前无需重做'}</div>}
      <details><summary>查看参考解答、方法与关联知识点（{question.knowledge_points.length}）</summary><Reference question={question} /></details>
      <details><summary>查看作答历史（{question.attempts.length}）</summary><History attempts={question.attempts} /></details>
    </>}
  </div>;
}

export default function Questions() {
  const { id } = useParams();
  return <div className="page questions"><Workspace id={id} /></div>;
}
