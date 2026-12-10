// Workout engine: follows a workout's segments, speaks cues, and keeps stats.
// Pure logic: give it samples and a speak() function. No browser APIs.

import { parseSplit, speakSplit, speakDuration } from './util.js';

// Expands { repeat: n, segments: [...] } blocks into a flat list.
export function expandSegments(segments = []) {
  const out = [];
  for (const seg of segments) {
    if (seg && seg.repeat) {
      const inner = expandSegments(seg.segments || []);
      for (let i = 1; i <= seg.repeat; i++) {
        for (const s of inner) {
          out.push({ ...s, label: s.rest ? s.label || 'Rest' : `${s.label || 'Interval'} ${i} of ${seg.repeat}` });
        }
      }
    } else if (seg) {
      out.push({ ...seg });
    }
  }
  return out;
}

// Returns a list of problems; empty list means the plan is usable.
export function validatePlan(plan) {
  const errors = [];
  if (!plan || typeof plan !== 'object') return ['Plan is not a JSON object'];
  if (!Array.isArray(plan.workouts) || !plan.workouts.length) {
    errors.push('Plan needs a non-empty "workouts" array');
    return errors;
  }
  plan.workouts.forEach((w, i) => {
    const name = w?.name || `#${i + 1}`;
    if (!w?.name) errors.push(`Workout ${i + 1} needs a "name"`);
    const segs = expandSegments(w?.segments);
    if (!segs.length) errors.push(`Workout "${name}" has no segments`);
    segs.forEach((s, j) => {
      const where = `Workout "${name}", segment ${j + 1}`;
      if (!(s.duration > 0) && !(s.distance > 0)) errors.push(`${where}: needs "duration" (seconds) or "distance" (metres)`);
      if (s.split != null && !isFinite(parseSplit(s.split))) errors.push(`${where}: split "${s.split}" should look like "2:05"`);
      if (s.rate != null && !(typeof s.rate === 'number' || (Array.isArray(s.rate) && s.rate.length === 2))) errors.push(`${where}: rate should be a number or [min, max]`);
      if (s.hr != null && !(typeof s.hr === 'number' || (Array.isArray(s.hr) && s.hr.length === 2))) errors.push(`${where}: hr should be a max number or [min, max]`);
    });
  });
  return errors;
}

const rateRange = (v) => (Array.isArray(v) ? [v[0], v[1]] : [v - 1, v + 1]);
const hrRange = (v) => (Array.isArray(v) ? [v[0], v[1]] : [0, v]);
const newStats = () => ({ n: 0, rateSum: 0, rateN: 0, hrSum: 0, hrN: 0, maxHr: 0, wattSum: 0, wattN: 0, kcal: 0 });

// Calories per hour while rowing. Concept2's formula is 4 x watts + 300, where the 300 is the
// cost of moving an 80 kg body up and down the slide. Here that part scales with body weight
// (3.75 kcal per kg per hour), so an 80 kg rower gets exactly the Concept2 number.
export function kcalPerHour(watts, weightKg) {
  if (!(watts > 0)) return 0;
  const kg = weightKg > 0 ? weightKg : 80;
  return 4 * watts + 3.75 * kg;
}

// Watts from a split per 500 m (Concept2's pace-to-power formula), for when the rower sends no watts.
export function wattsFromSplit(split500) {
  if (!(split500 > 0) || split500 >= 600) return null;
  return 2.8 / (split500 / 500) ** 3;
}

const round0 = (v) => (v == null ? null : Math.round(v));
const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
const round1 = (v) => (v == null ? null : Math.round(v * 10) / 10);

function describeSegment(seg) {
  const amount = seg.duration ? speakDuration(seg.duration) : `${seg.distance} metres`;
  if (seg.rest) return `${seg.label || 'Rest'}. ${amount}.`;
  const parts = [`${seg.label || 'Next'}. ${amount}.`];
  if (seg.split != null) parts.push(`Target split ${speakSplit(parseSplit(seg.split))}.`);
  if (seg.rate != null) {
    const [lo, hi] = Array.isArray(seg.rate) ? seg.rate : [seg.rate, seg.rate];
    parts.push(lo === hi ? `Rate ${lo}.` : `Rate ${lo} to ${hi}.`);
  }
  if (seg.hr != null) {
    const [lo, hi] = hrRange(seg.hr);
    parts.push(lo ? `Heart rate ${lo} to ${hi}.` : `Heart rate under ${hi}.`);
  }
  if (seg.note) parts.push(seg.note);
  return parts.join(' ');
}

export class WorkoutRunner {
  // workout: one entry from plan.workouts, or null for a free row
  // speak(text, priority): priority 'high' always queues; 'normal'/'low' are skipped if already talking
  constructor({ workout = null, speak = () => {}, settings = {}, onFinish = () => {} } = {}) {
    this.workout = workout;
    this.segments = workout ? expandSegments(workout.segments) : null;
    this.speak = speak;
    this.s = { cueEvery: 60, splitTolerance: 3, ...settings };
    this.weightKg = Number(settings.weightKg) || null;
    this.onFinish = onFinish;
    this.armed = false;
    this.started = false;
    this.finished = false;
  }

  // Waits for the first stroke before starting the clock.
  arm() {
    this.armed = true;
    const name = this.workout ? this.workout.name : 'Free row';
    this.speak(`${name}. Start rowing when you're ready.`, 'high');
  }

  onSample(x) {
    if (this.finished || !this.armed) return;
    if (!this.started) {
      if (this.baseDist == null) this.baseDist = x.distance;
      if (x.distance - this.baseDist < 1) return;
      this._begin(x);
    }
    const t = (x.at - this.startAt) / 1000;
    const d = x.distance - this.baseDist;
    // Seconds since the last sample, counted toward calories only while the boat is moving.
    // Capped so a long pause or a dropout doesn't add a big lump.
    const moving = this.last ? d > this.last.d : false;
    const dt = moving ? Math.min(5, Math.max(0, t - this.last.t)) : 0;
    this.last = { t, d, x };
    this._accumulate(x, dt);
    if (this.segments) this._segmentTick(x, t, d);
    else this._freeTick(x, t, d);
  }

  _begin(x) {
    this.started = true;
    this.startAt = x.at;
    this.baseStrokes = x.strokes || 0;
    this.overall = newStats();
    this.segStats = [];
    this.lastStatusAt = 0;
    this.lastNudgeAt = 0;
    this.recent = [];
    if (this.segments) {
      this._enterSegment(0, 0, 0, '');
    } else {
      this.segStats.push({ label: 'Free row', startT: 0, startD: 0, ...newStats() });
      this.next500 = 500;
      this.speak('Go.', 'high');
    }
  }

  _accumulate(x, dt = 0) {
    const cur = this.segStats[this.segStats.length - 1];
    const watts = x.watts > 0 ? x.watts : wattsFromSplit(x.split500);
    const kcal = (kcalPerHour(watts, this.weightKg) * dt) / 3600;
    for (const st of [this.overall, cur]) {
      if (!st) continue;
      st.n++;
      if (x.strokeRate > 0) { st.rateSum += x.strokeRate; st.rateN++; }
      if (x.heartRate > 0) { st.hrSum += x.heartRate; st.hrN++; st.maxHr = Math.max(st.maxHr, x.heartRate); }
      if (x.watts > 0) { st.wattSum += x.watts; st.wattN++; }
      st.kcal += kcal;
    }
    this.recent.push({
      split: x.split500 > 0 && x.split500 < 600 ? x.split500 : null,
      rate: x.strokeRate > 0 ? x.strokeRate : null,
    });
    if (this.recent.length > 8) this.recent.shift();
  }

  get calories() { return this.overall ? this.overall.kcal : 0; }

  _smoothed(key) {
    return avg(this.recent.map((r) => r[key]).filter((v) => v != null));
  }

  _status(x) {
    const parts = [];
    const split = this._smoothed('split');
    const rate = this._smoothed('rate');
    if (split) parts.push(`Split ${speakSplit(split)}`);
    if (rate) parts.push(`rate ${Math.round(rate)}`);
    if (x.heartRate) parts.push(`heart ${x.heartRate}`);
    return parts.length ? parts.join(', ') + '.' : null;
  }

  _enterSegment(i, t, d, prefix) {
    this.segIdx = i;
    this.segStartT = t;
    this.segStartD = d;
    this.countdownSaid = false;
    this.recent = [];
    this.lastNudgeAt = t;
    this.lastNudgeKind = null;
    this.lastStatusAt = t;
    const seg = this.segments[i];
    this.segStats.push({ label: seg.label || `Segment ${i + 1}`, rest: !!seg.rest, startT: t, startD: d, ...newStats() });
    this.speak(prefix + describeSegment(seg), 'high');
  }

  _closeSegment(t, d) {
    const cur = this.segStats[this.segStats.length - 1];
    if (!cur || cur.closed) return cur;
    cur.closed = true;
    cur.durationSec = t - cur.startT;
    cur.distanceM = d - cur.startD;
    cur.avgSplit = cur.distanceM > 0 ? (500 * cur.durationSec) / cur.distanceM : null;
    return cur;
  }

  _segmentTick(x, t, d) {
    const seg = this.segments[this.segIdx];
    const st = t - this.segStartT;
    const sd = d - this.segStartD;
    this.progress = { label: seg.label, remaining: seg.duration ? { sec: seg.duration - st } : { m: seg.distance - sd } };

    const done = seg.duration ? st >= seg.duration : sd >= seg.distance;
    if (done) {
      const closed = this._closeSegment(t, d);
      if (this.segIdx + 1 < this.segments.length) {
        const recap = !seg.rest && closed.avgSplit ? `Done. Split ${speakSplit(closed.avgSplit)}. ` : '';
        this._enterSegment(this.segIdx + 1, t, d, recap);
      } else {
        this.finish();
      }
      return;
    }

    if (!this.countdownSaid) {
      if (seg.duration && seg.duration >= 20 && seg.duration - st <= 10) {
        this.countdownSaid = true;
        this.speak('10 seconds.', 'high');
        return;
      }
      if (seg.distance && seg.distance >= 300 && seg.distance - sd <= 100) {
        this.countdownSaid = true;
        this.speak('100 metres to go.', 'high');
        return;
      }
    }
    if (seg.rest) return;

    if (this.s.cueEvery > 0 && st >= 15 && t - this.lastStatusAt >= this.s.cueEvery) {
      this.lastStatusAt = t;
      const msg = this._status(x);
      if (msg) this.speak(msg, 'normal');
      return;
    }

    if (st >= 20 && t - this.lastNudgeAt >= 20) {
      const n = this._nudge(seg, x);
      // Same correction again? Wait 60 s instead of 20 s, so it doesn't nag.
      const kind = n ? n.split('.')[0].replace(/\d+/g, '') : null;
      if (n && (kind !== this.lastNudgeKind || t - this.lastNudgeAt >= 60)) {
        this.lastNudgeAt = t;
        this.lastNudgeKind = kind;
        this.speak(n, 'low');
      }
    }
  }

  _nudge(seg, x) {
    const split = this._smoothed('split');
    const rate = this._smoothed('rate');
    const hr = x.heartRate;
    if (seg.hr != null && hr) {
      const [, hi] = hrRange(seg.hr);
      if (hr > hi) return `Heart rate ${hr}. Ease off.`;
    }
    if (seg.split != null && split) {
      const target = parseSplit(seg.split);
      const tol = seg.splitTolerance ?? this.s.splitTolerance;
      if (split > target + tol) return `Pick it up. ${speakSplit(split)}, target ${speakSplit(target)}.`;
      if (split < target - tol) return `Ease off. ${speakSplit(split)}, target ${speakSplit(target)}.`;
    }
    if (seg.rate != null && rate) {
      const [lo, hi] = rateRange(seg.rate);
      if (rate < lo - 0.5) return `Rate up. ${Math.round(rate)}.`;
      if (rate > hi + 0.5) return `Rate down. ${Math.round(rate)}.`;
    }
    if (seg.hr != null && hr) {
      const [lo] = hrRange(seg.hr);
      if (lo && hr < lo) return `Heart rate ${hr}. Push a little.`;
    }
    return null;
  }

  _freeTick(x, t, d) {
    this.progress = { label: 'Free row', remaining: null };
    if (d >= this.next500) {
      const split = this._smoothed('split');
      this.speak(`${this.next500} metres.${split ? ` Split ${speakSplit(split)}.` : ''}`, 'normal');
      this.next500 += 500;
      this.lastStatusAt = t;
      return;
    }
    if (this.s.cueEvery > 0 && t - this.lastStatusAt >= this.s.cueEvery) {
      this.lastStatusAt = t;
      const msg = this._status(x);
      if (msg) this.speak(msg, 'normal');
    }
  }

  // Ends the workout (natural end or Stop button). Calls onFinish(summary or null).
  finish() {
    if (this.finished) return;
    this.finished = true;
    if (!this.started) {
      this.speak('Stopped. Nothing recorded.', 'high');
      this.onFinish(null);
      return;
    }
    const { t, d } = this.last;
    this._closeSegment(t, d);
    const sum = this.summary();
    const splitTxt = sum.avgSplit ? ` Average split ${speakSplit(sum.avgSplit)}.` : '';
    const kcalTxt = sum.calories ? ` ${sum.calories} calories.` : '';
    this.speak(`Workout done. ${Math.round(d)} metres in ${speakDuration(t)}.${splitTxt}${kcalTxt}`, 'high');
    this.onFinish(sum);
  }

  summary() {
    if (!this.started) return null;
    const o = this.overall;
    const { t, d, x } = this.last;
    return {
      workout: this.workout ? { id: this.workout.id ?? null, name: this.workout.name } : null,
      durationSec: Math.round(t),
      distanceM: Math.round(d),
      avgSplit: d > 0 ? round1((500 * t) / d) : null,
      avgRate: o.rateN ? round1(o.rateSum / o.rateN) : null,
      avgWatts: o.wattN ? Math.round(o.wattSum / o.wattN) : null,
      avgHr: o.hrN ? Math.round(o.hrSum / o.hrN) : null,
      maxHr: o.maxHr || null,
      weightKg: this.weightKg,
      calories: round0(o.kcal),
      strokes: Math.max(0, Math.round((x.strokes || 0) - this.baseStrokes)),
      completed: !!this.segments && this.segStats.length === this.segments.length && this._reachedEnd(),
      segments: this.segStats.map((s) => ({
        label: s.label,
        rest: !!s.rest,
        durationSec: Math.round(s.durationSec ?? t - s.startT),
        distanceM: Math.round(s.distanceM ?? d - s.startD),
        avgSplit: round1(s.avgSplit ?? null),
        avgRate: s.rateN ? round1(s.rateSum / s.rateN) : null,
        avgHr: s.hrN ? Math.round(s.hrSum / s.hrN) : null,
        maxHr: s.maxHr || null,
        calories: round0(s.kcal),
      })),
    };
  }

  _reachedEnd() {
    if (!this.segments) return false;
    const seg = this.segments[this.segments.length - 1];
    const s = this.segStats[this.segStats.length - 1];
    if (!s?.closed) return false;
    return seg.duration ? s.durationSec >= seg.duration - 0.5 : s.distanceM >= seg.distance - 0.5;
  }
}
