import { all, get, run, tx, nowIso } from '../db.js';
import { HttpError } from './settings.js';
import { getDirectory, resolvePath, subtreeIds, dirPathMap } from './directories.js';
import { defaultCards, renderTemplate, FIELD_KEYS, CARD_TYPES, templateByKey } from './templates.js';
import { initCardState, decorateState, resetCard, forgettingCurvePoints, masteryScore, RATING_LABELS } from './scheduler.js';
import { normalizeMathFields, normalizeDelimiters } from './math.js';

/** 启动时修复已保存的公式分隔符（幂等，只改写需要修正的记录） */
export function repairMath() {
  let fixed = 0;
  for (const k of all(`SELECT id, ${FIELD_KEYS.join(', ')} FROM knowledge_points`)) {
    const n = normalizeMathFields({ ...k }, FIELD_KEYS);
    const changed = FIELD_KEYS.filter((f) => n[f] !== k[f]);
    if (changed.length) {
      run(`UPDATE knowledge_points SET ${changed.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`, ...changed.map((f) => n[f]), k.id);
      fixed++;
    }
  }
  for (const c of all('SELECT id, prompt, answer FROM cards')) {
    const p = normalizeDelimiters(c.prompt);
    const a = normalizeDelimiters(c.answer);
    if (p !== c.prompt || a !== c.answer) {
      run('UPDATE cards SET prompt = ?, answer = ? WHERE id = ?', p, a, c.id);
      fixed++;
    }
  }
  return fixed;
}

const KP_COLS = ['title', 'template', 'content', 'formula', 'proof', 'examples', 'pitfalls', 'source', 'difficulty', 'importance', 'favorite', 'directory_id'];

// ---------- 标签 ----------
function setTags(kpId, tags) {
  run('DELETE FROM kp_tags WHERE kp_id = ?', kpId);
  const uniq = [...new Set((tags || []).map((t) => String(t).trim().replace(/^#/, '')).filter(Boolean))];
  for (const name of uniq) {
    run('INSERT OR IGNORE INTO tags(name) VALUES(?)', name);
    const t = get('SELECT id FROM tags WHERE name = ?', name);
    run('INSERT OR IGNORE INTO kp_tags(kp_id, tag_id) VALUES(?, ?)', kpId, t.id);
  }
  run('DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM kp_tags)');
}

export function listTags() {
  return all('SELECT t.name, COUNT(kt.kp_id) count FROM tags t LEFT JOIN kp_tags kt ON kt.tag_id = t.id GROUP BY t.id ORDER BY count DESC, t.name');
}

const tagsOf = (kpId) => all('SELECT t.name FROM kp_tags kt JOIN tags t ON t.id = kt.tag_id WHERE kt.kp_id = ? ORDER BY t.name', kpId).map((r) => r.name);

// ---------- 双向链接 ----------
function setLinks(kpId, ids) {
  run('DELETE FROM kp_links WHERE from_id = ?', kpId);
  for (const to of new Set(ids || [])) {
    if (to === kpId) continue;
    if (get('SELECT id FROM knowledge_points WHERE id = ?', to)) run('INSERT OR IGNORE INTO kp_links(from_id, to_id) VALUES(?, ?)', kpId, to);
  }
}

// ---------- 字段规范化 ----------
const clampInt = (v, lo, hi, d) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

function resolveDirectoryInput(input) {
  if (input.directory_path) return resolvePath(input.directory_path, { create: input.create_directories !== false }).id;
  if (input.directory_id === undefined) return undefined;
  if (input.directory_id === null) return null;
  return getDirectory(Number(input.directory_id)).id;
}

function normalize(input, partial = false) {
  const out = {};
  if (!partial || input.title !== undefined) {
    const title = String(input.title ?? '').trim();
    if (!title) throw new HttpError(400, '知识点标题不能为空');
    out.title = title.slice(0, 300);
  }
  if (input.template !== undefined || !partial) out.template = templateByKey(input.template || 'general').key;
  for (const f of [...FIELD_KEYS, 'source']) if (input[f] !== undefined || !partial) out[f] = String(input[f] ?? '');
  normalizeMathFields(out, FIELD_KEYS);
  if (input.difficulty !== undefined || !partial) out.difficulty = clampInt(input.difficulty, 1, 5, 3);
  if (input.importance !== undefined || !partial) out.importance = clampInt(input.importance, 1, 5, 3);
  if (input.favorite !== undefined || !partial) out.favorite = input.favorite ? 1 : 0;
  const dir = resolveDirectoryInput(input);
  if (dir !== undefined) out.directory_id = dir;
  else if (!partial) out.directory_id = null;
  return out;
}

function normalizeCard(c) {
  const type = CARD_TYPES[c.type] ? c.type : 'qa';
  return { type, prompt: normalizeDelimiters(c.prompt), answer: normalizeDelimiters(c.answer) };
}

// ---------- 知识点 CRUD ----------
export function createKnowledgePoint(input) {
  const data = normalize(input);
  return tx(() => {
    const cols = KP_COLS.filter((c) => c in data);
    const r = run(`INSERT INTO knowledge_points(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`, ...cols.map((c) => data[c]));
    const id = Number(r.lastInsertRowid);
    setTags(id, input.tags);
    setLinks(id, input.links);
    const cards = Array.isArray(input.cards) && input.cards.length ? input.cards : input.auto_cards === false ? [] : defaultCards(data);
    for (const c of cards) addCardRaw(id, c);
    return id;
  });
}

function addCardRaw(kpId, c) {
  const card = normalizeCard(c);
  const max = get('SELECT MAX(sort_order) m FROM cards WHERE kp_id = ?', kpId);
  const r = run('INSERT INTO cards(kp_id, type, prompt, answer, sort_order) VALUES(?,?,?,?,?)', kpId, card.type, card.prompt, card.answer, (max?.m ?? 0) + 1);
  const id = Number(r.lastInsertRowid);
  initCardState(id);
  return id;
}

export function updateKnowledgePoint(id, input) {
  const cur = get('SELECT id FROM knowledge_points WHERE id = ?', id);
  if (!cur) throw new HttpError(404, `知识点不存在：${id}`);
  const data = normalize(input, true);
  tx(() => {
    const cols = KP_COLS.filter((c) => c in data);
    if (cols.length) run(`UPDATE knowledge_points SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...cols.map((c) => data[c]), nowIso(), id);
    if (input.tags !== undefined) setTags(id, input.tags);
    if (input.links !== undefined) setLinks(id, input.links);
  });
  return getKnowledgePoint(id);
}

export function deleteKnowledgePoint(id) {
  const r = run('DELETE FROM knowledge_points WHERE id = ?', id);
  if (!r.changes) throw new HttpError(404, `知识点不存在：${id}`);
  run('DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM kp_tags)');
  return { deleted: id };
}

export function moveKnowledgePoints(ids, directoryId) {
  if (directoryId != null) getDirectory(directoryId);
  tx(() => ids.forEach((id) => run('UPDATE knowledge_points SET directory_id = ?, updated_at = ? WHERE id = ?', directoryId, nowIso(), id)));
  return { moved: ids.length };
}

// ---------- 卡片 ----------
export function renderCard(card, kp) {
  return { ...card, prompt_rendered: renderTemplate(card.prompt, kp), answer_rendered: renderTemplate(card.answer, kp) };
}

export function cardsOf(kp, now = new Date()) {
  return all('SELECT c.*, s.* FROM cards c LEFT JOIN card_states s ON s.card_id = c.id WHERE c.kp_id = ? ORDER BY c.sort_order, c.id', kp.id).map((r) => ({
    ...renderCard({ id: r.id, kp_id: r.kp_id, type: r.type, type_label: CARD_TYPES[r.type]?.name, prompt: r.prompt, answer: r.answer, suspended: !!r.suspended }, kp),
    memory: decorateState(r, now),
  }));
}

export function getCard(id) {
  const c = get('SELECT * FROM cards WHERE id = ?', id);
  if (!c) throw new HttpError(404, `卡片不存在：${id}`);
  return c;
}

export function addCard(kpId, input) {
  if (!get('SELECT id FROM knowledge_points WHERE id = ?', kpId)) throw new HttpError(404, `知识点不存在：${kpId}`);
  const id = tx(() => addCardRaw(kpId, input));
  return getCardFull(id);
}

export function updateCard(id, input) {
  const c = getCard(id);
  const next = normalizeCard({ ...c, ...input });
  run('UPDATE cards SET type=?, prompt=?, answer=?, suspended=?, updated_at=? WHERE id=?', next.type, next.prompt, next.answer, input.suspended !== undefined ? (input.suspended ? 1 : 0) : c.suspended, nowIso(), id);
  if (input.reset) resetCard(id);
  return getCardFull(id);
}

export function deleteCard(id) {
  getCard(id);
  run('DELETE FROM cards WHERE id = ?', id);
  return { deleted: id };
}

export function getCardFull(id) {
  const c = getCard(id);
  const kp = get('SELECT * FROM knowledge_points WHERE id = ?', c.kp_id);
  return cardsOf(kp).find((x) => x.id === id);
}

// ---------- 掌握度 ----------
export const masteryLevel = (m, reviewed) => (!reviewed ? '未学习' : m >= 0.9 ? '牢固' : m >= 0.75 ? '良好' : m >= 0.5 ? '一般' : '薄弱');

export function masteryOfKp(kpId, now = new Date()) {
  const states = all('SELECT s.* FROM cards c JOIN card_states s ON s.card_id = c.id WHERE c.kp_id = ? AND c.suspended = 0', kpId);
  if (!states.length) return { mastery: 0, level: '无卡片', cards: 0, reviewed_cards: 0, due_cards: 0, next_review: null, lapses: 0 };
  const reviewed = states.filter((s) => s.state !== 0);
  const m = states.reduce((s, x) => s + masteryScore(x, now), 0) / states.length;
  const upcoming = reviewed.map((s) => s.due).sort()[0] || null;
  return {
    mastery: Math.round(m * 1000) / 1000,
    level: masteryLevel(m, reviewed.length),
    cards: states.length,
    reviewed_cards: reviewed.length,
    due_cards: reviewed.filter((s) => new Date(s.due) <= now).length,
    new_cards: states.length - reviewed.length,
    next_review: upcoming,
    lapses: states.reduce((s, x) => s + x.lapses, 0),
  };
}

// ---------- 读取 ----------
export function getKnowledgePoint(id, { withHistory = true } = {}) {
  const kp = get('SELECT * FROM knowledge_points WHERE id = ?', id);
  if (!kp) throw new HttpError(404, `知识点不存在：${id}`);
  const pathOf = dirPathMap();
  const now = new Date();
  const cards = cardsOf(kp, now);
  const res = {
    ...kp,
    favorite: !!kp.favorite,
    directory_path: pathOf(kp.directory_id),
    tags: tagsOf(id),
    links: all('SELECT k.id, k.title FROM kp_links l JOIN knowledge_points k ON k.id = l.to_id WHERE l.from_id = ?', id),
    backlinks: all('SELECT k.id, k.title FROM kp_links l JOIN knowledge_points k ON k.id = l.from_id WHERE l.to_id = ?', id),
    cards,
    mastery: masteryOfKp(id, now),
  };
  if (withHistory) {
    res.history = all(
      `SELECT r.id, r.card_id, r.rating, r.review_at, r.duration_ms, r.scheduled_days, c.type FROM review_logs r JOIN cards c ON c.id = r.card_id WHERE c.kp_id = ? ORDER BY r.review_at DESC LIMIT 200`,
      id,
    ).map((r) => ({ ...r, rating_label: RATING_LABELS[r.rating] }));
    res.curves = all('SELECT c.id, c.type, s.* FROM cards c JOIN card_states s ON s.card_id = c.id WHERE c.kp_id = ? AND s.state != 0', id).map((r) => ({
      card_id: r.id,
      type: r.type,
      stability: r.stability,
      last_review: r.last_review,
      points: forgettingCurvePoints(r, Math.max(30, Math.min(365, Math.ceil(r.stability * 3)))),
    }));
  }
  return res;
}

/**
 * 搜索 / 列表
 * q: 关键词（空格分隔，全部匹配）；directory_id(+include_sub)；tag；favorite；sort；limit/offset
 */
export function searchKnowledgePoints({ q, directory_id, include_sub = true, tag, favorite, template, sort = 'updated', limit = 50, offset = 0 } = {}) {
  const where = [];
  const params = [];
  if (directory_id === 'none' || directory_id === null) where.push('k.directory_id IS NULL');
  else if (directory_id !== undefined && directory_id !== '') {
    const ids = include_sub && include_sub !== 'false' ? subtreeIds(Number(directory_id)) : [Number(directory_id)];
    where.push(`k.directory_id IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  if (tag) {
    where.push('k.id IN (SELECT kt.kp_id FROM kp_tags kt JOIN tags t ON t.id = kt.tag_id WHERE t.name = ?)');
    params.push(tag);
  }
  if (favorite === true || favorite === 'true' || favorite === '1') where.push('k.favorite = 1');
  if (template) {
    where.push('k.template = ?');
    params.push(template);
  }
  const terms = String(q || '').trim().split(/\s+/).filter(Boolean);
  for (const t of terms) {
    where.push(
      `(k.title LIKE ? OR k.content LIKE ? OR k.formula LIKE ? OR k.proof LIKE ? OR k.examples LIKE ? OR k.pitfalls LIKE ? OR k.source LIKE ? OR k.id IN (SELECT kt.kp_id FROM kp_tags kt JOIN tags tg ON tg.id = kt.tag_id WHERE tg.name LIKE ?))`,
    );
    const like = `%${t}%`;
    params.push(like, like, like, like, like, like, like, like);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const order =
    {
      updated: 'k.updated_at DESC',
      created: 'k.created_at DESC',
      title: 'k.title COLLATE NOCASE',
      importance: 'k.importance DESC, k.updated_at DESC',
      manual: 'k.sort_order, k.id',
    }[sort] || 'k.updated_at DESC';
  const titleBoost = terms.length ? `(CASE WHEN k.title LIKE ? THEN 0 ELSE 1 END), ` : '';
  const total = get(`SELECT COUNT(*) n FROM knowledge_points k ${w}`, ...params).n;
  const rows = all(
    `SELECT k.id, k.title, k.template, k.directory_id, k.difficulty, k.importance, k.favorite, k.source, k.updated_at, k.created_at, substr(k.content, 1, 200) snippet
     FROM knowledge_points k ${w} ORDER BY ${titleBoost}${order} LIMIT ? OFFSET ?`,
    ...params,
    ...(terms.length ? [`%${terms[0]}%`] : []),
    Math.min(Number(limit) || 50, 500),
    Number(offset) || 0,
  );
  const pathOf = dirPathMap();
  const now = new Date();
  return {
    total,
    items: rows.map((r) => ({ ...r, favorite: !!r.favorite, directory_path: pathOf(r.directory_id), tags: tagsOf(r.id), mastery: masteryOfKp(r.id, now) })),
  };
}

// ---------- 相似 / 重复检测 ----------
const bigrams = (s) => {
  const t = String(s || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
  const set = new Set();
  if (t.length === 1) set.add(t);
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
};
const jaccard = (a, b) => {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
};

export function findSimilar({ title, content = '', exclude_id, threshold = 0.35, limit = 10 }) {
  const tA = bigrams(title);
  const cA = bigrams(String(content).slice(0, 3000));
  const pathOf = dirPathMap();
  return all('SELECT id, title, directory_id, substr(content, 1, 3000) content FROM knowledge_points')
    .filter((k) => k.id !== exclude_id)
    .map((k) => {
      const ts = jaccard(tA, bigrams(k.title));
      const cs = cA.size ? jaccard(cA, bigrams(k.content)) : 0;
      const exact = String(title).trim().toLowerCase() === k.title.trim().toLowerCase();
      const score = exact ? 1 : cA.size ? ts * 0.6 + cs * 0.4 : ts;
      return { id: k.id, title: k.title, directory_path: pathOf(k.directory_id), score: Math.round(score * 100) / 100, title_similarity: Math.round(ts * 100) / 100 };
    })
    .filter((x) => x.score >= threshold || x.title_similarity >= 0.6)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export function toggleFavorite(id, value) {
  const kp = get('SELECT favorite FROM knowledge_points WHERE id = ?', id);
  if (!kp) throw new HttpError(404, `知识点不存在：${id}`);
  const v = value === undefined ? !kp.favorite : !!value;
  run('UPDATE knowledge_points SET favorite = ? WHERE id = ?', v ? 1 : 0, id);
  return { favorite: v };
}

/** 批量创建（单个失败不影响其他） */
export function bulkCreate(items, { skip_duplicates = false } = {}) {
  const results = [];
  for (const [i, item] of items.entries()) {
    try {
      if (skip_duplicates) {
        const dup = findSimilar({ title: item.title, content: item.content, threshold: 0.85, limit: 1 })[0];
        if (dup) {
          results.push({ index: i, status: 'skipped', reason: '疑似重复', duplicate_of: dup });
          continue;
        }
      }
      const id = createKnowledgePoint(item);
      results.push({ index: i, status: 'created', id });
    } catch (e) {
      results.push({ index: i, status: 'error', error: e.message });
    }
  }
  return { created: results.filter((r) => r.status === 'created').length, results };
}
