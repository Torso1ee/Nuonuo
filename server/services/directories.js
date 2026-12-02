import { all, get, run, tx } from '../db.js';
import { HttpError } from './settings.js';

export function listDirectories() {
  return all('SELECT id, parent_id, name, sort_order FROM directories ORDER BY sort_order, id');
}

/** 构建目录树，附带每个目录（含子目录）的知识点数量 */
export function getTree() {
  const dirs = listDirectories();
  const counts = new Map(all('SELECT directory_id, COUNT(*) c FROM knowledge_points GROUP BY directory_id').map((r) => [r.directory_id, r.c]));
  const nodes = new Map(dirs.map((d) => [d.id, { ...d, own_count: counts.get(d.id) || 0, count: 0, children: [] }]));
  const roots = [];
  for (const n of nodes.values()) {
    const p = n.parent_id != null ? nodes.get(n.parent_id) : null;
    (p ? p.children : roots).push(n);
  }
  const sum = (n) => (n.count = n.own_count + n.children.reduce((s, c) => s + sum(c), 0));
  roots.forEach(sum);
  return { roots, unfiled: counts.get(null) || 0 };
}

export function getDirectory(id) {
  const d = get('SELECT id, parent_id, name, sort_order FROM directories WHERE id = ?', id);
  if (!d) throw new HttpError(404, `目录不存在：${id}`);
  return { ...d, path: dirPath(id) };
}

/** 目录 id 及所有后代目录 id */
export function subtreeIds(id) {
  return all(
    `WITH RECURSIVE t(id) AS (SELECT ? UNION ALL SELECT d.id FROM directories d JOIN t ON d.parent_id = t.id) SELECT id FROM t`,
    id,
  ).map((r) => r.id);
}

/** 目录完整路径，如 "数学 / 概率论 / 概率分布" */
export function dirPath(id) {
  if (id == null) return '';
  const rows = all(
    `WITH RECURSIVE t(id, parent_id, name, depth) AS (
       SELECT id, parent_id, name, 0 FROM directories WHERE id = ?
       UNION ALL SELECT d.id, d.parent_id, d.name, t.depth + 1 FROM directories d JOIN t ON d.id = t.parent_id)
     SELECT name FROM t ORDER BY depth DESC`,
    id,
  );
  return rows.map((r) => r.name).join(' / ');
}

export function dirPathMap() {
  const dirs = listDirectories();
  const byId = new Map(dirs.map((d) => [d.id, d]));
  const cache = new Map();
  const p = (id) => {
    if (id == null) return '';
    if (cache.has(id)) return cache.get(id);
    const d = byId.get(id);
    if (!d) return '';
    const s = d.parent_id != null ? `${p(d.parent_id)} / ${d.name}` : d.name;
    cache.set(id, s);
    return s;
  };
  return (id) => p(id);
}

const splitPath = (pathStr) =>
  String(pathStr)
    .split(/\s*[\/／>›»]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

const norm = (s) => s.toLowerCase().replace(/\s+/g, '');

/**
 * 按路径查找目录（宽松匹配：忽略大小写和空格）。
 * create=true 时自动创建缺失的层级。返回 { id, created: [...] }
 */
export function resolvePath(pathStr, { create = false } = {}) {
  const parts = splitPath(pathStr);
  if (!parts.length) throw new HttpError(400, '目录路径不能为空');
  let parent = null;
  const created = [];
  for (const name of parts) {
    const siblings = all(
      parent == null ? 'SELECT id, name FROM directories WHERE parent_id IS NULL' : 'SELECT id, name FROM directories WHERE parent_id = ?',
      ...(parent == null ? [] : [parent]),
    );
    const hit = siblings.find((s) => norm(s.name) === norm(name));
    if (hit) {
      parent = hit.id;
    } else if (create) {
      parent = createDirectory({ name, parent_id: parent }).id;
      created.push(name);
    } else {
      throw new HttpError(404, `找不到目录：${parts.join(' / ')}（缺少"${name}"）`, { suggestions: suggestDirectories(pathStr) });
    }
  }
  return { id: parent, created };
}

/** 根据名称相似度推荐目录（供 AI 匹配目录使用） */
export function suggestDirectories(query, limit = 5) {
  const last = norm(splitPath(query).pop() || query);
  const pathOf = dirPathMap();
  return listDirectories()
    .map((d) => {
      const n = norm(d.name);
      let score = 0;
      if (n === last) score = 1;
      else if (n.includes(last) || last.includes(n)) score = 0.7;
      else {
        const a = new Set(last), b = new Set(n);
        const inter = [...a].filter((c) => b.has(c)).length;
        score = inter / Math.max(a.size, b.size, 1) * 0.6;
      }
      return { id: d.id, path: pathOf(d.id), score: Math.round(score * 100) / 100 };
    })
    .filter((x) => x.score > 0.2)
    .sort((x, y) => y.score - x.score)
    .slice(0, limit);
}

export function createDirectory({ name, parent_id = null, path: pathStr }) {
  if (pathStr) {
    const r = resolvePath(pathStr, { create: true });
    return { ...getDirectory(r.id), created: r.created };
  }
  name = String(name || '').trim();
  if (!name) throw new HttpError(400, '目录名称不能为空');
  if (parent_id != null) getDirectory(parent_id);
  const max = get(
    parent_id == null ? 'SELECT MAX(sort_order) m FROM directories WHERE parent_id IS NULL' : 'SELECT MAX(sort_order) m FROM directories WHERE parent_id = ?',
    ...(parent_id == null ? [] : [parent_id]),
  );
  const r = run('INSERT INTO directories(name, parent_id, sort_order) VALUES(?, ?, ?)', name, parent_id, (max?.m ?? 0) + 1);
  return getDirectory(Number(r.lastInsertRowid));
}

/** 更新目录：重命名 / 移动 / 排序 */
export function updateDirectory(id, { name, parent_id, sort_order }) {
  const cur = getDirectory(id);
  tx(() => {
    if (name !== undefined) {
      if (!String(name).trim()) throw new HttpError(400, '目录名称不能为空');
      run('UPDATE directories SET name = ? WHERE id = ?', String(name).trim(), id);
    }
    if (parent_id !== undefined && parent_id !== cur.parent_id) {
      if (parent_id != null) {
        getDirectory(parent_id);
        if (subtreeIds(id).includes(parent_id)) throw new HttpError(400, '不能把目录移动到它自己的子目录中');
      }
      run('UPDATE directories SET parent_id = ? WHERE id = ?', parent_id, id);
    }
    if (sort_order !== undefined) run('UPDATE directories SET sort_order = ? WHERE id = ?', sort_order, id);
  });
  return getDirectory(id);
}

/** 拖拽排序：把 id 放到 target 的前/后/内部 */
export function moveDirectory(id, { target_id, position }) {
  const target = getDirectory(target_id);
  if (id === target_id) return getDirectory(id);
  if (position === 'inside') {
    const max = get('SELECT MAX(sort_order) m FROM directories WHERE parent_id = ?', target_id);
    return updateDirectory(id, { parent_id: target_id, sort_order: (max?.m ?? 0) + 1 });
  }
  const sibs = all(
    target.parent_id == null
      ? 'SELECT id, sort_order FROM directories WHERE parent_id IS NULL AND id != ? ORDER BY sort_order, id'
      : 'SELECT id, sort_order FROM directories WHERE parent_id = ? AND id != ? ORDER BY sort_order, id',
    ...(target.parent_id == null ? [id] : [target.parent_id, id]),
  );
  const idx = sibs.findIndex((s) => s.id === target_id);
  sibs.splice(position === 'before' ? idx : idx + 1, 0, { id });
  tx(() => {
    if (target.parent_id !== getDirectory(id).parent_id) {
      if (target.parent_id != null && subtreeIds(id).includes(target.parent_id)) throw new HttpError(400, '不能把目录移动到它自己的子目录中');
      run('UPDATE directories SET parent_id = ? WHERE id = ?', target.parent_id, id);
    }
    sibs.forEach((s, i) => run('UPDATE directories SET sort_order = ? WHERE id = ?', i + 1, s.id));
  });
  return getDirectory(id);
}

/** 删除目录。mode=move 时把知识点移到上级目录，mode=delete 时连同知识点一起删除 */
export function deleteDirectory(id, { mode = 'move' } = {}) {
  const d = getDirectory(id);
  const ids = subtreeIds(id);
  const ph = ids.map(() => '?').join(',');
  tx(() => {
    if (mode === 'delete') run(`DELETE FROM knowledge_points WHERE directory_id IN (${ph})`, ...ids);
    else run(`UPDATE knowledge_points SET directory_id = ? WHERE directory_id IN (${ph})`, d.parent_id, ...ids);
    run('DELETE FROM directories WHERE id = ?', id);
  });
  return { deleted: ids.length };
}
