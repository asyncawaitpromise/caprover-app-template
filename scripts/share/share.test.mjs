// Runs the real CLI against a stand-in Cloudflare: a fake API, a fake edge that
// behaves according to what the API was told, and a fake cloudflared.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import gate from '../../worker/gate.js';

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const HOST = 'share.example.test';
let directory, api, edge, app, env, cloud;

function freshCloud() {
  return { dns: [], tunnels: [], ingress: null, accessApps: [], routes: [], script: null, secret: null, org: null, providers: [], revoked: 0, denied: [], log: [], edgeBroken: false };
}

const mode = () => (cloud.accessApps[0]?.policies[0].decision === 'allow' ? 'protected' : cloud.routes.length ? 'link' : 'open');
const appUrl = () => cloud.ingress?.[0].service.startsWith('http://') && cloud.ingress[0].service;

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function apiHandler(req, res) {
  const url = new URL(req.url, 'http://x');
  const route = `${req.method} ${url.pathname.replace('/accounts/acc', '').replace('/zones/zone1', '')}`;
  const raw = await readBody(req);
  const body = req.headers['content-type']?.includes('json') ? JSON.parse(raw) : null;
  const reply = (result, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status < 300 ? { success: true, result } : { success: false, errors: [{ message: result }] }));
  };
  if (cloud.denied.some((part) => route.includes(part))) return reply('Authentication error', 403);
  if (cloud.holdNext === route) {
    cloud.holdNext = null;
    await new Promise((release) => (cloud.release = release));
  }

  if (route === 'GET /zones') return reply(url.searchParams.get('name') === 'example.test' ? [{ id: 'zone1', name: 'example.test', account: { id: 'acc' } }] : []);
  if (route === 'GET /cfd_tunnel') return reply(cloud.tunnels);
  if (route === 'POST /cfd_tunnel') return reply(cloud.tunnels[cloud.tunnels.push({ id: 'tun1' }) - 1]);
  if (route === 'GET /cfd_tunnel/tun1/token') return reply('connector-token');
  if (route === 'PUT /cfd_tunnel/tun1/configurations') {
    cloud.ingress = body.config.ingress;
    cloud.log.push(appUrl() ? `route app (${mode()})` : 'route nothing');
    return reply({});
  }
  if (route === 'GET /dns_records') return reply(cloud.dns);
  if (route === 'POST /dns_records') return reply(cloud.dns[cloud.dns.push({ id: 'dns1', ...body }) - 1]);
  if (route === 'PUT /dns_records/dns1') return reply(body);
  if (route === 'GET /access/organizations') return cloud.org ? reply(cloud.org) : reply('access.api.error.not_enabled', 404);
  if (route === 'POST /access/organizations') return reply((cloud.org = body));
  if (route === 'GET /access/identity_providers') return reply(cloud.providers);
  if (route === 'POST /access/identity_providers') return reply(cloud.providers.push(body));
  if (route === 'GET /access/apps') return reply(cloud.accessApps);
  if (route === 'POST /access/apps' || route === 'PUT /access/apps/app1') {
    cloud.accessApps = [{ id: 'app1', ...body }];
    cloud.log.push(body.policies[0].decision === 'allow' ? 'login on' : 'login off');
    return reply(cloud.accessApps[0]);
  }
  if (route === 'POST /access/apps/app1/revoke_tokens') return reply(++cloud.revoked);
  if (route === 'GET /workers/scripts') return reply([]);
  if (route.startsWith('PUT /workers/scripts/')) {
    cloud.secret = JSON.parse(raw.toString().match(/\{"main_module".*\}/)[0]).bindings[0].text;
    return reply({});
  }
  if (route === 'GET /workers/routes') return reply(cloud.routes);
  if (route === 'POST /workers/routes') {
    cloud.log.push('worker on');
    return reply(cloud.routes[cloud.routes.push({ id: 'r1', ...body }) - 1]);
  }
  if (route === 'DELETE /workers/routes/r1') {
    cloud.log.push('worker off');
    cloud.routes = [];
    return reply({});
  }
  reply(`unexpected ${route}`, 404);
}

// What a visitor gets: Access first, then the Worker, then the tunnel
async function edgeHandler(req, res) {
  const send = async (response) => {
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  };
  if (cloud.edgeBroken) return send(new Response('still the old config'));
  if (mode() === 'protected') return send(new Response(null, { status: 302, headers: { Location: 'https://team.cloudflareaccess.com/login' } }));
  const origin = async () => {
    if (!appUrl()) return new Response('nothing routed', { status: 404 });
    return new Response(await (await fetch(appUrl() + req.url)).text());
  };
  if (mode() === 'open') return send(await origin());
  const response = await gate.fetch(new Request(`https://${HOST}${req.url}`, { headers: req.headers }), { LINK_SECRET: cloud.secret });
  return send(response);
}

const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer((req, res) => void handler(req, res)).listen(0, '127.0.0.1', () => resolve(server));
});
const freePort = async () => {
  const server = await listen(() => {});
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
};

const run = (...args) => new Promise((resolve) => {
  execFile(process.execPath, [cli, ...args], { env, timeout: 30_000 }, (error, stdout, stderr) =>
    resolve({ code: error?.code ?? 0, out: stdout + stderr }));
});

const writeEnvFile = (extra = '') =>
  fs.writeFileSync(env.SHARE_ENV_FILE, `CF_API_TOKEN=token\nCF_TUNNEL_HOSTNAME=${HOST}   # inline comment\nCF_ACCESS_EMAILS=me@example.test\n${extra}`);
const session = () => {
  const file = path.join(env.SHARE_STATE_DIR, HOST, 'session.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
};
const isAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const until = async (test, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await test()) return true;
  return false;
};
async function withConfig(changes, test) {
  const original = fs.readFileSync(env.SHARE_CONFIG, 'utf8');
  fs.writeFileSync(env.SHARE_CONFIG, JSON.stringify({ ...JSON.parse(original), ...changes }));
  try {
    await test();
  } finally {
    fs.writeFileSync(env.SHARE_CONFIG, original);
  }
}
const visit = (url = '/', headers = {}) => fetch(env.SHARE_PUBLIC_URL + url, { headers, redirect: 'manual' });

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'share-'));
  api = await listen(apiHandler);
  edge = await listen(edgeHandler);
  const port = await freePort();
  app = path.join(directory, 'app.mjs');
  fs.writeFileSync(app, `import http from 'node:http';
    http.createServer((q, r) => r.end('app ' + process.env.NODE_ENV)).listen(${port}, process.env.BIND_HOST);`);
  const cloudflared = path.join(directory, 'cloudflared');
  fs.writeFileSync(cloudflared, '#!/bin/sh\n[ "$1" = --version ] && echo fake && exit\nexec sleep 60\n', { mode: 0o755 });
  fs.writeFileSync(path.join(directory, 'share.config.json'), JSON.stringify({ port, start: `exec node ${app}` }));
  env = {
    ...process.env,
    CF_API_BASE: `http://127.0.0.1:${api.address().port}`,
    SHARE_PUBLIC_URL: `http://127.0.0.1:${edge.address().port}`,
    SHARE_ENV_FILE: path.join(directory, 'env'),
    SHARE_STATE_DIR: path.join(directory, 'state'),
    SHARE_CONFIG: path.join(directory, 'share.config.json'),
    SHARE_CONFIRM_TIMEOUT_MS: '4000',
    CLOUDFLARED_BIN: cloudflared,
  };
});

beforeEach(async () => {
  cloud = freshCloud();
  writeEnvFile();
  expect((await run('init')).code).toBe(0);
  await run('unshare');
  cloud.log = [];
}, 40_000);

afterAll(async () => {
  await run('unshare');
  api.close();
  edge.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('share:init', { timeout: 30_000 }, () => {
  it('creates each piece once however often it runs', async () => {
    expect((await run('init')).code).toBe(0);
    expect([cloud.tunnels.length, cloud.dns.length, cloud.accessApps.length, cloud.providers.length]).toEqual([1, 1, 1, 1]);
    expect(cloud.org.auth_domain).toBe('example.cloudflareaccess.com');
    expect(fs.readFileSync(env.SHARE_ENV_FILE, 'utf8')).toContain('CF_TUNNEL_TOKEN=connector-token');
  });

  it('names the missing permissions', async () => {
    cloud = freshCloud();
    cloud.denied = ['GET /dns_records', 'GET /cfd_tunnel'];
    writeEnvFile();
    const { code, out } = await run('init');
    expect(code).toBe(1);
    expect(out).toContain('Zone › DNS › Edit');
    expect(out).toContain('Cloudflare Tunnel › Edit');
    expect(cloud.tunnels).toEqual([]);
  });

  it('refuses to take over a hostname that already has a record', async () => {
    cloud = freshCloud();
    cloud.dns = [{ id: 'dns1', type: 'A', content: '203.0.113.7' }];
    writeEnvFile();
    const { code, out } = await run('init');
    expect(code).toBe(1);
    expect(out).toContain('already has a DNS record');
    expect(cloud.dns[0].content).toBe('203.0.113.7');
  });
});

describe('sessions', { timeout: 40_000 }, () => {
  it('defaults to login, runs the app in production mode and tears everything down', async () => {
    const { code, out } = await run('share');
    expect(code, out).toBe(0);
    expect((await visit()).headers.get('location')).toContain('cloudflareaccess.com');
    expect(await (await fetch(appUrl())).text()).toBe('app production');
    expect(cloud.log).toEqual(['route nothing', 'login on', 'route app (protected)']);

    const { serverPid, connectorPid } = session();
    await run('unshare');
    expect(await until(() => !isAlive(serverPid) && !isAlive(connectorPid))).toBe(true);
    expect(appUrl()).toBe(false);
    expect(session()).toBeNull();
  });

  it('link mode: the link works, strangers and tampered links get 404, and it dies with the session', async () => {
    const { out } = await run('share', '--link', '--for', '10m');
    const [link] = out.match(/\/_g\/\S+/);
    expect(cloud.log).toEqual(['route nothing', 'worker on', 'login off', 'route app (link)']);
    expect((await visit('/')).status).toBe(404);
    expect((await visit(link.slice(0, -4) + 'AAAA')).status).toBe(404);
    const entry = await visit(link);
    expect(entry.status).toBe(302);

    await run('unshare');
    expect(mode()).toBe('protected');
    await run('share', '--link');
    expect((await visit(link)).status).toBe(404);
  });

  it('a timed session stops the server and tunnel by itself and leaves it protected', async () => {
    const { out } = await run('share', '--open', '--for', '2s');
    expect(out).toContain('session ends');
    const { serverPid, connectorPid } = session();
    expect(await until(() => session() === null, 15_000)).toBe(true);
    expect([isAlive(serverPid), isAlive(connectorPid), appUrl(), mode()]).toEqual([false, false, false, 'protected']);
  });

  it('never routes the app when the guard cannot be confirmed', async () => {
    cloud.edgeBroken = true;
    const { code, out } = await run('share');
    expect(code).toBe(1);
    expect(out).toContain('could not confirm');
    expect(cloud.log.some((entry) => entry.startsWith('route app'))).toBe(false);
    expect(session()).toBeNull();
  });

  it('time-boxes less protection, and `protect on` removes that limit again', async () => {
    await run('share');
    expect(session().endsAt).toBeNull();
    await run('tunnel', 'protect', 'off');
    expect(mode()).toBe('open');
    expect(Date.parse(session().endsAt) - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    cloud.log = [];
    await run('tunnel', 'protect', 'on');
    expect(cloud.log).toEqual(['route nothing', 'login on', 'route app (protected)']);
    expect(session().endsAt).toBeNull();
  });

  it('switches to link mode without exposing the app in between', async () => {
    await run('share');
    cloud.log = [];
    const { out } = await run('tunnel', 'protect', 'link', '--for', '5m');
    expect(out).toContain('/_g/');
    expect(cloud.log).toEqual(['route nothing', 'worker on', 'login off', 'route app (link)']);
  });

  it('refuses a port that something else is using', async () => {
    const { port } = JSON.parse(fs.readFileSync(env.SHARE_CONFIG, 'utf8'));
    const other = http.createServer().listen(port, '127.0.0.1');
    const { code, out } = await run('share', '--open');
    other.close();
    expect(code).toBe(1);
    expect(out).toContain('already in use');
    expect(cloud.ingress?.[0].service).toBe('http_status:404');
  });

  it('keeps the Cloudflare credentials out of the shared app', async () => {
    const probe = path.join(directory, 'probe.mjs');
    fs.writeFileSync(probe, `import http from 'node:http';
      http.createServer((q, r) => r.end(JSON.stringify(Object.entries(process.env).filter(([k, v]) => k.startsWith('CF_') && v && !k.startsWith('CF_API_BASE')))))
        .listen(process.env.PORT, process.env.BIND_HOST);`);
    await withConfig({ start: `exec node ${probe}` }, async () => {
      expect((await run('share')).code).toBe(0);
      expect(await (await fetch(appUrl())).json()).toEqual([]);
    });
  });

  it('stops a server that ignores SIGTERM', async () => {
    const stubborn = path.join(directory, 'stubborn.mjs');
    fs.writeFileSync(stubborn, `import http from 'node:http';
      process.on('SIGTERM', () => {});
      http.createServer((q, r) => r.end('still here')).listen(process.env.PORT, process.env.BIND_HOST);`);
    await withConfig({ start: `exec node ${stubborn}` }, async () => {
      await run('share');
      const { serverPid } = session();
      expect((await run('unshare')).code).toBe(0);
      expect(isAlive(serverPid)).toBe(false);
    });
  });

  it('ends the session when the server dies, so nothing else is exposed on its port', async () => {
    await run('share', '--open');
    const { serverPid, connectorPid } = session();
    process.kill(serverPid, 'SIGKILL');
    expect(await until(() => session() === null, 15_000)).toBe(true);
    expect([isAlive(connectorPid), appUrl(), mode()]).toEqual([false, false, 'protected']);
  });

  it('stops the processes even when .env.local has lost its Cloudflare settings', async () => {
    await run('share', '--open', '--for', '3s');
    const { serverPid, connectorPid } = session();
    fs.writeFileSync(env.SHARE_ENV_FILE, '');
    expect(await until(() => !isAlive(serverPid) && !isAlive(connectorPid), 15_000)).toBe(true);
    // the monitor read its settings when it started, so it can still restore
    expect(await until(() => mode() === 'protected')).toBe(true);
    writeEnvFile();
    await run('init');

    await run('share', '--open');
    const running = session();
    fs.writeFileSync(env.SHARE_ENV_FILE, '');
    expect((await run('unshare')).code).toBe(1);
    expect([isAlive(running.serverPid), isAlive(running.connectorPid)]).toEqual([false, false]);
    writeEnvFile(`CF_ACCOUNT_ID=acc\nCF_ZONE_ID=zone1\nCF_TUNNEL_ID=tun1\nCF_TUNNEL_TOKEN=connector-token\n`);
  });

  it('closes the session if opening up fails half way', async () => {
    await run('share');
    const { serverPid } = session();
    cloud.denied = ['DELETE /workers/routes'];
    cloud.routes = [{ id: 'r1', pattern: `${HOST}/*`, script: 'share-gate-share-example-test' }];
    const { code, out } = await run('tunnel', 'protect', 'off');
    expect(code).toBe(1);
    expect(out).toContain('session has been stopped');
    expect([isAlive(serverPid), appUrl()]).toEqual([false, false]);
  });

  it("leaves someone else's Worker route and Access app alone", async () => {
    cloud.routes = [{ id: 'r1', pattern: `${HOST}/*`, script: 'users-own-worker' }];
    expect((await run('init')).out).toContain('users-own-worker');
    expect((await run('share', '--link')).code).toBe(1);
    await run('share', '--open');
    await run('unshare');
    expect(cloud.routes).toHaveLength(1);

    cloud.accessApps[0].name = 'their app';
    const theirs = JSON.stringify(cloud.accessApps);
    expect((await run('share', '--open')).code).toBe(1);
    expect(JSON.stringify(cloud.accessApps)).toBe(theirs);
  });

  it('cleans up after Ctrl-C during setup, and nothing undoes the cleanup', async () => {
    cloud.edgeBroken = true;
    const child = spawn(process.execPath, [cli, 'share', '--link'], { env: { ...env, SHARE_CONFIRM_TIMEOUT_MS: '30000' } });
    const exited = new Promise((resolve) => child.on('exit', resolve));
    expect(await until(() => cloud.log.includes('login off'))).toBe(true);
    const { serverPid, connectorPid } = session();
    child.kill('SIGINT');
    expect(await exited).toBe(1);
    expect([isAlive(serverPid), isAlive(connectorPid), appUrl(), mode(), session()]).toEqual([false, false, false, 'protected', null]);
  });

  it('a slow restore from an expired session cannot orphan the next one', async () => {
    await run('share', '--open', '--for', '2s');
    cloud.holdNext = 'PUT /cfd_tunnel/tun1/configurations';
    expect(await until(() => cloud.release)).toBe(true);
    const { monitorPid } = session();
    expect((await run('share', '--open')).code).toBe(0);
    cloud.release();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(isAlive(monitorPid)).toBe(false);
    expect(session()).not.toBeNull();
    const { serverPid, connectorPid } = session();
    await run('unshare');
    expect([isAlive(serverPid), isAlive(connectorPid)]).toEqual([false, false]);
  });

  it('restores the login with the current email list', async () => {
    await run('share', '--for', '4s');
    await run('tunnel', 'allow', 'friend@example.test');
    expect(await until(() => session() === null, 15_000)).toBe(true);
    expect(cloud.accessApps[0].policies[0].include).toHaveLength(2);
  });

  it('allows and revokes people, ending their logins', async () => {
    await run('tunnel', 'allow', 'Friend@Example.test');
    expect(cloud.accessApps[0].policies[0].include).toHaveLength(2);
    await run('tunnel', 'revoke', 'friend@example.test');
    expect(cloud.revoked).toBe(1);
    expect((await run('tunnel', 'revoke', 'me@example.test')).out).toContain('refusing');
  });
});
