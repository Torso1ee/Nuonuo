#!/usr/bin/env node
// MCP 服务器（stdio）：让 Claude Desktop、Claude Code、Cursor 等 AI 工具通过 REST API 读写知识库。
// 所有操作都经过 REST API 的令牌认证、权限检查、输入校验和操作日志。
//
// 环境变量：
//   KB_API_URL    REST API 地址，默认 http://127.0.0.1:5170/api/v1
//   KB_API_TOKEN  在"设置 → 开放接口"中创建的访问令牌（必填）
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const API = (process.env.KB_API_URL || 'http://127.0.0.1:5170/api/v1').replace(/\/+$/, '');
const TOKEN = process.env.KB_API_TOKEN;
if (!TOKEN) {
  console.error('缺少环境变量 KB_API_TOKEN：请在知识库网页"设置 → 开放接口"中创建访问令牌。');
  process.exit(1);
}

async function call(method, p, body) {
  let res;
  try {
    res = await fetch(API + p, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new Error(`无法连接知识库服务（${API}）：${e.message}。请确认知识库已启动。`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const details = data?.details ? `\n${JSON.stringify(data.details, null, 2)}` : '';
    throw new Error(`${data?.error || `HTTP ${res.status}`}${details}`);
  }
  return data;
}

const ok = (data, note) => ({ content: [{ type: 'text', text: (note ? `${note}\n\n` : '') + (typeof data === 'string' ? data : JSON.stringify(data, null, 2)) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: e.message }] });
const tool = (fn) => async (args) => {
  try {
    return await fn(args);
  } catch (e) {
    return fail(e);
  }
};

const server = new McpServer({ name: 'nuonuo-knowledge', version: '1.0.0' });

const TEMPLATE_KEYS = ['general', 'concept', 'theorem', 'formula', 'vocabulary', 'programming', 'mistake'];
const CARD_TYPES = ['qa', 'cloze', 'formula', 'proof', 'mistake', 'free', 'ai'];

const kpShape = {
  title: z.string().describe('知识点标题'),
  directory_path: z.string().optional().describe('目录路径，用 / 分隔，如 "数学/概率论/概率分布"。不存在的层级会自动创建；请先用 list_directories 查看已有目录，尽量匹配已有目录'),
  template: z.enum(TEMPLATE_KEYS).optional().describe('模板：general 通用、concept 概念、theorem 数学定理、formula 公式、vocabulary 英语单词、programming 编程知识、mistake 错题'),
  content: z.string().optional().describe('详细说明（Markdown）。所有数学内容必须放在分隔符中：行内 $...$，独立公式 $$...$$；不要用 \\(...\\) 或 \\[...\\]'),
  formula: z.string().optional().describe('公式（Markdown + LaTeX）。每个公式单独一行并用 $$...$$ 包裹，例如：$$E(X)=\\frac{nM}{N}$$。多个公式分多行写，不要把多个公式挤在一行'),
  proof: z.string().optional().describe('证明或推导过程；错题模板中为正确解答'),
  examples: z.string().optional().describe('典型例题 / 例句 / 代码示例'),
  pitfalls: z.string().optional().describe('易错点与注意事项'),
  tags: z.array(z.string()).optional().describe('标签'),
  difficulty: z.number().int().min(1).max(5).optional().describe('难度 1-5'),
  importance: z.number().int().min(1).max(5).optional().describe('重要程度 1-5，越重要复习越频繁'),
  source: z.string().optional().describe('来源，如书名、课程、网址或"与 AI 的对话"'),
};

const cardShape = z.object({
  type: z.enum(CARD_TYPES).describe('qa 问答、cloze 填空（用 {{答案}} 标记挖空）、formula 公式回忆、proof 证明推导、mistake 错题、free 自由回忆、ai AI 测验'),
  prompt: z.string().describe('问题（Markdown，公式写在 $...$ 或 $$...$$ 中），可用 {{kp.title}} 等占位符引用知识点字段'),
  answer: z.string().optional().describe('答案（Markdown，公式写在 $...$ 或 $$...$$ 中），可用 {{kp.content}}、{{kp.formula}}、{{kp.proof}} 等占位符'),
});

function treeText(nodes, depth = 0) {
  return nodes.map((n) => `${'  '.repeat(depth)}- ${n.name} (id=${n.id}, ${n.count} 个知识点)\n${treeText(n.children, depth + 1)}`).join('');
}

server.registerTool(
  'list_directories',
  { title: '查看目录结构', description: '获取知识库的多级目录树（含每个目录的 id 和知识点数量）。保存知识点前先调用此工具，选择最合适的已有目录。', inputSchema: {} },
  tool(async () => {
    const t = await call('GET', '/directories');
    return ok(treeText(t.roots) + (t.unfiled ? `\n（未归类知识点：${t.unfiled} 个）` : '') || '（知识库为空）');
  }),
);

server.registerTool(
  'create_directory',
  { title: '创建目录', description: '按路径创建目录（自动创建缺失的上级目录），如 "数学/概率论/概率分布"。', inputSchema: { path: z.string().describe('目录路径，用 / 分隔') } },
  tool(async ({ path }) => ok(await call('POST', '/directories', { path }))),
);

server.registerTool(
  'update_directory',
  {
    title: '修改目录',
    description: '重命名目录或移动到新的上级目录。',
    inputSchema: { id: z.number().int().describe('目录 id'), name: z.string().optional().describe('新名称'), parent_id: z.number().int().nullable().optional().describe('新的上级目录 id；null 表示移到顶层') },
  },
  tool(async ({ id, ...b }) => ok(await call('PATCH', `/directories/${id}`, b))),
);

server.registerTool(
  'search_knowledge',
  {
    title: '搜索知识点',
    description: '按关键词、目录或标签搜索知识点，返回标题、目录、标签和掌握度。',
    inputSchema: {
      query: z.string().optional().describe('关键词，多个用空格分隔'),
      directory_path: z.string().optional().describe('限定目录（含子目录）'),
      tag: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
  },
  tool(async ({ query, directory_path, tag, limit = 20 }) => {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (query) qs.set('q', query);
    if (tag) qs.set('tag', tag);
    if (directory_path) qs.set('directory_id', String((await call('GET', `/directories/resolve?path=${encodeURIComponent(directory_path)}`)).id));
    const r = await call('GET', `/knowledge?${qs}`);
    return ok({ total: r.total, items: r.items.map((k) => ({ id: k.id, title: k.title, directory: k.directory_path, tags: k.tags, mastery: k.mastery.mastery, level: k.mastery.level, snippet: k.snippet })) });
  }),
);

server.registerTool(
  'get_knowledge_point',
  { title: '查看知识点', description: '获取知识点的完整内容、复习卡片、记忆状态和关联知识点。', inputSchema: { id: z.number().int() } },
  tool(async ({ id }) => {
    const k = await call('GET', `/knowledge/${id}`);
    delete k.curves;
    k.history = k.history?.slice(0, 20);
    return ok(k);
  }),
);

server.registerTool(
  'create_knowledge_point',
  {
    title: '保存知识点',
    description:
      '把整理好的知识保存为一个知识点。会先检查是否已有相似知识点：若发现高度相似的，默认不创建并返回候选，此时可改用 update_knowledge_point 更新已有知识点，或设置 force=true 仍然创建。若不提供 cards，将按模板自动生成复习卡片。建议为每个独立的记忆点（如定义、期望、方差、适用条件、推导）各生成一张卡片。所有文本字段均为 Markdown，数学公式一律写在 $...$（行内）或 $$...$$（独立）中。',
    inputSchema: { ...kpShape, cards: z.array(cardShape).optional().describe('复习卡片；每张卡片独立安排复习'), force: z.boolean().optional().describe('即使存在相似知识点也创建') },
  },
  tool(async ({ force, ...kp }) => {
    if (!force) {
      const sim = await call('POST', '/knowledge/similar', { title: kp.title, content: kp.content || '', threshold: 0.75, limit: 5 });
      if (sim.length) return ok({ created: false, similar: sim }, '发现相似的已有知识点，未创建。请确认是否为重复内容：可用 update_knowledge_point 更新已有知识点，或设置 force=true 仍然创建。');
    }
    const r = await call('POST', '/knowledge', kp);
    return ok({ id: r.id, title: r.title, directory: r.directory_path, tags: r.tags, cards: r.cards.map((c) => ({ id: c.id, type: c.type, prompt: c.prompt_rendered.slice(0, 120) })) }, '已保存。');
  }),
);

server.registerTool(
  'create_knowledge_points_bulk',
  {
    title: '批量保存知识点',
    description: '一次保存多个知识点（最多 500 个）。skip_duplicates=true 时跳过高度相似的已有知识点。',
    inputSchema: { items: z.array(z.object({ ...kpShape, cards: z.array(cardShape).optional() })).min(1).max(500), skip_duplicates: z.boolean().optional() },
  },
  tool(async (b) => ok(await call('POST', '/knowledge/bulk', b))),
);

server.registerTool(
  'update_knowledge_point',
  {
    title: '更新知识点',
    description: '修改已有知识点的内容、目录、标签、难度等。只需提供要修改的字段。',
    inputSchema: { id: z.number().int(), ...Object.fromEntries(Object.entries(kpShape).map(([k, v]) => [k, v.optional()])) },
  },
  tool(async ({ id, ...b }) => {
    const r = await call('PATCH', `/knowledge/${id}`, b);
    return ok({ id: r.id, title: r.title, directory: r.directory_path, updated_at: r.updated_at }, '已更新。');
  }),
);

server.registerTool(
  'add_review_card',
  { title: '添加复习卡片', description: '为已有知识点增加一张复习卡片。', inputSchema: { knowledge_point_id: z.number().int(), card: cardShape } },
  tool(async ({ knowledge_point_id, card }) => ok(await call('POST', `/knowledge/${knowledge_point_id}/cards`, card))),
);

server.registerTool(
  'find_similar_knowledge',
  { title: '检测重复知识点', description: '根据标题和内容查找相似或重复的知识点。', inputSchema: { title: z.string(), content: z.string().optional() } },
  tool(async (b) => ok(await call('POST', '/knowledge/similar', b))),
);

server.registerTool(
  'get_mastery',
  {
    title: '查询掌握情况',
    description: '提供 id 时返回该知识点的掌握度和每张卡片的记忆状态；不提供时返回整个知识库的学习概况和最容易遗忘的知识点。',
    inputSchema: { id: z.number().int().optional() },
  },
  tool(async ({ id }) => {
    if (id) return ok(await call('GET', `/knowledge/${id}/mastery`));
    const [overview, weak] = await Promise.all([call('GET', '/stats/overview'), call('GET', '/stats/weak?limit=10')]);
    return ok({ overview, weak });
  }),
);

server.registerTool(
  'get_daily_review',
  {
    title: '获取今日复习任务',
    description: '获取今日复习计划。include_content=true 时附带每张卡片的问题和答案，可用于在对话中带用户复习（先只展示问题，用户作答后再给答案并请用户评分）。',
    inputSchema: { directory_path: z.string().optional(), limit: z.number().int().min(1).max(100).optional(), include_content: z.boolean().optional() },
  },
  tool(async ({ directory_path, limit = 20, include_content }) => {
    const qs = new URLSearchParams();
    if (directory_path) qs.set('directory_id', String((await call('GET', `/directories/resolve?path=${encodeURIComponent(directory_path)}`)).id));
    const plan = await call('GET', `/review/plan?${qs}`);
    let queue = plan.queue.slice(0, limit);
    if (include_content)
      queue = await Promise.all(
        queue.map(async (q) => {
          const c = await call('GET', `/review/cards/${q.card_id}`);
          return { ...q, question: c.prompt_rendered, answer: c.answer_rendered || c.kp.content };
        }),
      );
    return ok({ counts: plan.counts, done_today: plan.done, estimated_minutes: plan.estimated_minutes, exam: plan.exam, queue });
  }),
);

server.registerTool(
  'submit_review',
  {
    title: '提交复习结果',
    description: '提交一张卡片的复习评分，系统会据此更新记忆状态并安排下次复习。评分：1 完全忘记，2 回忆困难，3 正常回忆，4 轻松掌握。',
    inputSchema: { card_id: z.number().int(), rating: z.number().int().min(1).max(4), duration_seconds: z.number().optional() },
  },
  tool(async ({ card_id, rating, duration_seconds }) => {
    const r = await call('POST', `/review/cards/${card_id}`, { rating, duration_ms: duration_seconds ? Math.round(duration_seconds * 1000) : undefined });
    return ok({ card_id, rating: r.rating_label, next_review: r.state.due, retrievability: r.state.retrievability }, '已记录。');
  }),
);

server.registerTool(
  'delete_knowledge_point',
  { title: '删除知识点', description: '永久删除知识点及其卡片和复习记录。需要令牌具有 delete 权限。删除前请先向用户确认。', inputSchema: { id: z.number().int() } },
  tool(async ({ id }) => ok(await call('DELETE', `/knowledge/${id}`), '已删除。')),
);

await server.connect(new StdioServerTransport());
