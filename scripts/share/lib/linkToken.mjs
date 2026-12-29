import { createHmac, randomBytes } from 'node:crypto';

export function mintLinkToken(secret, ttlSeconds) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = Buffer.from(JSON.stringify({ exp, n: randomBytes(6).toString('base64url') })).toString('base64url');
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
}

export function parseDuration(text) {
  const match = /^(\d+)\s*(s|m|h)$/.exec(String(text).trim());
  const seconds = match && Number(match[1]) * { s: 1, m: 60, h: 3600 }[match[2]];
  if (!seconds) throw new Error(`bad duration "${text}": use e.g. 90s, 15m, 2h`);
  return seconds;
}
