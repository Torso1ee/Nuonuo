// 间隔重复调度：基于 FSRS（ts-fsrs）
import { fsrs, createEmptyCard, Rating, State, forgetting_curve } from 'ts-fsrs';
import { get, run, nowIso } from '../db.js';
import { getSettings, HttpError, dayBounds } from './settings.js';

export const RATING_LABELS = { 1: '完全忘记', 2: '回忆困难', 3: '正常回忆', 4: '轻松掌握' };
export const STATE_LABELS = { 0: '新卡片', 1: '学习中', 2: '复习中', 3: '重新学习' };

const DAY = 86400000;
const schedulers = new Map();

/** 根据重要程度调整目标保持率：重要的知识要求更高的保持率（间隔更短） */
export function retentionFor(importance = 3, settings = getSettings()) {
  const base = Number(settings.target_retention) || 0.9;
  if (!settings.importance_weight) return base;
  const r = base + (Number(importance) - 3) * 0.02;
  return Math.min(0.97, Math.max(0.7, Math.round(r * 1000) / 1000));
}

export function getScheduler(retention, settings = getSettings()) {
  const key = `${retention}|${settings.maximum_interval}|${settings.enable_fuzz}`;
  if (!schedulers.has(key)) {
    schedulers.set(
      key,
      fsrs({ request_retention: retention, maximum_interval: Number(settings.maximum_interval) || 36500, enable_fuzz: !!settings.enable_fuzz }),
    );
  }
  return schedulers.get(key);
}

export function initCardState(cardId, now = new Date()) {
  const c = createEmptyCard(now);
  run(
    `INSERT OR IGNORE INTO card_states(card_id, due, stability, difficulty, elapsed_days, scheduled_days, learning_steps, reps, lapses, state, last_review)
     VALUES(?, ?, 0, 0, 0, 0, 0, 0, 0, 0, NULL)`,
    cardId,
    c.due.toISOString(),
  );
}

export function loadFsrsCard(row) {
  return {
    due: new Date(row.due),
    stability: row.stability,
    difficulty: row.difficulty,
    elapsed_days: row.elapsed_days,
    scheduled_days: row.scheduled_days,
    learning_steps: row.learning_steps,
    reps: row.reps,
    lapses: row.lapses,
    state: row.state,
    last_review: row.last_review ? new Date(row.last_review) : undefined,
  };
}

/** 当前估计的记忆保持概率（新卡片为 0） */
export function retrievability(row, now = new Date()) {
  if (!row || row.state === State.New || !row.last_review || !row.stability) return 0;
  const elapsed = Math.max(0, (now - new Date(row.last_review)) / DAY);
  return forgetting_curve(getScheduler(0.9).parameters.w, elapsed, row.stability);
}

/**
 * 掌握度（0-1）：当前回忆概率 × 记忆稳定性系数。
 * 刚学过的卡片回忆概率接近 100%，但稳定性只有几天，不能算"牢固"；稳定性达到约 30 天时系数为 1。
 */
export function masteryScore(row, now = new Date()) {
  const R = retrievability(row, now);
  if (!R) return 0;
  const s = Math.min(1, Math.log1p(Math.max(0, row.stability)) / Math.log1p(30));
  return R * s;
}

/** 遗忘曲线采样点：从上次复习开始的 R(t) */
export function forgettingCurvePoints(row, days = 60) {
  if (!row || !row.stability || !row.last_review) return [];
  const w = getScheduler(0.9).parameters.w;
  const pts = [];
  const step = Math.max(1, Math.round(days / 40));
  for (let t = 0; t <= days; t += step) pts.push({ day: t, r: Math.round(forgetting_curve(w, t, row.stability) * 1000) / 1000 });
  return pts;
}

/** 考试模式：确保考试前至少复习一次 */
function applyExamCap(due, now, settings, inScope) {
  if (!settings.exam_date || !inScope) return due;
  const exam = new Date(`${settings.exam_date}T00:00:00`);
  exam.setHours(settings.day_start_hour ?? 4, 0, 0, 0);
  if (exam <= now || due <= exam) return due;
  // 安排在考试前一天；若距今已不足一天，则安排在考试当天开始前
  const dayBefore = new Date(exam.getTime() - DAY);
  return dayBefore > now ? dayBefore : new Date(Math.max(now.getTime() + 60000, exam.getTime() - 3600000));
}

export function cardInExamScope(cardId, settings = getSettings()) {
  const scope = settings.exam_scope;
  if (!settings.exam_date) return false;
  if (!scope || (!scope.directory_id && !scope.tag)) return true;
  const kp = get('SELECT k.id, k.directory_id FROM cards c JOIN knowledge_points k ON k.id = c.kp_id WHERE c.id = ?', cardId);
  if (!kp) return false;
  if (scope.directory_id) {
    const inDir = get(
      `WITH RECURSIVE t(id) AS (SELECT ? UNION ALL SELECT d.id FROM directories d JOIN t ON d.parent_id = t.id) SELECT 1 x FROM t WHERE id = ?`,
      scope.directory_id,
      kp.directory_id,
    );
    if (!inDir) return false;
  }
  if (scope.tag) {
    const has = get('SELECT 1 x FROM kp_tags kt JOIN tags t ON t.id = kt.tag_id WHERE kt.kp_id = ? AND t.name = ?', kp.id, scope.tag);
    if (!has) return false;
  }
  return true;
}

function cardContext(cardId) {
  const row = get(
    `SELECT s.*, k.importance FROM card_states s JOIN cards c ON c.id = s.card_id JOIN knowledge_points k ON k.id = c.kp_id WHERE s.card_id = ?`,
    cardId,
  );
  if (!row) throw new HttpError(404, `卡片不存在：${cardId}`);
  return row;
}

/** 预览四个评分分别对应的下次复习时间 */
export function previewIntervals(cardId, now = new Date()) {
  const settings = getSettings();
  const row = cardContext(cardId);
  const f = getScheduler(retentionFor(row.importance, settings), settings);
  const preview = f.repeat(loadFsrsCard(row), now);
  const inScope = cardInExamScope(cardId, settings);
  const out = {};
  for (const g of [Rating.Again, Rating.Hard, Rating.Good, Rating.Easy]) {
    const due = applyExamCap(preview[g].card.due, now, settings, inScope);
    out[g] = { due: due.toISOString(), interval_ms: due - now };
  }
  return out;
}

/** 提交一次复习评分，更新卡片记忆状态并记录日志 */
export function recordReview(cardId, rating, { now = new Date(), duration_ms = 0, source = 'web' } = {}) {
  rating = Number(rating);
  if (![1, 2, 3, 4].includes(rating)) throw new HttpError(400, '评分必须是 1-4：1 完全忘记，2 回忆困难，3 正常回忆，4 轻松掌握');
  const settings = getSettings();
  const row = cardContext(cardId);
  const f = getScheduler(retentionFor(row.importance, settings), settings);
  const { card, log } = f.next(loadFsrsCard(row), now, rating);
  const due = applyExamCap(card.due, now, settings, cardInExamScope(cardId, settings));
  run(
    `UPDATE card_states SET due=?, stability=?, difficulty=?, elapsed_days=?, scheduled_days=?, learning_steps=?, reps=?, lapses=?, state=?, last_review=? WHERE card_id=?`,
    due.toISOString(),
    card.stability,
    card.difficulty,
    card.elapsed_days,
    card.scheduled_days,
    card.learning_steps ?? 0,
    card.reps,
    card.lapses,
    card.state,
    card.last_review ? card.last_review.toISOString() : now.toISOString(),
    cardId,
  );
  run(
    `INSERT INTO review_logs(card_id, rating, state, due, stability, difficulty, elapsed_days, last_elapsed_days, scheduled_days, learning_steps, review_at, duration_ms, source)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    cardId,
    rating,
    log.state,
    log.due ? new Date(log.due).toISOString() : null,
    log.stability,
    log.difficulty,
    log.elapsed_days,
    log.last_elapsed_days,
    log.scheduled_days,
    log.learning_steps ?? 0,
    now.toISOString(),
    Math.max(0, Math.min(Number(duration_ms) || 0, 30 * 60000)),
    source,
  );
  const state = get('SELECT * FROM card_states WHERE card_id = ?', cardId);
  return { card_id: cardId, rating, rating_label: RATING_LABELS[rating], state: decorateState(state, now) };
}

/** 重置卡片记忆状态（内容保留） */
export function resetCard(cardId) {
  const c = createEmptyCard(new Date());
  run(
    `UPDATE card_states SET due=?, stability=0, difficulty=0, elapsed_days=0, scheduled_days=0, learning_steps=0, reps=0, lapses=0, state=0, last_review=NULL WHERE card_id=?`,
    c.due.toISOString(),
    cardId,
  );
}

export function decorateState(s, now = new Date()) {
  if (!s) return null;
  const R = retrievability(s, now);
  const { end } = dayBounds(now);
  return {
    due: s.due,
    state: s.state,
    state_label: STATE_LABELS[s.state],
    stability: Math.round(s.stability * 100) / 100,
    difficulty: Math.round(s.difficulty * 100) / 100,
    reps: s.reps,
    lapses: s.lapses,
    last_review: s.last_review,
    retrievability: Math.round(R * 1000) / 1000,
    is_due: s.state !== State.New && new Date(s.due) < end,
  };
}

export { Rating, State, nowIso };
