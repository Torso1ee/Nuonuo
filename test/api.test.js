// 端到端接口测试：在临时数据目录中启动服务器
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BIN, OWNER, freePort } from './helpers.js';

const PORT = await freePort();
const B = `http://127.0.0.1:${PORT}/api/v1`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-test-'));
let proc;

const owner = (p, opts = {}) =>
  fetch(B + p, { ...opts, headers: { 'x-kb-owner': OWNER, 'content-type': 'application/json', ...(opts.headers || {}) } }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const withToken = (tok, p, opts = {}) =>
  fetch(B + p, { ...opts, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' } }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

before(async () => {
  proc = spawn(BIN, ['--server'], { env: { ...process.env, KB_DATA_DIR: dataDir, KB_PORT: String(PORT), KB_OWNER_TOKEN: OWNER }, stdio: 'pipe' });
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`${B}/meta`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('服务器未能启动');
});
after(() => {
  proc.kill();
});

test('未认证请求被拒绝', async () => {
  const r = await fetch(`${B}/meta`);
  assert.equal(r.status, 401);
});

test('示例数据与目录树', async () => {
  const t = await owner('/directories');
  assert.equal(t.body.roots[0].name, '数学');
  const k = await owner(`/knowledge?q=${encodeURIComponent('超几何')}`);
  assert.equal(k.body.total, 1);
  const kp = await owner(`/knowledge/${k.body.items[0].id}`);
  assert.equal(kp.body.cards.length, 5);
  assert.equal(kp.body.directory_path, '数学 / 概率论 / 概率分布');
});

test('每日计划、复习与调度', async () => {
  const plan = await owner('/review/plan');
  assert.ok(plan.body.queue.length > 0, '应有新卡片');
  const first = plan.body.queue[0];
  const card = await owner(`/review/cards/${first.card_id}`);
  assert.ok(card.body.prompt_rendered);
  assert.ok(card.body.preview['1'] && card.body.preview['4']);
  assert.ok(card.body.preview['4'].interval_ms > card.body.preview['1'].interval_ms);
  const r = await owner(`/review/cards/${first.card_id}`, { method: 'POST', body: JSON.stringify({ rating: 4, duration_ms: 8000 }) });
  assert.equal(r.status, 200);
  assert.equal(r.body.state.reps, 1);
  const bad = await owner(`/review/cards/${first.card_id}`, { method: 'POST', body: JSON.stringify({ rating: 7 }) });
  assert.equal(bad.status, 400);
  const plan2 = await owner('/review/plan');
  assert.equal(plan2.body.done.reviews, 1);
});

test('达到每日上限后仍可继续复习', async () => {
  const before = (await owner('/settings')).body;
  await owner('/settings', { method: 'PATCH', body: JSON.stringify({ daily_review_limit: 1 }) });
  const plan = (await owner('/review/plan')).body;
  assert.equal(plan.counts.remaining, 0);
  const left = plan.counts.deferred + plan.counts.deferred_new;
  assert.ok(left > 0, '应说明还有多少卡片');
  const extra = (await owner('/review/plan?extra=true')).body;
  assert.equal(extra.queue.length, Math.min(left, 50));
  await owner('/settings', { method: 'PATCH', body: JSON.stringify({ daily_review_limit: before.daily_review_limit }) });
});

test('令牌权限、按路径创建目录、重复检测与操作日志', async () => {
  const t = await owner('/tokens', { method: 'POST', body: JSON.stringify({ name: 'AI 助手', scopes: ['read', 'write'] }) });
  const tok = t.body.token;
  const created = await withToken(tok, '/knowledge', {
    method: 'POST',
    body: JSON.stringify({ title: '超几何分布', directory_path: '数学/概率论/概率分布', content: '不放回抽样', tags: ['AI'] }),
  });
  assert.equal(created.status, 201);
  assert.ok(created.body.similar.length >= 1, '应检测到同名知识点');
  const newDir = await withToken(tok, '/knowledge', { method: 'POST', body: JSON.stringify({ title: '泊松分布', directory_path: '数学/概率论/新目录' }) });
  assert.equal(newDir.body.directory_path, '数学 / 概率论 / 新目录');
  const del = await withToken(tok, `/knowledge/${created.body.id}`, { method: 'DELETE' });
  assert.equal(del.status, 403, '没有 delete 权限不能删除');
  const settings = await withToken(tok, '/settings', { method: 'PATCH', body: JSON.stringify({ daily_new_limit: 1 }) });
  assert.equal(settings.status, 403);
  const invalid = await withToken(tok, '/knowledge', { method: 'POST', body: JSON.stringify({ title: '' }) });
  assert.equal(invalid.status, 400);
  const audit = await owner('/audit?actor=' + encodeURIComponent('token:AI 助手'));
  assert.ok(audit.body.length >= 3);
  await owner(`/tokens/${t.body.id}`, { method: 'DELETE' });
  assert.equal((await withToken(tok, '/meta')).status, 401);
});

test('目录移动不能形成环', async () => {
  const flat = (await owner('/directories/flat')).body;
  const math = flat.find((d) => d.name === '数学');
  const prob = flat.find((d) => d.name === '概率论');
  const r = await owner(`/directories/${math.id}/move`, { method: 'POST', body: JSON.stringify({ target_id: prob.id, position: 'inside' }) });
  assert.equal(r.status, 400);
});

test('导出与恢复', async () => {
  const exp = (await owner('/export/json')).body;
  const n = exp.knowledge_points.length;
  assert.ok(exp.review_logs.length >= 1);
  const r = await owner('/import/json', { method: 'POST', body: JSON.stringify({ data: exp, replace: true }) });
  assert.equal(r.body.knowledge_points, n);
  const md = await fetch(`${B}/export/markdown`, { headers: { 'x-kb-owner': OWNER } }).then((x) => x.text());
  assert.match(md, /title: 超几何分布/);
  const imp = await owner('/import/markdown', { method: 'POST', body: JSON.stringify({ files: [{ name: 'a.md', content: md }] }) });
  assert.equal(imp.body.created, n);
});

test('统计面板', async () => {
  const d = (await owner('/stats/dashboard')).body;
  assert.ok(d.overview.knowledge_points > 0);
  assert.equal(d.forecast.days.length, 30);
  assert.equal(d.history.length, 90);
});
