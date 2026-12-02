// 图表组件（Recharts）。单系列不加图例；多系列加图例；线宽 2px；柱顶 4px 圆角；含悬停提示。
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine, LineChart, Line, Cell } from 'recharts';

const tick = { fill: 'var(--text-3)', fontSize: 11 };
const md = (s) => s.slice(5).replace('-', '/');

function Tip({ active, payload, label, fmt = (v) => v, labelFmt = (l) => l }) {
  if (!active || !payload?.length) return null;
  return (
    <div className="viz-tip">
      <div className="h">{labelFmt(label)}</div>
      {payload.map((p) => (
        <div key={p.dataKey}>
          <span className="sw" style={{ background: p.color || p.fill }} />
          {p.name}：<b>{fmt(p.value, p.dataKey)}</b>
        </div>
      ))}
    </div>
  );
}

/** 未来每日复习量预测 */
export function ForecastChart({ data, limit, height = 200 }) {
  return (
    <div className="chart-box" style={{ height }}>
      <ResponsiveContainer>
        <BarChart data={data} margin={{ top: 10, right: 8, left: 0, bottom: 0 }} barCategoryGap={2}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="date" tickFormatter={md} tick={tick} axisLine={false} tickLine={false} interval="preserveStartEnd" minTickGap={16} />
          <YAxis tick={tick} axisLine={false} tickLine={false} width={36} allowDecimals={false} />
          <Tooltip cursor={{ fill: 'var(--surface-2)' }} content={<Tip labelFmt={(l) => l} fmt={(v) => `${v} 张`} />} />
          {limit && <ReferenceLine y={limit} stroke="var(--text-3)" strokeDasharray="4 4" />}
          <Bar isAnimationActive={false} dataKey="count" name="到期卡片" radius={[4, 4, 0, 0]} maxBarSize={28}>
            {data.map((d) => (
              <Cell key={d.date} fill={limit && d.count > limit ? 'var(--series-2)' : 'var(--series-1)'} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** 单系列柱状图（每日复习次数 / 用时） */
export function DailyBars({ data, dataKey, name, unit = '', height = 200, color = 'var(--series-1)' }) {
  return (
    <div className="chart-box" style={{ height }}>
      <ResponsiveContainer>
        <BarChart data={data} margin={{ top: 10, right: 8, left: 0, bottom: 0 }} barCategoryGap={1}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="date" tickFormatter={md} tick={tick} axisLine={false} tickLine={false} interval="preserveStartEnd" minTickGap={24} />
          <YAxis tick={tick} axisLine={false} tickLine={false} width={36} allowDecimals={false} />
          <Tooltip cursor={{ fill: 'var(--surface-2)' }} content={<Tip fmt={(v) => `${v}${unit}`} />} />
          <Bar isAnimationActive={false} dataKey={dataKey} name={name} fill={color} radius={[4, 4, 0, 0]} maxBarSize={18} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** 回忆成功率趋势 */
export function RetentionLine({ data, target, height = 200 }) {
  return (
    <div className="chart-box" style={{ height }}>
      <ResponsiveContainer>
        <LineChart data={data} margin={{ top: 10, right: 12, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="date" tickFormatter={md} tick={tick} axisLine={false} tickLine={false} interval="preserveStartEnd" minTickGap={24} />
          <YAxis tick={tick} axisLine={false} tickLine={false} width={40} domain={[0, 1]} tickFormatter={(v) => `${Math.round(v * 100)}%`} />
          <Tooltip cursor={{ stroke: 'var(--border-strong)' }} content={<Tip fmt={(v) => `${Math.round(v * 100)}%`} />} />
          {target && <ReferenceLine y={target} stroke="var(--text-3)" strokeDasharray="4 4" />}
          <Line isAnimationActive={false} dataKey="retention" name="回忆成功率" stroke="var(--series-1)" strokeWidth={2} dot={{ r: 3, strokeWidth: 0, fill: 'var(--series-1)' }} activeDot={{ r: 5 }} connectNulls />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)'];

/** 遗忘曲线：每张卡片一条线（超过 3 张时只显示最弱的 3 张，避免颜色过多） */
export function ForgettingCurves({ curves, typeLabels, height = 220 }) {
  const shown = curves
    .slice()
    .sort((a, b) => a.stability - b.stability)
    .slice(0, 3);
  const maxDay = Math.max(...shown.map((c) => c.points.at(-1)?.day || 0), 7);
  const days = new Set();
  shown.forEach((c) => c.points.forEach((p) => p.day <= maxDay && days.add(p.day)));
  const rows = [...days].sort((a, b) => a - b).map((day) => {
    const r = { day };
    shown.forEach((c) => {
      const p = c.points.find((x) => x.day === day);
      if (p) r[`c${c.card_id}`] = p.r;
    });
    return r;
  });
  const names = Object.fromEntries(shown.map((c, i) => [`c${c.card_id}`, `卡片 #${c.card_id}（${typeLabels[c.type]?.name || c.type}）`]));
  return (
    <>
      {shown.length > 1 && (
        <div className="legend">
          {shown.map((c, i) => (
            <span key={c.card_id}>
              <span className="sw" style={{ background: SERIES[i] }} />
              {names[`c${c.card_id}`]}
            </span>
          ))}
          <span>
            <span className="ln" />
            目标保持率
          </span>
        </div>
      )}
      <div className="chart-box" style={{ height }}>
        <ResponsiveContainer>
          <LineChart data={rows} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
            <CartesianGrid vertical={false} />
            <XAxis dataKey="day" type="number" domain={[0, maxDay]} tick={tick} axisLine={false} tickLine={false} tickFormatter={(d) => `${d}天`} />
            <YAxis tick={tick} axisLine={false} tickLine={false} width={40} domain={[0, 1]} tickFormatter={(v) => `${Math.round(v * 100)}%`} />
            <Tooltip cursor={{ stroke: 'var(--border-strong)' }} content={<Tip labelFmt={(l) => `上次复习后第 ${l} 天`} fmt={(v) => `${Math.round(v * 100)}%`} />} />
            <ReferenceLine y={0.9} stroke="var(--text-3)" strokeDasharray="4 4" />
            {shown.map((c, i) => (
              <Line isAnimationActive={false} key={c.card_id} dataKey={`c${c.card_id}`} name={names[`c${c.card_id}`]} stroke={SERIES[i]} strokeWidth={2} dot={false} type="monotone" connectNulls />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
    </>
  );
}
