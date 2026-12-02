// REST API（/api/v1）——网页界面、外部 AI 工具和 MCP 服务器共用
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import multer from 'multer';
import { z } from 'zod';
import { UPLOAD_DIR, DATA_DIR } from './db.js';
import { HttpError, publicSettings, updateSettings, DEFAULT_SETTINGS } from './services/settings.js';
import * as dirs from './services/directories.js';
import * as kn from './services/knowledge.js';
import * as review from './services/review.js';
import * as stats from './services/stats.js';
import * as backup from './services/backup.js';
import * as ai from './services/ai.js';
import { authenticate, requireScope, ownerOnly, audit, createToken, listTokens, revokeToken, listAudit, SCOPES } from './services/auth.js';
import { TEMPLATES, CARD_TYPES } from './services/templates.js';
import { RATING_LABELS, STATE_LABELS } from './services/scheduler.js';

// ---------- 输入校验 ----------
const text = (max = 200000) => z.string().max(max);
const id = z.coerce.number().int().positive();
const level = z.coerce.number().int().min(1).max(5);

const cardSchema = z.object({
  type: z.enum(Object.keys(CARD_TYPES)).default('qa'),
  prompt: text(50000).default(''),
  answer: text(50000).default(''),
  suspended: z.boolean().optional(),
  reset: z.boolean().optional(),
});

const kpFields = {
  title: z.string().trim().min(1, '标题不能为空').max(300),
  template: z.enum(TEMPLATES.map((t) => t.key)).optional(),
  content: text().optional(),
  formula: text().optional(),
  proof: text().optional(),
  examples: text().optional(),
  pitfalls: text().optional(),
  source: text(2000).optional(),
  difficulty: level.optional(),
  importance: level.optional(),
  favorite: z.boolean().optional(),
  directory_id: id.nullable().optional(),
  directory_path: z.string().max(500).optional(),
  create_directories: z.boolean().optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(50).optional(),
  links: z.array(id).max(200).optional(),
};
const kpCreate = z.object({ ...kpFields, cards: z.array(cardSchema).max(50).optional(), auto_cards: z.boolean().optional() });
const kpUpdate = z.object(kpFields).partial();

const parse = (schema, data) => {
  const r = schema.safeParse(data);
  if (!r.success) throw new HttpError(400, '参数校验失败', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
};

// ---------- 路由 ----------
export function createApi() {
  const api = express.Router();
  api.use(express.json({ limit: '50mb' }));
  api.use(authenticate);

  // 操作日志：记录所有写操作，以及外部令牌的全部访问
  api.use((req, res, next) => {
    res.on('finish', () => {
      // 成功的写操作和被拒绝的越权尝试都要记录
      if (res.statusCode >= 400 && res.statusCode !== 403) return;
      if (req.method === 'GET' && req.actor?.kind !== 'token') return;
      const body = req.body && typeof req.body === 'object' ? Object.fromEntries(Object.entries(req.body).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 80) : Array.isArray(v) ? `[${v.length}项]` : v && typeof v === 'object' ? '{…}' : v])) : null;
      audit({ actor: req.actor?.name || 'unknown', action: `${res.statusCode === 403 ? '[拒绝] ' : ''}${req.method} ${req.baseUrl}${req.path}`, target: req.params?.id ? String(req.params.id) : null, detail: req.method === 'GET' ? req.query : body });
    });
    next();
  });

  const R = requireScope('read');
  const W = requireScope('write');
  const D = requireScope('delete');

  api.get('/meta', R, (_req, res) =>
    res.json({
      templates: TEMPLATES.map(({ key, name, labels, cards }) => ({ key, name, labels, cards })),
      card_types: CARD_TYPES,
      ratings: RATING_LABELS,
      states: STATE_LABELS,
      scopes: SCOPES,
      ai: ai.aiStatus(),
    }),
  );

  // 目录
  api.get('/directories', R, (_req, res) => res.json(dirs.getTree()));
  api.get('/directories/flat', R, (_req, res) => {
    const p = dirs.dirPathMap();
    res.json(dirs.listDirectories().map((d) => ({ ...d, path: p(d.id) })));
  });
  api.get('/directories/resolve', R, (req, res) => {
    const create = req.query.create === 'true';
    if (create && !req.actor.scopes.has('write')) throw new HttpError(403, '自动创建目录需要"write"权限');
    const r = dirs.resolvePath(String(req.query.path || ''), { create });
    res.json({ ...dirs.getDirectory(r.id), created: r.created });
  });
  api.get('/directories/suggest', R, (req, res) => res.json(dirs.suggestDirectories(String(req.query.q || ''))));
  api.get('/directories/:id', R, (req, res) => res.json(dirs.getDirectory(parse(id, req.params.id))));
  api.post('/directories', W, (req, res) => {
    const b = parse(z.object({ name: z.string().trim().max(100).optional(), parent_id: id.nullable().optional(), path: z.string().max(500).optional() }), req.body);
    if (!b.name && !b.path) throw new HttpError(400, '请提供 name 或 path');
    res.status(201).json(dirs.createDirectory(b));
  });
  api.patch('/directories/:id', W, (req, res) => {
    const b = parse(z.object({ name: z.string().trim().min(1).max(100).optional(), parent_id: id.nullable().optional(), sort_order: z.number().optional() }), req.body);
    res.json(dirs.updateDirectory(parse(id, req.params.id), b));
  });
  api.post('/directories/:id/move', W, (req, res) => {
    const b = parse(z.object({ target_id: id, position: z.enum(['before', 'after', 'inside']) }), req.body);
    res.json(dirs.moveDirectory(parse(id, req.params.id), b));
  });
  api.post('/directories/:id/to-root', W, (req, res) => res.json(dirs.updateDirectory(parse(id, req.params.id), { parent_id: null })));
  api.delete('/directories/:id', D, (req, res) => res.json(dirs.deleteDirectory(parse(id, req.params.id), { mode: req.query.mode === 'delete' ? 'delete' : 'move' })));

  api.get('/tags', R, (_req, res) => res.json(kn.listTags()));

  // 知识点
  api.get('/knowledge', R, (req, res) => res.json(kn.searchKnowledgePoints(req.query)));
  api.post('/knowledge', W, (req, res) => {
    const b = parse(kpCreate, req.body);
    const created = kn.getKnowledgePoint(kn.createKnowledgePoint(b), { withHistory: false });
    res.status(201).json({ ...created, similar: kn.findSimilar({ title: b.title, content: b.content, exclude_id: created.id, threshold: 0.6, limit: 3 }) });
  });
  api.post('/knowledge/bulk', W, (req, res) => {
    const b = parse(z.object({ items: z.array(kpCreate).min(1).max(500), skip_duplicates: z.boolean().optional() }), req.body);
    res.status(201).json(kn.bulkCreate(b.items, b));
  });
  api.post('/knowledge/similar', R, (req, res) => {
    const b = parse(z.object({ title: z.string().min(1).max(300), content: text().optional(), exclude_id: id.optional(), threshold: z.number().min(0).max(1).optional(), limit: z.number().int().max(50).optional() }), req.body);
    res.json(kn.findSimilar(b));
  });
  api.post('/knowledge/move', W, (req, res) => {
    const b = parse(z.object({ ids: z.array(id).min(1), directory_id: id.nullable() }), req.body);
    res.json(kn.moveKnowledgePoints(b.ids, b.directory_id));
  });
  api.get('/knowledge/:id', R, (req, res) => res.json(kn.getKnowledgePoint(parse(id, req.params.id))));
  api.get('/knowledge/:id/mastery', R, (req, res) => {
    const kid = parse(id, req.params.id);
    const kp = kn.getKnowledgePoint(kid, { withHistory: false });
    res.json({ id: kid, title: kp.title, ...kp.mastery, cards: kp.cards.map((c) => ({ id: c.id, type: c.type, ...c.memory })) });
  });
  api.patch('/knowledge/:id', W, (req, res) => res.json(kn.updateKnowledgePoint(parse(id, req.params.id), parse(kpUpdate, req.body))));
  api.post('/knowledge/:id/favorite', W, (req, res) => res.json(kn.toggleFavorite(parse(id, req.params.id), req.body?.favorite)));
  api.delete('/knowledge/:id', D, (req, res) => res.json(kn.deleteKnowledgePoint(parse(id, req.params.id))));

  // 卡片
  api.post('/knowledge/:id/cards', W, (req, res) => res.status(201).json(kn.addCard(parse(id, req.params.id), parse(cardSchema, req.body))));
  api.patch('/cards/:id', W, (req, res) => res.json(kn.updateCard(parse(id, req.params.id), parse(cardSchema.partial(), req.body))));
  api.delete('/cards/:id', D, (req, res) => res.json(kn.deleteCard(parse(id, req.params.id))));

  // 复习
  api.get('/review/plan', R, (req, res) => res.json(review.dailyPlan({ directory_id: req.query.directory_id, tag: req.query.tag })));
  api.get('/review/forecast', R, (req, res) => res.json(review.forecast(Math.min(Number(req.query.days) || 30, 365))));
  api.post('/review/session', R, (req, res) => {
    const b = parse(z.object({ directory_id: id.optional(), tag: z.string().optional(), kp_id: id.optional(), mode: z.enum(['all', 'due', 'weak', 'new']).default('all'), limit: z.number().int().min(1).max(500).optional() }), req.body);
    res.json(review.customSession(b));
  });
  api.get('/review/cards/:id', R, (req, res) => res.json(review.cardForReview(parse(id, req.params.id))));
  api.post('/review/cards/:id', W, (req, res) => {
    const b = parse(z.object({ rating: z.coerce.number().int().min(1).max(4), duration_ms: z.number().int().min(0).optional() }), req.body);
    res.json(review.submitReview(parse(id, req.params.id), b.rating, { duration_ms: b.duration_ms, source: req.actor.kind === 'token' ? req.actor.name : 'web' }));
  });
  api.post('/review/submit', W, (req, res) => {
    const b = parse(z.object({ results: z.array(z.object({ card_id: id, rating: z.coerce.number().int().min(1).max(4), duration_ms: z.number().int().min(0).optional() })).min(1).max(500) }), req.body);
    res.json(b.results.map((r) => {
      try {
        return review.submitReview(r.card_id, r.rating, { duration_ms: r.duration_ms, source: req.actor.name });
      } catch (e) {
        return { card_id: r.card_id, error: e.message };
      }
    }));
  });

  // AI 测验
  api.post('/ai/quiz', R, async (req, res) => {
    const b = parse(z.object({ card_id: id }), req.body);
    const card = review.cardForReview(b.card_id);
    res.json(await ai.generateQuiz(card.kp, card.type === 'ai' ? card.prompt_rendered : ''));
  });
  api.post('/ai/evaluate', R, async (req, res) => {
    const b = parse(z.object({ card_id: id, question: text(), reference_answer: text(), answer: text() }), req.body);
    res.json(await ai.evaluateAnswer(review.cardForReview(b.card_id).kp, b));
  });

  // 统计
  api.get('/stats/dashboard', R, (_req, res) => res.json(stats.dashboard()));
  api.get('/stats/overview', R, (_req, res) => res.json(stats.overview()));
  api.get('/stats/weak', R, (req, res) => res.json(stats.weakPoints(Number(req.query.limit) || 20)));

  // 设置（仅本机所有者可修改）
  api.get('/settings', R, (_req, res) => res.json(publicSettings()));
  api.patch('/settings', ownerOnly, (req, res) => {
    const allowed = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => k in DEFAULT_SETTINGS));
    const b = parse(
      z.object({
        target_retention: z.number().min(0.7).max(0.99).optional(),
        daily_review_limit: z.number().int().min(1).max(5000).optional(),
        daily_new_limit: z.number().int().min(0).max(1000).optional(),
        daily_minutes: z.number().int().min(1).max(1440).optional(),
        day_start_hour: z.number().int().min(0).max(23).optional(),
        exam_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        exam_scope: z.object({ directory_id: id.nullable().optional(), tag: z.string().nullable().optional() }).nullable().optional(),
        reminder_enabled: z.boolean().optional(),
        reminder_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
        maximum_interval: z.number().int().min(1).max(36500).optional(),
        enable_fuzz: z.boolean().optional(),
        importance_weight: z.boolean().optional(),
        ai_provider: z.enum(['none', 'anthropic', 'openai_compatible']).optional(),
        ai_base_url: z.string().max(500).optional(),
        ai_api_key: z.string().max(500).optional(),
        ai_model: z.string().max(200).optional(),
      }),
      allowed,
    );
    res.json(updateSettings(b));
  });

  // 访问令牌与操作日志（仅本机所有者）
  api.get('/tokens', ownerOnly, (_req, res) => res.json(listTokens()));
  api.get('/tokens/info', ownerOnly, (req, res) =>
    res.json({ mcp_script: fileURLToPath(new URL('./mcp.js', import.meta.url)), api_url: `${req.protocol}://${req.headers['x-forwarded-host'] || req.headers.host}/api/v1`, data_dir: DATA_DIR }),
  );
  api.post('/tokens', ownerOnly, (req, res) => res.status(201).json(createToken(parse(z.object({ name: z.string().max(100), scopes: z.array(z.string()) }), req.body))));
  api.delete('/tokens/:id', ownerOnly, (req, res) => res.json(revokeToken(parse(id, req.params.id))));
  api.get('/audit', ownerOnly, (req, res) => res.json(listAudit({ limit: Math.min(Number(req.query.limit) || 200, 2000), actor: req.query.actor })));

  // 导入导出与备份
  api.get('/export/json', R, (req, res) => {
    res.setHeader('content-disposition', `attachment; filename="knowledge-backup-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json(backup.exportJson({ include_reviews: req.query.reviews !== 'false', include_settings: req.actor.kind === 'owner' }));
  });
  api.get('/export/markdown', R, (_req, res) => {
    res.setHeader('content-type', 'text/markdown; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="knowledge-${new Date().toISOString().slice(0, 10)}.md"`);
    res.send(backup.exportMarkdown());
  });
  api.get('/export/reviews.csv', R, (_req, res) => {
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="review-history-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(backup.exportReviewCsv());
  });
  api.post('/import/json', W, (req, res) => {
    const replace = req.body?.replace === true;
    if (replace && req.actor.kind !== 'owner') throw new HttpError(403, '完整恢复（覆盖现有数据）仅允许在本机网页界面中进行');
    res.json(backup.importJson(req.body?.data, { replace }));
  });
  api.post('/import/markdown', W, (req, res) => {
    const b = parse(z.object({ files: z.array(z.object({ name: z.string().max(300), content: text(5_000_000) })).min(1).max(500), default_directory: z.string().max(500).optional() }), req.body);
    res.json(backup.importMarkdown(b.files, b));
  });
  api.post('/backup/file', ownerOnly, (_req, res) => {
    const dir = path.join(DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `knowledge-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
    backup.backupDatabaseFile(file);
    res.json({ file });
  });

  // 图片上传
  const upload = multer({
    storage: multer.diskStorage({
      destination: UPLOAD_DIR,
      filename: (_req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${(path.extname(file.originalname) || '.png').toLowerCase().replace(/[^.a-z0-9]/g, '')}`),
    }),
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => cb(null, /^image\/(png|jpe?g|gif|webp|svg\+xml|bmp)$/.test(file.mimetype)),
  });
  api.post('/uploads', W, upload.single('file'), (req, res) => {
    if (!req.file) throw new HttpError(400, '请上传图片文件（png/jpg/gif/webp/svg）');
    res.status(201).json({ url: `/uploads/${req.file.filename}` });
  });

  api.use((_req, _res, next) => next(new HttpError(404, '接口不存在')));
  // eslint-disable-next-line no-unused-vars
  api.use((err, _req, res, _next) => {
    const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 && !err.status ? '服务器内部错误' : err.message, details: err.details });
  });
  return api;
}
