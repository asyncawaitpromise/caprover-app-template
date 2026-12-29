import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import jwt from 'jsonwebtoken';

let server, base, db, appEvents, dataDir;
const tokens = {};

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'widgets-'));
  process.env.DATA_DIR = dataDir;
  process.env.JWT_SECRET = 'test-secret';
  db = (await import('../db.mjs')).default;
  appEvents = (await import('../events.mjs')).default;
  const router = (await import('./widgets.mjs')).default;
  for (const name of ['ann', 'bob']) {
    db.prepare('INSERT INTO users (id, email) VALUES (?, ?)').run(name, `${name}@test`);
    tokens[name] = jwt.sign({ userId: name }, process.env.JWT_SECRET);
  }
  const app = express().use(express.json()).use('/api/widgets', router);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api/widgets`;
});

afterAll(() => {
  server.close();
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function call(method, url = '', body, user = 'ann', headers = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { Authorization: `Bearer ${tokens[user]}`, 'Content-Type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, ...(await res.json()) };
}

const changes = async (since = 0, user) => call('GET', `?since=${since}`, undefined, user);
const now = Date.now();

describe('widgets sync API', () => {
  it('does not duplicate a retried write or announce it twice', async () => {
    const id = crypto.randomUUID();
    let events = 0;
    const count = () => events++;
    appEvents.on('update:ann', count);
    await call('PUT', `/${id}`, { title: 'a', done: false, updatedAt: now });
    const { cursor } = await changes();
    await call('PUT', `/${id}`, { title: 'a', done: false, updatedAt: now });
    appEvents.off('update:ann', count);

    expect((await changes()).changes.filter((w) => w.id === id)).toHaveLength(1);
    expect((await changes(cursor)).changes).toEqual([]);
    expect(events).toBe(1);
  });

  it('keeps the newer edit when an older one arrives late', async () => {
    const id = crypto.randomUUID();
    await call('PUT', `/${id}`, { title: 'newer', updatedAt: now + 10 });
    const { record } = await call('PUT', `/${id}`, { title: 'older', updatedAt: now });
    expect(record.title).toBe('newer');
  });

  it('applies a retried write once, even from a fast clock after someone else edited', async () => {
    const id = crypto.randomUUID();
    const write = { title: 'from A', updatedAt: now + 3_600_000 };
    const key = { 'Idempotency-Key': 'write-1' };
    const first = await call('PUT', `/${id}`, write, 'ann', key);
    await call('PUT', `/${id}`, { title: 'from B', updatedAt: first.record.updatedAt + 1 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const retry = await call('PUT', `/${id}`, write, 'ann', key);
    expect(retry.record.title).toBe('from B');
  });

  it('returns tombstones after the cursor and does not resurrect from a stale write', async () => {
    const id = crypto.randomUUID();
    await call('PUT', `/${id}`, { title: 'x', updatedAt: now });
    const { cursor } = await changes();
    await call('DELETE', `/${id}?updatedAt=${now + 5}`);
    await call('PUT', `/${id}`, { title: 'x', updatedAt: now + 1 });
    expect((await changes(cursor)).changes).toMatchObject([{ id, deleted: true }]);
  });

  it('keeps users apart even when they pick the same id', async () => {
    const id = crypto.randomUUID();
    await call('PUT', `/${id}`, { title: 'ann', updatedAt: now });
    await call('PUT', `/${id}`, { title: 'bob', updatedAt: now }, 'bob');
    expect((await changes(0, 'bob')).changes.map((w) => w.title)).toEqual(['bob']);
    expect((await changes()).changes.find((w) => w.id === id).title).toBe('ann');
  });

  it('limits how far ahead a client clock can be', async () => {
    const { record } = await call('PUT', `/${crypto.randomUUID()}`, { title: 'skew', updatedAt: now * 2 });
    expect(record.updatedAt).toBeLessThan(now + 6 * 60 * 1000);
  });

  it('rejects bad input', async () => {
    expect((await call('PUT', '/nope', { title: 'a', updatedAt: now })).status).toBe(400);
    expect((await call('PUT', `/${crypto.randomUUID()}`, { title: '  ', updatedAt: now })).status).toBe(400);
    expect((await call('PUT', `/${crypto.randomUUID()}`, { title: 'a' })).status).toBe(400);
    expect((await call('GET', '?since=abc')).status).toBe(400);
  });
});
