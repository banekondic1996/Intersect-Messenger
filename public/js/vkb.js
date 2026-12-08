// Private on-screen keyboard (pure HTML/CSS/JS). When enabled, text fields are switched to inputmode="none" so the
// system keyboard (and its predictive text / cloud learning / third-party keyboards) never sees what you type.
import { h } from './ui.js';

const TYPES = new Set(['text', 'password', 'search', '']);
const ATTRS = ['inputmode', 'autocomplete', 'autocorrect', 'autocapitalize', 'spellcheck'];
const SYM1 = ['1234567890', '-/:;()€&@"', ".,?!'"];
const SYM2 = ['[]{}#%^*+=', '_\\|~<>$£¥•', ".,?!'"];
const LAYOUTS = {
  us: ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'],
  sr: ['qwertzuiopšđ', 'asdfghjklčćž', 'yxcvbnm'],      // Serbian Latin (QWERTZ)
  cy: ['љњертзуиопшђ', 'асдфгхјклчћж', 'ѕџцвбнм'],      // Serbian Cyrillic
};

let cfg = { vkb: false, layout: 'us' };
let el = null, active = null, mode = 'abc', shift = false, caps = false, lastShift = 0, letters = LAYOUTS.us, observer = null;

const isField = (n) => n && n.nodeType === 1 && ((n.tagName === 'INPUT' && TYPES.has((n.getAttribute('type') || '').toLowerCase())) || n.tagName === 'TEXTAREA');

function tag(n) {
  if (!isField(n) || n.dataset.vk) return;
  n.dataset.vkOrig = JSON.stringify(ATTRS.map((a) => n.getAttribute(a)));
  n.dataset.vk = '1';
  n.setAttribute('inputmode', 'none');
  n.setAttribute('autocomplete', 'off');
  n.setAttribute('autocorrect', 'off');
  n.setAttribute('autocapitalize', 'none');
  n.setAttribute('spellcheck', 'false');
}
function untag(n) {
  if (!n.dataset.vk) return;
  const orig = JSON.parse(n.dataset.vkOrig || '[]');
  ATTRS.forEach((a, i) => (orig[i] == null ? n.removeAttribute(a) : n.setAttribute(a, orig[i])));
  delete n.dataset.vk; delete n.dataset.vkOrig;
}

export function applyVkb(c) {
  cfg = { vkb: !!c.vkb, layout: LAYOUTS[c.vkbLayout] ? c.vkbLayout : 'us' };
  if (el && el.isConnected) { letters = LAYOUTS[cfg.layout]; render(); }
  if (cfg.vkb) {
    document.querySelectorAll('input,textarea').forEach(tag);
    if (!observer) {
      observer = new MutationObserver((muts) => {
        if (!cfg.vkb) return;
        for (const m of muts) for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          tag(n);
          n.querySelectorAll && n.querySelectorAll('input,textarea').forEach(tag);
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
  } else {
    document.querySelectorAll('[data-vk]').forEach(untag);
    hide();
  }
}

function insert(t) {
  const n = active;
  if (!n || !n.isConnected) return;
  const s = n.selectionStart ?? n.value.length, e = n.selectionEnd ?? s;
  n.setRangeText(t, s, e, 'end');
  n.dispatchEvent(new Event('input', { bubbles: true }));
}
function backspace() {
  const n = active;
  if (!n || !n.isConnected) return;
  let s = n.selectionStart ?? n.value.length;
  const e = n.selectionEnd ?? s;
  if (s === e) {
    if (s === 0) return;
    s -= Array.from(n.value.slice(0, s)).pop().length;
  }
  n.setRangeText('', s, e, 'end');
  n.dispatchEvent(new Event('input', { bubbles: true }));
}
function caret(d) {
  const n = active;
  if (!n) return;
  const p = Math.max(0, Math.min(n.value.length, (d < 0 ? n.selectionStart : n.selectionEnd) + d));
  n.setSelectionRange(p, p);
}
function enter() {
  const n = active;
  if (!n) return;
  // Synthetic keydown first: the chat composer listens for it and sends. If nobody handles it, do the default.
  const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  if (n.dispatchEvent(ev)) {
    if (n.tagName === 'TEXTAREA') insert('\n');
    else if (n.form && n.form.requestSubmit) n.form.requestSubmit();
  }
}

function key(label, onDown, { cls = '', repeat = false, html } = {}) {
  const b = h('button', { type: 'button', class: 'vk ' + cls, tabindex: '-1', 'aria-label': label });
  if (html) b.innerHTML = html; else b.textContent = label;
  let t, iv;
  const stop = () => { clearTimeout(t); clearInterval(iv); b.classList.remove('down'); };
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault(); // keep focus (and caret) in the text field
    b.classList.add('down');
    onDown();
    if (repeat) t = setTimeout(() => { iv = setInterval(onDown, 55); }, 380);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => b.addEventListener(ev, stop));
  b.addEventListener('contextmenu', (e) => e.preventDefault());
  return b;
}

function render() {
  if (!el) return;
  const upper = shift || caps;
  const src = mode === 'abc' ? letters : mode === 'sym1' ? SYM1 : SYM2;
  const row = (s, extra = []) => h('div', { class: 'vk-row' }, ...Array.from(s).map((c) => key(mode === 'abc' && upper ? c.toUpperCase() : c, () => {
    insert(mode === 'abc' && upper ? c.toUpperCase() : c);
    if (shift && !caps) { shift = false; render(); }
  })), ...extra);

  const r3 = mode === 'abc'
    ? h('div', { class: 'vk-row' },
        key('Shift', () => { const now = Date.now(); caps = now - lastShift < 350 ? !caps : false; shift = caps ? false : !shift; lastShift = now; render(); }, { cls: 'fn wide' + (shift || caps ? ' on' : ''), html: caps ? '⇪' : '⇧' }),
        ...Array.from(src[2]).map((c) => key(upper ? c.toUpperCase() : c, () => { insert(upper ? c.toUpperCase() : c); if (shift && !caps) { shift = false; render(); } })),
        key('Backspace', backspace, { cls: 'fn wide', repeat: true, html: '⌫' }))
    : h('div', { class: 'vk-row' },
        key(mode === 'sym1' ? '#+=' : '123', () => { mode = mode === 'sym1' ? 'sym2' : 'sym1'; render(); }, { cls: 'fn wide' }),
        ...Array.from(src[2]).map((c) => key(c, () => insert(c))),
        key('Backspace', backspace, { cls: 'fn wide', repeat: true, html: '⌫' }));

  el.replaceChildren(
    row(src[0]),
    h('div', { class: 'vk-row' + (mode !== 'abc' || cfg.layout === 'us' ? ' pad' : '') }, ...Array.from(src[1]).map((c) => key(mode === 'abc' && upper ? c.toUpperCase() : c, () => { insert(mode === 'abc' && upper ? c.toUpperCase() : c); if (shift && !caps) { shift = false; render(); } }))),
    r3,
    h('div', { class: 'vk-row' },
      key(mode === 'abc' ? '123' : 'ABC', () => { mode = mode === 'abc' ? 'sym1' : 'abc'; render(); }, { cls: 'fn wide' }),
      key('Left', () => caret(-1), { cls: 'fn', html: '◀', repeat: true }),
      key('Space', () => insert(' '), { cls: 'space', html: '&nbsp;' }),
      key('Right', () => caret(1), { cls: 'fn', html: '▶', repeat: true }),
      key('.', () => insert('.'), {}),
      key('Enter', enter, { cls: 'fn wide go', html: '⏎' })));
  measure();
}

function measure() {
  requestAnimationFrame(() => document.documentElement.style.setProperty('--kb', (el && el.isConnected ? el.offsetHeight : 0) + 'px'));
}

function show() {
  if (!el) {
    el = h('div', { class: 'vkb', role: 'application', 'aria-label': 'Private keyboard' });
    el.addEventListener('pointerdown', (e) => e.preventDefault());
  }
  if (!el.isConnected) {
    mode = 'abc'; shift = false; caps = false;
    letters = LAYOUTS[cfg.layout];
    document.body.append(el);
    document.body.classList.add('vkb-open');
    render();
  }
  setTimeout(() => active && active.scrollIntoView && active.scrollIntoView({ block: 'nearest' }), 60);
}
function hide() {
  if (el) el.remove();
  document.body.classList.remove('vkb-open');
  document.documentElement.style.setProperty('--kb', '0px');
}

document.addEventListener('focusin', (e) => {
  const n = e.target;
  if (!cfg.vkb || !isField(n)) return;
  if (!n.dataset.vk) { tag(n); n.blur(); n.focus({ preventScroll: true }); return; } // re-focus so the OS keyboard stays away
  active = n;
  show();
});
document.addEventListener('focusout', () => {
  if (!cfg.vkb) return;
  setTimeout(() => { if (!isField(document.activeElement)) hide(); }, 150);
});

export const keyboardOpen = () => document.body.classList.contains('vkb-open') || isField(document.activeElement);
export function hideKeyboard() {
  const f = document.activeElement;
  if (f && isField(f)) f.blur();
  hide();
}
// Coming back from another app (Viber, ...) the phone may re-open its own keyboard for the field that was focused.
// Drop focus (which closes it) and hide ours; tapping the field again then opens only the private keyboard.
export function resetKeyboardFocus() {
  if (!cfg.vkb) return;
  const drop = () => { const f = document.activeElement; if (f && f.dataset && f.dataset.vk) { f.blur(); hide(); } };
  drop(); setTimeout(drop, 120); setTimeout(drop, 400);
}

// While the private keyboard is up, tapping anything except the chat background (or another input) must not take the
// focus away from the text field — so the emoji window, buttons and menus work without the keyboard closing.
// A tap on the chat while the attach menu / emoji drawer is open only closes that panel; the keyboard stays until the next tap.
document.addEventListener('pointerdown', (e) => {
  const t = e.target, f = document.activeElement;
  if (t && t.closest && t.closest('.msgs') && f && isField(f) && document.querySelector('.menu.open, .drawer.open')) e.preventDefault();
}, true);
document.addEventListener('pointerdown', (e) => {
  if (!cfg.vkb) return;
  const f = document.activeElement;
  if (!f || !f.dataset || !f.dataset.vk) return;
  const t = e.target;
  if (!t || !t.closest || t.closest('input, textarea, select, label, [contenteditable], .msgs, .vkb')) return;
  e.preventDefault();
}, true);
