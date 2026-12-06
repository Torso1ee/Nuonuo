import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { computeLayout } from '../lib/graphLayout.js';
import { LEVEL_FILL, nodeRadius, shapePath } from '../lib/graphView.js';
import { Icon } from './ui.jsx';

const clampZoom = (k) => Math.max(0.1, Math.min(3, k));
const short = (s, n = 14) => ([...s].length > n ? `${[...s].slice(0, n).join('')}…` : s);
/** 标题宽度的一半（估算：中文 12.5px，西文约 7px） */
const halfWidth = (s) => [...s].reduce((w, ch) => w + (ch.codePointAt(0) > 0x2e7f ? 12.5 : 7), 0) / 2;

const Edge = memo(function Edge({ e, ax, ay, bx, by, ra, rb, tw, active, dim, label, onSelect }) {
  const dx = bx - ax;
  const dy = by - ay;
  const d = Math.hypot(dx, dy) || 1;
  // 控制点沿法线偏移；端点停在节点边缘外
  const cx = (ax + bx) / 2 - (dy / d) * e.bend * 2;
  const cy = (ay + by) / 2 + (dx / d) * e.bend * 2;
  const trim = (px, py, r, arrow) => {
    const l = Math.hypot(cx - px, cy - py) || 1;
    // 标题在节点下方：从下方进入的箭头停在标题之外，否则看不出方向
    if (arrow && cy > py) {
      const out = Math.min((rb + 22) / ((cy - py) / l), (tw + 2) / (Math.abs(cx - px) / l || 1e-6));
      if ((out * (cy - py)) / l > rb) r = Math.max(r, Math.min(out + 7, l * 0.8));
    }
    return [px + ((cx - px) / l) * r, py + ((cy - py) / l) * r];
  };
  const [sx, sy] = trim(ax, ay, ra + 3);
  const [tx, ty] = trim(bx, by, rb + (e.directed ? 7 : 3), e.directed);
  const path = `M${sx},${sy}Q${cx},${cy} ${tx},${ty}`;
  const cls = `g-edge${e.suggested ? ' suggested' : ''}${active ? ' active' : ''}${dim ? ' dim' : ''}`;
  return (
    <g className={cls} onClick={() => e.rel && onSelect(e)}>
      {e.rel && (
        <path d={path} className="g-edge-hit">
          <title>{`${e.rel.source_title} ${e.label} ${e.rel.target_title}${e.suggested ? '（待确认）' : ''}`}</title>
        </path>
      )}
      <path d={path} className="g-edge-line" markerEnd={e.directed ? `url(#arrow${active ? '-active' : e.suggested ? '-suggested' : ''})` : undefined} />
      {label && (
        <text x={(sx + 2 * cx + tx) / 4} y={(sy + 2 * cy + ty) / 4 + 3.5} className="g-edge-label">
          {e.label}
          {e.suggested && '？'}
        </text>
      )}
    </g>
  );
});

const Node = memo(function Node({ n, x, y, selected, center, dim, label, onPointerDown, onActivate, onHover }) {
  const r = nodeRadius(n);
  const due = n.group ? n.due > 0 : n.mastery.due_cards > 0;
  const level = n.mastery?.level;
  const desc = n.group ? `目录 ${n.directory_path}，${n.count} 个知识点，按回车展开` : `${n.title}，${level}${due ? `，${n.mastery.due_cards} 张卡片到期` : ''}，${n.degree} 条关系`;
  return (
    <g
      className={`g-node${selected ? ' selected' : ''}${dim ? ' dim' : ''}${center ? ' center' : ''}`}
      transform={`translate(${x},${y})`}
      tabIndex={0}
      role="button"
      aria-label={desc}
      onPointerDown={(e) => onPointerDown(e, n)}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onActivate(n))}
      onPointerEnter={() => onHover(n.id)}
      onPointerLeave={() => onHover(null)}
    >
      <title>{desc}</title>
      <circle r={r + 8} fill="transparent" />
      {(selected || center) && <circle r={r + 6} className="g-ring" />}
      {n.group ? (
        <>
          <rect x={-r} y={-r * 0.75} width={2 * r} height={r * 1.5} rx={8} className="g-group" />
          <text y={5} className="g-count">
            {n.count}
          </text>
        </>
      ) : (
        <path d={shapePath(n.template, r)} fill={LEVEL_FILL[level]} className={`g-shape${level === '无卡片' ? ' hollow' : ''}`} />
      )}
      {due && <circle cx={r * 0.85} cy={-r * 0.85} r={5} className="g-due" />}
      {label && (
        <text y={r + 16} className="g-label">
          {short(n.title)}
        </text>
      )}
    </g>
  );
});

/**
 * 交互式图谱：拖动空白处平移、滚轮缩放、拖动节点。
 * viewKey 变化时重新适应窗口；数据刷新时保留现有位置和视角。
 */
export default forwardRef(function GraphCanvas({ view, viewKey, centerId, selected, onSelectNode, onSelectEdge }, ref) {
  const svg = useRef(null);
  const [t, setT] = useState({ x: 0, y: 0, k: 1 });
  const [pos, setPos] = useState(new Map());
  const [hover, setHover] = useState(null);
  const posRef = useRef(pos);
  posRef.current = pos;
  const viewRef = useRef(view);
  viewRef.current = view;
  const tRef = useRef(t);
  tRef.current = t;
  const pinned = useRef(new Set());
  const gesture = useRef(null);
  const fitted = useRef(null);

  const fit = useCallback((positions = posRef.current) => {
    const box = svg.current?.getBoundingClientRect();
    const pts = viewRef.current.nodes.map((n) => positions.get(n.id)).filter(Boolean);
    if (!box?.width || !pts.length) return;
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    const [x0, x1, y0, y1] = [Math.min(...xs) - 70, Math.max(...xs) + 70, Math.min(...ys) - 50, Math.max(...ys) + 60];
    const k = Math.min(1.4, clampZoom(Math.min(box.width / (x1 - x0), box.height / (y1 - y0))));
    setT({ k, x: box.width / 2 - ((x0 + x1) / 2) * k, y: box.height / 2 - ((y0 + y1) / 2) * k });
  }, []);

  const relayout = useCallback((from) => {
    const v = viewRef.current;
    const p = computeLayout(v.nodes.map((n) => ({ id: n.id, r: nodeRadius(n) })), v.edges, from, pinned.current);
    // 保留暂时隐藏的节点位置，再次出现时回到原处
    setPos(new Map([...from, ...p]));
    return p;
  }, []);

  useLayoutEffect(() => {
    const changed = fitted.current !== viewKey;
    if (changed) pinned.current = new Set();
    const p = relayout(changed ? new Map() : posRef.current);
    if (changed && view.nodes.length) {
      fitted.current = viewKey;
      fit(p);
    }
  }, [view, viewKey, relayout, fit]);

  const zoomAt = useCallback((f, px, py) => {
    setT((s) => {
      const k = clampZoom(s.k * f);
      return { k, x: px - ((px - s.x) * k) / s.k, y: py - ((py - s.y) * k) / s.k };
    });
  }, []);
  const zoomCenter = (f) => {
    const b = svg.current.getBoundingClientRect();
    zoomAt(f, b.width / 2, b.height / 2);
  };

  useImperativeHandle(ref, () => ({
    focus(id) {
      const p = posRef.current.get(id);
      const b = svg.current?.getBoundingClientRect();
      if (!p || !b) return false;
      setT((s) => {
        const k = Math.max(s.k, 0.9);
        return { k, x: b.width / 2 - p.x * k, y: b.height / 2 - p.y * k };
      });
      return true;
    },
  }));

  // 打开详情或筛选栏使画布变小时，保持原来的中心
  useEffect(() => {
    let last = null;
    const ro = new ResizeObserver(([e]) => {
      const { width, height } = e.contentRect;
      if (last?.width && width) {
        const [dx, dy] = [(width - last.width) / 2, (height - last.height) / 2];
        setT((s) => ({ ...s, x: s.x + dx, y: s.y + dy }));
      }
      last = { width, height };
    });
    ro.observe(svg.current);
    return () => ro.disconnect();
  }, []);

  // React 的 onWheel 为被动监听，无法阻止页面滚动
  useEffect(() => {
    const el = svg.current;
    const h = (e) => {
      e.preventDefault();
      const b = el.getBoundingClientRect();
      zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - b.left, e.clientY - b.top);
    };
    el.addEventListener('wheel', h, { passive: false });
    return () => el.removeEventListener('wheel', h);
  }, [zoomAt]);

  const nodeDown = useCallback((e, n) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    svg.current.setPointerCapture(e.pointerId);
    gesture.current = { node: n, sx: e.clientX, sy: e.clientY, p: posRef.current.get(n.id), moved: false };
  }, []);
  const down = (e) => {
    // 点在关系上时交给 onClick 处理（捕获指针会改变 click 的目标）
    if (e.button !== 0 || e.target.closest('.g-edge')) return;
    svg.current.setPointerCapture(e.pointerId);
    gesture.current = { sx: e.clientX, sy: e.clientY, t: tRef.current, moved: false };
  };
  const move = (e) => {
    const g = gesture.current;
    if (!g) return;
    const dx = e.clientX - g.sx;
    const dy = e.clientY - g.sy;
    if (!g.moved && Math.hypot(dx, dy) < 4) return;
    g.moved = true;
    if (g.node) {
      pinned.current.add(g.node.id);
      const k = tRef.current.k;
      setPos((m) => new Map(m).set(g.node.id, { x: g.p.x + dx / k, y: g.p.y + dy / k }));
    } else setT({ ...g.t, x: g.t.x + dx, y: g.t.y + dy });
  };
  const up = () => {
    const g = gesture.current;
    gesture.current = null;
    if (g && !g.moved) onSelectNode(g.node || null);
  };

  const focusId = hover ?? (selected?.kind === 'node' ? selected.id : null);
  const near = useMemo(() => {
    if (focusId === null) return null;
    const s = new Set([focusId]);
    for (const e of view.edges) {
      if (e.a === focusId) s.add(e.b);
      if (e.b === focusId) s.add(e.a);
    }
    return s.size > 1 ? s : null;
  }, [view, focusId]);
  const radius = useMemo(() => new Map(view.nodes.map((n) => [n.id, nodeRadius(n)])), [view]);

  const titleWidth = useMemo(() => new Map(view.nodes.map((n) => [n.id, halfWidth(short(n.title))])), [view]);

  // 稠密或缩小时简化：只显示与当前节点相关的标签
  const edgeLabels = t.k > 0.65 && view.edges.length <= 120;
  const nodeLabels = t.k > 0.42 && view.nodes.length * t.k < 400;

  return (
    <div className="graph-canvas">
      <svg ref={svg} role="group" aria-label={`知识图谱，${view.nodes.length} 个节点，${view.edges.length} 条连线。可用 Tab 键浏览节点，或切换到列表视图。`} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => (gesture.current = null)}>
        <defs>
          {['', '-active', '-suggested'].map((s) => (
            <marker key={s} id={`arrow${s}`} viewBox="0 0 10 10" refX="5" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto">
              <path d="M0,0.5L10,5L0,9.5Z" className={`g-arrow${s}`} />
            </marker>
          ))}
        </defs>
        <g transform={`translate(${t.x},${t.y}) scale(${t.k})`}>
          {view.edges.map((e) => {
            const [a, b] = [pos.get(e.a), pos.get(e.b)];
            if (!a || !b) return null;
            const touches = focusId !== null && (e.a === focusId || e.b === focusId);
            const active = selected?.kind === 'edge' && selected.key === e.key;
            return <Edge key={e.key} e={e} ax={a.x} ay={a.y} bx={b.x} by={b.y} ra={radius.get(e.a)} rb={radius.get(e.b)} tw={titleWidth.get(e.b)} active={active} dim={!!near && !touches && !active} label={edgeLabels || touches || active} onSelect={onSelectEdge} />;
          })}
          {view.nodes.map((n) => {
            const p = pos.get(n.id);
            if (!p) return null;
            const isSel = selected?.kind === 'node' && selected.id === n.id;
            return <Node key={n.id} n={n} x={p.x} y={p.y} selected={isSel} center={centerId === n.id} dim={!!near && !near.has(n.id)} label={nodeLabels || isSel || !!near?.has(n.id)} onPointerDown={nodeDown} onActivate={onSelectNode} onHover={setHover} />;
          })}
        </g>
      </svg>
      <div className="graph-zoom">
        <button className="btn icon" onClick={() => zoomCenter(1.3)} title="放大" aria-label="放大">
          <Icon name="plus" />
        </button>
        <button className="btn icon" onClick={() => zoomCenter(1 / 1.3)} title="缩小" aria-label="缩小">
          <Icon name="minus" />
        </button>
        <button className="btn icon" onClick={() => fit()} title="适应窗口" aria-label="适应窗口">
          <Icon name="fit" />
        </button>
        <button className="btn icon" onClick={() => ((pinned.current = new Set()), fit(relayout(new Map())))} title="重新自动布局" aria-label="重新自动布局">
          <Icon name="reset" />
        </button>
      </div>
    </div>
  );
});
