// Bridge to the Android app (Capacitor). On the website every call is a harmless no-op.
const C = window.Capacitor;
export const native = !!(C && C.isNativePlatform && C.isNativePlatform());
// The Android WebView has no Notification API; the shim lets the existing code treat notifications as allowed (the real ones come from the native side)
if (native && !('Notification' in window)) window.Notification = { permission: 'granted', requestPermission: async () => 'granted' };
// Without a bundler the global Capacitor object has no registerPlugin(); the native bridge exposes registered plugins under Capacitor.Plugins
const P = native ? (typeof C.registerPlugin === 'function' ? C.registerPlugin('IntersectNative') : C.Plugins && C.Plugins.IntersectNative) : null;
const safe = async (fn, fallback) => { try { if (!P) return fallback; return await fn(); } catch { return fallback; } };

const b64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = rej; r.readAsDataURL(blob); });

export const nat = {
  // keeps the app connected in the background (foreground service) so messages and calls arrive like on the website
  // privacy: hides the app in the task switcher / screenshots and covers it with a solid screen while it is in the background
  privacy: (on) => native && safe(() => P.setPrivacy({ on })),
  uncover: () => native && safe(() => P.uncover()),
  incomingCall: (name) => native && safe(() => P.incomingCall({ name })),
  callCancel: () => native && safe(() => P.callCancel()),
  openUrl: (url) => native && safe(() => P.openUrl({ url })),
  pendingSso: async () => (native ? (await safe(() => P.pendingSso(), {})).url || '' : ''),
  onSso: (cb) => native && safe(() => P.addListener('sso', (e) => cb(e && e.url))),
  exitApp: () => native && safe(() => P.exitApp()),
  connectionSettings: () => native && safe(() => P.openConnectionSettings()),
  fcmError: '',
  fcmToken: async () => {
    if (!native || !P) return '';
    try { return (await Promise.race([P.fcmToken(), new Promise((_, no) => setTimeout(() => no(new Error('timed out: this phone cannot reach Google (no Google Play services?)')), 10000))])).token || ''; }
    catch (e) { nat.fcmError = String((e && e.message) || e); return ''; }
  },
  onFcmToken: (cb) => native && safe(() => P.addListener('fcmToken', (e) => cb(e && e.token))),
  upDistributors: () => (native ? safe(() => P.upDistributors(), { list: [], current: '', endpoint: '' }) : { list: [], current: '', endpoint: '' }),
  upRegister: (distributor) => (native ? safe(() => P.upRegister({ distributor }), null) : null),
  upUnregister: () => native && safe(() => P.upUnregister()),
  onUpEndpoint: (cb) => native && safe(() => P.addListener('upEndpoint', (e) => cb((e && e.endpoint) || ''))),
  // fallback without Firebase/UnifiedPush: Android wakes the app about every 10 minutes to check for new messages (cfg = what to check)
  poll: (cfg) => native && safe(() => (cfg ? P.pollStart({ cfg: JSON.stringify(cfg) }) : P.pollStop())),
  permissions: () => native && safe(() => P.requestPermissions()),
  notify: (title, body, tag) => native && safe(() => P.notify({ title, body, tag: tag || '' })),
  clearNotifications: () => native && safe(() => P.clearNotifications()),
  // call audio routing: 'earpiece' | 'speaker' | 'bluetooth'
  routes: () => (native ? safe(() => P.audioRoutes(), { routes: ['earpiece', 'speaker'], current: 'earpiece' }) : null),
  setRoute: (route) => native && safe(() => P.setAudioRoute({ route })),
  voicePlay: async (blob, pos) => native && P.voicePlay({ data: await b64(blob), pos: pos || 0 }),
  voiceControl: (op, extra) => native ? safe(() => P.voiceControl({ op, ...(extra || {}) }), { ended: true }) : null,
  callMode: (on) => native && safe(() => P.callMode({ on })),
  saveToGallery: async (blob, name) => native && safe(async () => P.saveToGallery({ data: await b64(blob), name: name || 'intersect', mime: blob.type || 'application/octet-stream' }), null),
};
