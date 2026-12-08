import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import { useMeta, useToast, Icon, ErrorBox, fmtInterval } from '../components/ui.jsx';
import Markdown, { renderCloze } from '../components/Markdown.jsx';

const RATINGS = [
  { n: 1, label: '完全忘记' },
  { n: 2, label: '回忆困难' },
  { n: 3, label: '正常回忆' },
  { n: 4, label: '轻松掌握' },
];
const RELEARN_WINDOW = 30 * 60000; // 30 分钟内再次到期的卡片在本次会话中重新出现

const KP_SECTIONS = [
  ['content', '内容'],
  ['formula', '公式'],
  ['proof', '证明 / 推导'],
  ['examples', '例题'],
  ['pitfalls', '易错点'],
  ['notes', '笔记'],
];

export default function Review() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const meta = useMeta();
  const toast = useToast();
  const [queue, setQueue] = useState(null);
  const [idx, setIdx] = useState(0);
  const [card, setCard] = useState(null);
  const [revealed, setRevealed] = useState(false);
  const [typed, setTyped] = useState('');
  const [showKp, setShowKp] = useState(false);
  const [showHint, setShowHint] = useState(false);
  const [notice, setNotice] = useState('');
  const [quiz, setQuiz] = useState(null); // { question, reference_answer, loading, evaluation, evaluating }
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState([]);
  const started = useRef(Date.now());
  const sessionStart = useRef(Date.now());

  const isCustom = params.get('custom') === '1';
  const isGraph = params.get('graph') === '1';
  const scopeLabel = [params.get('tag') && `#${params.get('tag')}`].filter(Boolean).join(' ');

  // 载入队列
  useEffect(() => {
    const p = Object.fromEntries(params.entries());
    const load = isGraph
      ? api
          .post('/graph/review-candidates', {
            item_id: Number(p.item_id),
            scope: p.scope || 'item',
            depth: Number(p.depth) || undefined,
            types: p.types || undefined,
            mode: p.mode || 'all',
            order: p.order || 'default',
            respect_limits: p.respect_limits !== 'false',
            limit: Number(p.limit) || 50,
          })
          .then((r) => {
            const left = r.total_candidates - r.cards.length;
            setNotice([...r.warnings.map((w) => w.message), left > 0 && `另有 ${left} 张卡片因每日上限或数量限制未加入本次复习`].filter(Boolean).join('；'));
            return r.cards;
          })
      : isCustom
      ? api.post('/review/session', { directory_id: p.directory_id ? Number(p.directory_id) : undefined, tag: p.tag || undefined, kp_id: p.kp_id ? Number(p.kp_id) : undefined, mode: p.mode || 'all', limit: Number(p.limit) || 50, include_sub: p.include_sub !== 'false' })
      : api.get(`/review/plan?${new URLSearchParams({ ...(p.directory_id && { directory_id: p.directory_id }), ...(p.tag && { tag: p.tag }), ...(p.extra && { extra: 'true' }) })}`).then((r) => r.queue);
    load.then(setQueue, setError);
  }, [params, isCustom, isGraph]);

  const current = queue?.[idx];

  const startQuiz = useCallback(
    async (cardId) => {
      setQuiz({ loading: true });
      try {
        const q = await api.post('/ai/quiz', { card_id: cardId });
        setQuiz(q);
      } catch (e) {
        setQuiz(null);
        toast(e);
      }
    },
    [toast],
  );

  // 载入当前卡片
  useEffect(() => {
    if (!current) return;
    setCard(null);
    setRevealed(false);
    setTyped('');
    setShowKp(false);
    setShowHint(false);
    setQuiz(null);
    api.get(`/review/cards/${current.card_id}`).then((c) => {
      setCard(c);
      started.current = Date.now();
      if (c.type === 'ai' && meta.ai.enabled) startQuiz(c.id);
    }, setError);
  }, [current, meta.ai.enabled, startQuiz]);

  const rate = useCallback(
    async (rating) => {
      if (!card || busy) return;
      setBusy(true);
      try {
        const r = await api.post(`/review/cards/${card.id}`, { rating, duration_ms: Date.now() - started.current });
        setResults((x) => [...x, { card_id: card.id, rating }]);
        const dueIn = new Date(r.state.due) - Date.now();
        setQueue((q) => {
          if (dueIn < RELEARN_WINDOW) return [...q, { ...q[idx], kind: 'relearn', relearn_at: Date.now() + Math.max(0, dueIn) }];
          return q;
        });
        setIdx((i) => i + 1);
      } catch (e) {
        toast(e);
      } finally {
        setBusy(false);
      }
    },
    [card, busy, idx, toast],
  );

  const evaluate = async () => {
    setQuiz((q) => ({ ...q, evaluating: true }));
    try {
      const ev = await api.post('/ai/evaluate', { card_id: card.id, question: quiz.question, reference_answer: quiz.reference_answer, answer: typed });
      setQuiz((q) => ({ ...q, evaluating: false, evaluation: ev }));
      setRevealed(true);
    } catch (e) {
      setQuiz((q) => ({ ...q, evaluating: false }));
      toast(e);
    }
  };

  // 键盘快捷键
  useEffect(() => {
    const h = (e) => {
      if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          if (quiz?.question && !quiz.evaluation) evaluate();
          else setRevealed(true);
        }
        return;
      }
      if (!revealed && (e.key === ' ' || e.key === 'Enter')) {
        e.preventDefault();
        setRevealed(true);
      } else if (revealed && ['1', '2', '3', '4'].includes(e.key)) rate(Number(e.key));
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  });

  if (error)
    return (
      <div className="review-wrap">
        <ErrorBox error={error} />
        <button className="btn" style={{ marginTop: 12 }} onClick={() => navigate('/')}>
          返回
        </button>
      </div>
    );
  if (!queue) return <div className="review-wrap muted">正在准备复习队列…</div>;

  if (idx >= queue.length) return <Summary results={results} minutes={(Date.now() - sessionStart.current) / 60000} empty={!queue.length} notice={notice} onBack={() => navigate('/')} />;

  const ratingSuggest = quiz?.evaluation?.suggested_rating;
  const isCloze = card?.type === 'cloze';
  const promptText = card ? (isCloze ? renderCloze(card.prompt_rendered, !revealed) : card.prompt_rendered) : '';
  const answerText = card ? (isCloze ? card.answer_rendered : card.answer_rendered || card.kp.content) : '';
  const usingQuiz = !!quiz;
  const wantsTyping = card && (['mistake', 'free', 'proof', 'formula'].includes(card.type) || usingQuiz);

  return (
    <div className="review-wrap">
      <div className="review-top">
        <button className="btn ghost icon" onClick={() => navigate(-1)} aria-label="退出复习" title="退出复习">
          <Icon name="back" />
        </button>
        <div className="progress" aria-label="进度">
          <div style={{ width: `${(idx / queue.length) * 100}%` }} />
        </div>
        <span className="small muted" style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
          {isGraph ? '图谱专项复习' : isCustom ? '自定义复习' : params.get('extra') ? '继续复习' : '今日复习'}
          {scopeLabel && ` ${scopeLabel}`}：<b>{idx + 1}</b> / {queue.length}
        </span>
      </div>

      {notice && (
        <div className="alert info small" style={{ marginBottom: 12 }}>
          {notice}
        </div>
      )}

      <div className="card review-card">
        {!card ? (
          <div className="muted">加载中…</div>
        ) : (
          <>
            <div className="row-between">
              <div className="review-path">{card.kp.directory_path || '未归类'}</div>
              <div className="row">
                <span className={`kind-badge ${current.kind === 'new' ? 'new' : ''}`}>{current.kind === 'new' ? '新卡片' : current.kind === 'relearn' ? '重新学习' : card.memory.state_label}</span>
                <span className="kind-badge">{card.type_label}</span>
              </div>
            </div>
            <h2 className="review-title">{card.kp.title}</h2>

            {usingQuiz ? (
              quiz.loading ? (
                <div className="muted">
                  <Icon name="sparkle" /> AI 正在出题…
                </div>
              ) : (
                <div className="review-prompt">
                  <div className="answer-label">AI 测验</div>
                  <Markdown>{quiz.question}</Markdown>
                </div>
              )
            ) : (
              <div className="review-prompt">
                {card.type === 'ai' && !meta.ai.enabled && <div className="alert warn small" style={{ marginBottom: 10 }}>尚未配置 AI 服务，此卡片按自由回忆进行。可在"设置 → AI 服务"中配置。</div>}
                <Markdown>{promptText || `回忆「${card.kp.title}」的内容`}</Markdown>
              </div>
            )}

            {card.hint_rendered?.trim() && !usingQuiz && !revealed && (
              <div style={{ marginTop: 14 }}>
                {showHint ? (
                  <>
                    <div className="answer-label">提示</div>
                    <Markdown>{card.hint_rendered}</Markdown>
                  </>
                ) : (
                  <button className="btn sm" onClick={() => setShowHint(true)}>
                    显示提示
                  </button>
                )}
              </div>
            )}

            {wantsTyping && !revealed && (
              <textarea
                className="textarea"
                style={{ marginTop: 16, fontFamily: 'var(--font)', fontSize: 14 }}
                placeholder={usingQuiz ? '写下你的回答，然后提交给 AI 评判（Ctrl+Enter）' : '（可选）先写下你的回忆或解答，再对照答案（Ctrl+Enter 显示答案）'}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                rows={4}
              />
            )}

            {revealed && (
              <div className="answer-box">
                {typed && !quiz?.evaluation && (
                  <div style={{ marginBottom: 16 }}>
                    <div className="answer-label">你的回答</div>
                    <Markdown>{typed}</Markdown>
                  </div>
                )}
                {quiz?.evaluation && (
                  <div className="alert info" style={{ marginBottom: 16 }}>
                    <div className="row-between">
                      <b>AI 评判：{quiz.evaluation.score} 分</b>
                      <span className="small">建议评分：{RATINGS[quiz.evaluation.suggested_rating - 1].label}</span>
                    </div>
                    <Markdown className="small">{quiz.evaluation.feedback}</Markdown>
                  </div>
                )}
                <div className="answer-label">{usingQuiz ? '参考答案' : '答案'}</div>
                {isCloze && <Markdown>{promptText}</Markdown>}
                <Markdown>{usingQuiz ? quiz.reference_answer : answerText}</Markdown>
                <div style={{ marginTop: 14 }}>
                  <button className="btn sm ghost" onClick={() => setShowKp((v) => !v)}>
                    {showKp ? '收起完整知识点' : '展开完整知识点'}
                  </button>
                  <Link className="btn sm ghost" to={`/kb/${card.kp.id}/edit`}>
                    编辑此知识点
                  </Link>
                </div>
                {showKp && (
                  <div className="card card-pad" style={{ marginTop: 10, background: 'var(--surface-2)' }}>
                    {KP_SECTIONS.filter(([k]) => card.kp[k]?.trim()).map(([k, l]) => (
                      <div key={k} style={{ marginBottom: 12 }}>
                        <div className="answer-label">{meta.templates.find((t) => t.key === card.kp.template)?.labels[k] || l}</div>
                        <Markdown>{card.kp[k]}</Markdown>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {card && !revealed && (
        <div className="row" style={{ justifyContent: 'center', marginTop: 18 }}>
          {usingQuiz && quiz.question ? (
            <>
              <button className="btn primary lg" onClick={evaluate} disabled={quiz.evaluating}>
                {quiz.evaluating ? 'AI 评判中…' : '提交，让 AI 评判'}
              </button>
              <button className="btn lg" onClick={() => setRevealed(true)}>
                直接看答案
              </button>
            </>
          ) : (
            <>
              <button className="btn primary lg" onClick={() => setRevealed(true)} disabled={quiz?.loading}>
                显示答案 <kbd>空格</kbd>
              </button>
              {meta.ai.enabled && !usingQuiz && (
                <button className="btn lg" onClick={() => startQuiz(card.id)} title="让 AI 根据此知识点出一道新题">
                  <Icon name="sparkle" /> AI 出题
                </button>
              )}
            </>
          )}
        </div>
      )}

      {card && revealed && (
        <>
          <div className="rate-bar" role="group" aria-label="回忆评分">
            {RATINGS.map((r) => (
              <button key={r.n} className={`rate r${r.n} ${ratingSuggest === r.n ? 'suggest' : ''}`} onClick={() => rate(r.n)} disabled={busy}>
                <span className="row" style={{ gap: 6 }}>
                  <span className="dot" />
                  <span className="n">{r.label}</span>
                </span>
                <span className="i">
                  {fmtInterval(card.preview[r.n].interval_ms)}后 · <kbd>{r.n}</kbd>
                </span>
              </button>
            ))}
          </div>
          <p className="small faint" style={{ textAlign: 'center', marginTop: 10 }}>
            如实评分即可：系统会根据评分调整这张卡片的下次复习时间
          </p>
        </>
      )}
    </div>
  );
}

function Summary({ results, minutes, empty, notice, onBack }) {
  const counts = [1, 2, 3, 4].map((n) => results.filter((r) => r.rating === n).length);
  return (
    <div className="review-wrap">
      <div className="card card-pad" style={{ textAlign: 'center', padding: '40px 24px' }}>
        <h1>{empty ? '当前没有需要复习的卡片' : '本轮复习完成 🎉'}</h1>
        {empty && notice && <p className="muted">{notice}</p>}
        {!empty && (
          <>
            <p className="muted">
              共复习 {results.length} 次，用时 {Math.max(1, Math.round(minutes))} 分钟
            </p>
            <div className="rate-bar" style={{ maxWidth: 560, margin: '20px auto' }}>
              {RATINGS.map((r, i) => (
                <div key={r.n} className={`rate r${r.n}`} style={{ cursor: 'default' }}>
                  <span className="row" style={{ gap: 6 }}>
                    <span className="dot" />
                    {r.label}
                  </span>
                  <span className="n" style={{ fontSize: 20 }}>
                    {counts[i]}
                  </span>
                </div>
              ))}
            </div>
          </>
        )}
        <button className="btn primary" onClick={onBack}>
          返回今日
        </button>
      </div>
    </div>
  );
}
