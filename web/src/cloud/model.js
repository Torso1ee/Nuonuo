import { studyBounds } from '../time.js';
import { fsrs, createEmptyCard } from 'ts-fsrs';

export function projectConfig(url, key) {
  const origin = url.trim().toLowerCase().replace(/\/$/, '');
  if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(origin)) throw Error('请填写完整的 Supabase 项目 URL');
  if (!/^sb_publishable_[\w-]+$/.test(key.trim())) throw Error('仅接受 sb_publishable_ 开头的公开密钥');
  return { url: origin, key: key.trim() };
}

export function renderField(text, point) {
  return (text || '').replace(/\{\{\s*kp\.(\w+)\s*\}\}/g, (_, k) => point[k] ?? '').trim();
}

export function reviewQueue(row, now) {
  return reviewPlan(row, now).queue;
}

const day = 86400000;

export function reviewPlan(row, now) {
  const { points, cards, maximum_interval, daily } = row.snapshot;
  const byId = new Map(points.map(p => [p.id, p]));
  const states = new Map(cards.map(c => [c.card_id, { ...c }]));
  const current = daily && now >= Date.parse(daily.start) && now < Date.parse(daily.end);
  // Without a running desktop, carry the last known study-day boundary forward.
  let end = current ? Date.parse(daily.end) : daily
    ? Date.parse(daily.end) + (Math.floor((now - Date.parse(daily.end)) / day) + 1) * day : 0;
  let start = current ? Date.parse(daily.start) : end - day;
  if (!current && daily?.timeZone && Number.isInteger(daily.startHour)) {
    [start, end] = studyBounds(now, daily.timeZone, daily.startHour);
  }
  let reviewed = 0, learned = 0;
  let untimed = current ? daily.untimed || 0 : 0;
  for (const e of row.events) {
    const c = states.get(e.card);
    if (!c || c.created_at !== e.created || Date.parse(c.last_review) >= Date.parse(e.at)) continue;
    if (Date.parse(e.at) >= start && Date.parse(e.at) < end) {
      reviewed++;
      if (!(e.duration_ms > 0)) untimed++;
      if (!c.state) learned++;
    }
    const f = fsrs({ request_retention: byId.get(c.kp_id).retention, maximum_interval: maximum_interval || 36500, enable_fuzz: false });
    const state = { ...createEmptyCard(), ...c, due: new Date(c.due), last_review: c.last_review ? new Date(c.last_review) : undefined };
    Object.assign(c, f.next(state, new Date(e.at), e.rating).card);
  }
  const all = [...states.values()].map(c => ({ ...c, point: byId.get(c.kp_id) }));
  if (!daily) return { legacy:true, queue:all.filter(c => new Date(c.due) <= now)
    .sort((a,b) => Number(!a.state) - Number(!b.state) || new Date(a.due) - new Date(b.due)) };

  const due = all.filter(c => c.state && new Date(c.due) < end);
  const fresh = all.filter(c => !c.state);
  const capacity = Math.max(0, (current ? daily.capacity : daily.fullCapacity) - reviewed);
  const newLeft = Math.max(0, (current ? daily.newLeft : daily.newLimit) - learned);
  const queue = [];
  if (current && !row.events.length) {
    // Use the authoritative desktop ordering, including exam quotas and new cards.
    const indexed = new Map(all.map(c => [c.card_id, c]));
    for (const id of daily.queue) if (indexed.has(id)) queue.push(indexed.get(id));
  } else {
    const rank = new Map((current ? daily.queue : []).map((id,i) => [id,i]));
    due.sort((a,b) => (rank.get(a.card_id) ?? Infinity) - (rank.get(b.card_id) ?? Infinity)
      || new Date(a.due) - new Date(b.due));
    const count = Math.min(capacity,due.length);
    const additions = fresh.slice(0, Math.min(newLeft, capacity-count));
    let n = 0;
    for (const card of due.slice(0,count)) {
      queue.push(card);
      if (queue.length % 5 === 4 && n < additions.length) queue.push(additions[n++]);
    }
    queue.push(...additions.slice(n));
  }
  const newCount = queue.filter(c => !c.state).length;
  return { queue, untimed, done:(current ? daily.done : 0) + reviewed, deferred:due.length - queue.length + newCount,
    unplanned:fresh.length-newCount, minutes:daily.minutes, estimated:!current || row.events.length > 0 };
}
