// Photo editor for stories: crop, rotate, movable text and freehand drawing. editImage(file) resolves to a JPEG Blob, or null if cancelled.
import { h, ic } from './ui.js';

let cur = null;
export const editorActive = () => !!cur;
export const editorCancel = () => { if (cur) cur.cancel(); return !!cur; };

const COLORS = ['#ffffff', '#111111', '#ff3b30', '#ff9500', '#ffd60a', '#34c759', '#0a84ff', '#bf5af2'];
const MAXSIDE = 1920;

function loadImage(file) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file), im = new Image();
    im.onload = () => { URL.revokeObjectURL(url); res(im); };
    im.onerror = () => { URL.revokeObjectURL(url); rej(new Error('bad image')); };
    im.src = url;
  });
}
const mk = (w, hh) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(hh)); return c; };

export async function editImage(file, { label = 'Post', step = '' } = {}) {
  if (cur) cur.cancel();
  let im;
  try { im = await loadImage(file); } catch { return file; }   // not decodable here: post as it is
  const k = Math.min(1, MAXSIDE / Math.max(im.naturalWidth, im.naturalHeight));
  let base = mk(im.naturalWidth * k, im.naturalHeight * k);
  base.getContext('2d').drawImage(im, 0, 0, base.width, base.height);

  let strokes = [], texts = [], sel = null, mode = 'view', color = '#ffffff', brush = 0.012, crop = null, scale = 1, drag = null;
  const cv = h('canvas', { class: 'se-canvas' });
  const ctx = cv.getContext('2d');
  const stage = h('div', { class: 'se-stage' }, cv);
  const bar = h('div', { class: 'se-bar' }), tools = h('div', { class: 'se-tools' }), opts = h('div', { class: 'se-opts' });
  const root = h('div', { class: 'story-edit' }, bar, stage, opts, tools);
  document.body.append(root);

  const fontPx = (t) => t.size * base.width;
  const setFont = (c, t, sc) => { c.font = `700 ${fontPx(t) * sc}px system-ui, -apple-system, "Segoe UI", sans-serif`; c.textBaseline = 'middle'; c.textAlign = 'center'; };
  const drawStroke = (c, s, sc) => {
    c.strokeStyle = s.color; c.lineCap = 'round'; c.lineJoin = 'round'; c.lineWidth = Math.max(1, s.size * base.width * sc);
    c.beginPath(); s.pts.forEach(([x, y], i) => (i ? c.lineTo(x * sc, y * sc) : c.moveTo(x * sc, y * sc)));
    if (s.pts.length === 1) c.lineTo(s.pts[0][0] * sc + 0.1, s.pts[0][1] * sc); c.stroke();
  };
  const drawText = (c, t, sc) => {
    setFont(c, t, sc); c.lineWidth = fontPx(t) * sc * 0.12; c.strokeStyle = t.color === '#111111' || t.color === '#ffffff' ? (t.color === '#ffffff' ? 'rgba(0,0,0,.55)' : 'rgba(255,255,255,.6)') : 'rgba(0,0,0,.45)'; c.lineJoin = 'round';
    c.strokeText(t.text, t.x * sc, t.y * sc); c.fillStyle = t.color; c.fillText(t.text, t.x * sc, t.y * sc);
  };
  const bbox = (t) => { setFont(ctx, t, scale); const w = ctx.measureText(t.text).width / scale, hh = fontPx(t) * 1.2; return { x: t.x - w / 2, y: t.y - hh / 2, w, h: hh }; };
  function fit() {
    const r = stage.getBoundingClientRect(); if (!r.width || !r.height) return;
    scale = Math.min((r.width - 8) / base.width, (r.height - 8) / base.height);
    cv.width = Math.round(base.width * scale); cv.height = Math.round(base.height * scale);
    cv.style.width = cv.width + 'px'; cv.style.height = cv.height + 'px';
  }
  function render() {
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.drawImage(base, 0, 0, cv.width, cv.height);
    strokes.forEach((s) => drawStroke(ctx, s, scale));
    texts.forEach((t) => drawText(ctx, t, scale));
    if (sel && mode !== 'crop') { const b = bbox(sel); ctx.save(); ctx.strokeStyle = '#fff'; ctx.setLineDash([6, 4]); ctx.lineWidth = 1.5; ctx.strokeRect((b.x - 6) * scale, (b.y - 4) * scale, (b.w + 12) * scale, (b.h + 8) * scale); ctx.restore(); }
    if (crop) {
      const c = crop; ctx.save(); ctx.fillStyle = 'rgba(0,0,0,.55)';
      ctx.fillRect(0, 0, cv.width, c.y * scale); ctx.fillRect(0, (c.y + c.h) * scale, cv.width, cv.height - (c.y + c.h) * scale);
      ctx.fillRect(0, c.y * scale, c.x * scale, c.h * scale); ctx.fillRect((c.x + c.w) * scale, c.y * scale, cv.width - (c.x + c.w) * scale, c.h * scale);
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.strokeRect(c.x * scale, c.y * scale, c.w * scale, c.h * scale);
      ctx.fillStyle = '#fff'; for (const [px, py] of [[c.x, c.y], [c.x + c.w, c.y], [c.x, c.y + c.h], [c.x + c.w, c.y + c.h]]) ctx.fillRect(px * scale - 8, py * scale - 8, 16, 16);
      ctx.restore();
    }
  }
  const pos = (e) => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) / scale, (e.clientY - r.top) / scale]; };

  // --- operations
  function rotate() {
    const W = base.width, H = base.height, n = mk(H, W), c = n.getContext('2d');
    c.translate(H, 0); c.rotate(Math.PI / 2); c.drawImage(base, 0, 0); base = n;
    const mp = ([x, y]) => [H - y, x];
    strokes.forEach((s) => { s.pts = s.pts.map(mp); }); texts.forEach((t) => { const p = mp([t.x, t.y]); t.x = p[0]; t.y = p[1]; });
    fit(); render();
  }
  function startCrop() { mode = 'crop'; crop = { x: base.width * 0.08, y: base.height * 0.08, w: base.width * 0.84, h: base.height * 0.84 }; sel = null; ui(); render(); }
  function applyCrop() {
    const c = crop, n = mk(c.w, c.h), g = n.getContext('2d');
    g.drawImage(base, c.x, c.y, c.w, c.h, 0, 0, n.width, n.height);
    strokes.forEach((s) => { s.pts = s.pts.map(([x, y]) => [x - c.x, y - c.y]); }); texts.forEach((t) => { t.x -= c.x; t.y -= c.y; });
    base = n; crop = null; mode = 'view'; fit(); ui(); render();
  }
  function addText() {
    const t = { text: 'Text', x: base.width / 2, y: base.height / 2, size: 0.07, color }; texts.push(t); sel = t; mode = 'text'; ui(); render();
    setTimeout(() => { const i = opts.querySelector('input[type=text]'); if (i) { i.focus(); i.select(); } }, 50);
  }
  function undo() { if (mode === 'draw' && strokes.length) strokes.pop(); else if (texts.length) { const t = texts.pop(); if (sel === t) sel = null; } else strokes.pop(); ui(); render(); }

  // --- pointer handling
  cv.addEventListener('pointerdown', (e) => {
    cv.setPointerCapture && cv.setPointerCapture(e.pointerId);
    const [x, y] = pos(e);
    if (mode === 'crop') {
      const c = crop, r = 28 / scale;
      const near = (px, py) => Math.abs(x - px) < r && Math.abs(y - py) < r;
      const corner = near(c.x, c.y) ? 'tl' : near(c.x + c.w, c.y) ? 'tr' : near(c.x, c.y + c.h) ? 'bl' : near(c.x + c.w, c.y + c.h) ? 'br' : null;
      drag = corner ? { kind: 'corner', corner } : x > c.x && x < c.x + c.w && y > c.y && y < c.y + c.h ? { kind: 'move', dx: x - c.x, dy: y - c.y } : null;
      return;
    }
    if (mode === 'draw') { const s = { color, size: brush, pts: [[x, y]] }; strokes.push(s); drag = { kind: 'draw', s }; render(); return; }
    // text: pick the one under the finger (last on top)
    for (let i = texts.length - 1; i >= 0; i--) { const b = bbox(texts[i]); if (x > b.x - 12 && x < b.x + b.w + 12 && y > b.y - 10 && y < b.y + b.h + 10) { sel = texts[i]; mode = 'text'; drag = { kind: 'text', dx: x - sel.x, dy: y - sel.y }; ui(); render(); return; } }
    if (sel) { sel = null; if (mode === 'text') mode = 'view'; ui(); render(); }
  });
  cv.addEventListener('pointermove', (e) => {
    if (!drag) return; const [x, y] = pos(e);
    if (drag.kind === 'draw') { drag.s.pts.push([x, y]); render(); }
    else if (drag.kind === 'text') { sel.x = Math.max(0, Math.min(base.width, x - drag.dx)); sel.y = Math.max(0, Math.min(base.height, y - drag.dy)); render(); }
    else if (drag.kind === 'move') { crop.x = Math.max(0, Math.min(base.width - crop.w, x - drag.dx)); crop.y = Math.max(0, Math.min(base.height - crop.h, y - drag.dy)); render(); }
    else if (drag.kind === 'corner') {
      const c = crop, min = 40, X = Math.max(0, Math.min(base.width, x)), Y = Math.max(0, Math.min(base.height, y));
      let x0 = c.x, y0 = c.y, x1 = c.x + c.w, y1 = c.y + c.h;
      if (drag.corner[1] === 'l') x0 = Math.min(X, x1 - min); else x1 = Math.max(X, x0 + min);
      if (drag.corner[0] === 't') y0 = Math.min(Y, y1 - min); else y1 = Math.max(Y, y0 + min);
      crop = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }; render();
    }
  });
  const up = () => { drag = null; };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);

  // --- toolbar
  const btn = (icon, label, fn, on) => h('button', { type: 'button', class: 'se-btn' + (on ? ' on' : ''), onclick: fn }, h('span', { html: icon || '' }), label);
  const swatches = () => h('div', { class: 'se-colors' }, COLORS.map((c) => h('button', { type: 'button', class: 'se-sw' + (c === color ? ' on' : ''), style: { background: c }, 'aria-label': 'Colour', onclick: () => { color = c; if (sel && mode === 'text') sel.color = c; ui(); render(); } })));
  function ui() {
    bar.replaceChildren(
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Cancel', html: ic.close, onclick: () => finish(null) }),
      h('div', { class: 'se-title' }, step),
      mode === 'crop'
        ? h('div', { class: 'row-flex', style: { gap: '8px' } }, h('button', { type: 'button', class: 'btn', style: { background: 'rgba(255,255,255,.18)', color: '#fff', boxShadow: 'none' }, onclick: () => { crop = null; mode = 'view'; ui(); render(); } }, 'Cancel crop'), h('button', { type: 'button', class: 'btn', onclick: applyCrop }, 'Apply'))
        : h('button', { type: 'button', class: 'btn', onclick: () => finish('ok') }, label));
    if (mode === 'crop') { tools.replaceChildren(h('div', { class: 'muted', style: { color: '#fff', opacity: .8 } }, 'Drag the corners or the frame')); opts.replaceChildren(); return; }
    tools.replaceChildren(
      btn(ic.edit, 'Crop', startCrop), btn('', '⟳ Rotate', rotate), btn('', 'T Text', addText, mode === 'text'),
      btn(ic.edit, 'Draw', () => { mode = mode === 'draw' ? 'view' : 'draw'; sel = null; ui(); render(); }, mode === 'draw'),
      btn('', '↶ Undo', undo));
    if (mode === 'draw') opts.replaceChildren(swatches(), h('input', { type: 'range', min: 4, max: 40, value: Math.round(brush * 1000), 'aria-label': 'Brush size', oninput: (e) => { brush = Number(e.target.value) / 1000; } }));
    else if (sel) opts.replaceChildren(
      h('input', { type: 'text', class: 'input se-text', value: sel.text, maxlength: 80, oninput: (e) => { sel.text = e.target.value || ' '; render(); } }),
      swatches(),
      h('div', { class: 'row-flex', style: { gap: '8px' } }, h('input', { type: 'range', min: 3, max: 18, value: Math.round(sel.size * 100), 'aria-label': 'Text size', style: { flex: 1 }, oninput: (e) => { sel.size = Number(e.target.value) / 100; render(); } }),
        h('button', { type: 'button', class: 'btn danger', onclick: () => { texts = texts.filter((t) => t !== sel); sel = null; mode = 'view'; ui(); render(); } }, 'Delete')));
    else opts.replaceChildren(h('div', { class: 'muted', style: { color: '#fff', opacity: .7, textAlign: 'center' } }, texts.length ? 'Drag a text to move it, tap it to edit' : ''));
  }

  const onResize = () => { fit(); render(); };
  window.addEventListener('resize', onResize);
  let done = null;
  const result = new Promise((r) => { done = r; });
  function finish(how) {
    if (!cur) return;
    window.removeEventListener('resize', onResize); root.remove(); cur = null;
    if (how !== 'ok') return done(null);
    const out = mk(base.width, base.height), g = out.getContext('2d');
    g.drawImage(base, 0, 0); strokes.forEach((s) => drawStroke(g, s, 1)); texts.forEach((t) => drawText(g, t, 1));
    out.toBlob((b) => done(b), 'image/jpeg', 0.9);
  }
  cur = { cancel: () => finish(null) };
  fit(); ui(); render();
  requestAnimationFrame(() => { fit(); render(); });
  return result;
}
