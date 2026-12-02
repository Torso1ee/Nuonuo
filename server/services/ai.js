// AI 测验：可选功能，未配置 AI 时核心功能照常使用。
// 支持 Anthropic（官方 SDK）以及任何 OpenAI 兼容接口（如 DeepSeek、通义千问、Ollama 等），不绑定特定供应商。
import Anthropic from '@anthropic-ai/sdk';
import { getSettings, HttpError } from './settings.js';
import { renderTemplate } from './templates.js';

const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';

export function aiStatus() {
  const s = getSettings();
  const enabled = s.ai_provider !== 'none' && (s.ai_provider === 'anthropic' ? !!(s.ai_api_key || process.env.ANTHROPIC_API_KEY) : !!s.ai_base_url);
  return { enabled, provider: s.ai_provider, model: s.ai_model || (s.ai_provider === 'anthropic' ? DEFAULT_ANTHROPIC_MODEL : '') };
}

const QUIZ_SCHEMA = {
  type: 'object',
  properties: {
    question: { type: 'string', description: '测验题目（Markdown，数学公式用 $...$）' },
    reference_answer: { type: 'string', description: '参考答案（Markdown）' },
  },
  required: ['question', 'reference_answer'],
  additionalProperties: false,
};

const EVAL_SCHEMA = {
  type: 'object',
  properties: {
    score: { type: 'integer', description: '0-100 分' },
    suggested_rating: { type: 'integer', description: '1 完全忘记，2 回忆困难，3 正常回忆，4 轻松掌握' },
    feedback: { type: 'string', description: '简短的中文点评（Markdown），指出遗漏和错误' },
  },
  required: ['score', 'suggested_rating', 'feedback'],
  additionalProperties: false,
};

const SYSTEM = '你是一位严谨、友善的中文学习辅导老师，帮助学生通过主动回忆巩固知识。数学公式使用 LaTeX，行内用 $...$，独立公式用 $$...$$。只输出要求的 JSON。';

function kpText(kp) {
  return renderTemplate(
    `标题：{{kp.title}}\n\n内容：\n{{kp.content}}\n\n公式：\n{{kp.formula}}\n\n证明/推导：\n{{kp.proof}}\n\n例题：\n{{kp.examples}}\n\n易错点：\n{{kp.pitfalls}}`,
    kp,
  );
}

async function callAnthropic(s, prompt, schema) {
  const client = new Anthropic({ apiKey: s.ai_api_key || undefined, baseURL: s.ai_base_url || undefined });
  let response;
  try {
    response = await client.beta.messages.create({
      model: s.ai_model || DEFAULT_ANTHROPIC_MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema } },
      system: SYSTEM,
      messages: [{ role: 'user', content: prompt }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new HttpError(502, 'AI 服务认证失败，请检查 API 密钥');
    if (e instanceof Anthropic.RateLimitError) throw new HttpError(503, 'AI 服务请求过于频繁，请稍后再试');
    if (e instanceof Anthropic.APIError) throw new HttpError(502, `AI 服务错误：${e.message}`);
    throw new HttpError(502, `无法连接 AI 服务：${e.message}`);
  }
  if (response.stop_reason === 'refusal') throw new HttpError(502, 'AI 拒绝了此请求');
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return JSON.parse(text);
}

async function callOpenAICompatible(s, prompt, schema) {
  const url = `${s.ai_base_url.replace(/\/+$/, '')}/chat/completions`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(s.ai_api_key ? { authorization: `Bearer ${s.ai_api_key}` } : {}) },
      body: JSON.stringify({
        model: s.ai_model,
        messages: [
          { role: 'system', content: `${SYSTEM}\nJSON 格式：${JSON.stringify(schema.properties)}` },
          { role: 'user', content: prompt },
        ],
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(120000),
    });
  } catch (e) {
    throw new HttpError(502, `无法连接 AI 服务：${e.message}`);
  }
  if (!res.ok) throw new HttpError(502, `AI 服务错误（HTTP ${res.status}）：${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content || '';
  const json = text.match(/\{[\s\S]*\}/);
  if (!json) throw new HttpError(502, 'AI 返回的内容无法解析');
  return JSON.parse(json[0]);
}

async function ask(prompt, schema) {
  const s = getSettings();
  if (!aiStatus().enabled) throw new HttpError(400, '尚未配置 AI 服务，请在"设置 → AI 服务"中配置');
  return s.ai_provider === 'anthropic' ? callAnthropic(s, prompt, schema) : callOpenAICompatible(s, prompt, schema);
}

export async function generateQuiz(kp, cardPrompt = '') {
  const r = await ask(
    `根据下面的知识点出一道测验题，考察对核心内容的理解与回忆（不要直接照抄原文，可以变换角度或设计小题）。${cardPrompt ? `\n出题侧重：${cardPrompt}` : ''}\n\n${kpText(kp)}`,
    QUIZ_SCHEMA,
  );
  return { question: String(r.question || ''), reference_answer: String(r.reference_answer || '') };
}

export async function evaluateAnswer(kp, { question, reference_answer, answer }) {
  const r = await ask(
    `请评判学生的回答。\n\n【知识点】\n${kpText(kp)}\n\n【题目】\n${question}\n\n【参考答案】\n${reference_answer}\n\n【学生回答】\n${answer || '（未作答）'}\n\n给出 0-100 分、建议评分（1 完全忘记，2 回忆困难，3 正常回忆，4 轻松掌握）和简短点评。`,
    EVAL_SCHEMA,
  );
  const rating = Math.min(4, Math.max(1, Math.round(Number(r.suggested_rating)) || 1));
  return { score: Math.min(100, Math.max(0, Math.round(Number(r.score)) || 0)), suggested_rating: rating, feedback: String(r.feedback || '') };
}
