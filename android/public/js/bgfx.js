// Client-side background replacement for video calls. MediaPipe Selfie Segmentation (vendored in /js/vendor/mp, runs as
// WebAssembly + WebGL in this tab) cuts the person out of each camera frame; the result is composited over a random wallpaper
// on a canvas and handed to WebRTC as a normal video track. Nothing leaves the device except the wallpaper request.
let sdk = null;
function loadSdk() {
  if (window.SelfieSegmentation) return Promise.resolve();
  return (sdk ||= new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = '/js/vendor/mp/selfie_segmentation.js';
    s.onload = res; s.onerror = () => { sdk = null; rej(new Error('segmentation library missing')); }; document.head.append(s);
  }));
}
// Random photo from picsum (served from fastly.picsum.photos after its redirect). Falls back to a plain gradient when offline.
export async function loadWallpaper(w = 960, h = 540) {
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
    const r = await fetch(`https://picsum.photos/${w}/${h}.jpg?random=${Math.floor(Math.random() * 1e6)}`, { signal: ctl.signal }); clearTimeout(t);
    if (!r.ok) throw 0;
    return await createImageBitmap(await r.blob());
  } catch { return null; }
}
export async function bgEffect(track, bgImg) {
  await loadSdk();
  const vid = document.createElement('video'); vid.muted = true; vid.playsInline = true; vid.srcObject = new MediaStream([track]);
  await vid.play();
  if (!vid.videoWidth) await new Promise((r) => { vid.onloadeddata = r; setTimeout(r, 2000); });
  const w = vid.videoWidth || 640, hgt = vid.videoHeight || 480;
  const cv = document.createElement('canvas'); cv.width = w; cv.height = hgt; const ctx = cv.getContext('2d');
  const seg = new window.SelfieSegmentation({ locateFile: (f) => '/js/vendor/mp/' + f });
  seg.setOptions({ modelSelection: 1 });
  const paintBg = () => {
    if (bgImg) { const sc = Math.max(w / bgImg.width, hgt / bgImg.height); const bw = bgImg.width * sc, bh = bgImg.height * sc; ctx.drawImage(bgImg, (w - bw) / 2, (hgt - bh) / 2, bw, bh); }
    else { const g = ctx.createLinearGradient(0, 0, w, hgt); g.addColorStop(0, '#2b5876'); g.addColorStop(1, '#4e4376'); ctx.fillStyle = g; ctx.fillRect(0, 0, w, hgt); }
  };
  seg.onResults((r) => {
    ctx.save(); ctx.clearRect(0, 0, w, hgt);
    ctx.filter = 'blur(2px)'; ctx.drawImage(r.segmentationMask, 0, 0, w, hgt); ctx.filter = 'none';   // soft edge
    ctx.globalCompositeOperation = 'source-in'; ctx.drawImage(r.image, 0, 0, w, hgt);                   // keep only the person
    ctx.globalCompositeOperation = 'destination-over'; paintBg();                                      // wallpaper behind
    ctx.restore();
  });
  await seg.initialize();
  let alive = true;
  const loop = async () => {
    if (!alive) return;
    try { if (vid.readyState >= 2) await seg.send({ image: vid }); } catch {}
    if (!alive) return;
    if (document.hidden) setTimeout(loop, 40); else requestAnimationFrame(loop);
  };
  loop();
  const out = cv.captureStream(30).getVideoTracks()[0];
  return { track: out, stop() { alive = false; try { out.stop(); } catch {} try { seg.close(); } catch {} vid.srcObject = null; } };
}
