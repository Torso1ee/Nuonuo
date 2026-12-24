// 知识图谱端到端测试：REST 与 MCP 共用同一服务器（对应设计文档第 5 节的验收标准）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BIN, OWNER, freePort } from './helpers.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const PORT = await freePort();
const B = `http://127.0.0.1:${PORT}/api/v1`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-graph-'));
let server, client, readToken;

const call = async (method, p, body, headers = { 'x-kb-owner': OWNER }) => {
  const r = await fetch(B + p, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const get = async (p) => (await call('GET', p)).body;
const post = async (p, b) => (await call('POST', p, b)).body;
const tool = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const t = r.content.map((c) => c.text).join('\n');
  return { error: !!r.isError, text: t, data: r.isError ? null : JSON.parse(t.slice(t.search(/[[{]/))) };
};
const item = async (title, extra = {}) => (await post('/knowledge', { title, ...extra })).id;
const rel = (s, t, type, extra = {}) => post('/graph/relationships', { source_id: s, target_id: t, type, ...extra });

before(async () => {
  server = spawn(BIN, ['--server'], { env: { ...process.env, KB_DATA_DIR: dataDir, KB_PORT: String(PORT), KB_OWNER_TOKEN: OWNER, KB_NO_SEED: '1' }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`${B}/meta`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  readToken = (await post('/tokens', { name: '只读', scopes: ['read'] })).token;
  const { token } = await post('/tokens', { name: 'AI', scopes: ['read', 'write'] });
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: BIN, args: ['--mcp'], env: { ...process.env, KB_API_URL: B, KB_API_TOKEN: token } }));
});
after(async () => {
  await client?.close();
  server?.kill();
});

test('设计文档列出的图谱工具全部可发现', async () => {
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const n of [
    'get_knowledge_graph', 'get_knowledge_neighbors', 'list_knowledge_relationships', 'get_knowledge_relationship', 'create_knowledge_relationship',
    'update_knowledge_relationship', 'delete_knowledge_relationship', 'batch_upsert_knowledge_relationships', 'suggest_knowledge_relationships',
    'review_relationship_suggestion', 'find_knowledge_paths', 'get_prerequisite_chain', 'get_graph_review_candidates',
  ]) assert.ok(names.includes(n), n);
});

test('MCP 建立的关系在图谱和两端知识点中可见；移动、重命名后保持不变', async () => {
  const a = (await tool('create_knowledge_point', { title: '独立性', directory_path: '数学/概率' })).data.id;
  const b = (await tool('create_knowledge_point', { title: '期望线性', directory_path: '数学/积分' })).data.id;
  const r = await tool('create_knowledge_relationship', { source_id: a, target_id: b, type: 'applies_to', explanation: '用到 \\(E(X)\\)' });
  assert.equal(r.data.status, 'created');
  const e = r.data.relationship;
  assert.equal(e.provenance, 'ai');
  assert.equal(e.created_by, 'token:AI');
  assert.equal(e.explanation, '用到 $E(X)$');
  assert.ok((await get('/graph')).edges.some((x) => x.id === e.id && x.source_id === a && x.target_id === b));
  assert.equal((await get(`/knowledge/${a}`)).relationships[0].direction, 'outgoing');
  assert.equal((await get(`/knowledge/${b}`)).relationships[0].direction, 'incoming');
  await call('PATCH', `/knowledge/${a}`, { title: '事件的独立性', directory_path: '新目录' });
  const n = (await tool('get_knowledge_neighbors', { item_id: b })).data;
  assert.deepEqual(n.nodes.map((x) => x.title), ['期望线性', '事件的独立性']);
  assert.equal(n.edges.length, 1);
});

test('界面建立的关系可通过 MCP 读取；等价关系不重复；无效引用被拒绝', async () => {
  const [a, b] = [await item('矩阵秩'), await item('行列式')];
  const r = await rel(a, b, 'contrasts_with');
  assert.equal(r.relationship.provenance, 'manual');
  assert.equal((await tool('get_knowledge_relationship', { relationship_id: r.relationship.id })).data.type, 'contrasts_with');
  const dup = await call('POST', '/graph/relationships', { source_id: b, target_id: a, type: 'contrasts_with', explanation: '不应覆盖' });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.status, 'existing');
  assert.equal(dup.body.relationship.explanation, '');
  for (const body of [
    { source_id: a, target_id: 99999, type: 'related_to' },
    { source_id: a, target_id: a, type: 'related_to' },
    { source_id: a, target_id: b, type: 'nope' },
  ]) assert.equal((await call('POST', '/graph/relationships', body)).status, 400);
  assert.equal((await get(`/graph/relationships?item_id=${a}`)).relationships.length, 1);
});

test('版本冲突、权限与幂等', async () => {
  const [a, b, c] = [await item('甲'), await item('乙'), await item('丙')];
  const { relationship: e } = await rel(a, b, 'part_of');
  const u = await tool('update_knowledge_relationship', { relationship_id: e.id, expected_version: 1, type: 'example_of' });
  assert.equal(u.data.relationship.version, 2);
  assert.equal((await call('PATCH', `/graph/relationships/${e.id}`, { expected_version: 1, type: 'part_of' })).status, 409);
  assert.equal((await call('PATCH', `/graph/relationships/${e.id}`, { type: 'part_of' })).status, 400);
  // AI 令牌没有 delete 权限；只读令牌不能写
  const del = await tool('delete_knowledge_relationship', { relationship_id: e.id, expected_version: 2 });
  assert.ok(del.error);
  assert.match(del.text, /权限不足/);
  const ro = { authorization: `Bearer ${readToken}` };
  assert.equal((await call('POST', '/graph/relationships', { source_id: a, target_id: c, type: 'part_of' }, ro)).status, 403);
  assert.equal((await call('POST', '/graph/suggestions/generate', { item_id: a }, ro)).status, 403);
  assert.equal((await call('GET', '/graph', null, ro)).status, 200);

  const args = { relationships: [{ source_id: a, target_id: c, type: 'part_of' }, { source_id: a, target_id: 88888, type: 'part_of' }], idempotency_key: 'k1' };
  const first = (await tool('batch_upsert_knowledge_relationships', args)).data;
  assert.deepEqual([first.created, first.errors], [1, 1]);
  const again = (await tool('batch_upsert_knowledge_relationships', args)).data;
  assert.equal(again.replayed, true);
  assert.equal(again.created, 1);
  assert.ok((await tool('batch_upsert_knowledge_relationships', { ...args, relationships: [args.relationships[0]] })).error);

  // 删除关系不影响知识点与复习记录
  const card = (await get(`/knowledge/${a}`)).cards[0];
  await post(`/review/cards/${card.id}`, { rating: 3 });
  assert.equal((await call('DELETE', `/graph/relationships/${e.id}?expected_version=2`)).status, 200);
  const kp = await get(`/knowledge/${a}`);
  assert.equal(kp.history.length, 1);
  assert.equal(kp.cards[0].memory.reps, 1);
  assert.equal((await get(`/knowledge/${b}`)).relationships.length, 0);
  // 删除知识点时一并清除相连的关系，不影响另一端
  assert.equal((await call('DELETE', `/knowledge/${c}`)).body.relationships_removed, 1);
  assert.equal((await get(`/knowledge/${a}`)).relationships.length, 0);
});

test('AI 建议与已确认关系分开，可接受、修改或拒绝', async () => {
  const [a, b, c] = [await item('泊松过程', { content: '参见指数分布' }), await item('指数分布'), await item('无记忆性')];
  const automatic = await get('/graph/suggestions?item_id=' + b);
  assert.ok(automatic.suggestions.some(s => [s.source_id,s.target_id].includes(a) && s.provenance === 'rule'));
  assert.ok((await get('/graph/types')).some(t => t.key === 'confused_with' && t.symmetric));
  const sug = (await tool('suggest_knowledge_relationships', { item_ids: [a] })).data.suggestions;
  const s = sug.find((x) => [x.source_id, x.target_id].includes(b));
  assert.ok(s, '正文提及应产生建议');
  assert.equal(s.type, 'related_to');
  const g = await get('/graph?include_suggestions=true');
  assert.ok(g.suggestions.some((x) => x.id === s.id));
  assert.ok(!g.edges.some((x) => x.source_id === a && x.target_id === b));
  const acc = (await tool('review_relationship_suggestion', { suggestion_id: s.id, decision: 'accept', type: 'derived_from', explanation: '改写' })).data;
  assert.equal(acc.relationship.type, 'derived_from');
  assert.equal(acc.relationship.provenance, 'rule');
  const p = (await tool('create_knowledge_relationship', { source_id: c, target_id: b, type: 'part_of', as_suggestion: true, confidence: 0.8, evidence: '教材 3.2' })).data;
  assert.equal(p.status, 'suggested');
  const rej = await post('/graph/suggestions/review', { ids: [p.suggestion.id], decision: 'reject' });
  assert.equal(rej.processed, 1);
  const retry = (await tool('create_knowledge_relationship', { source_id: c, target_id: b, type: 'part_of', as_suggestion: true })).data;
  assert.equal(retry.status, 'previously_rejected');
  assert.equal((await get(`/knowledge/${c}`)).relationships.length, 0);
});

test('前置链、路径与循环', async () => {
  const [a, b, c, d] = [await item('集合'), await item('映射'), await item('极限'), await item('连续')];
  for (const [s, t] of [[a, b], [b, c], [c, d], [a, d]]) await rel(s, t, 'prerequisite_of');
  const chain = (await tool('get_prerequisite_chain', { item_id: d })).data;
  assert.deepEqual(chain.suggested_order.map((x) => x.id), [a, b, c, d]);
  const paths = (await tool('find_knowledge_paths', { source_id: a, target_id: d })).data.paths;
  assert.deepEqual(paths.map((p) => p.length), [1, 3]);
  assert.equal((await tool('find_knowledge_paths', { source_id: d, target_id: a, directed: true })).data.paths.length, 0);
  const loop = await rel(d, a, 'prerequisite_of');
  assert.equal(loop.warnings[0].type, 'prerequisite_cycle');
  const cyc = await get(`/graph/prerequisites/${d}`);
  assert.equal(cyc.suggested_order, null);
  assert.ok(cyc.warnings.length);
  assert.equal((await get(`/graph/neighbors/${a}?depth=5`)).nodes.length, 4);
  assert.equal((await get(`/graph/neighbors/${a}?depth=5&limit=2`)).truncated, true);
  await call('DELETE', `/graph/relationships/${loop.relationship.id}?expected_version=1`);
});

test('图谱复习：去重、按前置顺序、遵守上限、卡片独立更新', async () => {
  const [a, b, c] = [await item('基础', { importance: 1 }), await item('中级'), await item('高级', { importance: 5 })];
  await rel(a, b, 'prerequisite_of');
  await rel(b, c, 'prerequisite_of');
  await rel(a, c, 'related_to');
  const q = { item_id: c, scope: 'prerequisites', order: 'prerequisite', respect_limits: false };
  const r = (await tool('get_graph_review_candidates', q)).data;
  assert.deepEqual(r.cards.map((x) => x.kp_id), [a, b, c]);
  assert.equal(new Set(r.cards.map((x) => x.card_id)).size, r.cards.length);
  assert.equal((await post('/graph/review-candidates', { item_id: a, types: ['related_to'], respect_limits: false })).cards.length, 2);
  await tool('submit_review', { card_id: r.cards[0].card_id, rating: 4 });
  const after = await post('/graph/review-candidates', { ...q, mode: 'new' });
  assert.deepEqual(after.cards.map((x) => x.kp_id), [b, c]);
  await call('PATCH', '/settings', { daily_new_limit: 0 });
  const limited = await post('/graph/review-candidates', { item_id: c, scope: 'prerequisites' });
  assert.deepEqual(limited.cards.map((x) => x.kp_id), [a]);
  assert.equal(limited.warnings[0].type, 'daily_limit');
  await call('PATCH', '/settings', { daily_new_limit: 20 });
});

test('自定义关系类型、卡片提示与笔记', async () => {
  const t = await tool('create_relationship_type', { key: 'proved_by', label: '证明于', inverse_label: '用于证明' });
  assert.equal(t.data.builtin, false);
  const [a, b] = [await item('中值定理', { notes: '复习重点', cards: [{ type: 'qa', prompt: '内容？', answer: 'x', hint: '想想斜率' }] }), await item('罗尔定理')];
  await rel(a, b, 'proved_by');
  assert.equal((await call('DELETE', '/graph/types/proved_by')).status, 409);
  const kp = await get(`/knowledge/${a}`);
  assert.equal(kp.notes, '复习重点');
  assert.equal((await tool('get_review_card', { card_id: kp.cards[0].id })).data.hint, '想想斜率');
  await tool('update_review_card', { card_id: kp.cards[0].id, hint: '新提示' });
  assert.equal((await get(`/review/cards/${kp.cards[0].id}`)).hint_rendered, '新提示');
});

test('修改后 revision 变化；统计包含图谱', async () => {
  const before = (await get('/graph/revision')).revision;
  assert.equal((await get('/graph/revision')).revision, before);
  const id = await item('孤立知识点');
  assert.notEqual((await get('/graph/revision')).revision, before);
  const s = (await get('/stats/dashboard')).graph;
  assert.ok(s.isolated.some((x) => x.id === id));
  assert.ok(s.weak_prerequisites.length && s.topics.length && s.coverage > 0);
});

test('备份恢复保留 ID、关系、建议、类型与复习历史；无效端点被报告', async () => {
  const strip = ({ exported_at, settings, ...x }) => x;
  const a = await get('/export/json');
  assert.ok(a.relationships.length && a.relationship_suggestions.length && a.relationship_types.length && a.review_logs.length);
  const r = await post('/import/json', { data: a, replace: true });
  assert.deepEqual(r.unresolved, []);
  const b = await get('/export/json');
  const logs = (x) => x.review_logs.map(({ id, ...l }) => l);
  assert.deepEqual({ ...strip(b), review_logs: logs(b) }, { ...strip(a), review_logs: logs(a) });

  const kp = { id: 7, title: '外来', cards: [] };
  const bad = await post('/import/json', { data: { format: a.format, knowledge_points: [kp, { id: 8, title: '旧版链接', links: [7] }], relationships: [{ id: 1, source_id: 7, target_id: 404, type: 'related_to' }] } });
  assert.equal(bad.unresolved.length, 1);
  assert.equal(bad.relationships, 1, '旧版 links 转换为关系');
});

test('Markdown 导出保留可读的相互引用，重新导入后恢复关系', async () => {
  const md = await fetch(`${B}/export/markdown`, { headers: { 'x-kb-owner': OWNER } }).then((r) => r.text());
  assert.match(md, /- 前置于（prerequisite_of）→ \[\[映射\]\]/);
  const n = (await get('/export/json')).relationships.length;
  const r = await post('/import/markdown', { files: [{ name: 'a.md', content: md }] });
  assert.deepEqual(r.unresolved, []);
  assert.equal(r.relationships, n);
  const copy = await get(`/knowledge/${r.results.find((x) => x.title === '中值定理').id}`);
  assert.equal(copy.notes, '复习重点', '关系小节不应混入正文');
});
