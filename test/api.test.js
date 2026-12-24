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
  for (let i = 1; i < d.history.length; i++) {
    assert.equal(Date.parse(d.history[i].date) - Date.parse(d.history[i - 1].date), 86400000);
  }
});

test('题库：关联、错因、重做、备份迁移和级联删除', async () => {
  const send = (path, data, method = 'POST') => owner(path, { method, body: JSON.stringify(data) });
  const kp = (await owner('/knowledge')).body.items[0];
  const draft = { title: '消去首项', stem: '求极限', source: '例题 42', method: '泰勒展开', kp_ids: [kp.id, kp.id],
    attempt: { outcome: 'wrong', answer: '0', mistakes: ['计算错误', '审题错误'], reason: '漏项', duration_seconds: 17 } };
  assert.equal((await send('/questions', { ...draft, kp_ids: [9999999] })).status, 400);
  assert.equal((await send('/questions', { ...draft, attempt: { outcome: 'unknown' } })).status, 400);
  assert.equal((await owner('/questions')).body.total, 0);
  const { status, body: q } = await send('/questions', draft);
  assert.equal(status, 201);
  assert.equal(q.knowledge_points.length, 1);
  assert.ok(q.attempts[0].due_day);
  const path = '/questions/' + q.id;
  const list = async params => (await owner('/questions?' + new URLSearchParams(params))).body;
  assert.equal((await list({ kp_id: kp.id, q: '展开', mistake: '计算错误', status: 'pending' })).total, 1);
  const pendingOnMap = async () => (await owner('/graph/neighbors/' + kp.id)).body.nodes.find(n => n.id === kp.id).pending_questions;
  assert.equal(await pendingOnMap(), 1);
  assert.equal((await list({ status: 'due' })).total, 0);
  assert.equal((await send(path, { kp_ids: [999999], title: '回滚' }, 'PATCH')).status, 400);
  assert.equal((await send(path, { solution: '1/6' }, 'PATCH')).body.title, draft.title);
  assert.equal((await send(path + '/attempts', { outcome: 'correct', mistakes: ['计算错误'] })).status, 400);
  const history = (await send(path + '/attempts', { outcome: 'correct' })).body.attempts;
  assert.equal(history.length, 2);
  assert.equal(history[1].duration_seconds, 17);
  assert.equal(await pendingOnMap(), 0);
  assert.equal((await list({ status: 'pending' })).total, 0);
  const notebook = await list({ status: 'mistakes' });
  assert.equal(notebook.total, 1);
  assert.equal(notebook.recent_mistakes.length, 2);
  assert.equal(notebook.recent_mistakes[0].questions, 1);
  assert.equal((await list({ status: 'correct' })).total, 1);
  await send(path + '/attempts', { outcome: 'hinted' });
  const exp = (await owner('/export/json')).body;
  assert.equal(exp.questions[0].attempts.length, 3);
  assert.equal((await owner('/export/json?reviews=false')).body.questions[0].attempts, undefined);
  exp.questions[0].attempts[2].due_day = '2020-01-01';
  assert.equal((await send('/import/json', { data: exp, replace: false })).body.questions, 1);
  const merged = await list({ status: 'due' });
  assert.equal(merged.total, 1);
  const copy = (await owner('/questions/' + merged.items[0].id)).body;
  assert.notEqual(copy.knowledge_points[0].id, kp.id);
  assert.equal(copy.knowledge_points[0].title, kp.title);
  assert.equal((await send('/import/json', { data: exp, replace: true })).body.questions, 1);
  assert.equal((await owner(path)).body.attempts[2].reason, '漏项');
  assert.equal((await owner('/knowledge/' + kp.id, { method: 'DELETE' })).status, 200);
  assert.deepEqual((await owner(path)).body.knowledge_points, []);
  assert.equal((await owner(path, { method: 'DELETE' })).status, 200);
  assert.equal((await owner(path)).status, 404);
});

test('方法和辨析：多解、独立评分、错题重练、关联与备份', async () => {
  const send = (url, data = {}, method = 'POST') => owner(url, { method, body: JSON.stringify(data) });
  const queue = async () => (await owner('/training/queue')).body;
  const submit = async data => {
    const r = await send('/training/submit', data);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const kp = (await owner('/knowledge')).body.items[0];
  assert.equal((await send('/training/examples')).status, 200);
  assert.equal((await send('/training/examples')).status, 409);
  const first = await queue();
  assert.equal(first.questions.length, 3);
  assert.equal(first.claims.length, 4);
  assert.equal((await owner('/questions')).body.total, 3);
  const id = first.questions[0].id;
  const alt = { kind: 'method', title: '洛必达法则', cues: '零比零', explanation: '核对条件后分子分母分别求导',
    question_ids: [id, id], kp_ids: [kp.id] };
  const method = (await send('/training', alt)).body.id;
  assert.ok(method);
  assert.equal((await send('/training/' + method, { ...alt, question_ids: [999999] }, 'PUT')).status, 400);
  assert.equal((await owner('/training?question_id=' + id)).body.total, 2);
  assert.equal((await owner('/training?kp_id=' + kp.id)).body.items[0].questions.length, 1);
  assert.equal((await submit({ id, mode: 'choice', method_id: method })).correct, 1);
  assert.equal((await submit({ id, mode: 'choice', method_id: first.methods[0].id })).correct, 1);
  assert.equal((await submit({ id, mode: 'choice', method_id: first.methods[1].id, self_correct: true })).correct, 0);
  assert.equal((await queue()).questions[0].last_correct, 0);
  assert.equal((await send('/training/submit', { id, mode: 'recall', note: '提示' })).status, 400);
  assert.equal((await submit({ id, mode: 'recall', note: '展开', self_correct: true, seconds: 9 })).correct, 1);
  assert.equal((await owner('/questions/' + id)).body.attempts.length, 0);
  const claim = { kind: 'claim', title: '可导必连续', explanation: '根据导数定义', truth: true, kp_ids: [kp.id] };
  assert.equal((await send('/training', { ...claim, truth: 'true' })).status, 400);
  const cid = (await send('/training', claim)).body.id;
  assert.equal((await submit({ mode: 'judgment', id: cid, truth: false })).correct, 0);
  assert.equal((await submit({ mode: 'judgment', id: cid, truth: true, note: '用差商' })).correct, 1);
  assert.equal((await submit({ mode: 'judgment', id: cid, skip: true, truth: true })).correct, 0);
  const snapshot = await queue();
  assert.equal(snapshot.stats.find(s => s.mode === 'choice').hits, 2);
  assert.equal(snapshot.history.length, 7);
  const exp = (await owner('/export/json')).body;
  assert.deepEqual((await owner('/export/json?reviews=false')).body.training.logs, []);
  const bad = structuredClone(exp);
  bad.training.items[0].kp_ids = [999999];
  assert.equal((await send('/import/json', { data: bad, replace: true })).status, 400);
  assert.equal((await queue()).history.length, 7);
  assert.equal((await send('/import/json', { data: exp, replace: false })).status, 200);
  const merged = await queue();
  assert.equal(merged.history.length, 14);
  assert.notEqual(merged.history[0].claim_id, cid);
  assert.notEqual(merged.history[6].question_id, id);
  assert.equal((await send('/import/json', { data: exp, replace: true })).status, 200);
  assert.equal((await queue()).history.length, 7);
  assert.equal((await owner('/training/' + cid, { method: 'DELETE' })).status, 200);
  assert.equal((await queue()).history.length, 4);
  assert.equal((await owner('/questions/' + id, { method: 'DELETE' })).status, 200);
  assert.equal((await queue()).history.length, 0);
  assert.equal((await owner('/training?kind=method')).body.total, 4);
});
