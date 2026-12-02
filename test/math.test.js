import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDelimiters, wrapFormula } from '../server/services/math.js';

test('公式字段缺少分隔符时整体包裹为独立公式', () => {
  const raw = String.raw`P(X=k)=\frac{\lambda^k e^{-\lambda}}{k!},\quad k=0,1,2,\ldots`;
  assert.equal(wrapFormula(raw), `$$\n${raw}\n$$`);
});

test('已有分隔符或纯文字时保持不变', () => {
  const ok = String.raw`$$E(X)=\lambda$$`;
  assert.equal(wrapFormula(ok), ok);
  assert.equal(wrapFormula('见教材第三章'), '见教材第三章');
  assert.equal(wrapFormula(''), '');
});

test(String.raw`\[ \] 与 \( \) 转换为 $ 分隔符，代码块不受影响`, () => {
  assert.equal(normalizeDelimiters(String.raw`期望为 \(E[X]=\lambda\)。`), String.raw`期望为 $E[X]=\lambda$。`);
  assert.equal(normalizeDelimiters(String.raw`\[D(X)=\lambda\]`).trim(), String.raw`$$
D(X)=\lambda
$$`);
  const code = '```\nprint("\\(x\\)")\n```';
  assert.equal(normalizeDelimiters(code), code);
});

test('幂等：重复处理结果不变', () => {
  const once = wrapFormula(String.raw`\[a^2+b^2=c^2\]`);
  assert.equal(wrapFormula(once), once);
});
