// 知识点模板：决定编辑器显示哪些字段、字段名称，以及默认生成哪些复习卡片。
// 卡片的 prompt/answer 中可以使用 {{kp.字段}} 占位符，复习时动态取知识点的最新内容。

export const CARD_TYPES = {
  qa: { name: '问答', desc: '先看问题，尝试回答后再显示答案' },
  cloze: { name: '填空', desc: '用 {{答案}} 或 {{c1::答案}} 标记需要挖空的内容' },
  formula: { name: '公式回忆', desc: '根据公式名称、条件或用途回忆公式' },
  proof: { name: '证明推导', desc: '根据定理和条件回忆证明过程' },
  mistake: { name: '错题重做', desc: '重新作答曾经做错的题目' },
  free: { name: '自由回忆', desc: '只显示标题，回忆完整内容' },
  ai: { name: 'AI 测验', desc: '由 AI 根据知识点出题并评判回答' },
};

export const FIELD_KEYS = ['content', 'formula', 'proof', 'examples', 'pitfalls'];

const T = (key, name, labels, cards, extra = {}) => ({ key, name, labels, cards, ...extra });

export const TEMPLATES = [
  T(
    'general',
    '通用',
    { content: '详细说明', formula: '公式', proof: '证明 / 推导', examples: '典型例题', pitfalls: '易错点与注意事项' },
    [
      { type: 'free', prompt: '回忆「{{kp.title}}」的主要内容', answer: '{{kp.content}}' },
    ],
  ),
  T(
    'concept',
    '概念',
    { content: '定义', formula: '数学表达', proof: '', examples: '例子与反例', pitfalls: '常见误解' },
    [
      { type: 'qa', prompt: '什么是「{{kp.title}}」？请给出定义。', answer: '{{kp.content}}' },
      { type: 'qa', prompt: '「{{kp.title}}」有哪些常见误解？', answer: '{{kp.pitfalls}}', requires: 'pitfalls' },
    ],
  ),
  T(
    'theorem',
    '数学定理',
    { content: '定理陈述（条件与结论）', formula: '核心公式', proof: '证明', examples: '典型应用', pitfalls: '使用条件与易错点' },
    [
      { type: 'free', prompt: '陈述「{{kp.title}}」的条件与结论', answer: '{{kp.content}}' },
      { type: 'proof', prompt: '证明「{{kp.title}}」\n\n{{kp.content}}', answer: '{{kp.proof}}', requires: 'proof' },
      { type: 'qa', prompt: '使用「{{kp.title}}」时需要注意什么？', answer: '{{kp.pitfalls}}', requires: 'pitfalls' },
    ],
  ),
  T(
    'formula',
    '公式',
    { content: '含义与适用条件', formula: '公式', proof: '推导', examples: '典型例题', pitfalls: '易错点' },
    [
      { type: 'formula', prompt: '写出「{{kp.title}}」的公式', answer: '{{kp.formula}}', requires: 'formula' },
      { type: 'qa', prompt: '「{{kp.title}}」的适用条件是什么？', answer: '{{kp.content}}' },
      { type: 'proof', prompt: '推导「{{kp.title}}」', answer: '{{kp.proof}}', requires: 'proof' },
    ],
  ),
  T(
    'vocabulary',
    '英语单词',
    { content: '释义', formula: '音标 / 词形变化', proof: '', examples: '例句', pitfalls: '易混词与搭配' },
    [
      { type: 'qa', prompt: '**{{kp.title}}**\n\n这个单词是什么意思？', answer: '{{kp.formula}}\n\n{{kp.content}}\n\n{{kp.examples}}' },
      { type: 'qa', prompt: '哪个单词的意思是：\n\n{{kp.content}}', answer: '**{{kp.title}}**' },
    ],
  ),
  T(
    'programming',
    '编程知识',
    { content: '说明', formula: '语法 / 签名', proof: '原理', examples: '代码示例', pitfalls: '常见坑' },
    [
      { type: 'qa', prompt: '解释「{{kp.title}}」', answer: '{{kp.content}}' },
      { type: 'qa', prompt: '写出「{{kp.title}}」的用法示例', answer: '{{kp.examples}}', requires: 'examples' },
    ],
  ),
  T(
    'mistake',
    '错题',
    { content: '题目', formula: '涉及公式', proof: '正确解答', examples: '我的错误答案', pitfalls: '错误原因与教训' },
    [{ type: 'mistake', prompt: '{{kp.content}}', answer: '{{kp.proof}}\n\n---\n\n**错误原因：** {{kp.pitfalls}}' }],
  ),
];

export const templateByKey = (k) => TEMPLATES.find((t) => t.key === k) || TEMPLATES[0];

/** 按模板生成默认卡片（跳过依赖空字段的卡片） */
export function defaultCards(kp) {
  const t = templateByKey(kp.template);
  return t.cards.filter((c) => !c.requires || String(kp[c.requires] || '').trim()).map(({ type, prompt, answer }) => ({ type, prompt, answer }));
}

/** 替换 {{kp.xxx}} 占位符 */
export function renderTemplate(text, kp) {
  return String(text || '')
    .replace(/\{\{\s*kp\.(\w+)\s*\}\}/g, (_, f) => String(kp?.[f] ?? ''))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
