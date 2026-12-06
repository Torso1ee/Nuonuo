import { useState } from 'react';
import { api } from '../api.js';
import { Modal, useMeta, useToast } from './ui.jsx';
import Markdown, { renderCloze } from './Markdown.jsx';

const fill = (text, kp) => String(text || '').replace(/\{\{\s*kp\.(\w+)\s*\}\}/g, (_, f) => kp?.[f] ?? '');

const PLACEHOLDER_HELP = '可用占位符引用知识点的最新内容：{{kp.title}} 标题、{{kp.content}} 内容、{{kp.formula}} 公式、{{kp.proof}} 证明、{{kp.examples}} 例题、{{kp.pitfalls}} 易错点、{{kp.notes}} 笔记。';

const TYPE_HINTS = {
  qa: '写一个具体的问题，答案尽量简短明确。',
  cloze: '在"问题"中用 {{答案}} 标记需要挖空的内容，复习时会被隐藏；"答案"可留空或填写补充说明。',
  formula: '给出公式名称、条件或用途，回忆公式本身。',
  proof: '给出定理与条件，回忆证明或推导过程。',
  mistake: '问题填写题目（或用 {{kp.content}}），答案填写正确解答。',
  free: '只给出主题，尽可能完整地回忆全部内容。',
  ai: '复习时由 AI 根据知识点出题并评判；"问题"可填写出题侧重点（可留空）。',
};

/** 卡片字段编辑（新建知识点和卡片弹窗共用） */
export function CardFields({ value, onChange, kp }) {
  const meta = useMeta();
  const set = (p) => onChange({ ...value, ...p });
  const promptPreview = value.type === 'cloze' ? renderCloze(fill(value.prompt, kp), true) : fill(value.prompt, kp);
  return (
    <div className="stack">
      <div className="field">
        <label>卡片类型</label>
        <select className="select" value={value.type} onChange={(e) => set({ type: e.target.value })}>
          {Object.entries(meta.card_types).map(([k, t]) => (
            <option key={k} value={k}>
              {t.name} — {t.desc}
            </option>
          ))}
        </select>
        <span className="hint">{TYPE_HINTS[value.type]}</span>
      </div>
      <div className="field">
        <label>{value.type === 'ai' ? '出题侧重（可选）' : '问题'}</label>
        <textarea className="textarea" rows={3} value={value.prompt} onChange={(e) => set({ prompt: e.target.value })} placeholder={value.type === 'cloze' ? '例：超几何分布适用于{{不放回}}抽样' : '支持 Markdown 和 LaTeX（$...$）'} />
        {promptPreview.trim() && (
          <div className="card card-pad small" style={{ background: 'var(--surface-2)', boxShadow: 'none' }}>
            <Markdown>{promptPreview}</Markdown>
          </div>
        )}
      </div>
      {value.type !== 'ai' && (
        <div className="field">
          <label>答案{value.type === 'cloze' ? '（可选补充）' : ''}</label>
          <textarea className="textarea" rows={4} value={value.answer} onChange={(e) => set({ answer: e.target.value })} placeholder="支持 Markdown 和 LaTeX；留空时显示知识点内容" />
          {fill(value.answer, kp).trim() && (
            <div className="card card-pad small" style={{ background: 'var(--surface-2)', boxShadow: 'none', maxHeight: 220, overflow: 'auto' }}>
              <Markdown>{fill(value.answer, kp)}</Markdown>
            </div>
          )}
        </div>
      )}
      <div className="field">
        <label>提示（可选）</label>
        <textarea className="textarea" style={{ minHeight: 40 }} rows={1} value={value.hint || ''} onChange={(e) => set({ hint: e.target.value })} placeholder="复习时想不起来，可先查看提示再看答案" />
      </div>
      <span className="hint">{PLACEHOLDER_HELP}</span>
    </div>
  );
}

export default function CardEditor({ kp, card, onClose, onSaved }) {
  const toast = useToast();
  const [v, setV] = useState(card ? { type: card.type, prompt: card.prompt, answer: card.answer, hint: card.hint || '' } : { type: 'qa', prompt: '', answer: '', hint: '' });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      if (card) await api.patch(`/cards/${card.id}`, v);
      else await api.post(`/knowledge/${kp.id}/cards`, v);
      toast(card ? '卡片已保存' : '已添加卡片');
      onSaved();
    } catch (e) {
      toast(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={card ? '编辑卡片' : '添加复习卡片'}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" onClick={save} disabled={busy || (v.type !== 'ai' && v.type !== 'free' && !v.prompt.trim())}>
            保存
          </button>
        </>
      }
    >
      <CardFields value={v} onChange={setV} kp={kp} />
      {card && <p className="hint" style={{ marginBottom: 0 }}>修改卡片内容不会影响它的记忆状态。如需从头学习，请使用"重置"。</p>}
    </Modal>
  );
}
