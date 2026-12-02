// 每日复习计划 / 复习会话
import { all, get } from '../db.js';
import { getSettings, dayBounds, HttpError } from './settings.js';
import { subtreeIds, dirPathMap } from './directories.js';
import { retrievability, decorateState, previewIntervals, recordReview, retentionFor } from './scheduler.js';
import { renderCard } from './knowledge.js';
import { CARD_TYPES } from './templates.js';

const DAY = 86400000;

/** 按目录 / 标签构造过滤条件 */
function scopeFilter({ directory_id, tag, kp_id } = {}) {
  const where = ['c.suspended = 0'];
  const params = [];
  if (directory_id) {
    const ids = subtreeIds(Number(directory_id));
    where.push(`k.directory_id IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  if (tag) {
    where.push('k.id IN (SELECT kt.kp_id FROM kp_tags kt JOIN tags t ON t.id = kt.tag_id WHERE t.name = ?)');
    params.push(tag);
  }
  if (kp_id) {
    where.push('k.id = ?');
    params.push(Number(kp_id));
  }
  return { where, params };
}

const BASE = `SELECT c.id card_id, c.type, c.prompt, c.answer, k.id kp_id, k.title, k.directory_id, k.importance, k.difficulty kp_difficulty, s.*
  FROM cards c JOIN knowledge_points k ON k.id = c.kp_id JOIN card_states s ON s.card_id = c.id`;

/** 平均每张卡片用时（秒），用于按时长上限估算数量 */
export function avgSecondsPerCard() {
  const r = get(`SELECT AVG(duration_ms) a, COUNT(*) n FROM (SELECT duration_ms FROM review_logs WHERE duration_ms > 0 ORDER BY id DESC LIMIT 500)`);
  return r && r.n >= 10 ? Math.max(5, r.a / 1000) : 25;
}

/** 今日已完成情况 */
export function todayProgress(now = new Date()) {
  const settings = getSettings();
  const { start, end } = dayBounds(now, settings);
  const r = get(
    `SELECT COUNT(*) reviews, COUNT(DISTINCT card_id) cards, COALESCE(SUM(duration_ms),0) ms,
            SUM(CASE WHEN state = 0 THEN 1 ELSE 0 END) new_cards
     FROM review_logs WHERE review_at >= ? AND review_at < ?`,
    start.toISOString(),
    end.toISOString(),
  );
  return { reviews: r.reviews, cards: r.cards, new_cards: r.new_cards || 0, minutes: Math.round(r.ms / 600) / 100 };
}

/**
 * 生成今日复习计划
 * - 到期卡片：按"遗忘风险 × 重要程度 × 逾期程度"排序，逾期和即将遗忘的优先
 * - 新卡片：受每日新卡片上限限制，按重要程度排序
 * - 受每日复习上限、学习时长上限约束；未完成的自动顺延到明天（仍保持到期状态）
 */
export function dailyPlan({ directory_id, tag, now = new Date(), include_cards = true } = {}) {
  const settings = getSettings();
  const { end } = dayBounds(now, settings);
  const { where, params } = scopeFilter({ directory_id, tag });
  const done = todayProgress(now);

  const dueRows = all(`${BASE} WHERE ${where.join(' AND ')} AND s.state != 0 AND s.due < ?`, ...params, end.toISOString());
  const scored = dueRows.map((r) => {
    const R = retrievability(r, now);
    const overdueDays = Math.max(0, (now - new Date(r.due)) / DAY);
    const target = retentionFor(r.importance, settings);
    const priority = (1 - R) * (0.6 + r.importance * 0.2) + Math.min(overdueDays, 30) * 0.02 + (r.state === 1 || r.state === 3 ? 0.5 : 0);
    return { ...r, R, overdueDays, target, priority };
  });
  scored.sort((a, b) => b.priority - a.priority);

  // 考试模式：距离考试越近，新卡片配额越多以覆盖全部内容
  let newLimit = Math.max(0, Number(settings.daily_new_limit) - done.new_cards);
  let examInfo = null;
  if (settings.exam_date) {
    const exam = new Date(`${settings.exam_date}T00:00:00`);
    const daysLeft = Math.ceil((exam - now) / DAY);
    if (daysLeft > 0) {
      const totalNew = get(`SELECT COUNT(*) n FROM cards c JOIN knowledge_points k ON k.id = c.kp_id JOIN card_states s ON s.card_id = c.id WHERE ${where.join(' AND ')} AND s.state = 0`, ...params).n;
      const needed = Math.ceil(totalNew / Math.max(1, daysLeft - 1));
      examInfo = { exam_date: settings.exam_date, days_left: daysLeft, new_cards_remaining: totalNew, suggested_new_per_day: needed };
      if (needed > Number(settings.daily_new_limit)) newLimit = Math.max(newLimit, needed - done.new_cards);
    } else examInfo = { exam_date: settings.exam_date, days_left: daysLeft, passed: daysLeft < 0 };
  }

  const newRows = newLimit
    ? all(`${BASE} WHERE ${where.join(' AND ')} AND s.state = 0 ORDER BY k.importance DESC, k.created_at, c.sort_order, c.id LIMIT ?`, ...params, newLimit)
    : [];

  // 数量与时长上限
  const secs = avgSecondsPerCard();
  const byTime = Math.floor((Number(settings.daily_minutes) * 60 - done.minutes * 60) / secs);
  const byCount = Number(settings.daily_review_limit) - done.reviews;
  const capacity = Math.max(0, Math.min(byCount, byTime));

  const reviewQueue = scored.slice(0, capacity);
  const newQueue = newRows.slice(0, Math.max(0, capacity - reviewQueue.length));
  const deferred = scored.length - reviewQueue.length;

  const pathOf = dirPathMap();
  const brief = (r, kind) => ({
    card_id: r.card_id,
    kp_id: r.kp_id,
    title: r.title,
    type: r.type,
    type_label: CARD_TYPES[r.type]?.name,
    directory_path: pathOf(r.directory_id),
    kind,
    due: r.due,
    retrievability: r.R !== undefined ? Math.round(r.R * 1000) / 1000 : 0,
    overdue_days: r.overdueDays !== undefined ? Math.round(r.overdueDays * 10) / 10 : 0,
    importance: r.importance,
  });

  // 交错安排：每复习几张旧卡插入一张新卡
  const queue = [];
  let ni = 0;
  reviewQueue.forEach((r, i) => {
    queue.push(brief(r, 'review'));
    if ((i + 1) % 4 === 0 && ni < newQueue.length) queue.push(brief(newQueue[ni++], 'new'));
  });
  while (ni < newQueue.length) queue.push(brief(newQueue[ni++], 'new'));

  return {
    date: now.toISOString(),
    done,
    counts: {
      due_total: scored.length,
      overdue: scored.filter((r) => r.overdueDays >= 1).length,
      planned_review: reviewQueue.length,
      planned_new: newQueue.length,
      deferred,
      remaining: queue.length,
    },
    limits: { daily_review_limit: settings.daily_review_limit, daily_new_limit: settings.daily_new_limit, daily_minutes: settings.daily_minutes, avg_seconds_per_card: Math.round(secs) },
    estimated_minutes: Math.round((queue.length * secs) / 60),
    exam: examInfo,
    queue: include_cards ? queue : undefined,
  };
}

/**
 * 自定义复习会话（临时复习 / 专项复习）
 * mode: due（仅到期）| all（全部卡片）| weak（最容易遗忘的）| new（仅新卡片）
 */
export function customSession({ directory_id, tag, kp_id, mode = 'all', limit = 50, now = new Date() } = {}) {
  const { where, params } = scopeFilter({ directory_id, tag, kp_id });
  let rows = all(`${BASE} WHERE ${where.join(' AND ')}`, ...params).map((r) => ({ ...r, R: retrievability(r, now) }));
  if (mode === 'due') rows = rows.filter((r) => r.state !== 0 && new Date(r.due) <= dayBounds(now).end);
  if (mode === 'new') rows = rows.filter((r) => r.state === 0);
  if (mode === 'weak') rows = rows.filter((r) => r.state !== 0).sort((a, b) => a.R - b.R || b.lapses - a.lapses);
  else if (mode !== 'new') rows.sort((a, b) => (a.state === 0) - (b.state === 0) || a.R - b.R);
  const pathOf = dirPathMap();
  return rows.slice(0, Math.min(Number(limit) || 50, 500)).map((r) => ({
    card_id: r.card_id,
    kp_id: r.kp_id,
    title: r.title,
    type: r.type,
    type_label: CARD_TYPES[r.type]?.name,
    directory_path: pathOf(r.directory_id),
    kind: r.state === 0 ? 'new' : 'review',
    retrievability: Math.round(r.R * 1000) / 1000,
  }));
}

/** 获取一张卡片用于复习：渲染后的问题 / 答案 + 四个评分的预览间隔 */
export function cardForReview(cardId, now = new Date()) {
  const c = get('SELECT * FROM cards WHERE id = ?', cardId);
  if (!c) throw new HttpError(404, `卡片不存在：${cardId}`);
  const kp = get('SELECT * FROM knowledge_points WHERE id = ?', c.kp_id);
  const state = get('SELECT * FROM card_states WHERE card_id = ?', cardId);
  const pathOf = dirPathMap();
  return {
    ...renderCard({ id: c.id, kp_id: c.kp_id, type: c.type, type_label: CARD_TYPES[c.type]?.name, prompt: c.prompt, answer: c.answer }, kp),
    kp: { id: kp.id, title: kp.title, template: kp.template, content: kp.content, formula: kp.formula, proof: kp.proof, examples: kp.examples, pitfalls: kp.pitfalls, importance: kp.importance, difficulty: kp.difficulty, directory_path: pathOf(kp.directory_id) },
    memory: decorateState(state, now),
    preview: previewIntervals(cardId, now),
  };
}

export function submitReview(cardId, rating, opts) {
  return recordReview(Number(cardId), rating, opts);
}

/** 未来 N 天每日到期卡片数量预测 */
export function forecast(days = 30, now = new Date()) {
  const settings = getSettings();
  const { start } = dayBounds(now, settings);
  const rows = all(`SELECT s.due FROM card_states s JOIN cards c ON c.id = s.card_id WHERE c.suspended = 0 AND s.state != 0`);
  const buckets = Array.from({ length: days }, (_, i) => {
    const d = new Date(start.getTime() + i * DAY);
    return { date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, count: 0 };
  });
  for (const r of rows) {
    const idx = Math.floor((new Date(r.due) - start) / DAY);
    if (idx < days) buckets[Math.max(0, idx)].count++;
  }
  const limit = Number(settings.daily_review_limit);
  return { days: buckets, daily_limit: limit, overloaded_days: buckets.filter((b) => b.count > limit).map((b) => b.date) };
}
