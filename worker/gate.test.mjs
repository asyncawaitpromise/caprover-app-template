import { afterEach, describe, expect, it, vi } from 'vitest';
import gate from './gate.js';
import { mintLinkToken, parseDuration } from '../scripts/share/lib/linkToken.mjs';

const SECRET = 'test-secret-value';
const env = { LINK_SECRET: SECRET };
const requestFor = (path, headers = {}) => new Request(`https://share.example.test${path}`, { headers });

afterEach(() => vi.unstubAllGlobals());

describe('magic link entry', () => {
  it('sets a locked-down cookie and redirects home for a valid link', async () => {
    const token = mintLinkToken(SECRET, 600);
    const response = await gate.fetch(requestFor(`/_g/${token}`), env);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/');
    const cookie = response.headers.get('Set-Cookie');
    for (const part of [`share_gate=${token}`, 'HttpOnly', 'Secure', 'SameSite=Lax']) expect(cookie).toContain(part);
  });

  it('gives 404 for expired, tampered, wrongly signed and malformed links', async () => {
    const valid = mintLinkToken(SECRET, 600);
    const [payload, signature] = valid.split('.');
    const forged = `${Buffer.from(JSON.stringify({ exp: 9999999999 })).toString('base64url')}.${signature}`;
    const flipped = `${payload}.${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`;

    for (const token of [mintLinkToken(SECRET, -5), forged, flipped, mintLinkToken('another-secret', 600), 'garbage', '']) {
      const response = await gate.fetch(requestFor(`/_g/${token}`), env);
      expect(response.status, token).toBe(404);
      expect(response.headers.get('Set-Cookie')).toBeNull();
    }
  });
});

describe('guarded requests', () => {
  it('gives strangers 404 and never calls the origin', async () => {
    const originFetch = vi.fn();
    vi.stubGlobal('fetch', originFetch);
    for (const cookie of [undefined, 'share_gate=nope', `share_gate=${mintLinkToken(SECRET, -1)}`]) {
      const response = await gate.fetch(requestFor('/api/x', cookie ? { Cookie: cookie } : {}), env);
      expect(response.status).toBe(404);
      expect(response.headers.get('x-share-gate')).toBe('1');
    }
    expect(originFetch).not.toHaveBeenCalled();
  });

  it('forwards a valid cookie holder, without the gate cookie', async () => {
    const originFetch = vi.fn(async () => new Response('app'));
    vi.stubGlobal('fetch', originFetch);
    const cookie = `theme=night; share_gate=${mintLinkToken(SECRET, 600)}`;

    expect(await (await gate.fetch(requestFor('/', { Cookie: cookie }), env)).text()).toBe('app');
    expect(originFetch.mock.calls[0][0].headers.get('Cookie')).toBe('theme=night');
  });
});

describe('parseDuration', () => {
  it('accepts seconds, minutes and hours, and nothing else', () => {
    expect([parseDuration('90s'), parseDuration('15m'), parseDuration('2h')]).toEqual([90, 900, 7200]);
    for (const bad of ['soon', '0m', '-5m', '5d', '']) expect(() => parseDuration(bad)).toThrow();
  });
});
