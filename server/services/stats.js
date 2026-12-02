import { all, get } from '../db.js';
import { getSettings, dayKey, dayBounds } from './settings.js';
import { retrievability, masteryScore } from './scheduler.js';
import { dirPathMap, listDirectories } from './directories.js';
import { masteryLevel } from './knowledge.js';
import { dailyPlan, forecast, todayProgress } from './review.js';

export function overview(now = new Date()) {
  const settings = getSettings();
  const kps = get('SELECT COUNT(*) n FROM knowledge_points').n;
  const cards = all('SELECT s.*, c.kp_id, k.directory_id FROM cards c JOIN card_states s ON s.card_id = c.id JOIN knowledge_points k ON k.id = c.kp_id WHERE c.suspended = 0');
  const reviewed = cards.filter((c) => c.state !== 0);
  const Rs = reviewed.map((c) => retrievability(c, now));
  const avgR = Rs.length ? Rs.reduce((a, b) => a + b, 0) / Rs.length : 0;

  // 知识点掌握度分布
  const byKp = new Map();
  for (const c of cards) {
    const e = byKp.get(c.kp_id) || { sum: 0, n: 0, reviewed: 0 };
    e.sum += masteryScore(c, now);
    e.n++;
    if (c.state !== 0) e.reviewed++;
    byKp.set(c.kp_id, e);
  }
  const dist = { 未学习: 0, 薄弱: 0, 一般: 0, 良好: 0, 牢固: 0 };
  let mastered = 0;
  for (const e of byKp.values()) {
    const lvl = masteryLevel(e.sum / e.n, e.reviewed);
    dist[lvl]++;
    if (lvl === '良好' || lvl === '牢固') mastered++;
  }

  const plan = dailyPlan({ now, include_cards: false });
  const { end } = dayBounds(now, settings);
  return {
    knowledge_points: kps,
    cards: cards.length,
    new_cards: cards.length - reviewed.length,
    due_today: cards.filter((c) => c.state !== 0 && new Date(c.due) < end).length,
    planned_today: plan.counts.remaining,
    done_today: todayProgress(now),
    estimated_retention: Math.round(avgR * 1000) / 1000,
    target_retention: settings.target_retention,
    mastery_rate: byKp.size ? Math.round((mastered / byKp.size) * 1000) / 1000 : 0,
    mastery_distribution: dist,
    streak: streakDays(now),
    exam: plan.exam,
  };
}

function streakDays(now) {
  const settings = getSettings();
  const days = new Set(all('SELECT review_at FROM review_logs WHERE review_at >= ?', new Date(now - 400 * 86400000).toISOString()).map((r) => dayKey(r.review_at, settings)));
  let n = 0;
  const d = new Date(now);
  if (!days.has(dayKey(d, settings))) d.setDate(d.getDate() - 1);
  while (days.has(dayKey(d, settings))) {
    n++;
    d.setDate(d.getDate() - 1);
  }
  return n;
}

/** 历史复习趋势：每日复习次数、用时、正确率（评分≥2 视为回忆成功） */
export function history(days = 90, now = new Date()) {
  const settings = getSettings();
  const since = new Date(now - days * 86400000);
  const rows = all('SELECT review_at, rating, state, duration_ms FROM review_logs WHERE review_at >= ? ORDER BY review_at', since.toISOString());
  const map = new Map();
  for (let i = days - 1; i >= 0; i--) {
    const k = dayKey(new Date(now - i * 86400000), settings);
    map.set(k, { date: k, reviews: 0, new_cards: 0, minutes: 0, success: 0, recall_total: 0 });
  }
  for (const r of rows) {
    const e = map.get(dayKey(r.review_at, settings));
    if (!e) continue;
    e.reviews++;
    if (r.state === 0) e.new_cards++;
    e.minutes += r.duration_ms / 60000;
    if (r.state === 2) {
      e.recall_total++;
      if (r.rating > 1) e.success++;
    }
  }
  return [...map.values()].map((e) => ({
    ...e,
    minutes: Math.round(e.minutes * 10) / 10,
    retention: e.recall_total ? Math.round((e.success / e.recall_total) * 1000) / 1000 : null,
  }));
}

/** 各目录掌握度（含子目录汇总） */
export function byDirectory(now = new Date()) {
  const dirs = listDirectories();
  const pathOf = dirPathMap();
  const parent = new Map(dirs.map((d) => [d.id, d.parent_id]));
  const agg = new Map(dirs.map((d) => [d.id, { sum: 0, n: 0, reviewed: 0, kps: new Set(), due: 0 }]));
  const cards = all('SELECT s.*, c.kp_id, k.directory_id FROM cards c JOIN card_states s ON s.card_id = c.id JOIN knowledge_points k ON k.id = c.kp_id WHERE c.suspended = 0 AND k.directory_id IS NOT NULL');
  for (const c of cards) {
    const R = masteryScore(c, now);
    let d = c.directory_id;
    while (d != null && agg.has(d)) {
      const e = agg.get(d);
      e.sum += R;
      e.n++;
      e.kps.add(c.kp_id);
      if (c.state !== 0) e.reviewed++;
      if (c.state !== 0 && new Date(c.due) <= now) e.due++;
      d = parent.get(d);
    }
  }
  return dirs
    .map((d) => {
      const e = agg.get(d.id);
      const depth = pathOf(d.id).split(' / ').length - 1;
      return { id: d.id, parent_id: d.parent_id, name: d.name, path: pathOf(d.id), depth, knowledge_points: e.kps.size, cards: e.n, reviewed: e.reviewed, due: e.due, mastery: e.n ? Math.round((e.sum / e.n) * 1000) / 1000 : 0 };
    })
    .filter((d) => d.cards > 0);
}

/** 容易遗忘的知识点：遗忘次数多 / 当前保持率低 */
export function weakPoints(limit = 20, now = new Date()) {
  const pathOf = dirPathMap();
  const rows = all(
    `SELECT k.id, k.title, k.directory_id, k.importance, s.* FROM cards c JOIN card_states s ON s.card_id = c.id JOIN knowledge_points k ON k.id = c.kp_id WHERE c.suspended = 0 AND s.state != 0`,
  );
  const map = new Map();
  for (const r of rows) {
    const e = map.get(r.id) || { id: r.id, title: r.title, directory_path: pathOf(r.directory_id), importance: r.importance, lapses: 0, sumR: 0, n: 0, minR: 1 };
    const R = retrievability(r, now);
    e.lapses += r.lapses;
    e.sumR += R;
    e.n++;
    e.minR = Math.min(e.minR, R);
    map.set(r.id, e);
  }
  return [...map.values()]
    .map((e) => ({ id: e.id, title: e.title, directory_path: e.directory_path, importance: e.importance, lapses: e.lapses, retrievability: Math.round((e.sumR / e.n) * 1000) / 1000, weakest_card: Math.round(e.minR * 1000) / 1000, risk: (1 - e.sumR / e.n) + e.lapses * 0.08 }))
    .filter((e) => e.lapses > 0 || e.retrievability < 0.85)
    .sort((a, b) => b.risk - a.risk)
    .slice(0, limit);
}

export function dashboard(now = new Date()) {
  return { overview: overview(now), history: history(90, now), forecast: forecast(30, now), directories: byDirectory(now), weak: weakPoints(20, now) };
}
