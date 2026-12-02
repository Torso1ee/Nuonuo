// 用 ts-fsrs 生成 FSRS 参考数据，供 Rust 移植版逐步比对（src-tauri/tests/fsrs_reference.json）
import { fsrs, createEmptyCard } from 'ts-fsrs';
import fs from 'node:fs';

let seed = 42;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const f = fsrs({ request_retention: 0.9, maximum_interval: 36500, enable_fuzz: false });
const out = [];
for (let n = 0; n < 40; n++) {
  const start = new Date(Date.UTC(2026, 0, 1, Math.floor(rand() * 24), Math.floor(rand() * 60)));
  let card = createEmptyCard(start);
  let now = start;
  const steps = [];
  for (let i = 0; i < 18; i++) {
    const rating = 1 + Math.floor(rand() * 4);
    const next = f.next(card, now, rating).card;
    steps.push({
      now: now.toISOString(),
      rating,
      card: { state: next.state, due: next.due.toISOString(), stability: next.stability, difficulty: next.difficulty, scheduled_days: next.scheduled_days, reps: next.reps, lapses: next.lapses, learning_steps: next.learning_steps },
    });
    card = next;
    // 下次复习时间：按时、提前或延后（含跨日边界）
    const mode = rand();
    const dueMs = next.due.getTime();
    const ivl = Math.max(dueMs - now.getTime(), 60000);
    now = new Date(mode < 0.5 ? dueMs : mode < 0.75 ? dueMs + rand() * ivl * 2 : now.getTime() + rand() * ivl);
  }
  out.push({ name: `seq${n}`, start: start.toISOString(), steps });
}
fs.writeFileSync('src-tauri/tests/fsrs_reference.json', JSON.stringify(out));
console.log('sequences', out.length, 'steps', out.length * 18);
