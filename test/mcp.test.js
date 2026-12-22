// MCP 服务器端到端测试：启动知识库服务器，再通过官方 MCP 客户端调用工具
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
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-mcp-'));
let server, client;
const text = (r) => r.content.map((c) => c.text).join('\n');

before(async () => {
  server = spawn(BIN, ['--server'], { env: { ...process.env, KB_DATA_DIR: dataDir, KB_PORT: String(PORT), KB_OWNER_TOKEN: OWNER }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`${B}/meta`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const tok = await fetch(`${B}/tokens`, { method: 'POST', headers: { 'x-kb-owner': OWNER, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'MCP 测试', scopes: ['read', 'write'] }) }).then((r) => r.json());
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: BIN, args: ['--mcp'], env: { ...process.env, KB_API_URL: B, KB_API_TOKEN: tok.token } }));
});
after(async () => {
  await client?.close();
  server?.kill();
});

test('列出工具', async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ['list_directories', 'create_knowledge_point', 'get_daily_review', 'submit_review', 'find_similar_knowledge']) assert.ok(names.includes(n), n);
});

test('AI 保存知识点到指定目录，并检测重复', async () => {
  const dirs = text(await client.callTool({ name: 'list_directories', arguments: {} }));
  assert.match(dirs, /概率分布/);
  const r = await client.callTool({
    name: 'create_knowledge_point',
    arguments: {
      title: '泊松分布',
      directory_path: '数学 / 概率论 / 概率分布',
      template: 'formula',
      formula: String.raw`$$P(X=k)=\frac{\lambda^k e^{-\lambda}}{k!}$$`,
      content: String.raw`单位时间内随机事件发生次数的分布，$E(X)=D(X)=\lambda$。`,
      tags: ['离散分布'],
      cards: [
        { type: 'formula', prompt: '写出泊松分布的概率质量函数', answer: '{{kp.formula}}' },
        { type: 'qa', prompt: '泊松分布的期望和方差分别是多少？', answer: String.raw`$E(X)=D(X)=\lambda$` },
      ],
    },
  });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /数学 \/ 概率论 \/ 概率分布/);
  const saved = JSON.parse(text(r).replace(/^已保存。\s*/, ''));
  const kp = JSON.parse(text(await client.callTool({ name: 'get_knowledge_point', arguments: { id: saved.id } })));
  assert.equal(kp.formula, '$$P(X=k)=\\frac{\\lambda^k e^{-\\lambda}}{k!}$$', 'LaTeX 应原样保存');
  assert.equal(kp.cards.length, 2);
  const dup = await client.callTool({ name: 'create_knowledge_point', arguments: { title: '超几何分布', directory_path: '数学/概率论/概率分布' } });
  assert.match(text(dup), /未创建/);
});

test('今日复习与提交结果', async () => {
  const plan = JSON.parse(text(await client.callTool({ name: 'get_daily_review', arguments: { limit: 2, include_content: true } })));
  assert.ok(plan.queue[0].question);
  const r = await client.callTool({ name: 'submit_review', arguments: { card_id: plan.queue[0].card_id, rating: 3 } });
  assert.match(text(r), /已记录/);
});

test('无删除权限时删除被拒绝', async () => {
  const r = await client.callTool({ name: 'delete_knowledge_point', arguments: { id: 1 } });
  assert.ok(r.isError);
  assert.match(text(r), /权限不足/);
});

test('零配置连接：不提供令牌和地址，自动读取本机连接信息', async () => {
  // 开启"允许本机 AI 工具自动连接"会在数据目录生成本机令牌
  const r = await fetch(`${B}/settings`, { method: 'PATCH', headers: { 'x-kb-owner': OWNER, 'content-type': 'application/json' }, body: JSON.stringify({ mcp_auto_connect: true }) });
  assert.equal(r.status, 200);
  assert.ok(fs.existsSync(path.join(dataDir, 'mcp-token')));
  const env = { ...process.env, KB_DATA_DIR: dataDir, KB_PORT: String(PORT) };
  delete env.KB_API_TOKEN;
  delete env.KB_API_URL;
  const c2 = new Client({ name: 'zero-config', version: '1.0.0' });
  await c2.connect(new StdioClientTransport({ command: BIN, args: ['--mcp'], env }));
  const dirs = text(await c2.callTool({ name: 'list_directories', arguments: {} }));
  assert.match(dirs, /概率分布/);
  await c2.close();
  // 关闭后令牌被撤销、文件被删除
  await fetch(`${B}/settings`, { method: 'PATCH', headers: { 'x-kb-owner': OWNER, 'content-type': 'application/json' }, body: JSON.stringify({ mcp_auto_connect: false }) });
  assert.ok(!fs.existsSync(path.join(dataDir, 'mcp-token')));
});

test('MCP 录入错题、查找、修改、重做以及删除权限', async () => {
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, text(r));
    return JSON.parse(text(r));
  };
  const { id } = await call('create_question', { title: '积分换元', stem: '换元后积分上下限？', attempt: { outcome: 'guessed', mistakes: ['偶然做对'] } });
  assert.equal((await call('search_questions', { status: 'pending', q: '积分' })).items[0].id, id);
  await call('update_question', { id, method: '检查上下限' });
  assert.equal((await call('get_question', { id })).method, '检查上下限');
  assert.equal((await call('record_attempt', { id, outcome: 'correct' })).attempts.length, 2);
  assert.ok((await client.callTool({ name: 'delete_question', arguments: { id } })).isError);
});

test('MCP 创建、替换、查询辨析命题和记录真实判断', async () => {
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, text(r));
    return JSON.parse(text(r));
  };
  const draft = { kind: 'claim', title: '连续必可导', truth: false, explanation: '绝对值函数', kp_ids: [], question_ids: [] };
  const { id } = await call('create_training_item', draft);
  await call('replace_training_item', { ...draft, id, pitfalls: '逆命题' });
  assert.equal((await call('search_training_items', { kind: 'claim', q: '连续' })).items[0].pitfalls, '逆命题');
  assert.equal((await call('submit_training', { mode: 'judgment', id, truth: false })).correct, 1);
  assert.equal((await call('get_training_queue')).history[0].claim_id, id);
  assert.ok((await client.callTool({ name: 'delete_training_item', arguments: { id } })).isError);
});
