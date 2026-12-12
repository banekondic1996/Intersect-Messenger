// Menstrual calendar maths. Everything is computed on this device from the list of marked period days (ISO dates).
export const DAY = 86400000;
export const dn = (iso) => { const [y, m, d] = iso.split('-').map(Number); return Math.floor(Date.UTC(y, m - 1, d) / DAY); };
export const iso = (n) => new Date(n * DAY).toISOString().slice(0, 10);
export const todayN = () => { const t = new Date(); return Math.floor(Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()) / DAY); };

export const EMOJIS = ['🩸', '😠', '🙄', '🥰', '🫣', '🫠', '🥺', '😥', '😐', '😮‍💨'];
export const EMOJI_RE = new RegExp('\\s*(?:' + EMOJIS.map((e) => e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')$', 'u');

// Mood emoji from where the day sits in a medically-timed cycle (ovulation ~14 days before the next period, luteal phase ~14 days):
// PMS (last 4 days before the next period) 😠 · first 2 days after the period 🙄 · rest of follicular phase 🫣 → 🫠 → 🥺 (thirds)
// · ovulation window 🥰 · luteal phase after ovulation 😥 → 😐 → 😮‍💨 (thirds) · period itself 🩸.
const third = (pos, [x, y, z]) => (pos < 1 / 3 ? x : pos < 2 / 3 ? y : z);
export function emojiFor(p) {
  if (p.phase === 'mens') return '🩸';
  if (p.toNext >= 1 && p.toNext <= 4) return '😠';
  if (p.phase === 'ovu') return '🥰';
  if (p.phase === 'fol') {
    if (p.since <= 2) return '🙄';
    const fs = p.ended + 3, fe = p.ov - 2;   // remaining follicular days
    return third(fe > fs ? (p.n - fs) / (fe - fs + 1) : 0, ['🫣', '🫠', '🥺']);
  }
  const ls = p.ov + 2, le = p.next - 5;      // luteal days before PMS
  return third(le > ls ? Math.max(0, Math.min(0.99, (p.n - ls) / (le - ls + 1))) : 0, ['😥', '😐', '😮‍💨']);
}

// days: array of ISO strings marked as period days
export function model(days) {
  const set = [...new Set(days)].map(dn).sort((a, b) => a - b);
  const runs = [];
  for (const d of set) { const r = runs[runs.length - 1]; if (r && d === r.end + 1) r.end = d; else runs.push({ start: d, end: d }); }
  const gaps = []; for (let i = 1; i < runs.length; i++) gaps.push(runs[i].start - runs[i - 1].start);
  const good = gaps.filter((g) => g >= 18 && g <= 60).slice(-6);
  const cycle = good.length ? Math.round(good.reduce((a, b) => a + b, 0) / good.length) : 28;
  const lens = runs.map((r) => r.end - r.start + 1).filter((l) => l >= 1 && l <= 10).slice(-6);
  const plen = lens.length ? Math.round(lens.reduce((a, b) => a + b, 0) / lens.length) : 5;
  return { set: new Set(set), runs, cycle, plen };
}

// phase for one day: { phase: 'mens'|'fol'|'ovu'|'lut', pred, cycleDay, since, toNext, next } or null (before the first entry)
export function phaseOf(m, n) {
  if (!m.runs.length || n < m.runs[0].start) return null;
  let i = m.runs.length - 1;
  for (let k = 0; k < m.runs.length; k++) if (m.runs[k + 1] === undefined || n < m.runs[k + 1].start) { i = k; break; }
  let s = m.runs[i].start, e = m.runs[i].end, pred = false;
  let nxt = m.runs[i + 1] ? m.runs[i + 1].start : s + m.cycle;
  while (n >= nxt) { s = nxt; pred = true; e = s + m.plen - 1; nxt = s + m.cycle; }   // beyond the last entry: predicted cycles
  if (!pred && !m.runs[i + 1] && n >= nxt) pred = true;
  const predicted = pred || !m.runs[i + 1] && n > e;                                   // after the last marked period everything is a forecast
  // Medical timing: ovulation about 14 days before the next period (fertile window = ovulation day ±1), follicular phase from the end
  // of the period to the ovulation window, luteal phase from ovulation to the next period.
  const ov = nxt - 14;
  let phase;
  if (n <= e && (m.set.has(n) || pred)) phase = 'mens';
  else if (n <= e) phase = 'fol';
  else if (n >= Math.max(ov - 1, e + 1) && n <= ov + 1) phase = 'ovu';
  else if (n < Math.max(ov - 1, e + 1)) phase = 'fol';
  else phase = 'lut';
  return { phase, pred: predicted && phase !== 'mens' || (phase === 'mens' && pred), cycleDay: n - s + 1, since: n - e, toNext: nxt - n, next: nxt, ended: e, ov, n };
}

export const PHASES = { mens: 'Menstruation', fol: 'Follicular', ovu: 'Ovulation', lut: 'Luteal' };

export function stateFor(m, n) {
  const p = phaseOf(m, n);
  if (!p) return null;
  const emoji = emojiFor(p);
  return { ...p, emoji, label: PHASES[p.phase] };
}
