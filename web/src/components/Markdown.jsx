import { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import 'katex/dist/katex.min.css';

const CLOZE_RE = /\{\{(?:c\d+::)?((?:(?!\}\}).)+?)(?:::[^}]*)?\}\}/g;

/** 把填空标记转换为可渲染的形式：hidden 时显示空白，否则高亮答案 */
export function renderCloze(text, hidden) {
  return String(text || '').replace(CLOZE_RE, (_, ans) => (hidden ? '`［ ？ ］`' : `**［${ans}］**`));
}
export const hasCloze = (text) => CLOZE_RE.test(String(text || '')) && !(CLOZE_RE.lastIndex = 0);

// 与服务器 server/services/math.js 保持一致：\[...\] → $$...$$，\(...\) → $...$（跳过代码）
const CODE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/;
function normalizeDelimiters(s) {
  if (!s.includes('\\[') && !s.includes('\\(')) return s;
  return s
    .split(CODE)
    .map((part, i) => (i % 2 ? part : part.replace(/\\\[([\s\S]+?)\\\]/g, (_, m) => `\n$$\n${m.trim()}\n$$\n`).replace(/\\\(([\s\S]+?)\\\)/g, (_, m) => `$${m.trim()}$`)))
    .join('');
}
/** 公式字段：整段 LaTeX 没有分隔符时作为独立公式显示 */
export function wrapFormula(text) {
  const s = normalizeDelimiters(String(text || ''));
  const t = s.trim();
  if (!t || t.includes('$') || /```|~~~/.test(t) || !/\\[a-zA-Z]+|[\^_=]/.test(t)) return s;
  return `$$\n${t}\n$$`;
}

function Markdown({ children, className = '', formula = false, imageComponent }) {
  const raw = formula ? wrapFormula(children) : normalizeDelimiters(String(children || ''));
  // 单独成行的 $$...$$ 视为独立公式（居中显示）
  const text = raw.replace(/^[ \t]*\$\$([^\n]+?)\$\$[ \t]*$/gm, '$$$$\n$1\n$$$$');
  if (!text.trim()) return null;
  return (
    <div className={`md ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, [remarkMath, { singleDollarTextMath: true }]]}
        rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: 'ignore' }], [rehypeHighlight, { detect: true, ignoreMissing: true }]]}
        components={{
          ...(imageComponent ? { img: imageComponent } : {}),
          a: ({ node, ...p }) => <a {...p} target={p.href?.startsWith('/') ? undefined : '_blank'} rel="noreferrer" />,
          code: ({ node, className: c, children: ch, ...p }) => {
            const s = String(ch);
            if (s === '［ ？ ］') return <span className="cloze-hidden">？</span>;
            return <code className={c} {...p}>{ch}</code>;
          },
          strong: ({ node, children: ch }) => {
            const s = Array.isArray(ch) ? ch : [ch];
            const first = s[0];
            if (typeof first === 'string' && first.startsWith('［')) return <span className="cloze">{ch}</span>;
            return <strong>{ch}</strong>;
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

export default memo(Markdown);
