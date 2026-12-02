import { all, run } from '../db.js';

export const DEFAULT_SETTINGS = {
  target_retention: 0.9, // 目标记忆保持率
  daily_review_limit: 200, // 每日最多复习卡片数
  daily_new_limit: 20, // 每日新卡片数
  daily_minutes: 60, // 每日学习时长上限（分钟）
  day_start_hour: 4, // 每天从几点开始算"新的一天"
  exam_date: null, // 考试日期 YYYY-MM-DD
  exam_scope: null, // 考试范围：{ directory_id?, tag? }，为空表示全部
  reminder_enabled: false,
  reminder_time: '20:00',
  maximum_interval: 36500,
  enable_fuzz: true,
  importance_weight: true, // 重要程度影响目标保持率
  ai_provider: 'none', // none | anthropic | openai_compatible
  ai_base_url: '',
  ai_api_key: '',
  ai_model: '',
};

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function getSettings() {
  const s = { ...DEFAULT_SETTINGS };
  for (const row of all('SELECT key, value FROM settings')) {
    try {
      s[row.key] = JSON.parse(row.value);
    } catch {
      /* 忽略损坏的值 */
    }
  }
  return s;
}

/** 返回给客户端的设置（隐藏密钥） */
export function publicSettings() {
  const s = getSettings();
  return { ...s, ai_api_key: s.ai_api_key ? '********' : '', ai_api_key_set: !!s.ai_api_key };
}

export function updateSettings(patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in DEFAULT_SETTINGS)) continue;
    if (k === 'ai_api_key' && v === '********') continue;
    run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, JSON.stringify(v));
  }
  return publicSettings();
}

/** 当前"学习日"的起止时间（考虑 day_start_hour） */
export function dayBounds(date = new Date(), settings = getSettings()) {
  const h = settings.day_start_hour ?? 4;
  const start = new Date(date);
  start.setHours(h, 0, 0, 0);
  if (date < start) start.setDate(start.getDate() - 1);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start, end };
}

/** 本地日期字符串 YYYY-MM-DD（按学习日） */
export function dayKey(date, settings = getSettings()) {
  const { start } = dayBounds(new Date(date), settings);
  const y = start.getFullYear();
  const m = String(start.getMonth() + 1).padStart(2, '0');
  const d = String(start.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
