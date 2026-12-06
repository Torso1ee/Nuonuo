// 力导向布局：弹簧（关系）+ 斥力（邻近节点，按网格查找）+ 向心力。
// 一次算完再渲染，不做逐帧动画；节点很多时减少迭代次数以保持响应。

const CELL = 340; // 斥力作用距离
const REPEL = 900;
const LINK = 130;

/**
 * @param nodes [{ id, r }]
 * @param links [{ a, b }]
 * @param prev  Map<id, {x, y}> 已有位置；这些节点从原位置出发，新增节点放在相邻节点旁
 * @param pinned Set<id> 用户拖动过的节点，位置固定
 */
export function computeLayout(nodes, links, prev = new Map(), pinned = new Set()) {
  const n = nodes.length;
  const index = new Map(nodes.map((d, i) => [d.id, i]));
  const es = links.map((l) => [index.get(l.a), index.get(l.b)]).filter(([a, b]) => a !== undefined && b !== undefined && a !== b);
  const degree = new Array(n).fill(0);
  for (const [a, b] of es) {
    degree[a]++;
    degree[b]++;
  }
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const placed = new Array(n).fill(false);
  nodes.forEach((d, i) => {
    const p = prev.get(d.id);
    if (p) {
      x[i] = p.x;
      y[i] = p.y;
      placed[i] = true;
    }
  });
  const known = placed.filter(Boolean).length;
  for (let i = 0; i < n; i++) {
    if (placed[i]) continue;
    const link = es.find(([a, b]) => (a === i && placed[b]) || (b === i && placed[a]));
    const angle = i * 2.39996; // 黄金角，初始位置确定且均匀
    const base = link ? (link[0] === i ? link[1] : link[0]) : -1;
    const radius = base >= 0 ? LINK * 0.8 : 45 * Math.sqrt(i + 1);
    x[i] = (base >= 0 ? x[base] : 0) + Math.cos(angle) * radius;
    y[i] = (base >= 0 ? y[base] : 0) + Math.sin(angle) * radius;
    placed[i] = true;
  }
  if (known === n) return new Map(nodes.map((d, i) => [d.id, { x: x[i], y: y[i] }]));

  const ticks = n < 150 ? 300 : n < 500 ? 160 : 70;
  const vx = new Float64Array(n);
  const vy = new Float64Array(n);
  // 已有布局时只做小幅调整，避免整张图跳动
  let alpha = known > n / 2 ? 0.35 : 1;
  const decay = Math.pow(0.02 / alpha, 1 / ticks);
  for (let t = 0; t < ticks; t++, alpha *= decay) {
    const grid = new Map();
    for (let i = 0; i < n; i++) {
      const k = `${Math.floor(x[i] / CELL)},${Math.floor(y[i] / CELL)}`;
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(i);
    }
    for (let i = 0; i < n; i++) {
      const gx = Math.floor(x[i] / CELL);
      const gy = Math.floor(y[i] / CELL);
      for (let ox = -1; ox <= 1; ox++)
        for (let oy = -1; oy <= 1; oy++)
          for (const j of grid.get(`${gx + ox},${gy + oy}`) || []) {
            if (j <= i) continue;
            let dx = x[i] - x[j] || 0.1 * (i - j);
            let dy = y[i] - y[j] || 0.1;
            const d2 = dx * dx + dy * dy;
            if (d2 > CELL * CELL) continue;
            const d = Math.sqrt(d2);
            // 留出标题的位置；过近时额外推开
            const min = nodes[i].r + nodes[j].r + 60;
            const f = REPEL * alpha * (1 / Math.max(d, 8) - 1 / CELL) + (d < min ? (min - d) * 0.25 : 0);
            dx = (dx / d) * f;
            dy = (dy / d) * f;
            vx[i] += dx;
            vy[i] += dy;
            vx[j] -= dx;
            vy[j] -= dy;
          }
    }
    for (const [a, b] of es) {
      const dx = x[b] - x[a];
      const dy = y[b] - y[a];
      const d = Math.hypot(dx, dy) || 1;
      const f = ((d - LINK) / d) * alpha * (0.5 / Math.min(degree[a], degree[b]));
      const wa = degree[b] / (degree[a] + degree[b]);
      vx[a] += dx * f * wa;
      vy[a] += dy * f * wa;
      vx[b] -= dx * f * (1 - wa);
      vy[b] -= dy * f * (1 - wa);
    }
    for (let i = 0; i < n; i++) {
      vx[i] -= x[i] * 0.025 * alpha;
      vy[i] -= y[i] * 0.03 * alpha;
      if (!pinned.has(nodes[i].id)) {
        x[i] += Math.max(-60, Math.min(60, vx[i]));
        y[i] += Math.max(-60, Math.min(60, vy[i]));
      }
      vx[i] *= 0.6;
      vy[i] *= 0.6;
    }
  }
  return new Map(nodes.map((d, i) => [d.id, { x: x[i], y: y[i] }]));
}
