import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import jwt from 'jsonwebtoken';
import webpush from 'web-push';

let server, base, db, sendPush, publicLookup, dataDir;
const tokens = {};
const keys = { p256dh: 'p'.repeat(87), auth: 'a'.repeat(22) };
const endpoint = (name) => `https://push.example.com/send/${name}`;

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-'));
  process.env.DATA_DIR = dataDir;
  process.env.JWT_SECRET = 'test-secret';
  db = (await import('../db.mjs')).default;
  ({ sendPush, publicLookup } = await import('../push.mjs'));
  const router = (await import('./push.mjs')).default;
  for (const name of ['ann', 'bob']) {
    db.prepare('INSERT INTO users (id, email) VALUES (?, ?)').run(name, `${name}@test`);
    tokens[name] = jwt.sign({ userId: name }, process.env.JWT_SECRET);
  }
  server = express().use(express.json()).use('/api/push', router).listen(0);
  base = `http://localhost:${server.address().port}/api/push`;
});

afterAll(() => {
  server.close();
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.VAPID_PUBLIC_KEY = 'public';
  process.env.VAPID_PRIVATE_KEY = 'private';
  process.env.VAPID_SUBJECT = 'mailto:ops@example.com';
  db.prepare('DELETE FROM push_subscriptions').run();
  vi.restoreAllMocks();
});

const post = (url, body, user = 'ann') =>
  fetch(base + url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokens[user]}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const owners = () => db.prepare('SELECT user_id, endpoint FROM push_subscriptions ORDER BY rowid').all();
const subscribe = (name, user) => post('/subscribe', { endpoint: endpoint(name), keys }, user);

describe('push routes', () => {
  it('is off without keys', async () => {
    delete process.env.VAPID_PRIVATE_KEY;
    const config = await fetch(`${base}/config`, { headers: { Authorization: `Bearer ${tokens.ann}` } });
    expect(await config.json()).toEqual({ publicKey: null });
    expect((await subscribe('phone')).status).toBe(404);
    expect(await sendPush('ann', {})).toEqual({ sent: 0, failed: 0, removed: 0 });
  });

  it('is off without a contact subject', async () => {
    delete process.env.VAPID_SUBJECT;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await subscribe('phone')).status).toBe(404);
  });

  it('will not connect to a name that resolves to a private address', async () => {
    const lookup = (options) => new Promise((resolve) => publicLookup('localhost', options, (error) => resolve(error)));
    expect((await lookup({})).message).toContain('private address');
    expect((await lookup({ all: true })).message).toContain('private address');
  });

  it('requires a signed-in user', async () => {
    expect((await fetch(`${base}/config`)).status).toBe(401);
  });

  it('gives a device to whoever subscribed it last, and only its owner can remove it', async () => {
    await subscribe('phone', 'ann');
    await subscribe('phone', 'bob');
    await post('/unsubscribe', { endpoint: endpoint('phone') }, 'ann');
    expect(owners()).toEqual([{ user_id: 'bob', endpoint: endpoint('phone') }]);
    await post('/unsubscribe', { endpoint: endpoint('phone') }, 'bob');
    expect(owners()).toEqual([]);
  });

  it('refuses endpoints that point somewhere private', async () => {
    for (const bad of ['http://push.example.com/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://localhost/x', 'https://db.internal/x', 'https://localhost./x', 'https://srv-captain--db./x', 'https://a.localhost./x', 'nope']) {
      expect((await post('/subscribe', { endpoint: bad, keys })).status, bad).toBe(400);
    }
  });

  it('caps the devices kept per user', async () => {
    for (let i = 0; i < 22; i++) await subscribe(`d${i}`);
    expect(owners()).toHaveLength(20);
    expect(owners()[0].endpoint).toBe(endpoint('d2'));
  });

  it('removes subscriptions the push service reports as gone, and keeps the others', async () => {
    for (const name of ['ok', 'gone', 'missing', 'broken']) await subscribe(name);
    const statuses = { gone: 410, missing: 404, broken: 500 };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(webpush, 'sendNotification').mockImplementation(async (subscription) => {
      const statusCode = statuses[subscription.endpoint.split('/').pop()];
      if (statusCode) throw Object.assign(new Error('refused'), { statusCode });
    });
    expect(await sendPush('ann', { title: 't' })).toEqual({ sent: 1, failed: 1, removed: 2 });
    expect(owners().map((row) => row.endpoint).sort()).toEqual([endpoint('broken'), endpoint('ok')]);
  });
});
