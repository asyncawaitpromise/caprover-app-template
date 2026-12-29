// Starts the real server in a folder whose only configuration is .env.local
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('./index.mjs', import.meta.url));
let directory, server, base;

const freePort = () => new Promise((resolve) => {
  const probe = net.createServer().listen(0, () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'env-'));
  const port = await freePort();
  fs.writeFileSync(path.join(directory, '.env.local'), [
    `PORT=${port}`,
    'JWT_SECRET=test-secret',
    'NODE_ENV=production',
    `DATA_DIR=${path.join(directory, 'data')}`,
    'ADMIN_USERS=[{"email":"boss@example.test","password":"password123"}]',
  ].join('\n'));
  base = `http://127.0.0.1:${port}`;
  // Only what is needed to run node, so nothing is inherited from this process
  server = spawn(process.execPath, [entry], { cwd: directory, env: { PATH: process.env.PATH } });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => String(chunk).includes('Server running') && resolve());
    server.on('exit', (code) => reject(new Error(`server exited with ${code}`)));
  });
}, 20_000);

afterAll(() => {
  server.kill();
  fs.rmSync(directory, { recursive: true, force: true });
});

const post = (url, body) =>
  fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('.env.local', () => {
  it('is loaded before the routes read it, so ADMIN_USERS keeps admin on sign-in', async () => {
    const res = await post('/api/auth/signin', { email: 'boss@example.test', password: 'password123' });
    expect((await res.json()).user.is_admin).toBe(1);
  });

  it('can switch off the dev login with NODE_ENV', async () => {
    expect((await post('/api/auth/dev-login', {})).status).toBe(404);
  });
});
