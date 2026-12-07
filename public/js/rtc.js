// WebRTC: 1:1 voice/video calls and direct (peer-to-peer) file transfer.
// Signaling goes over the existing realtime WebSocket. Every SDP/ICE payload is encrypted with the chat's AES key before it
// leaves the device, so the server only relays opaque blobs (and a man-in-the-middle can't swap DTLS fingerprints).
// Media / file bytes flow device-to-device (DTLS-SRTP / SCTP); Cloudflare TURN only relays encrypted packets when a direct path fails.
import { h, ic, toast, fmtDur } from './ui.js';
import { newId, encryptJson, decryptJson } from './crypto.js';
import { boostAudio } from './media.js';

export const P2P_MAX = 200 * 1024 * 1024;
const CHUNK = 16 * 1024, SLICE = 256 * 1024, HIGH = 1 << 20, LOW = 1 << 18;
const SID_RE = /^[A-Za-z0-9_-]{8,48}$/;
const fmtSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');

export function createRtc(env) {
  const supported = !!window.RTCPeerConnection && !!navigator.mediaDevices;
  const presence = new Map();
  let cur = null;                 // active call / transfer
  let ring = null;                // incoming call / file offer that has not been answered yet
  const early = new Map();        // sid -> ICE candidates that arrived before the connection object existed
  let chain = Promise.resolve();
  let icePromise = null, iceAt = 0, wake = null;

  // ---------------------------------------------------------------- signaling
  async function sig(conv, sid, obj, echo = false) {
    const key = (await env.keys(conv))[0];
    if (!key) return false;
    return env.send({ t: 'sig', to: conv, sid, d: await encryptJson(key, obj, sid), echo });
  }
  function ice() {
    if (!icePromise || Date.now() - iceAt > 30 * 60e3) {
      iceAt = Date.now();
      icePromise = env.ice().catch(() => { iceAt = 0; return { iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] }; });
    }
    return icePromise;
  }
  async function newPc(s) {
    const { iceServers } = await ice();
    const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
    s.pc = pc; s.remoteSet = false; s.queue = early.get(s.sid) || []; early.delete(s.sid);
    pc.onicecandidate = (e) => { if (e.candidate && cur === s) sig(s.conv, s.sid, { op: 'ice', c: e.candidate.toJSON() }); };
    pc.ontrack = (e) => {
      if (!s.remoteEl) return;
      s.remoteEl.srcObject = e.streams[0] || new MediaStream([e.track]);
      s.remoteEl.play().catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (cur !== s) return;
      const st = pc.connectionState;
      if (st === 'connected') {
        clearTimeout(s.timer); clearTimeout(s.dtimer);
        if (!s.connected) {
          s.connected = true; s.t0 = Date.now();
          if (s.kind === 'call') { s.setStatus('0:00'); s.tick = setInterval(() => s.setStatus(fmtDur((Date.now() - s.t0) / 1000)), 1000); }
        }
      } else if (st === 'failed') end(s, s.kind === 'call' ? 'Connection lost' : 'Transfer failed', true);
      else if (st === 'disconnected') {
        clearTimeout(s.dtimer);
        s.dtimer = setTimeout(() => { if (cur === s && pc.connectionState !== 'connected') end(s, s.kind === 'call' ? 'Connection lost' : 'Transfer failed', true); }, 8000);
      }
    };
    return pc;
  }
  async function flush(s) {
    s.remoteSet = true;
    for (const c of s.queue.splice(0)) { try { await s.pc.addIceCandidate(c); } catch {} }
  }

  async function handle(m) {
    const { conv, sid } = m;
    if (!SID_RE.test(sid || '') || typeof m.d !== 'string') return;
    let o = null;
    for (const k of await env.keys(conv)) { try { o = await decryptJson(k, m.d, sid); break; } catch {} }
    if (!o || typeof o.op !== 'string') return;
    const mine = cur && cur.sid === sid;
    switch (o.op) {
      case 'offer':
        if (mine && cur.role === 'receiver') return acceptOffer(cur, o);
        if (cur || ring) return void sig(conv, sid, { op: 'bye', why: 'busy' });
        return incomingCall(conv, sid, o);
      case 'answer':
        if (mine && cur.pc && !cur.remoteSet && (cur.role === 'caller' || cur.role === 'sender')) { await cur.pc.setRemoteDescription({ type: 'answer', sdp: String(o.sdp) }); await flush(cur); }
        return;
      case 'ice': {
        const c = o.c;
        if (!c || typeof c !== 'object') return;
        if (mine && cur.pc) { if (cur.remoteSet) { try { await cur.pc.addIceCandidate(c); } catch {} } else cur.queue.push(c); return; }
        const q = early.get(sid) || [];
        if (q.length < 80) q.push(c);
        early.set(sid, q);
        if (early.size > 8) early.delete(early.keys().next().value);
        return;
      }
      case 'taken': if (ring && ring.sid === sid) dismissRing('Answered on another device'); return;
      case 'bye':
        if (mine) end(cur, { busy: 'They are busy', declined: 'Declined', noanswer: 'No answer' }[o.why] || (cur.kind === 'call' ? 'Call ended' : 'Transfer cancelled'), false);
        else if (ring && ring.sid === sid) dismissRing(m.echo ? null : ring.kind === 'call' ? 'Missed call' : null);
        return;
      case 'ft-offer': {
        const size = Number(o.size);
        if (cur || ring) return void sig(conv, sid, { op: 'bye', why: 'busy' });
        if (!(size > 0) || size > P2P_MAX) return void sig(conv, sid, { op: 'bye' });
        return incomingFile(conv, sid, { name: String(o.name || 'file').slice(0, 120), size, mime: String(o.mime || 'application/octet-stream').slice(0, 100) });
      }
      case 'ft-ok':
        if (mine && cur.role === 'sender' && !cur.started) { cur.started = true; clearTimeout(cur.timer); cur.timer = setTimeout(() => end(cur, 'Could not connect', true), 25000); startSend(cur); }
        return;
    }
  }

  // ---------------------------------------------------------------- calls
  // Returns the stream to send (mic possibly boosted); s.raw / s.boost are released in end().
  async function getMedia(s, video) {
    const raw = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: video ? { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    });
    s.raw = raw; s.boost = boostAudio(raw, env.micGain ? env.micGain() : 1);
    return s.boost.stream;
  }
  const permMsg = (e) => (e && (e.name === 'NotAllowedError' || e.name === 'NotFoundError') ? 'Microphone/camera not available or permission denied' : 'Could not start the call');

  async function startCall(conv, video) {
    if (!supported) return toast('Calls are not supported in this browser');
    if (cur || ring) return toast('Finish the current call or transfer first');
    if (!isOnline(conv)) return toast('They are offline. Calls need both of you online.');
    if (!(await env.keys(conv))[0]) return toast('Enter their password first');
    const s = cur = { sid: newId(), conv, kind: 'call', role: 'caller', video };
    showCall(s, 'Calling…');
    try {
      s.stream = await getMedia(s, video); s.localEl.srcObject = s.stream;
      const pc = await newPc(s);
      s.stream.getTracks().forEach((t) => pc.addTrack(t, s.stream));
      await pc.setLocalDescription(await pc.createOffer());
      await sig(conv, s.sid, { op: 'offer', video: !!video, sdp: pc.localDescription.sdp });
      s.timer = setTimeout(() => { if (cur === s && !s.connected) end(s, 'No answer', true, 'noanswer'); }, 45000);
    } catch (e) { end(s, permMsg(e), true); }
  }

  function incomingCall(conv, sid, o) {
    ring = { kind: 'call', conv, sid, o: { video: !!o.video, sdp: String(o.sdp || '') } };
    ringUI(ring, `${env.name(conv)} is calling…`, o.video ? 'Video call' : 'Voice call', acceptCall);
  }
  async function acceptCall() {
    const r = ring; if (!r) return;
    clearRing();
    const s = cur = { sid: r.sid, conv: r.conv, kind: 'call', role: 'callee', video: r.o.video };
    showCall(s, 'Connecting…');
    sig(r.conv, r.sid, { op: 'taken' }, true);
    try {
      s.stream = await getMedia(s, r.o.video); s.localEl.srcObject = s.stream;
      const pc = await newPc(s);
      s.stream.getTracks().forEach((t) => pc.addTrack(t, s.stream));
      await pc.setRemoteDescription({ type: 'offer', sdp: r.o.sdp }); await flush(s);
      await pc.setLocalDescription(await pc.createAnswer());
      await sig(r.conv, r.sid, { op: 'answer', sdp: pc.localDescription.sdp });
      s.timer = setTimeout(() => { if (cur === s && !s.connected) end(s, 'Could not connect', true); }, 25000);
    } catch (e) { end(s, permMsg(e), true); }
  }

  // ---------------------------------------------------------------- direct file transfer
  async function sendFile(conv, file) {
    if (!supported) return toast('Direct transfer is not supported in this browser');
    if (cur || ring) return toast('Finish the current call or transfer first');
    if (!isOnline(conv)) return toast('They are offline. Direct transfer needs both of you online.');
    if (file.size > P2P_MAX) return toast(`Direct transfer is limited to ${fmtSize(P2P_MAX)} here`);
    if (!(await env.keys(conv))[0]) return toast('Enter their password first');
    const s = cur = { sid: newId(), conv, kind: 'file', role: 'sender', file };
    showFile(s, file.name, `Waiting for ${env.name(conv)} to accept…`);
    await sig(conv, s.sid, { op: 'ft-offer', name: file.name, size: file.size, mime: file.type || 'application/octet-stream' });
    s.timer = setTimeout(() => { if (cur === s && !s.pc) end(s, 'No response', true); }, 45000);
  }
  function incomingFile(conv, sid, meta) {
    ring = { kind: 'file', conv, sid, meta };
    ringUI(ring, `${env.name(conv)} wants to send a file`, `${meta.name} · ${fmtSize(meta.size)} · direct device-to-device`, acceptFile);
  }
  async function acceptFile() {
    const r = ring; if (!r) return;
    clearRing();
    const s = cur = { sid: r.sid, conv: r.conv, kind: 'file', role: 'receiver', meta: r.meta, parts: [], got: 0 };
    showFile(s, r.meta.name, 'Connecting…');
    s.timer = setTimeout(() => { if (cur === s && !s.connected) end(s, 'Could not connect', true); }, 25000);
    sig(r.conv, r.sid, { op: 'taken' }, true);
    await sig(r.conv, r.sid, { op: 'ft-ok' });
  }
  async function startSend(s) {
    try {
      const pc = await newPc(s);
      const dc = s.dc = pc.createDataChannel('file', { ordered: true });
      dc.binaryType = 'arraybuffer'; dc.bufferedAmountLowThreshold = LOW;
      dc.onopen = () => pump(s).catch(() => end(s, 'Transfer failed', true));
      dc.onmessage = (e) => { if (e.data === 'ok' && !s.ended) { env.onFile({ conv: s.conv, id: s.sid, name: s.file.name, mime: s.file.type || 'application/octet-stream', size: s.file.size, blob: s.file, mine: true }); end(s, 'File sent ✓', false, 0, 900); } };
      await pc.setLocalDescription(await pc.createOffer());
      await sig(s.conv, s.sid, { op: 'offer', sdp: pc.localDescription.sdp });
    } catch { end(s, 'Transfer failed', true); }
  }
  async function pump(s) {
    const dc = s.dc, f = s.file;
    s.setStatus('Sending…');
    for (let off = 0; off < f.size; off += SLICE) {
      const buf = new Uint8Array(await f.slice(off, off + SLICE).arrayBuffer());
      for (let i = 0; i < buf.length; i += CHUNK) {
        if (cur !== s) return;
        if (dc.bufferedAmount > HIGH) await new Promise((r) => { dc.onbufferedamountlow = () => { dc.onbufferedamountlow = null; r(); }; });
        dc.send(buf.subarray(i, i + CHUNK));
      }
      s.progress((off + buf.length) / f.size);
    }
  }
  function acceptOffer(s, o) {
    (async () => {
      try {
        const pc = await newPc(s);
        pc.ondatachannel = (ev) => {
          const dc = ev.channel; dc.binaryType = 'arraybuffer';
          dc.onmessage = (e) => {
            if (typeof e.data === 'string' || s.ended) return;
            s.parts.push(e.data); s.got += e.data.byteLength;
            s.progress(s.got / s.meta.size); s.setStatus('Receiving…');
            if (s.got > s.meta.size) return end(s, 'Transfer failed', true);
            if (s.got === s.meta.size) {
              const blob = new Blob(s.parts, { type: s.meta.mime });
              s.parts = [];
              try { dc.send('ok'); } catch {}
              env.onFile({ conv: s.conv, id: s.sid, name: s.meta.name, mime: s.meta.mime, size: blob.size, blob, mine: false });
              end(s, 'File received ✓', false, 0, 900);
            }
          };
        };
        await pc.setRemoteDescription({ type: 'offer', sdp: String(o.sdp) }); await flush(s);
        await pc.setLocalDescription(await pc.createAnswer());
        await sig(s.conv, s.sid, { op: 'answer', sdp: pc.localDescription.sdp });
      } catch { end(s, 'Transfer failed', true); }
    })();
  }

  // ---------------------------------------------------------------- teardown
  function end(s, msg, tell, why, closeDelay = 0) {
    if (!s || s.ended) return;
    s.ended = true;
    if (cur === s) cur = null;
    clearTimeout(s.timer); clearTimeout(s.dtimer); clearInterval(s.tick);
    if (tell) sig(s.conv, s.sid, why ? { op: 'bye', why } : { op: 'bye' });
    if (s.stream) s.stream.getTracks().forEach((t) => t.stop());
    if (s.raw) s.raw.getTracks().forEach((t) => t.stop());
    if (s.boost) s.boost.close();
    setTimeout(() => { try { s.pc && s.pc.close(); } catch {} }, closeDelay);
    s.ui && s.ui.remove();
    if (wake) { try { wake.release(); } catch {} wake = null; }
    early.delete(s.sid);
    msg && toast(msg, 3500);
  }

  // ---------------------------------------------------------------- UI
  let ringCtx = null;
  function clearRing() {
    if (!ring) return;
    clearInterval(ring.iv); clearTimeout(ring.to);
    ring.ui && ring.ui.remove();
    try { ringCtx && ringCtx.close(); } catch {} ringCtx = null;
    try { navigator.vibrate && navigator.vibrate(0); } catch {}
    ring = null;
  }
  function dismissRing(msg) { clearRing(); msg && toast(msg, 3500); }
  function ringUI(r, title, sub, onAccept) {
    const ui = h('div', { class: 'ringing' },
      h('div', { class: 'ring-card' },
        h('div', { class: 'ring-title' }, title), h('div', { class: 'ring-sub' }, sub),
        h('div', { class: 'ring-btns' },
          h('button', { class: 'cbtn red' + (r.kind === 'file' ? ' x' : ''), 'aria-label': 'Decline', html: r.kind === 'file' ? ic.close : ic.phone, onclick: () => { const x = ring; clearRing(); if (x) sig(x.conv, x.sid, { op: 'bye', why: 'declined' }, true); } }),
          h('button', { class: 'cbtn green', 'aria-label': 'Accept', html: r.kind === 'file' ? ic.check : r.o.video ? ic.video : ic.phone, onclick: onAccept }))));
    document.body.append(ui); r.ui = ui;
    r.to = setTimeout(() => dismissRing(r.kind === 'call' ? 'Missed call' : null), 45000);
    try {
      ringCtx = new (window.AudioContext || window.webkitAudioContext)();
      const tone = (f, at, len) => { const o = ringCtx.createOscillator(), g = ringCtx.createGain(); o.type = r.kind === 'file' ? 'triangle' : 'sine'; o.frequency.value = f; g.gain.value = 0.07; o.connect(g); g.connect(ringCtx.destination); o.start(ringCtx.currentTime + at); o.stop(ringCtx.currentTime + at + len); };
      // calls: steady double-beep ring; file offers: short rising chime (clearly different)
      const play = r.kind === 'file' ? () => { tone(659, 0, 0.12); tone(880, 0.14, 0.12); tone(1175, 0.28, 0.2); } : () => { tone(480, 0, 0.35); tone(480, 0.5, 0.35); };
      play(); r.iv = setInterval(play, r.kind === 'file' ? 2600 : 2000);
      navigator.vibrate && navigator.vibrate(r.kind === 'file' ? [120, 80, 120] : [400, 250, 400, 1200, 400, 250, 400]);
    } catch {}
    if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      navigator.serviceWorker.ready.then((reg) => reg.showNotification('Intersect Messenger', { body: r.kind === 'call' ? 'Incoming call' : 'Incoming file', tag: 'call', renotify: true })).catch(() => {});
    }
  }
  function showCall(s, status) {
    const remoteEl = h('video', { class: 'rv' + (s.video ? '' : ' hidden'), autoplay: true, playsinline: true });
    const localEl = h('video', { class: 'lv' + (s.video ? '' : ' hidden'), autoplay: true, playsinline: true });
    localEl.muted = true;
    const st = h('div', { class: 'call-status' }, status);
    const mic = h('button', { class: 'cbtn', 'aria-label': 'Mute', html: ic.mic, onclick: () => { const t = s.stream && s.stream.getAudioTracks()[0]; if (!t) return; t.enabled = !t.enabled; mic.classList.toggle('off', !t.enabled); mic.innerHTML = t.enabled ? ic.mic : ic.micOff; } });
    const cam = s.video && h('button', { class: 'cbtn', 'aria-label': 'Camera', html: ic.video, onclick: () => { const t = s.stream && s.stream.getVideoTracks()[0]; if (!t) return; t.enabled = !t.enabled; cam.classList.toggle('off', !t.enabled); cam.innerHTML = t.enabled ? ic.video : ic.videoOff; } });
    s.ui = h('div', { class: 'call' + (s.video ? ' vid' : '') }, h('div', { class: 'call-win' }, remoteEl, localEl,
      h('div', { class: 'call-top' }, h('div', { class: 'call-name' }, env.name(s.conv)), st),
      h('div', { class: 'call-btns' }, mic, cam, h('button', { class: 'cbtn red', 'aria-label': 'Hang up', html: ic.phone, onclick: () => end(s, 'Call ended', true) }))));
    document.body.append(s.ui);
    s.remoteEl = remoteEl; s.localEl = localEl; s.setStatus = (t) => (st.textContent = t);
    try { navigator.wakeLock && navigator.wakeLock.request('screen').then((w) => { wake = w; }).catch(() => {}); } catch {}
  }
  function showFile(s, name, status) {
    const st = h('div', { class: 'ring-sub' }, status);
    const bar = h('i', {});
    s.ui = h('div', { class: 'ringing' }, h('div', { class: 'ring-card' },
      h('div', { class: 'ring-title' }, s.role === 'sender' ? 'Sending directly' : 'Receiving directly'), h('div', { class: 'ring-sub', style: { wordBreak: 'break-all' } }, name),
      h('div', { class: 'countdown' }, bar), st,
      h('div', { class: 'ring-btns' }, h('button', { class: 'btn ghost', onclick: () => end(s, 'Cancelled', true) }, 'Cancel'))));
    document.body.append(s.ui);
    s.setStatus = (t) => (st.textContent = t);
    s.progress = (f) => { bar.style.width = Math.min(100, Math.round(f * 100)) + '%'; };
    bar.style.width = '0%';
  }

  // ---------------------------------------------------------------- presence
  const peek = (conv) => env.send({ t: 'peek', to: conv });
  const isOnline = (conv) => { const p = presence.get(conv); return !!(p && p.online); };
  return {
    supported,
    startCall, sendFile, peek, isOnline,
    busy: () => !!(cur || ring),
    onSignal: (m) => { chain = chain.then(() => handle(m)).catch(() => {}); },
    onPresence: (m) => { if (m && typeof m.conv === 'string') { presence.set(m.conv, { online: !!m.online, at: Date.now() }); env.changed(); } },
    reset: () => { presence.clear(); env.changed(); },
  };
}
