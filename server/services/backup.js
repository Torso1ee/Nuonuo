// 备份、恢复、导入、导出
import { all, get, run, tx, db } from '../db.js';
import { HttpError, getSettings, updateSettings } from './settings.js';
import { dirPathMap, resolvePath } from './directories.js';
import { createKnowledgePoint } from './knowledge.js';
import { templateByKey, FIELD_KEYS } from './templates.js';

export const FORMAT = 'nuonuo-knowledge-base';

export function exportJson({ include_reviews = true, include_settings = true } = {}) {
  const tagRows = all('SELECT kt.kp_id, t.name FROM kp_tags kt JOIN tags t ON t.id = kt.tag_id');
  const tagMap = new Map();
  for (const r of tagRows) tagMap.set(r.kp_id, [...(tagMap.get(r.kp_id) || []), r.name]);
  const linkMap = new Map();
  for (const r of all('SELECT from_id, to_id FROM kp_links')) linkMap.set(r.from_id, [...(linkMap.get(r.from_id) || []), r.to_id]);
  const cardRows = all('SELECT c.*, s.due, s.stability, s.difficulty s_difficulty, s.elapsed_days, s.scheduled_days, s.learning_steps, s.reps, s.lapses, s.state, s.last_review FROM cards c LEFT JOIN card_states s ON s.card_id = c.id ORDER BY c.kp_id, c.sort_order, c.id');
  const cardMap = new Map();
  for (const c of cardRows) {
    const card = { id: c.id, type: c.type, prompt: c.prompt, answer: c.answer, suspended: !!c.suspended, created_at: c.created_at };
    if (include_reviews)
      card.memory = { due: c.due, stability: c.stability, difficulty: c.s_difficulty, elapsed_days: c.elapsed_days, scheduled_days: c.scheduled_days, learning_steps: c.learning_steps, reps: c.reps, lapses: c.lapses, state: c.state, last_review: c.last_review };
    cardMap.set(c.kp_id, [...(cardMap.get(c.kp_id) || []), card]);
  }
  const settings = getSettings();
  delete settings.ai_api_key;
  return {
    format: FORMAT,
    version: 1,
    exported_at: new Date().toISOString(),
    directories: all('SELECT id, parent_id, name, sort_order FROM directories ORDER BY id'),
    knowledge_points: all('SELECT * FROM knowledge_points ORDER BY id').map((k) => ({ ...k, favorite: !!k.favorite, tags: tagMap.get(k.id) || [], links: linkMap.get(k.id) || [], cards: cardMap.get(k.id) || [] })),
    review_logs: include_reviews ? all('SELECT * FROM review_logs ORDER BY id') : [],
    settings: include_settings ? settings : undefined,
  };
}

/**
 * 从 JSON 备份导入。replace=true 时清空现有数据（完整恢复），否则合并（ID 重新分配）。
 */
export function importJson(data, { replace = false } = {}) {
  if (!data || data.format !== FORMAT) throw new HttpError(400, '不是有效的知识库备份文件');
  const stats = { directories: 0, knowledge_points: 0, cards: 0, review_logs: 0 };
  tx(() => {
    if (replace) {
      for (const t of ['review_logs', 'card_states', 'cards', 'kp_links', 'kp_tags', 'tags', 'knowledge_points', 'directories']) run(`DELETE FROM ${t}`);
    }
    const dirMap = new Map();
    const pending = [...(data.directories || [])];
    // 按父子顺序插入
    let guard = 0;
    while (pending.length && guard++ < 100000) {
      const d = pending.shift();
      if (d.parent_id != null && !dirMap.has(d.parent_id)) {
        if (!pending.some((x) => x.id === d.parent_id)) d.parent_id = null;
        else {
          pending.push(d);
          continue;
        }
      }
      const r = run('INSERT INTO directories(name, parent_id, sort_order) VALUES(?,?,?)', d.name, d.parent_id != null ? dirMap.get(d.parent_id) : null, d.sort_order ?? 0);
      dirMap.set(d.id, Number(r.lastInsertRowid));
      stats.directories++;
    }
    const kpMap = new Map();
    const cardIdMap = new Map();
    for (const k of data.knowledge_points || []) {
      const r = run(
        `INSERT INTO knowledge_points(directory_id, title, template, content, formula, proof, examples, pitfalls, source, difficulty, importance, favorite, sort_order, created_at, updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        k.directory_id != null ? dirMap.get(k.directory_id) ?? null : null,
        String(k.title || '未命名'),
        templateByKey(k.template).key,
        k.content || '',
        k.formula || '',
        k.proof || '',
        k.examples || '',
        k.pitfalls || '',
        k.source || '',
        k.difficulty ?? 3,
        k.importance ?? 3,
        k.favorite ? 1 : 0,
        k.sort_order ?? 0,
        k.created_at || new Date().toISOString(),
        k.updated_at || new Date().toISOString(),
      );
      const id = Number(r.lastInsertRowid);
      kpMap.set(k.id, id);
      stats.knowledge_points++;
      for (const name of k.tags || []) {
        run('INSERT OR IGNORE INTO tags(name) VALUES(?)', name);
        run('INSERT OR IGNORE INTO kp_tags(kp_id, tag_id) VALUES(?, (SELECT id FROM tags WHERE name = ?))', id, name);
      }
      for (const c of k.cards || []) {
        const cr = run('INSERT INTO cards(kp_id, type, prompt, answer, suspended, created_at) VALUES(?,?,?,?,?,?)', id, c.type || 'qa', c.prompt || '', c.answer || '', c.suspended ? 1 : 0, c.created_at || new Date().toISOString());
        const cid = Number(cr.lastInsertRowid);
        cardIdMap.set(c.id, cid);
        const m = c.memory || {};
        run(
          `INSERT INTO card_states(card_id, due, stability, difficulty, elapsed_days, scheduled_days, learning_steps, reps, lapses, state, last_review) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          cid,
          m.due || new Date().toISOString(),
          m.stability || 0,
          m.difficulty || 0,
          m.elapsed_days || 0,
          m.scheduled_days || 0,
          m.learning_steps || 0,
          m.reps || 0,
          m.lapses || 0,
          m.state || 0,
          m.last_review || null,
        );
        stats.cards++;
      }
    }
    for (const k of data.knowledge_points || [])
      for (const to of k.links || []) if (kpMap.has(to)) run('INSERT OR IGNORE INTO kp_links(from_id, to_id) VALUES(?,?)', kpMap.get(k.id), kpMap.get(to));
    for (const l of data.review_logs || []) {
      if (!cardIdMap.has(l.card_id)) continue;
      run(
        `INSERT INTO review_logs(card_id, rating, state, due, stability, difficulty, elapsed_days, last_elapsed_days, scheduled_days, learning_steps, review_at, duration_ms, source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        cardIdMap.get(l.card_id), l.rating, l.state, l.due, l.stability, l.difficulty, l.elapsed_days, l.last_elapsed_days, l.scheduled_days, l.learning_steps ?? 0, l.review_at, l.duration_ms || 0, l.source || 'import',
      );
      stats.review_logs++;
    }
  });
  if (replace && data.settings) updateSettings(data.settings);
  return stats;
}

// ---------- Markdown ----------
const LABELS = { content: '内容', formula: '公式', proof: '证明 / 推导', examples: '例题', pitfalls: '易错点' };
const HEADING_TO_FIELD = [
  [/^(内容|详细说明|说明|定义|定理陈述.*|释义|题目|含义.*|content)$/i, 'content'],
  [/^(公式|核心公式|数学表达|音标.*|语法.*|涉及公式|formula)$/i, 'formula'],
  [/^(证明.*|推导|正确解答|原理|proof)$/i, 'proof'],
  [/^(例题|典型例题|例子.*|例句|代码示例|典型应用|我的错误答案|examples?)$/i, 'examples'],
  [/^(易错点.*|常见误解|注意事项|易混词.*|常见坑|错误原因.*|使用条件.*|pitfalls?)$/i, 'pitfalls'],
];

const yamlStr = (s) => (/[:#\[\]{},"'\n]|^\s|\s$/.test(String(s)) ? JSON.stringify(String(s)) : String(s));

export function exportMarkdown({ directory_ids } = {}) {
  const pathOf = dirPathMap();
  let kps = all('SELECT * FROM knowledge_points ORDER BY directory_id, sort_order, id');
  if (directory_ids) kps = kps.filter((k) => directory_ids.includes(k.directory_id));
  const out = [];
  for (const k of kps) {
    const tags = all('SELECT t.name FROM kp_tags kt JOIN tags t ON t.id = kt.tag_id WHERE kt.kp_id = ?', k.id).map((r) => r.name);
    const tpl = templateByKey(k.template);
    const fm = ['---', `title: ${yamlStr(k.title)}`, `directory: ${yamlStr(pathOf(k.directory_id).replace(/ \/ /g, '/'))}`, `template: ${k.template}`, `tags: [${tags.map(yamlStr).join(', ')}]`, `difficulty: ${k.difficulty}`, `importance: ${k.importance}`];
    if (k.source) fm.push(`source: ${yamlStr(k.source)}`);
    fm.push('---', '', `# ${k.title}`, '');
    for (const f of FIELD_KEYS) if (k[f]?.trim()) fm.push(`## ${tpl.labels[f] || LABELS[f]}`, '', k[f].trim(), '');
    out.push(fm.join('\n'));
  }
  return out.join('\n');
}

function parseFrontmatter(text) {
  const meta = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^(\w+):\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (v.startsWith('[') && v.endsWith(']'))
      v = v.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    else if (v.startsWith('"')) {
      try {
        v = JSON.parse(v);
      } catch {
        /* 原样保留 */
      }
    }
    meta[m[1]] = v;
  }
  return meta;
}

function bodyToFields(body, tplKey) {
  const fields = { content: '' };
  const tpl = templateByKey(tplKey);
  let cur = 'content';
  const lines = body.replace(/^\s*#\s+.+\n?/, '').split('\n'); // 去掉一级标题
  const buf = { content: [] };
  for (const line of lines) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) {
      const name = h[1].trim();
      const byLabel = Object.entries(tpl.labels).find(([, l]) => l && l === name)?.[0];
      const byPattern = HEADING_TO_FIELD.find(([re]) => re.test(name))?.[1];
      const f = byLabel || byPattern;
      if (f) {
        cur = f;
        buf[cur] = buf[cur] || [];
        continue;
      }
    }
    buf[cur].push(line);
  }
  for (const [k, v] of Object.entries(buf)) fields[k] = v.join('\n').trim();
  return fields;
}

/** 解析 Markdown：支持带 frontmatter 的多知识点文件，或按一级标题拆分 */
export function parseMarkdown(text, { filename = '', default_directory } = {}) {
  text = String(text).replace(/\r\n/g, '\n');
  const items = [];
  const fmRe = /^---\n([\s\S]*?)\n---\n/gm;
  const blocks = [];
  let m;
  while ((m = fmRe.exec(text))) {
    if (!/^title:/m.test(m[1])) continue;
    blocks.push({ start: m.index, metaEnd: fmRe.lastIndex, meta: parseFrontmatter(m[1]) });
  }
  if (blocks.length) {
    blocks.forEach((b, i) => {
      const body = text.slice(b.metaEnd, i + 1 < blocks.length ? blocks[i + 1].start : text.length);
      const tpl = templateByKey(b.meta.template).key;
      items.push({
        title: b.meta.title,
        template: tpl,
        directory_path: b.meta.directory || default_directory || undefined,
        tags: Array.isArray(b.meta.tags) ? b.meta.tags : b.meta.tags ? [b.meta.tags] : [],
        difficulty: b.meta.difficulty,
        importance: b.meta.importance,
        source: b.meta.source || '',
        ...bodyToFields(body, tpl),
      });
    });
    return items;
  }
  // 无 frontmatter：按一级标题拆分
  const parts = text.split(/^(?=#\s+)/m).filter((p) => p.trim());
  const headed = parts.filter((p) => /^#\s+/.test(p));
  if (headed.length) {
    for (const p of headed) items.push({ title: p.match(/^#\s+(.+)$/m)[1].trim(), directory_path: default_directory, ...bodyToFields(p, 'general') });
  } else {
    items.push({ title: filename.replace(/\.md$/i, '') || '未命名', directory_path: default_directory, content: text.trim() });
  }
  return items;
}

export function importMarkdown(files, { default_directory } = {}) {
  const results = [];
  for (const f of files) {
    for (const item of parseMarkdown(f.content, { filename: f.name, default_directory })) {
      try {
        if (!item.directory_path) delete item.directory_path;
        results.push({ title: item.title, id: createKnowledgePoint(item), status: 'created' });
      } catch (e) {
        results.push({ title: item.title, status: 'error', error: e.message });
      }
    }
  }
  return { created: results.filter((r) => r.status === 'created').length, results };
}

export function exportReviewCsv() {
  const pathOf = dirPathMap();
  const rows = all(
    `SELECT r.review_at, r.rating, r.state, r.scheduled_days, r.duration_ms, r.card_id, c.type, k.id kp_id, k.title, k.directory_id
     FROM review_logs r JOIN cards c ON c.id = r.card_id JOIN knowledge_points k ON k.id = c.kp_id ORDER BY r.review_at`,
  );
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['复习时间', '评分', '复习前状态', '计划间隔(天)', '用时(秒)', '卡片ID', '卡片类型', '知识点ID', '知识点', '目录'];
  return '﻿' + [head.map(esc).join(','), ...rows.map((r) => [r.review_at, r.rating, r.state, r.scheduled_days, Math.round(r.duration_ms / 1000), r.card_id, r.type, r.kp_id, r.title, pathOf(r.directory_id)].map(esc).join(','))].join('\n');
}

/** SQLite 数据库文件级备份 */
export function backupDatabaseFile(dest) {
  db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
  return dest;
}

export { resolvePath, get };
