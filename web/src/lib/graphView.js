// 图谱的显示规则：掌握等级颜色、知识点类别形状、目录折叠

export const LEVELS = ['未学习', '薄弱', '一般', '良好', '牢固', '无卡片'];
export const LEVEL_FILL = { 未学习: 'var(--surface-3)', 薄弱: 'var(--bad)', 一般: 'var(--warn)', 良好: 'var(--series-1)', 牢固: 'var(--good)', 无卡片: 'var(--surface)' };

const polygon = (n, r, rot = -Math.PI / 2) =>
  `M${Array.from({ length: n }, (_, i) => `${(Math.cos(rot + (i * 2 * Math.PI) / n) * r).toFixed(2)},${(Math.sin(rot + (i * 2 * Math.PI) / n) * r).toFixed(2)}`).join('L')}Z`;

/** 类别（模板）用形状区分，不只依赖颜色 */
export function shapePath(template, r) {
  switch (template) {
    case 'concept':
      return polygon(4, r * 1.2, -Math.PI / 4); // 方形
    case 'theorem':
      return polygon(3, r * 1.35);
    case 'formula':
      return polygon(4, r * 1.25); // 菱形
    case 'vocabulary':
      return polygon(6, r * 1.1);
    case 'programming':
      return polygon(5, r * 1.15);
    case 'mistake':
      return polygon(8, r * 1.08, Math.PI / 8);
    default:
      return `M${-r},0a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 ${-2 * r},0Z`;
  }
}

export const nodeRadius = (n) => (n.group ? 20 + Math.min(14, Math.sqrt(n.count) * 3) : 10 + Math.min(9, Math.sqrt(n.degree || 0) * 2.4));
export const dirName = (n) => n.directory_path || '未归类';

/** 把折叠的目录合并为一个节点，并汇总它们之间的关系 */
export function buildView(graph, collapsed, showSuggestions) {
  const owner = new Map();
  const groups = new Map();
  const nodes = [];
  for (const n of graph.nodes) {
    const d = dirName(n);
    if (!collapsed.has(d)) {
      owner.set(n.id, n.id);
      nodes.push(n);
      continue;
    }
    const id = `g:${d}`;
    owner.set(n.id, id);
    if (!groups.has(id)) {
      groups.set(id, { id, group: true, title: d.split(' / ').at(-1), directory_path: d, count: 0, due: 0 });
      nodes.push(groups.get(id));
    }
    const g = groups.get(id);
    g.count++;
    if (n.mastery.due_cards) g.due++;
  }
  const edges = [];
  const merged = new Map();
  for (const e of [...graph.edges, ...(showSuggestions ? graph.suggestions || [] : [])]) {
    const [a, b] = [owner.get(e.source_id), owner.get(e.target_id)];
    if (a === undefined || b === undefined || a === b) continue;
    const suggested = e.status === 'pending';
    if (typeof a === 'number' && typeof b === 'number') {
      edges.push({ key: `${suggested ? 's' : 'r'}${e.id}`, a, b, rel: e, label: e.type_label, directed: !e.symmetric, suggested });
    } else {
      const key = `m${[a, b].map(String).sort().join('|')}`;
      if (!merged.has(key)) {
        const m = { key, a, b, count: 0, directed: false };
        merged.set(key, m);
        edges.push(m);
      }
      const m = merged.get(key);
      m.count++;
      m.label = `${m.count} 条关系`;
    }
  }
  // 同一对节点之间的多条边错开显示
  const pairs = new Map();
  for (const e of edges) {
    const k = [e.a, e.b].map(String).sort().join('|');
    if (!pairs.has(k)) pairs.set(k, []);
    pairs.get(k).push(e);
  }
  for (const list of pairs.values())
    list.forEach((e, i) => {
      const side = String(e.a) < String(e.b) ? 1 : -1;
      e.bend = (i - (list.length - 1) / 2) * 34 * side;
    });
  return { nodes, edges };
}
