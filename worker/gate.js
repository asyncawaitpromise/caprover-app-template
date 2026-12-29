// Cloudflare Worker that guards the share hostname with signed, expiring magic links.
//   GET /_g/<token>  -> if the token is valid, set a cookie and redirect to /
//   anything else    -> forwarded to the tunnel only when the cookie holds a valid token, else 404
// Tokens are "<payload>.<signature>": payload is base64url JSON {exp, n}, signature
// is HMAC-SHA256 of the payload text, keyed with the LINK_SECRET binding.
const COOKIE_NAME = 'share_gate';
const LINK_PATH_PREFIX = '/_g/';
const encoder = new TextEncoder();

function base64UrlToBytes(text) {
  const base64 = text.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function readValidExpiry(token, secret) {
  try {
    const [payload, signature] = token.split('.');
    if (!payload || !signature) return null;

    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const isSigned = await crypto.subtle.verify('HMAC', key, base64UrlToBytes(signature), encoder.encode(payload));
    if (!isSigned) return null;

    const { exp } = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payload)));
    return exp * 1000 > Date.now() ? exp : null;
  } catch {
    return null;
  }
}

function readCookie(cookieHeader, name) {
  for (const part of (cookieHeader || '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

// The app never sees the gate cookie
function withoutGateCookie(request) {
  const remaining = (request.headers.get('Cookie') || '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith(`${COOKIE_NAME}=`))
    .join('; ');
  const headers = new Headers(request.headers);
  if (remaining) headers.set('Cookie', remaining);
  else headers.delete('Cookie');
  return new Request(request, { headers });
}

// x-share-gate lets the share script confirm the Worker is live
const notFound = () => new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store', 'x-share-gate': '1' } });

async function startSession(token, secret) {
  const expiry = await readValidExpiry(token, secret);
  if (!expiry) return notFound();

  const secondsLeft = Math.max(1, Math.floor(expiry - Date.now() / 1000));
  return new Response(null, {
    status: 302,
    headers: {
      Location: '/',
      'Cache-Control': 'no-store',
      'Set-Cookie': `${COOKIE_NAME}=${token}; Path=/; Max-Age=${secondsLeft}; Secure; HttpOnly; SameSite=Lax`,
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith(LINK_PATH_PREFIX)) {
      return startSession(url.pathname.slice(LINK_PATH_PREFIX.length), env.LINK_SECRET);
    }

    const token = readCookie(request.headers.get('Cookie'), COOKIE_NAME);
    if (!token || !(await readValidExpiry(token, env.LINK_SECRET))) return notFound();

    return fetch(withoutGateCookie(request));
  },
};
