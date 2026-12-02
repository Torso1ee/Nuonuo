// 统一数学公式写法，保证 AI 工具或用户以不同习惯写入的 LaTeX 都能正确渲染。
//  - \[ ... \] → $$ ... $$（独立公式），\( ... \) → $ ... $（行内公式）
//  - "公式"字段如果整段都是 LaTeX 却没有分隔符，自动包裹为 $$ ... $$
// 代码块与行内代码中的内容保持不变。

const CODE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/;

export function normalizeDelimiters(text) {
  const s = String(text ?? '');
  if (!s.includes('\\[') && !s.includes('\\(')) return s;
  return s
    .split(CODE)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\\\[([\s\S]+?)\\\]/g, (_, m) => `\n$$\n${m.trim()}\n$$\n`)
            .replace(/\\\(([\s\S]+?)\\\)/g, (_, m) => `$${m.trim()}$`),
    )
    .join('');
}

/** 公式字段：没有任何 $ 分隔符、但看起来是 LaTeX 时，整体作为独立公式 */
export function wrapFormula(text) {
  const s = normalizeDelimiters(text);
  const t = s.trim();
  if (!t || t.includes('$') || /```|~~~/.test(t)) return s;
  if (!/\\[a-zA-Z]+|[\^_=]/.test(t)) return s;
  return `$$\n${t}\n$$`;
}

export function normalizeMathFields(obj, fields) {
  for (const f of fields) {
    if (obj[f] === undefined) continue;
    obj[f] = f === 'formula' ? wrapFormula(obj[f]) : normalizeDelimiters(obj[f]);
  }
  return obj;
}
