//! FSRS-6 间隔重复调度算法。
//! 忠实移植自 ts-fsrs 5.4.2（旧版使用的实现），保证已有卡片的记忆状态可以无缝延续：
//! 默认参数、学习步（1m/10m）、重新学习步（10m）、短期稳定性、间隔顺序约束与随机化规则均一致。

use chrono::{DateTime, Duration, Utc};

use crate::util::{js_round, round_to};

pub const STATE_NEW: i64 = 0;
pub const STATE_LEARNING: i64 = 1;
pub const STATE_REVIEW: i64 = 2;
pub const STATE_RELEARNING: i64 = 3;

pub const AGAIN: i64 = 1;
pub const HARD: i64 = 2;
pub const GOOD: i64 = 3;
pub const EASY: i64 = 4;

const S_MIN: f64 = 1e-3;
const S_MAX: f64 = 36500.0;

pub const DEFAULT_W: [f64; 21] = [
    0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 1e-3, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014,
    1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];

const LEARNING_STEPS: &[f64] = &[1.0, 10.0]; // 分钟
const RELEARNING_STEPS: &[f64] = &[10.0];

#[derive(Clone, Debug, PartialEq)]
pub struct Card {
    pub due: DateTime<Utc>,
    pub stability: f64,
    pub difficulty: f64,
    pub elapsed_days: f64,
    pub scheduled_days: f64,
    pub learning_steps: i64,
    pub reps: i64,
    pub lapses: i64,
    pub state: i64,
    pub last_review: Option<DateTime<Utc>>,
}

impl Card {
    pub fn new(now: DateTime<Utc>) -> Self {
        Card { due: now, stability: 0.0, difficulty: 0.0, elapsed_days: 0.0, scheduled_days: 0.0, learning_steps: 0, reps: 0, lapses: 0, state: STATE_NEW, last_review: None }
    }
}

#[derive(Clone, Debug)]
pub struct ReviewLog {
    pub rating: i64,
    pub state: i64,
    pub due: DateTime<Utc>,
    pub stability: f64,
    pub difficulty: f64,
    pub elapsed_days: f64,
    pub last_elapsed_days: f64,
    pub scheduled_days: f64,
    pub learning_steps: i64,
    pub review: DateTime<Utc>,
}

pub struct Fsrs {
    pub w: [f64; 21],
    pub request_retention: f64,
    pub maximum_interval: f64,
    pub enable_fuzz: bool,
    decay: f64,
    factor: f64,
    interval_modifier: f64,
}

pub fn decay_factor(w: &[f64; 21]) -> (f64, f64) {
    let decay = -w[20];
    let factor = (decay.powi(-1) * 0.9f64.ln()).exp() - 1.0;
    (decay, round_to(factor, 8))
}

/// 遗忘曲线 R(t, S)
pub fn forgetting_curve(w: &[f64; 21], elapsed_days: f64, stability: f64) -> f64 {
    let (decay, factor) = decay_factor(w);
    round_to((1.0 + factor * elapsed_days / stability).powf(decay), 8)
}

fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
    v.max(lo).min(hi)
}

/// UTC 日历日之差（与 ts-fsrs 的 dateDiffInDays 一致）
fn date_diff_in_days(last: DateTime<Utc>, cur: DateTime<Utc>) -> f64 {
    (cur.date_naive() - last.date_naive()).num_days() as f64
}

const FUZZ_RANGES: [(f64, f64, f64); 3] = [(2.5, 7.0, 0.15), (7.0, 20.0, 0.1), (20.0, f64::INFINITY, 0.05)];

pub fn fuzz_range(interval: f64, elapsed_days: f64, maximum_interval: f64) -> (f64, f64) {
    let mut delta = 1.0;
    for (start, end, factor) in FUZZ_RANGES {
        delta += factor * (interval.min(end) - start).max(0.0);
    }
    let interval = interval.min(maximum_interval);
    let mut min_ivl = 2f64.max(js_round(interval - delta));
    let max_ivl = js_round(interval + delta).min(maximum_interval);
    if interval > elapsed_days {
        min_ivl = min_ivl.max(elapsed_days + 1.0);
    }
    min_ivl = min_ivl.min(max_ivl);
    (min_ivl, max_ivl)
}

/// 由种子字符串得到 [0,1) 的确定性随机数（FNV-1a + splitmix64）
fn seeded_random(seed: &str) -> f64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in seed.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h = h.wrapping_add(0x9E3779B97F4A7C15);
    let mut z = h;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB);
    z ^= z >> 31;
    (z >> 11) as f64 / (1u64 << 53) as f64
}

impl Fsrs {
    pub fn new(request_retention: f64, maximum_interval: f64, enable_fuzz: bool) -> Self {
        let w = DEFAULT_W;
        let (decay, factor) = decay_factor(&w);
        let interval_modifier = round_to((request_retention.powf(1.0 / decay) - 1.0) / factor, 8);
        Fsrs { w, request_retention, maximum_interval, enable_fuzz, decay, factor, interval_modifier }
    }

    pub fn forgetting_curve(&self, t: f64, s: f64) -> f64 {
        round_to((1.0 + self.factor * t / s).powf(self.decay), 8)
    }

    fn init_stability(&self, g: i64) -> f64 {
        self.w[(g - 1) as usize].max(0.1)
    }

    fn init_difficulty(&self, g: i64) -> f64 {
        round_to(self.w[4] - ((g - 1) as f64 * self.w[5]).exp() + 1.0, 8)
    }

    fn apply_fuzz(&self, ivl: f64, elapsed_days: f64, seed: &str) -> f64 {
        if !self.enable_fuzz || ivl < 2.5 {
            return js_round(ivl);
        }
        let f = seeded_random(seed);
        let (min_ivl, max_ivl) = fuzz_range(ivl, elapsed_days, self.maximum_interval);
        (f * (max_ivl - min_ivl + 1.0) + min_ivl).floor()
    }

    fn next_interval(&self, s: f64, elapsed_days: f64, seed: &str) -> f64 {
        let ivl = 1f64.max(js_round(s * self.interval_modifier)).min(self.maximum_interval);
        self.apply_fuzz(ivl, elapsed_days, seed)
    }

    fn linear_damping(delta_d: f64, old_d: f64) -> f64 {
        round_to(delta_d * (10.0 - old_d) / 9.0, 8)
    }

    fn mean_reversion(&self, init: f64, current: f64) -> f64 {
        round_to(self.w[7] * init + (1.0 - self.w[7]) * current, 8)
    }

    fn next_difficulty(&self, d: f64, g: i64) -> f64 {
        let delta_d = -self.w[6] * (g as f64 - 3.0);
        let next_d = d + Self::linear_damping(delta_d, d);
        clamp(self.mean_reversion(self.init_difficulty(EASY), next_d), 1.0, 10.0)
    }

    fn next_recall_stability(&self, d: f64, s: f64, r: f64, g: i64) -> f64 {
        let w = &self.w;
        let hard_penalty = if g == HARD { w[15] } else { 1.0 };
        let easy_bound = if g == EASY { w[16] } else { 1.0 };
        round_to(
            clamp(s * (1.0 + w[8].exp() * (11.0 - d) * s.powf(-w[9]) * (((1.0 - r) * w[10]).exp() - 1.0) * hard_penalty * easy_bound), S_MIN, S_MAX),
            8,
        )
    }

    fn next_forget_stability(&self, d: f64, s: f64, r: f64) -> f64 {
        let w = &self.w;
        round_to(clamp(w[11] * d.powf(-w[12]) * ((s + 1.0).powf(w[13]) - 1.0) * ((1.0 - r) * w[14]).exp(), S_MIN, S_MAX), 8)
    }

    fn next_short_term_stability(&self, s: f64, g: i64) -> f64 {
        let w = &self.w;
        let sinc = s.powf(-w[19]) * (w[17] * (g as f64 - 3.0 + w[18])).exp();
        let masked = if g >= HARD { sinc.max(1.0) } else { sinc };
        round_to(clamp(s * masked, S_MIN, S_MAX), 8)
    }

    /// 计算下一个记忆状态 (难度, 稳定性)
    fn next_state(&self, d: f64, s: f64, t: f64, g: i64, r: Option<f64>) -> (f64, f64) {
        if d == 0.0 && s == 0.0 {
            return (clamp(self.init_difficulty(g), 1.0, 10.0), self.init_stability(g));
        }
        // 旧数据保护：异常的记忆状态按新卡片处理
        if d < 1.0 || s < S_MIN {
            return (clamp(self.init_difficulty(g), 1.0, 10.0), self.init_stability(g));
        }
        let r = r.unwrap_or_else(|| self.forgetting_curve(t, s));
        let new_s = if t == 0.0 {
            self.next_short_term_stability(s, g)
        } else if g == AGAIN {
            let after_fail = self.next_forget_stability(d, s, r);
            let next_s_min = s / (self.w[17] * self.w[18]).exp();
            clamp(round_to(next_s_min, 8), S_MIN, after_fail)
        } else {
            self.next_recall_stability(d, s, r, g)
        };
        (self.next_difficulty(d, g), new_s)
    }

    /// 学习步：返回 (计划分钟数, 下一步序号)；没有对应步骤时返回 None
    fn learning_step(state: i64, cur_step: i64, g: i64) -> Option<(f64, i64)> {
        let steps = if state == STATE_RELEARNING || state == STATE_REVIEW { RELEARNING_STEPS } else { LEARNING_STEPS };
        let len = steps.len() as i64;
        if len == 0 || cur_step >= len {
            return None;
        }
        let first = steps[0];
        if state == STATE_REVIEW {
            return if g == AGAIN { Some((steps[cur_step.max(0) as usize], 0)) } else { None };
        }
        match g {
            AGAIN => Some((first, 0)),
            HARD => Some((if len == 1 { js_round(first * 1.5) } else { js_round((first + steps[1]) / 2.0) }, cur_step)),
            GOOD => {
                let next = cur_step + 1;
                if next < len && steps[next as usize] > 0.0 { Some((js_round(steps[next as usize]), next)) } else { None }
            }
            _ => None,
        }
    }

    /// 对卡片进行一次评分，返回新的卡片状态与复习日志
    pub fn next(&self, card: &Card, now: DateTime<Utc>, g: i64) -> (Card, ReviewLog) {
        let last = card.clone();
        let mut current = card.clone();
        let elapsed = match (last.state, last.last_review) {
            (s, Some(lr)) if s != STATE_NEW => date_diff_in_days(lr, now),
            _ => 0.0,
        };
        current.last_review = Some(now);
        current.elapsed_days = elapsed;
        current.reps += 1;
        let seed = format!("{}_{}_{}", now.timestamp_millis(), current.reps, current.difficulty * current.stability);

        let log = ReviewLog {
            rating: g,
            state: current.state,
            due: last.last_review.unwrap_or(last.due),
            stability: current.stability,
            difficulty: current.difficulty,
            elapsed_days: elapsed,
            last_elapsed_days: last.elapsed_days,
            scheduled_days: current.scheduled_days,
            learning_steps: current.learning_steps,
            review: now,
        };

        let next_ds = |t: f64, g: i64, r: Option<f64>| -> Card {
            let (d, s) = self.next_state(current.difficulty, current.stability, t, g, r);
            let mut c = current.clone();
            c.difficulty = d;
            c.stability = s;
            c
        };

        let apply_steps = |next: &mut Card, g: i64, to_state: i64| {
            let (minutes, next_step) = Self::learning_step(current.state, current.learning_steps, g).map(|(m, n)| (m.max(0.0), n.max(0))).unwrap_or((0.0, 0));
            if minutes > 0.0 && minutes < 1440.0 {
                next.learning_steps = next_step;
                next.scheduled_days = 0.0;
                next.state = to_state;
                next.due = now + Duration::minutes(js_round(minutes) as i64);
            } else {
                next.state = STATE_REVIEW;
                if minutes >= 1440.0 {
                    next.learning_steps = next_step;
                    next.due = now + Duration::minutes(js_round(minutes) as i64);
                    next.scheduled_days = (minutes / 1440.0).floor();
                } else {
                    next.learning_steps = 0;
                    let ivl = self.next_interval(next.stability, elapsed, &seed);
                    next.scheduled_days = ivl;
                    next.due = now + Duration::days(ivl as i64);
                }
            }
        };

        let result = match last.state {
            STATE_NEW | STATE_LEARNING | STATE_RELEARNING => {
                let to_state = if last.state == STATE_NEW { STATE_LEARNING } else { last.state };
                let mut next = next_ds(elapsed, g, None);
                apply_steps(&mut next, g, to_state);
                next
            }
            _ => {
                let r = self.forgetting_curve(elapsed, current.stability);
                if g == AGAIN {
                    let mut again = next_ds(elapsed, AGAIN, Some(r));
                    apply_steps(&mut again, AGAIN, STATE_RELEARNING);
                    again.lapses += 1;
                    again
                } else {
                    let mut hard = next_ds(elapsed, HARD, Some(r));
                    let mut good = next_ds(elapsed, GOOD, Some(r));
                    let mut easy = next_ds(elapsed, EASY, Some(r));
                    let mut hard_i = self.next_interval(hard.stability, elapsed, &seed);
                    let mut good_i = self.next_interval(good.stability, elapsed, &seed);
                    hard_i = hard_i.min(good_i);
                    good_i = good_i.max(hard_i + 1.0);
                    let easy_i = self.next_interval(easy.stability, elapsed, &seed).max(good_i + 1.0);
                    for (c, i) in [(&mut hard, hard_i), (&mut good, good_i), (&mut easy, easy_i)] {
                        c.scheduled_days = i;
                        c.due = now + Duration::days(i as i64);
                        c.state = STATE_REVIEW;
                        c.learning_steps = 0;
                    }
                    match g {
                        HARD => hard,
                        GOOD => good,
                        _ => easy,
                    }
                }
            }
        };
        (result, log)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn t(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    /// 与 ts-fsrs 生成的参考数据逐步对比（关闭随机化）
    #[test]
    fn matches_ts_fsrs_reference() {
        let data: Value = serde_json::from_str(include_str!("../tests/fsrs_reference.json")).unwrap();
        let f = Fsrs::new(0.9, 36500.0, false);
        let mut checked = 0;
        for seq in data.as_array().unwrap() {
            let mut card = Card::new(t(seq["start"].as_str().unwrap()));
            for step in seq["steps"].as_array().unwrap() {
                let now = t(step["now"].as_str().unwrap());
                let (next, _) = f.next(&card, now, step["rating"].as_i64().unwrap());
                let e = &step["card"];
                let ctx = format!("{} @ {}", seq["name"], step["now"]);
                assert_eq!(next.state, e["state"].as_i64().unwrap(), "state {ctx}");
                assert_eq!(next.due, t(e["due"].as_str().unwrap()), "due {ctx}");
                assert!((next.stability - e["stability"].as_f64().unwrap()).abs() < 1e-6, "stability {ctx}: {} vs {}", next.stability, e["stability"]);
                assert!((next.difficulty - e["difficulty"].as_f64().unwrap()).abs() < 1e-6, "difficulty {ctx}");
                assert_eq!(next.scheduled_days, e["scheduled_days"].as_f64().unwrap(), "scheduled {ctx}");
                assert_eq!(next.reps, e["reps"].as_i64().unwrap(), "reps {ctx}");
                assert_eq!(next.lapses, e["lapses"].as_i64().unwrap(), "lapses {ctx}");
                assert_eq!(next.learning_steps, e["learning_steps"].as_i64().unwrap(), "steps {ctx}");
                card = next;
                checked += 1;
            }
        }
        assert!(checked > 100);
    }

    #[test]
    fn fuzz_stays_in_range() {
        let f = Fsrs::new(0.9, 36500.0, true);
        let mut card = Card::new(t("2026-01-01T00:00:00.000Z"));
        let mut now = t("2026-01-01T00:00:00.000Z");
        for _ in 0..12 {
            let (next, _) = f.next(&card, now, GOOD);
            if next.state == STATE_REVIEW && next.scheduled_days >= 3.0 {
                let ivl = 1f64.max(js_round(next.stability * f.interval_modifier));
                let (lo, hi) = fuzz_range(ivl, next.elapsed_days, 36500.0);
                assert!(next.scheduled_days >= lo && next.scheduled_days <= hi);
            }
            now = next.due;
            card = next;
        }
    }
}
