import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, uploadImage, qs } from '../api.js';
import { useMeta, useToast, Icon, LevelPick, TagInput, DirSelect } from './ui.jsx';
import Markdown from './Markdown.jsx';
import { CardFields } from './CardEditor.jsx';

const FIELDS = ['content', 'formula', 'proof', 'examples', 'pitfalls'];
const PLACEHOLDERS = {
  content: '支持 Markdown：**加粗**、列表、表格、代码块；数学公式：行内 $E(X)=np$，独立公式 $$\\sum_{i=1}^n x_i$$。可直接粘贴图片。',
  formula: '$$E(X)=\\frac{nM}{N}$$',
  proof: '写下证明或推导过程…',
  examples: '典型例题、例句或代码示例…',
  pitfalls: '- 常见错误一\n- 常见错误二',
};

function MdField({ label, value, onChange, placeholder, rows = 6, formula = false }) {
  const [mode, setMode] = useState('split'); // split | edit
  const ref = useRef(null);
  const toast = useToast();
  const fileRef = useRef(null);

  const insert = (text) => {
    const el = ref.current;
    const s = el?.selectionStart ?? value.length;
    const e = el?.selectionEnd ?? value.length;
    onChange(value.slice(0, s) + text + value.slice(e));
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      el.selectionStart = el.selectionEnd = s + text.length;
    });
  };
  const upload = async (file) => {
    try {
      const { url } = await uploadImage(file);
      insert(`![${file.name || '图片'}](${url})`);
    } catch (e) {
      toast(e);
    }
  };
  return (
    <div className="editor-field">
      <div className="editor-field-head">
        <span className="label">{label}</span>
        <div className="row" style={{ gap: 2 }}>
          <button type="button" className="btn ghost sm" onClick={() => insert('$$\n\n$$')} title="插入独立公式">
            ∑ 公式
          </button>
          <button type="button" className="btn ghost sm" onClick={() => fileRef.current?.click()} title="插入图片">
            <Icon name="image" size={14} />
          </button>
          <button type="button" className="btn ghost sm" onClick={() => setMode(mode === 'split' ? 'edit' : 'split')}>
            {mode === 'split' ? '隐藏预览' : '显示预览'}
          </button>
          <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => e.target.files[0] && upload(e.target.files[0])} />
        </div>
      </div>
      <div className={`editor-split ${mode === 'edit' ? 'single' : ''}`}>
        <textarea
          ref={ref}
          className="textarea"
          rows={rows}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onPaste={(e) => {
            const f = [...(e.clipboardData?.files || [])].find((x) => x.type.startsWith('image/'));
            if (f) {
              e.preventDefault();
              upload(f);
            }
          }}
          onDrop={(e) => {
            const f = [...(e.dataTransfer?.files || [])].find((x) => x.type.startsWith('image/'));
            if (f) {
              e.preventDefault();
              upload(f);
            }
          }}
        />
        {mode === 'split' && <div className="preview">{value.trim() ? <Markdown formula={formula}>{value}</Markdown> : <span className="faint small">预览</span>}</div>}
      </div>
    </div>
  );
}

function LinkPicker({ value, onChange, selfId }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  useEffect(() => {
    if (!q.trim()) return setResults([]);
    const t = setTimeout(() => api.get(`/knowledge${qs({ q, limit: 8 })}`).then((r) => setResults(r.items.filter((k) => k.id !== selfId && !value.some((v) => v.id === k.id)))), 200);
    return () => clearTimeout(t);
  }, [q, selfId, value]);
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="row" style={{ gap: 4 }}>
        {value.map((l) => (
          <span key={l.id} className="tag">
            <Icon name="link" size={11} /> {l.title}
            <button type="button" onClick={() => onChange(value.filter((x) => x.id !== l.id))} aria-label="移除关联">
              ×
            </button>
          </span>
        ))}
      </div>
      <div style={{ position: 'relative' }}>
        <input className="input" placeholder="搜索要关联的知识点…" value={q} onChange={(e) => setQ(e.target.value)} />
        {results.length > 0 && (
          <div className="card" style={{ position: 'absolute', zIndex: 10, left: 0, right: 0, top: 38, padding: 4, boxShadow: 'var(--shadow-lg)' }}>
            {results.map((r) => (
              <div
                key={r.id}
                className="kp-item"
                style={{ padding: '6px 10px' }}
                onClick={() => {
                  onChange([...value, { id: r.id, title: r.title }]);
                  setQ('');
                }}
              >
                <div className="t">{r.title}</div>
                <div className="p">{r.directory_path || '未归类'}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default function KpEditor({ initial, onSaved, onCancel, defaultDir = null, tags }) {
  const meta = useMeta();
  const toast = useToast();
  const isNew = !initial;
  const [f, setF] = useState(() => ({
    title: initial?.title || '',
    template: initial?.template || 'general',
    directory_id: initial ? initial.directory_id : defaultDir,
    tags: initial?.tags || [],
    difficulty: initial?.difficulty || 3,
    importance: initial?.importance || 3,
    source: initial?.source || '',
    links: initial?.links || [],
    ...Object.fromEntries(FIELDS.map((k) => [k, initial?.[k] || ''])),
  }));
  const [autoCards, setAutoCards] = useState(true);
  const [extraCards, setExtraCards] = useState([]);
  const [similar, setSimilar] = useState([]);
  const [busy, setBusy] = useState(false);
  const set = (p) => setF((x) => ({ ...x, ...p }));
  const tpl = meta.templates.find((t) => t.key === f.template) || meta.templates[0];

  // 重复检测
  useEffect(() => {
    if (!f.title.trim()) return setSimilar([]);
    const t = setTimeout(
      () =>
        api
          .post('/knowledge/similar', { title: f.title, content: f.content.slice(0, 2000), exclude_id: initial?.id, threshold: 0.5, limit: 5 })
          .then(setSimilar, () => {}),
      500,
    );
    return () => clearTimeout(t);
  }, [f.title, f.content, initial?.id]);

  // 未保存提示
  const dirty = useRef(false);
  useEffect(() => {
    dirty.current = true;
  }, [f]);
  useEffect(() => {
    dirty.current = false;
    const h = (e) => {
      if (dirty.current) e.preventDefault();
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, []);

  const save = async (e) => {
    e?.preventDefault();
    if (!f.title.trim()) return toast(new Error('请填写标题'));
    setBusy(true);
    const body = { ...f, links: f.links.map((l) => l.id) };
    try {
      let id;
      if (isNew) {
        const cards = autoCards ? undefined : extraCards;
        const r = await api.post('/knowledge', { ...body, auto_cards: autoCards, cards: autoCards && extraCards.length ? undefined : cards });
        id = r.id;
        if (autoCards && extraCards.length) for (const c of extraCards) await api.post(`/knowledge/${id}/cards`, c);
      } else {
        id = (await api.patch(`/knowledge/${initial.id}`, body)).id;
      }
      dirty.current = false;
      toast(isNew ? '知识点已创建' : '已保存');
      onSaved(id);
    } catch (err) {
      toast(err);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    const h = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        save();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  });

  const visibleFields = FIELDS.filter((k) => tpl.labels[k] || f[k]?.trim());
  const defaultCardList = tpl.cards.filter((c) => !c.requires || f[c.requires]?.trim());

  return (
    <form className="detail" onSubmit={save}>
      <div className="row-between" style={{ marginBottom: 16 }}>
        <h1>{isNew ? '新建知识点' : '编辑知识点'}</h1>
        <div className="row">
          <button type="button" className="btn" onClick={onCancel}>
            取消
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            保存 <kbd style={{ background: 'transparent', color: 'inherit', borderColor: 'rgba(255,255,255,.4)' }}>Ctrl S</kbd>
          </button>
        </div>
      </div>

      <div className="stack" style={{ gap: 14 }}>
        <div className="field">
          <label htmlFor="kp-title">标题</label>
          <input id="kp-title" className="input" style={{ height: 40, fontSize: 16 }} value={f.title} onChange={(e) => set({ title: e.target.value })} placeholder="例如：超几何分布" autoFocus={isNew} />
          {similar.length > 0 && (
            <div className="alert warn small">
              发现相似的知识点，请确认不是重复内容：
              {similar.map((s) => (
                <div key={s.id}>
                  · <Link to={`/kb/${s.id}`} target="_blank">{s.title}</Link> <span className="faint">（{s.directory_path || '未归类'}，相似度 {Math.round(s.score * 100)}%）</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="grid grid-2">
          <div className="field">
            <label>模板</label>
            <select className="select" value={f.template} onChange={(e) => set({ template: e.target.value })}>
              {meta.templates.map((t) => (
                <option key={t.key} value={t.key}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>目录</label>
            <DirSelect value={f.directory_id} onChange={(v) => set({ directory_id: v })} />
          </div>
        </div>

        <div className="field">
          <label>标签</label>
          <TagInput value={f.tags} onChange={(v) => set({ tags: v })} suggestions={tags} />
        </div>

        <div className="row" style={{ gap: 28 }}>
          <div className="field">
            <label>难度</label>
            <LevelPick value={f.difficulty} onChange={(v) => set({ difficulty: v })} labels={['很简单', '简单', '中等', '难', '很难']} />
          </div>
          <div className="field">
            <label>重要程度</label>
            <LevelPick value={f.importance} onChange={(v) => set({ importance: v })} labels={['了解', '一般', '重要', '很重要', '核心']} />
            <span className="hint">越重要，目标保持率越高，复习越频繁</span>
          </div>
          <div className="field" style={{ flex: 1, minWidth: 200 }}>
            <label>来源</label>
            <input className="input" value={f.source} onChange={(e) => set({ source: e.target.value })} placeholder="书名、课程、网址…" />
          </div>
        </div>

        {visibleFields.map((k) => (
          <MdField key={k} label={tpl.labels[k] || k} value={f[k]} onChange={(v) => set({ [k]: v })} placeholder={PLACEHOLDERS[k]} rows={k === 'content' ? 8 : 5} formula={k === 'formula'} />
        ))}

        <div className="field">
          <label>关联知识点（双向引用）</label>
          <LinkPicker value={f.links} onChange={(v) => set({ links: v })} selfId={initial?.id} />
        </div>

        {isNew && (
          <div className="card card-pad">
            <h3>复习卡片</h3>
            <p className="small muted" style={{ marginTop: 4 }}>
              一个知识点可以拆成多张卡片，每张卡片独立安排复习——记住了期望，就不必因为方差难记而反复复习期望。
            </p>
            <label className="check">
              <input type="checkbox" checked={autoCards} onChange={(e) => setAutoCards(e.target.checked)} />
              按"{tpl.name}"模板自动生成卡片
            </label>
            {autoCards && (
              <ul className="small muted" style={{ margin: '6px 0 0' }}>
                {defaultCardList.map((c, i) => (
                  <li key={i}>
                    {meta.card_types[c.type].name}：{c.prompt.replace(/\{\{kp\.title\}\}/g, f.title || '标题').replace(/\{\{kp\.\w+\}\}/g, '…').split('\n')[0]}
                  </li>
                ))}
                {!defaultCardList.length && <li>（填写更多字段后会生成对应卡片）</li>}
              </ul>
            )}
            {extraCards.map((c, i) => (
              <div key={i} className="card card-pad" style={{ marginTop: 12, background: 'var(--surface-2)', boxShadow: 'none' }}>
                <div className="row-between" style={{ marginBottom: 8 }}>
                  <b className="small">自定义卡片 {i + 1}</b>
                  <button type="button" className="btn ghost sm" onClick={() => setExtraCards(extraCards.filter((_, j) => j !== i))}>
                    移除
                  </button>
                </div>
                <CardFields value={c} onChange={(v) => setExtraCards(extraCards.map((x, j) => (j === i ? v : x)))} kp={f} />
              </div>
            ))}
            <button type="button" className="btn sm" style={{ marginTop: 12 }} onClick={() => setExtraCards([...extraCards, { type: 'qa', prompt: '', answer: '' }])}>
              <Icon name="plus" size={13} /> 添加自定义卡片
            </button>
          </div>
        )}
      </div>
    </form>
  );
}
