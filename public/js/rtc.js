// WebRTC: 1:1 voice/video calls and direct (peer-to-peer) file transfer.
// Signaling goes over the existing realtime WebSocket. Every SDP/ICE payload is encrypted with the chat's AES key before it
// leaves the device, so the server only relays opaque blobs (and a man-in-the-middle can't swap DTLS fingerprints).
// Media / file bytes flow device-to-device (DTLS-SRTP / SCTP); Cloudflare TURN only relays encrypted packets when a direct path fails.
import { h, ic, toast, fmtDur } from './ui.js';
import { newId, encryptJson, decryptJson } from './crypto.js';
import { boostAudio } from './media.js';
import { bgEffect, loadWallpaper } from './bgfx.js';
import { native, nat } from './native.js';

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
  async function sig(conv, sid, obj, echo = false, ring = false) {
    const key = (await env.keys(conv))[0];
    if (!key) return false;
    return env.send({ t: 'sig', to: conv, sid, d: await encryptJson(key, obj, sid), echo, ...(ring ? { ring: true } : {}) });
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
      if (e.track.kind === 'video') setRemoteVideo(s, true);
      s.remoteEl.play().catch(() => { const go = () => { s.remoteEl.play().catch(() => {}); document.removeEventListener('pointerdown', go, true); }; document.addEventListener('pointerdown', go, true); });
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
        if (cur || ring || (env.busy && env.busy())) { env.callLog && env.callLog({ conv, dir: 'in', video: !!o.video, res: 'missed' }); return void sig(conv, sid, { op: 'bye', why: 'busy' }); }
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
      case 'roffer': if (mine && cur.kind === 'call' && cur.pc && cur.connected) onRenegOffer(cur, o); return;
      case 'ranswer':
        if (mine && cur.pc && cur.pc.signalingState === 'have-local-offer') { try { await cur.pc.setRemoteDescription({ type: 'answer', sdp: String(o.sdp) }); } catch {} }
        return;
      case 'vid': if (mine && cur.kind === 'call') setRemoteVideo(cur, !!o.on); return;
      case 'taken': if (ring && ring.sid === sid) dismissRing('Answered on another device'); return;
      case 'bye':
        if (mine) end(cur, { busy: 'They are busy', declined: 'Declined', noanswer: 'No answer' }[o.why] || (cur.kind === 'call' ? 'Call ended' : 'Transfer cancelled'), false);
        else if (ring && ring.sid === sid) dismissRing(m.echo ? null : ring.kind === 'call' ? 'Missed call' : null, !m.echo && ring.kind === 'call' ? 'missed' : null);
        return;
      case 'ft-offer': {
        const size = Number(o.size);
        if (ring || (cur && cur.kind !== 'file')) return void sig(conv, sid, { op: 'bye', why: 'busy' });
        if (cur) { for (let i = 0; cur && i < 40; i++) await new Promise((r) => setTimeout(r, 250)); if (cur) return void sig(conv, sid, { op: 'bye', why: 'busy' }); }
        if (!(size > 0) || size > P2P_MAX) return void sig(conv, sid, { op: 'bye' });
        return incomingFile(conv, sid, { auto: !!o.auto && env.autoAccept(conv), name: String(o.name || 'file').slice(0, 120), size, mime: String(o.mime || 'application/octet-stream').slice(0, 100) });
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
    s.raw = raw; s.boost = await boostAudio(raw, env.micGain ? env.micGain() : 1, env.micPitch ? env.micPitch() : 0, true);
    return s.boost.stream;
  }
  const permMsg = (e) => (e && (e.name === 'NotAllowedError' || e.name === 'NotFoundError') ? 'Microphone/camera not available or permission denied' : 'Could not start the call');

  async function startCall(conv, video) {
    if (!supported) return toast('Calls are not supported in this browser');
    { const block = env.callBlock && env.callBlock(); if (block) return toast(block, 5000); }
    if (cur || ring) return toast('Finish the current call or transfer first');
    if (!(await env.keys(conv))[0]) return toast('Enter their password first');
    const s = cur = { sid: newId(), conv, kind: 'call', role: 'caller', video };
    showCall(s, 'Calling…');
    try {
      s.stream = await getMedia(s, video); await initBg(s); s.localEl.srcObject = s.stream;
      const pc = await newPc(s);
      s.stream.getTracks().forEach((t) => pc.addTrack(t, s.stream));
      await pc.setLocalDescription(await pc.createOffer());
      await sig(conv, s.sid, { op: 'offer', video: !!video, sdp: pc.localDescription.sdp }, false, true);   // ring: wakes a closed Android app (Firebase)
      s.timer = setTimeout(() => { if (cur === s && !s.connected) end(s, 'No answer', true, 'noanswer'); }, 45000);
    } catch (e) { end(s, permMsg(e), true); }
  }

  function incomingCall(conv, sid, o) {
    ring = { kind: 'call', conv, sid, o: { video: !!o.video, sdp: String(o.sdp || '') } };
    const block = env.callBlock && env.callBlock(); // e.g. Matrix-only Android app without an Intersect server
    ringUI(ring, `${env.name(conv)} is calling…`, block || (o.video ? 'Video call' : 'Voice call'), block ? () => toast(block, 6000) : acceptCall);
    if (native && document.hidden) nat.incomingCall(env.name(conv));   // full-screen alert so the app comes to the front
  }
  async function acceptCall() {
    const r = ring; if (!r) return;
    clearRing();
    const s = cur = { sid: r.sid, conv: r.conv, kind: 'call', role: 'callee', video: r.o.video };
    showCall(s, 'Connecting…');
    sig(r.conv, r.sid, { op: 'taken' }, true);
    try {
      s.stream = await getMedia(s, r.o.video); await initBg(s); s.localEl.srcObject = s.stream;
      const pc = await newPc(s);
      s.stream.getTracks().forEach((t) => pc.addTrack(t, s.stream));
      await pc.setRemoteDescription({ type: 'offer', sdp: r.o.sdp }); await flush(s);
      await pc.setLocalDescription(await pc.createAnswer());
      await sig(r.conv, r.sid, { op: 'answer', sdp: pc.localDescription.sdp });
      s.timer = setTimeout(() => { if (cur === s && !s.connected) end(s, 'Could not connect', true); }, 25000);
    } catch (e) { end(s, permMsg(e), true); }
  }

  // ---------------------------------------------------------------- direct file transfer
  // Resolves true when the file arrived, false when it could not be sent directly (caller may fall back to the normal path).
  async function sendFile(conv, file, { auto = false, name, wait } = {}) {
    const fail = (m) => { if (!auto) toast(m); return false; };
    if (!supported) return fail('Direct transfer is not supported in this browser');
    for (let i = 0; cur && cur.kind === 'file' && i < 40; i++) await new Promise((r) => setTimeout(r, 250)); // queue behind a running transfer
    if (cur || ring) return fail('Finish the current call or transfer first');
    if (!isOnline(conv)) return fail('They are offline. Direct transfer needs both of you online.');
    if (file.size > P2P_MAX) return fail(`Direct transfer is limited to ${fmtSize(P2P_MAX)} here`);
    if (!(await env.keys(conv))[0]) return fail('Enter their password first');
    const fname = name || file.name || 'file';
    const s = cur = { sid: newId(), conv, kind: 'file', role: 'sender', file, fname, auto };
    showFile(s, fname, auto ? 'Sending…' : `Waiting for ${env.name(conv)} to accept…`);
    const done = new Promise((r) => { s.resolve = r; });
    await sig(conv, s.sid, { op: 'ft-offer', name: fname, size: file.size, mime: file.type || 'application/octet-stream', auto });
    s.timer = setTimeout(() => { if (cur === s && !s.pc) end(s, auto ? null : 'No response', true); }, wait || (auto ? 12000 : 45000));
    return done;
  }
  function incomingFile(conv, sid, meta) {
    ring = { kind: 'file', conv, sid, meta };
    if (meta.auto) return void acceptFile(); // both sides allow direct transfer: no prompt
    ringUI(ring, `${env.name(conv)} wants to send a file`, `${meta.name} · ${fmtSize(meta.size)} · direct device-to-device`, acceptFile);
  }
  async function acceptFile() {
    const r = ring; if (!r) return;
    clearRing();
    const s = cur = { sid: r.sid, conv: r.conv, kind: 'file', role: 'receiver', meta: r.meta, parts: [], got: 0, auto: !!r.meta.auto };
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
      dc.onmessage = (e) => { if (e.data === 'ok' && !s.ended) { s.sentOk = true; env.onFile({ conv: s.conv, id: s.sid, name: s.fname || s.file.name, mime: s.file.type || 'application/octet-stream', size: s.file.size, blob: s.file, mine: true }); end(s, s.auto ? null : 'File sent ✓', false, 0, 900); } };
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

  function openMicPanel(s) {
    if (!s.ui || s.ui.querySelector('.mic-pop')) return;
    const b = s.boost || {};
    const gain = h('input', { type: 'range', class: 'range', min: 1, max: 4, step: 0.05, value: env.micGain ? env.micGain() : 1 });
    const pitch = h('input', { type: 'range', class: 'range', min: -0.5, max: 0.5, step: 0.05, value: env.micPitch ? env.micPitch() : 0 });
    const gl = h('div', { class: 'muted' }), pl = h('div', { class: 'muted' });
    const paint = () => { gl.textContent = 'Boost: ' + Math.round(gain.value * 100) + '%'; pl.textContent = 'Pitch: ' + (Number(pitch.value) > 0 ? '+' : '') + Number(pitch.value).toFixed(2); };
    gain.oninput = () => { paint(); b.setGain && b.setGain(Number(gain.value)); };
    pitch.oninput = () => { paint(); b.setPitch && b.setPitch(Number(pitch.value)); };
    const save = () => env.setMic && env.setMic({ gain: Number(gain.value), pitch: Number(pitch.value) });
    gain.onchange = pitch.onchange = save;
    const pop = h('div', { class: 'mic-pop' }, gl, gain, pl, pitch, !b.setGain && h('div', { class: 'muted' }, 'Not available on this device'));
    paint();
    const close = (e) => { if (e && pop.contains(e.target)) return; pop.remove(); document.removeEventListener('pointerdown', close, true); };
    setTimeout(() => document.addEventListener('pointerdown', close, true), 50);
    s.ui.append(pop);
  }

  // ---------------------------------------------------------------- video on/off and camera switching during a call
  // Adding or removing the camera needs a new offer/answer round. "Perfect negotiation": the callee is polite and yields on collisions.
  async function renegotiate(s) {
    try {
      s.making = true;
      await s.pc.setLocalDescription(await s.pc.createOffer());
      await sig(s.conv, s.sid, { op: 'roffer', sdp: s.pc.localDescription.sdp });
    } catch {} finally { s.making = false; }
  }
  async function onRenegOffer(s, o) {
    try {
      const collision = s.making || s.pc.signalingState !== 'stable';
      if (collision && s.role !== 'callee') return;          // impolite side ignores the colliding offer
      if (collision) { try { await s.pc.setLocalDescription({ type: 'rollback' }); } catch {} }
      await s.pc.setRemoteDescription({ type: 'offer', sdp: String(o.sdp) });
      await s.pc.setLocalDescription(await s.pc.createAnswer());
      await sig(s.conv, s.sid, { op: 'ranswer', sdp: s.pc.localDescription.sdp });
    } catch {}
  }
  function setRemoteVideo(s, on) {
    if (!s.remoteEl) return;
    s.remoteEl.classList.toggle('hidden', !on);
    s.ui && s.ui.classList.toggle('vid', on || s.vOn);
    if (on) s.remoteEl.play().catch(() => {});
  }
  function setLocalVideoUI(s, on) {
    s.vOn = on;
    s.localEl.classList.toggle('hidden', !on);
    s.ui.classList.toggle('vid', on || !s.remoteEl.classList.contains('hidden'));
    s.camBtn && (s.camBtn.classList.toggle('off', !on), (s.camBtn.innerHTML = on ? ic.video : ic.videoOff));
    s.flipBtn && s.flipBtn.classList.toggle('hidden', !on);
    syncBgBtn(s);
  }
  const videoSender = (s) => s.pc.getSenders().find((x) => x.track && x.track.kind === 'video');
  // ---- background replacement (client side, see bgfx.js)
  function syncBgBtn(s) { if (!s.bgBtn) return; s.bgBtn.classList.toggle('hidden', !s.vOn); s.bgBtn.classList.toggle('act', !!s.bgOn); }
  async function wrapTrack(s, raw) {   // raw camera track -> track to send (with background replaced when switched on)
    s.camRaw = raw; s.fx = null;
    if (!s.bgOn) return raw;
    try { s.bgImg = s.bgImg !== undefined ? s.bgImg : await loadWallpaper(); s.fx = await bgEffect(raw, s.bgImg); return s.fx.track; }
    catch { s.bgOn = false; syncBgBtn(s); toast('Background removal is not available'); return raw; }
  }
  function dropFx(s) { if (s.fx) { s.fx.stop(); s.fx = null; } }
  async function swapVideo(s, t) {
    const old = s.stream.getVideoTracks()[0], snd = videoSender(s);
    if (snd) await snd.replaceTrack(t);
    if (old && old !== t) s.stream.removeTrack(old);
    s.stream.addTrack(t); s.localEl.srcObject = s.stream; s.localEl.play().catch(() => {});
  }
  async function initBg(s) {           // call started with video already on
    const cur = s.stream && s.stream.getVideoTracks()[0]; if (!cur) return;
    s.camRaw = cur;
    if (!s.bgOn) return;
    try { s.bgImg = await loadWallpaper(); s.fx = await bgEffect(cur, s.bgImg); await swapVideo(s, s.fx.track); }
    catch { s.bgOn = false; dropFx(s); syncBgBtn(s); toast('Background removal is not available'); }
  }
  async function toggleBg(s) {
    if (s.vBusy || s.ended || !s.vOn) return;
    s.vBusy = true; const want = !s.bgOn;
    try {
      if (want) {
        toast('Preparing background…', 2500);
        if (s.bgImg === undefined) s.bgImg = await loadWallpaper(); else if (s.fx === null) s.bgImg = await loadWallpaper();
        const fx = await bgEffect(s.camRaw, s.bgImg); s.fx = fx; await swapVideo(s, fx.track);
      } else { const fx = s.fx; await swapVideo(s, s.camRaw); if (fx) fx.stop(); s.fx = null; }
      s.bgOn = want;
    } catch { toast('Background removal is not available'); }
    syncBgBtn(s); s.vBusy = false;
  }
  async function openCamera(s, facing) {
    const isTouchDev = navigator.maxTouchPoints > 0;
    const v = isTouchDev ? { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 } } : { width: { ideal: 1280 }, height: { ideal: 720 } };
    const st = await navigator.mediaDevices.getUserMedia({ video: v });
    return st.getVideoTracks()[0];
  }
  async function toggleVideo(s) {
    if (s.vBusy || s.ended) return;
    s.vBusy = true;
    try {
      if (!s.vOn) {
        s.facing = s.facing || 'user';
        const t = await wrapTrack(s, await openCamera(s, s.facing));
        s.extra = (s.extra || []).concat(t); s.vtrack = t;
        s.stream.addTrack(t);
        s.pc.addTrack(t, s.stream);
        s.localEl.srcObject = s.stream; s.localEl.play().catch(() => {});
        setLocalVideoUI(s, true);
        await renegotiate(s);
        sig(s.conv, s.sid, { op: 'vid', on: true });
      } else {
        const snd = videoSender(s);
        dropFx(s); if (s.camRaw) { s.camRaw.stop(); s.camRaw = null; }
        s.stream.getVideoTracks().forEach((t) => { s.stream.removeTrack(t); t.stop(); });
        if (snd) { try { s.pc.removeTrack(snd); } catch {} }
        setLocalVideoUI(s, false);
        await renegotiate(s);
        sig(s.conv, s.sid, { op: 'vid', on: false });
      }
    } catch (e) { toast(e && e.name === 'NotAllowedError' ? 'Camera permission denied' : 'Could not switch the camera'); }
    s.vBusy = false;
  }
  async function flipCamera(s) {
    if (s.vBusy || !s.vOn) return;
    s.vBusy = true;
    try {
      const old = s.stream.getVideoTracks()[0];
      let t;
      if (navigator.maxTouchPoints > 0) { s.facing = s.facing === 'environment' ? 'user' : 'environment'; t = await openCamera(s, s.facing); }
      else { // desktop: cycle through the available cameras
        const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
        if (cams.length < 2) { s.vBusy = false; return toast('Only one camera found'); }
        const i = Math.max(0, cams.findIndex((d) => old && old.getSettings && d.deviceId === old.getSettings().deviceId));
        t = (await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: cams[(i + 1) % cams.length].deviceId } } })).getVideoTracks()[0];
      }
      const oldRaw = s.camRaw; dropFx(s); t = await wrapTrack(s, t);
      const snd = videoSender(s);
      if (snd) await snd.replaceTrack(t);
      if (old) { s.stream.removeTrack(old); old.stop(); }
      if (oldRaw) oldRaw.stop();
      s.stream.addTrack(t); s.extra = (s.extra || []).concat(t);
      s.localEl.srcObject = s.stream;
      s.localEl.classList.toggle('env', s.facing === 'environment');
    } catch { toast('Could not switch the camera'); }
    s.vBusy = false;
  }

  // ---------------------------------------------------------------- teardown
  function end(s, msg, tell, why, closeDelay = 0) {
    if (!s || s.ended) return;
    s.ended = true;
    if (cur === s) cur = null;
    if (native && s.kind === 'call') nat.callMode(false);
    if (s.kind === 'call' && env.callLog && !s.logged) {   // chat history entry: duration, or what happened
      s.logged = true;
      const res = s.connected ? 'done' : s.role === 'caller' ? ({ 'They are busy': 'busy', Declined: 'declined', 'No answer': 'noanswer', 'Call ended': 'cancelled' }[msg] || null) : null;
      if (res) env.callLog({ conv: s.conv, dir: s.role === 'caller' ? 'out' : 'in', video: !!(s.video || s.vOn), res, dur: s.connected ? Math.round((Date.now() - s.t0) / 1000) : 0 });
    }
    if (s.resolve) s.resolve(!!s.sentOk);
    clearTimeout(s.timer); clearTimeout(s.dtimer); clearInterval(s.tick);
    if (tell) sig(s.conv, s.sid, why ? { op: 'bye', why } : { op: 'bye' });
    dropFx(s); if (s.camRaw) { try { s.camRaw.stop(); } catch {} }
    if (s.stream) s.stream.getTracks().forEach((t) => t.stop());
    if (s.raw) s.raw.getTracks().forEach((t) => t.stop());
    if (s.extra) s.extra.forEach((t) => t.stop());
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
    if (native) nat.callCancel();
    ring.ui && ring.ui.remove();
    try { ringCtx && ringCtx.close(); } catch {} ringCtx = null;
    try { navigator.vibrate && navigator.vibrate(0); } catch {}
    ring = null;
  }
  function dismissRing(msg, res) { const r = ring; clearRing(); if (r && r.kind === 'call' && res && env.callLog) env.callLog({ conv: r.conv, dir: 'in', video: !!(r.o && r.o.video), res }); msg && toast(msg, 3500); }
  function ringUI(r, title, sub, onAccept) {
    const ui = h('div', { class: 'ringing' },
      h('div', { class: 'ring-card' },
        h('div', { class: 'ring-title' }, title), h('div', { class: 'ring-sub' }, sub),
        h('div', { class: 'ring-btns' },
          h('button', { class: 'cbtn red' + (r.kind === 'file' ? ' x' : ''), 'aria-label': 'Decline', html: r.kind === 'file' ? ic.close : ic.phone, onclick: () => { const x = ring; clearRing(); if (x) { sig(x.conv, x.sid, { op: 'bye', why: 'declined' }, true); if (x.kind === 'call' && env.callLog) env.callLog({ conv: x.conv, dir: 'in', video: !!(x.o && x.o.video), res: 'declined' }); } } }),
          h('button', { class: 'cbtn green', 'aria-label': 'Accept', html: r.kind === 'file' ? ic.check : r.o.video ? ic.video : ic.phone, onclick: onAccept }))));
    document.body.append(ui); r.ui = ui;
    r.to = setTimeout(() => dismissRing(r.kind === 'call' ? 'Missed call' : null, r.kind === 'call' ? 'missed' : null), 45000);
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
    const st = h('div', { class: 'call-status', title: 'Tap for connection details' }, status);
    const dg = h('pre', { class: 'call-diag hidden' });
    st.onclick = () => { dg.classList.toggle('hidden'); if (!dg.classList.contains('hidden')) diag(s, dg); };
    const mic = h('button', { class: 'cbtn', 'aria-label': 'Mute', html: ic.mic, onclick: (e) => { if (mic._lp) { mic._lp = false; return; } const t = s.stream && s.stream.getAudioTracks()[0]; if (!t) return; t.enabled = !t.enabled; mic.classList.toggle('off', !t.enabled); mic.innerHTML = t.enabled ? ic.mic : ic.micOff; } });
    // Hold the microphone button: live boost / pitch sliders
    let lpT = 0;
    mic.addEventListener('pointerdown', () => { clearTimeout(lpT); lpT = setTimeout(() => { mic._lp = true; openMicPanel(s); }, 450); });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => mic.addEventListener(ev, () => clearTimeout(lpT)));
    mic.addEventListener('contextmenu', (e) => e.preventDefault());
    const cam = h('button', { class: 'cbtn' + (s.video ? '' : ' off'), 'aria-label': 'Camera on/off', html: s.video ? ic.video : ic.videoOff, onclick: (e) => { toggleVideo(s); } });
    const flip = h('button', { class: 'cbtn' + (s.video ? '' : ' hidden'), 'aria-label': 'Switch camera', html: ic.flip, onclick: (e) => { flipCamera(s); } });
    const bgb = h('button', { class: 'cbtn' + (s.video ? '' : ' hidden'), 'aria-label': 'Replace background', html: ic.wallpaper, onclick: () => toggleBg(s) });
    s.bgOn = !!(env.bgDefault && env.bgDefault());
    s.camBtn = cam; s.flipBtn = flip; s.bgBtn = bgb; s.vOn = !!s.video; s.facing = 'user'; syncBgBtn(s);
    s.ui = h('div', { class: 'call' + (s.video ? ' vid' : '') }, h('div', { class: 'call-win' }, remoteEl, localEl,
      h('div', { class: 'call-top' }, h('div', { class: 'call-name' }, env.name(s.conv)), st, dg),
      h('div', { class: 'call-btns' }, mic, cam, flip, bgb, native && routeBtn(s), h('button', { class: 'cbtn red', 'aria-label': 'Hang up', html: ic.phone, onclick: () => end(s, 'Call ended', true) }))));
    document.body.append(s.ui);
    if (native && s.kind === 'call') { nat.callMode(true); nat.setRoute(s.video ? 'speaker' : 'earpiece'); }
    s.remoteEl = remoteEl; s.localEl = localEl; s.setStatus = (t) => (st.textContent = t);
    try { navigator.wakeLock && navigator.wakeLock.request('screen').then((w) => { wake = w; }).catch(() => {}); } catch {}
  }
  // Android app: choose where the call audio plays (earpiece, speaker, Bluetooth headset if connected). Tap to open the list.
  function routeBtn(s) {
    const NAMES = { earpiece: 'Phone', speaker: 'Speaker', bluetooth: 'Bluetooth' };
    const b = h('button', { class: 'cbtn', 'aria-label': 'Audio output', html: s.video ? ic.speaker : ic.earpiece });
    let cur_ = s.video ? 'speaker' : 'earpiece';
    const paint = () => { b.innerHTML = ic[cur_] || ic.speaker; b.title = NAMES[cur_]; };
    b.onclick = async () => {
      const info = (await nat.routes()) || { routes: ['earpiece', 'speaker'] };
      const old = document.querySelector('.route-pop'); if (old) return old.remove();
      const pop = h('div', { class: 'route-pop pop' }, info.routes.map((r) => h('button', { class: r === cur_ ? 'on' : '', html: `<span>${ic[r] || ''}</span>${NAMES[r] || r}`, onclick: async () => { cur_ = r; await nat.setRoute(r); paint(); pop.remove(); } })));
      b.parentNode.append(pop);
      setTimeout(() => { const off = (e) => { if (!pop.contains(e.target)) { pop.remove(); document.removeEventListener('pointerdown', off, true); } }; document.addEventListener('pointerdown', off, true); }, 0);
    };
    paint(); return b;
  }
  // Tap the call status to see what the connection is really doing (helps pin down one-sided or silent calls).
  async function diag(s, el) {
    while (cur === s && el.isConnected && !el.classList.contains('hidden')) {
      const L = [];
      try {
        const pc = s.pc, lt = s.stream && s.stream.getAudioTracks()[0], rt = s.remoteEl && s.remoteEl.srcObject && s.remoteEl.srcObject.getAudioTracks()[0];
        L.push(`conn ${pc.connectionState} · ice ${pc.iceConnectionState}`);
        const stats = await pc.getStats(); let pair, out = 0, inn = 0, outP = 0, inP = 0; const cands = {};
        stats.forEach((r) => {
          if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands[r.id] = r;
          if (r.type === 'candidate-pair' && (r.selected || (r.nominated && r.state === 'succeeded'))) pair = r;
          if (r.type === 'outbound-rtp' && r.kind === 'audio') { out += r.bytesSent || 0; outP += r.packetsSent || 0; }
          if (r.type === 'inbound-rtp' && r.kind === 'audio') { inn += r.bytesReceived || 0; inP += r.packetsReceived || 0; }
        });
        const lc = pair && cands[pair.localCandidateId], rc = pair && cands[pair.remoteCandidateId];
        L.push(pair ? `path ${lc ? lc.candidateType : '?'} → ${rc ? rc.candidateType : '?'} (${lc && lc.relayProtocol || lc && lc.protocol || ''})` : 'path: none yet');
        L.push(`sent ${out} B / ${outP} pkts · received ${inn} B / ${inP} pkts`);
        L.push(`my mic: ${lt ? (lt.enabled ? 'on' : 'muted') + ', ' + lt.readyState + (lt.muted ? ', no signal' : '') : 'none'} · mode ${s.boost ? s.boost.note : '-'}`);
        L.push(`their audio: ${rt ? rt.readyState + (rt.muted ? ', muted' : '') : 'no track'} · player ${s.remoteEl.paused ? 'PAUSED' : 'playing'}`);
      } catch (e) { L.push('n/a ' + (e && e.message)); }
      el.textContent = L.join('\n');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  function showFile(s, name, status) {
    const st = h('div', { class: 'ring-sub' }, status);
    const bar = h('i', {});
    if (s.auto) {
      s.ui = h('div', { class: 'ft-chip' }, h('div', { class: 'ft-name' }, (s.role === 'sender' ? '↑ ' : '↓ ') + name), h('div', { class: 'countdown' }, bar), st, h('button', { class: 'ft-x', 'aria-label': 'Cancel', onclick: () => end(s, null, true), html: ic.close }));
    } else s.ui = h('div', { class: 'ringing' }, h('div', { class: 'ring-card' },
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
  const isBusy = (conv) => !!(presence.get(conv) || {}).busy && !!(presence.get(conv) || {}).online;
  const isOnline = (conv) => (env.alwaysOnline && env.alwaysOnline(conv)) || !!(presence.get(conv) || {}).online;
  return {
    supported,
    startCall, sendFile, peek, isOnline, isBusy, active: () => !!cur,
    busy: () => !!(cur || ring),
    onSignal: (m) => { chain = chain.then(() => handle(m)).catch(() => {}); },
    onPresence: (m) => { if (m && typeof m.conv === 'string') { presence.set(m.conv, { online: !!m.online, busy: !!m.busy, at: Date.now() }); env.changed(); } },
    reset: () => { presence.clear(); env.changed(); },
  };
}
