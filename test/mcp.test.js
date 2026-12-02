// MCP 服务器端到端测试：启动知识库服务器，再通过官方 MCP 客户端调用工具
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BIN, OWNER } from './helpers.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const PORT = 5900 + Math.floor(Math.random() * 90);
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
