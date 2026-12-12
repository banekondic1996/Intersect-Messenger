// Web Push with an empty payload + VAPID (RFC 8292). Empty pushes need no payload encryption,
// and the push service never sees message content. The service worker shows a generic notification.
const enc = new TextEncoder();
const b64u = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function vapidAuth(endpoint, env) {
  const aud = new URL(endpoint).origin;
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({
    aud,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUBJECT || 'mailto:admin@example.com',
  })));
  const key = await crypto.subtle.importKey('jwk', JSON.parse(env.VAPID_PRIVATE_JWK), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${env.VAPID_PUBLIC}`;
}

// Returns { status, text } so failures can be shown in the in-app "test notification" button.
export async function sendPush(endpoint, env) {
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: await vapidAuth(endpoint, env), TTL: '86400', Urgency: 'high' },
    });
    const text = res.ok ? '' : (await res.text().catch(() => '')).slice(0, 200);
    if (!res.ok) console.log('push failed', new URL(endpoint).host, res.status, text);
    return { status: res.status, text, host: new URL(endpoint).host };
  } catch (e) {
    console.log('push error', String(e && e.message || e));
    return { status: 0, text: String((e && e.message) || e), host: '' };
  }
}
