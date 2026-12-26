// Media helpers: client-side compression, size limits, voice recording.
export const LIMITS = {
  photo: 2.5 * 1024 * 1024,
  video: 35 * 1024 * 1024,
  file: 10 * 1024 * 1024,
  voice: 10 * 1024 * 1024,
  voiceMaxSec: 300,
};

export const fmtSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');

function toBlob(canvas, type, q) {
  return new Promise((r) => canvas.toBlob(r, type, q));
}

// Resize + recompress until the photo is under the 2.5 MB cap. GIFs are passed through (animation would be lost).
export async function compressImage(file, maxDimension = 1600, quality = 0.82) {
  if (!file.type.startsWith('image/') || file.type === 'image/gif') return { blob: file, w: 0, h: 0 };
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  let dim = maxDimension, q = quality, blob, w, h;
  for (let i = 0; i < 6; i++) {
    w = bitmap.width; h = bitmap.height;
    if (w > dim || h > dim) {
      if (w > h) { h = Math.round((h * dim) / w); w = dim; } else { w = Math.round((w * dim) / h); h = dim; }
    }
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(bitmap, 0, 0, w, h);
    blob = await toBlob(c, 'image/jpeg', q);
    if (blob && blob.size <= LIMITS.photo) break;
    q = Math.max(0.5, q - 0.1);
    dim = Math.round(dim * 0.8);
  }
  bitmap.close();
  if (!blob || blob.size > LIMITS.photo) throw new Error('too_big');
  return { blob: new File([blob], 'photo.jpg', { type: 'image/jpeg' }), w, h };
}

// Avatar: square crop, 256px, small JPEG data URL (stored in D1)
export async function makeAvatar(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const s = Math.min(bmp.width, bmp.height);
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  c.getContext('2d').drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, 0, 0, 256, 256);
  bmp.close();
  let q = 0.85, out;
  do { out = c.toDataURL('image/jpeg', q); q -= 0.1; } while (out.length > 60000 && q > 0.3);
  return out;
}

export async function videoMeta(file) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    v.onloadedmetadata = () => { resolve({ w: v.videoWidth, h: v.videoHeight, dur: v.duration }); URL.revokeObjectURL(v.src); };
    v.onerror = () => resolve({ w: 0, h: 0, dur: 0 });
    v.src = URL.createObjectURL(file);
  });
}

export function pickRecorderMime() {
  const c = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
  return c.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}

// Pitch shifter (delay-line "jungle" technique): two crossfading delay taps whose delay ramps up or down.
// mult is a playback-rate offset: +0.5 = 1.5x higher, -0.5 = 0.5x (an octave lower).
function makePitchShifter(ctx) {
  const DELAY = 0.1, FADE = 0.05, BUF = 0.1, sr = ctx.sampleRate;
  const mk = (fn) => { const l1 = Math.floor(BUF * sr), l2 = Math.floor((BUF - 2 * FADE) * sr), b = ctx.createBuffer(1, l1 + l2, sr), p = b.getChannelData(0); for (let i = 0; i < l1 + l2; i++) p[i] = i < l1 ? fn(i, l1) : 0; return b; };
  const fadeLen = Math.floor(FADE * sr);
  const fadeBuf = mk((i, l1) => (i < fadeLen ? Math.sqrt(i / fadeLen) : i >= l1 - fadeLen ? Math.sqrt(1 - (i - (l1 - fadeLen)) / fadeLen) : 1));
  const downBuf = mk((i, l1) => i / l1), upBuf = mk((i, l1) => (l1 - i) / l1);
  const src = (b) => { const n = ctx.createBufferSource(); n.buffer = b; n.loop = true; return n; };
  const input = ctx.createGain(), output = ctx.createGain();
  const mods = [src(downBuf), src(downBuf), src(upBuf), src(upBuf)], gains = mods.map(() => ctx.createGain());
  const d1 = ctx.createDelay(1), d2 = ctx.createDelay(1);
  mods.forEach((m, i) => { m.connect(gains[i]); gains[i].connect(i % 2 ? d2.delayTime : d1.delayTime); gains[i].gain.value = 0; });
  const f1 = src(fadeBuf), f2 = src(fadeBuf), m1 = ctx.createGain(), m2 = ctx.createGain();
  m1.gain.value = 0; m2.gain.value = 0; f1.connect(m1.gain); f2.connect(m2.gain);
  input.connect(d1); input.connect(d2); d1.connect(m1); d2.connect(m2); m1.connect(output); m2.connect(output);
  const t = ctx.currentTime + 0.05, t2 = t + BUF - FADE;
  mods[0].start(t); mods[1].start(t2); mods[2].start(t); mods[3].start(t2); f1.start(t); f2.start(t2);
  const setPitch = (m) => {
    const up = m > 0, a = Math.abs(m);
    gains[0].gain.value = gains[1].gain.value = up ? 0 : 0.5 * DELAY * a * 2;
    gains[2].gain.value = gains[3].gain.value = up ? 0.5 * DELAY * a * 2 : 0;
    d1.delayTime.value = d2.delayTime.value = 0;
  };
  setPitch(0);
  return { input, output, setPitch };
}

// Microphone processing: gain (+ soft compressor so peaks don't clip) and optional pitch shift.
// Async because the AudioContext must really be running; if the browser keeps it suspended the processed stream would be
// silent, so in that case we fall back to the untouched microphone stream (a quiet-but-working call beats a dead one).
export async function boostAudio(stream, gain, pitch = 0, live = false) {
  const plain = { stream, ctx: null, note: 'raw', close() {} };
  const AC = window.AudioContext || window.webkitAudioContext;
  const shift = Math.abs(pitch) >= 0.02;
  if (!AC || !(live || gain > 1.01 || shift) || !stream.getAudioTracks().length) return plain;
  let ctx;
  try { ctx = new AC({ latencyHint: 'interactive' }); } catch { return plain; }
  try { if (ctx.state !== 'running') await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 800))]); } catch {}
  if (ctx.state !== 'running') { try { ctx.close(); } catch {} return { ...plain, note: 'ctx-' + ctx.state }; }
  try {
    const src = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    const g = ctx.createGain(); g.gain.value = Math.min(4, Math.max(0.1, gain));
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -12; comp.knee.value = 12; comp.ratio.value = 6; comp.attack.value = 0.003; comp.release.value = 0.2;
    const dest = ctx.createMediaStreamDestination();
    let ps = null, shifted = false;
    const route = (p) => { // pitch shifter is only in the path while it is needed (keeps the voice clean at 0)
      const on = Math.abs(p) >= 0.02;
      if (on && !ps) ps = makePitchShifter(ctx);
      if (on) ps.setPitch(Math.max(-0.5, Math.min(0.5, p)));
      if (on === shifted) return;
      try { src.disconnect(); } catch {} if (ps && shifted) { try { ps.output.disconnect(); } catch {} }
      if (on) { src.connect(ps.input); ps.output.connect(g); } else src.connect(g);
      shifted = on;
    };
    src.connect(g); // default path; route() re-patches it when the pitch shifter is needed (without this a pitch of 0 left the stream silent)
    route(shift ? pitch : 0);
    const trim = ctx.createGain(); trim.gain.value = 0.5; // the compressor adds make-up gain of its own; trim it so loud voices don't clip
    g.connect(comp); comp.connect(trim); trim.connect(dest);
    return { stream: new MediaStream([...dest.stream.getAudioTracks(), ...stream.getVideoTracks()]), ctx, note: 'boost', close() { try { ctx.close(); } catch {} },
      setGain(v) { g.gain.value = Math.min(4, Math.max(0.1, v)); }, setPitch: route };
  } catch { try { ctx.close(); } catch {} return { ...plain, note: 'ctx-error' }; }
}

export class VoiceRecorder {
  async start(gain = 1, pitch = 0) {
    this.raw = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false } });
    this.boost = await boostAudio(this.raw, gain, pitch);
    this.stream = this.boost.stream;
    this.mime = pickRecorderMime();
    this.rec = new MediaRecorder(this.stream, this.mime ? { mimeType: this.mime } : undefined);
    this.chunks = [];
    this.rec.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
    this.t0 = Date.now();
    this.rec.start(250);
  }
  get seconds() { return (Date.now() - this.t0) / 1000; }
  stop() {
    return new Promise((resolve) => {
      const dur = this.seconds;
      this.rec.onstop = () => {
        this.raw.getTracks().forEach((t) => t.stop()); this.boost.close();
        const type = this.rec.mimeType || this.mime || 'audio/webm';
        resolve({ blob: new Blob(this.chunks, { type }), dur, mime: type.split(';')[0] });
      };
      this.rec.stop();
    });
  }
  cancel() {
    try { this.rec.onstop = null; this.rec.stop(); } catch {}
    this.raw && this.raw.getTracks().forEach((t) => t.stop());
    this.boost && this.boost.close();
  }
}

// KLIPY responses: be tolerant about shape. Walk the item and pick the best animated URL + size.
export function klipyPick(item) {
  const found = [];
  (function walk(o, path) {
    if (!o || typeof o !== 'object') return;
    if (typeof o.url === 'string' && /^https:\/\//.test(o.url)) found.push({ url: o.url, w: o.width || 0, h: o.height || 0, path });
    for (const k in o) walk(o[k], path + '/' + k);
  })(item.file || item.files || item, '');
  const score = (f) => {
    let s = 0;
    if (/gif/i.test(f.path) || /\.gif(\?|$)/i.test(f.url)) s += 4;
    else if (/webp/i.test(f.path) || /\.webp(\?|$)/i.test(f.url)) s += 3;
    if (/mp4|webm/i.test(f.path) || /\.(mp4|webm)(\?|$)/i.test(f.url)) s -= 10;
    if (/\/(md|sm)\b/i.test(f.path)) s += 2;
    if (/\/(hd|xl)\b/i.test(f.path)) s -= 1;
    return s;
  };
  found.sort((a, b) => score(b) - score(a));
  const best = found[0];
  const thumb = found.find((f) => /\/(xs|sm)\b/i.test(f.path) && score(f) > -5) || best;
  return best ? { url: best.url, w: best.w, h: best.h, thumb: thumb.url, title: item.title || '' } : null;
}

// Only ever load GIF/sticker URLs from KLIPY's CDN, even if a peer sends something else.
export function isKlipyUrl(u) {
  try { const x = new URL(u); return x.protocol === 'https:' && (x.hostname === 'klipy.com' || x.hostname.endsWith('.klipy.com') || x.hostname.endsWith('.klipy.co')); }
  catch { return false; }
}

// ---- "Send text as image": render the typed text to a bitmap (WebP when the browser can encode it, else JPEG) ----
function shade(hex, f) {
  const n = parseInt(hex.slice(1), 16);
  const c = (v) => Math.max(0, Math.min(255, Math.round(v * f)));
  return `rgb(${c((n >> 16) & 255)}, ${c((n >> 8) & 255)}, ${c(n & 255)})`;
}
export async function renderTextImage(text, accent = '#7b8cff') {
  const DPR = 2, MAXW = 300, PAD = 16, LH = 23;
  const font = '17px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, system-ui, sans-serif';
  const probe = document.createElement('canvas').getContext('2d');
  probe.font = font;
  const lines = [];
  for (const para of text.slice(0, 4000).split('\n')) {
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      if (!word) continue;
      if (probe.measureText(line + word).width <= MAXW) { line += word; continue; }
      if (line.trim()) { lines.push(line.trimEnd()); line = ''; }
      let w = word.trimStart();
      while (probe.measureText(w).width > MAXW) { // break very long words by character
        let i = w.length;
        while (i > 1 && probe.measureText(w.slice(0, i)).width > MAXW) i--;
        lines.push(w.slice(0, i)); w = w.slice(i);
      }
      line = w;
    }
    lines.push(line.trimEnd());
  }
  const shown = lines.slice(0, 150);
  const width = Math.ceil(Math.min(MAXW, Math.max(60, ...shown.map((l) => probe.measureText(l).width)))) + PAD * 2;
  const height = shown.length * LH + PAD * 2 - 4;
  const c = document.createElement('canvas');
  c.width = width * DPR; c.height = height * DPR;
  const ctx = c.getContext('2d');
  ctx.scale(DPR, DPR);
  const g = ctx.createLinearGradient(0, 0, width, height);
  g.addColorStop(0, accent); g.addColorStop(1, shade(accent, 0.62));
  ctx.fillStyle = g; ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#fff'; ctx.font = font; ctx.textBaseline = 'top';
  shown.forEach((l, i) => ctx.fillText(l, PAD, PAD - 2 + i * LH));
  let blob = await toBlob(c, 'image/webp', 0.88);
  if (!blob || blob.type !== 'image/webp') blob = await toBlob(c, 'image/jpeg', 0.9); // Safari can't encode WebP
  return { blob, w: width * DPR, h: height * DPR, ext: blob.type === 'image/webp' ? 'webp' : 'jpg' };
}

// ---- location ----
export function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('unsupported'));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: +p.coords.latitude.toFixed(5), lon: +p.coords.longitude.toFixed(5), acc: Math.round(p.coords.accuracy || 0) }),
      (e) => reject(e), { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
  });
}
export function osmTile(lat, lon, z = 15) {
  const n = 2 ** z, x = ((lon + 180) / 360) * n, r = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
  return { z, tx: Math.floor(x), ty: Math.floor(y), fx: x - Math.floor(x), fy: y - Math.floor(y) };
}
