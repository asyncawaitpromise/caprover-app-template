// Starting, changing and ending a sharing session.

import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { uptime } from 'node:os';
import * as cloudflare from './lib/cloudflare.mjs';
import { findCloudflared } from './lib/cloudflared.mjs';
import { cliPath, loadEnv, loadShareConfig, projectRoot, readEmails, requireHostname, requireKeys, saveEnvValue, statePaths } from './lib/config.mjs';
import { mintLinkToken, parseDuration } from './lib/linkToken.mjs';
import { applyMode, confirmGuard, describeMode, ensureLinkSecret, LINK, OPEN, PROTECTED, readMode } from './lib/modes.mjs';
import { clearSession, isAlive, isPortTaken, readSession, saveSession, startDetached, stopGroup, waitForPort } from './lib/processes.mjs';

const DEFAULT_LIFETIME = { [OPEN]: '5m', [LINK]: '30m', [PROTECTED]: null };
const RESTORE_ATTEMPTS = 5;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function getContext() {
  const env = loadEnv();
  requireKeys(env, ['CF_API_TOKEN', 'CF_TUNNEL_HOSTNAME']);
  const hostname = requireHostname(env);
  requireKeys(env, ['CF_ACCOUNT_ID', 'CF_ZONE_ID', 'CF_TUNNEL_ID', 'CF_TUNNEL_TOKEN'], ': run `pnpm share:init` first');
  return {
    env,
    hostname,
    account: env.CF_ACCOUNT_ID,
    zoneId: env.CF_ZONE_ID,
    tunnelId: env.CF_TUNNEL_ID,
    cf: cloudflare.createClient(env.CF_API_TOKEN),
    paths: statePaths(hostname),
    // The override exists for the tests
    publicUrl: process.env.SHARE_PUBLIC_URL || `https://${hostname}`,
  };
}

function printLink(context, seconds) {
  const token = mintLinkToken(ensureLinkSecret(context), seconds);
  console.log(`magic link (no login needed):\n${context.publicUrl}/_g/${token}`);
}

const secondsUntil = (endsAt) => Math.max(1, Math.ceil((Date.parse(endsAt) - Date.now()) / 1000));

// --- timer -----------------------------------------------------------------

function clearTimer(context) {
  const session = readSession(context.paths.session);
  stopGroup(session.timerPid);
  saveSession(context.paths.session, { ...session, timerPid: null, endsAt: null });
}

function setTimer(context, seconds) {
  clearTimer(context);
  const session = readSession(context.paths.session);
  const endsAt = new Date(Date.now() + seconds * 1000).toISOString();
  const timerPid = startDetached(process.execPath, [cliPath, 'expire', endsAt], { logPath: context.paths.timerLog, cwd: projectRoot });
  saveSession(context.paths.session, { ...session, timerPid, endsAt });
  console.log(`session ends ${endsAt}: the tunnel and server stop on their own`);
  return endsAt;
}

/** Runs in the detached timer process. Polls the wall clock, so sleep can't delay it. */
export async function expire(endsAtText) {
  const endsAt = Date.parse(endsAtText);
  if (Number.isNaN(endsAt)) throw new Error('usage: expire <ISO time>');
  while (Date.now() < endsAt) await sleep(Math.min(1000, endsAt - Date.now()));
  console.log(`${new Date().toISOString()} session over`);
  await close(getContext(), { isTimer: true });
}

// --- ending ----------------------------------------------------------------

/** Points the tunnel at a local port, or at nothing. */
const route = (context, port) =>
  cloudflare.routeTunnel(context.cf, context.account, context.tunnelId, context.hostname, port && `http://127.0.0.1:${port}`);

async function restore(context) {
  await route(context, null);
  await applyMode(context, PROTECTED);
}

/** Stops the processes first (nothing is reachable after that), then puts Cloudflare back. */
export async function close(context, { isTimer = false } = {}) {
  const session = readSession(context.paths.session);
  // After a reboot the recorded process ids may belong to something else
  const isFromThisBoot = session && session.startedAt > Date.now() - uptime() * 1000;
  if (isFromThisBoot) {
    if (!isTimer) stopGroup(session.timerPid);
    stopGroup(session.connectorPid);
    stopGroup(session.serverPid);
  }
  if (session) saveSession(context.paths.session, { ...session, timerPid: null, connectorPid: null, serverPid: null });

  for (let attempt = 1; ; attempt++) {
    try {
      await restore(context);
      break;
    } catch (error) {
      if (attempt === RESTORE_ATTEMPTS) {
        throw new Error(`server and tunnel are stopped, but Cloudflare could not be reset to protected: ${error.message}\nRun \`pnpm unshare\` again when online.`);
      }
      await sleep(attempt * 2000);
    }
  }
  clearSession(context.paths.session);
}

export async function unshare() {
  await close(getContext());
  console.log('stopped: nothing is routed, and the hostname is back to PROTECTED');
}

// --- starting --------------------------------------------------------------

async function startServer(context, config, onStarted) {
  if (await isPortTaken(config.port)) {
    throw new Error(`port ${config.port} is already in use. Stop that process (is \`pnpm dev\` running?): share only exposes a server it started itself.`);
  }
  if (config.build) execSync(config.build, { cwd: projectRoot, stdio: 'inherit' });
  const env = {
    ...process.env,
    // Production mode: no passwordless dev login for guests
    NODE_ENV: 'production',
    BIND_HOST: '127.0.0.1',
    PORT: String(config.port),
  };
  // The app needs a signing secret; make a throwaway one if the project has none
  if (!context.env.JWT_SECRET) env.JWT_SECRET = randomBytes(48).toString('hex');
  const pid = startDetached('sh', ['-c', config.start], { logPath: context.paths.serverLog, cwd: projectRoot, env });
  onStarted(pid);
  if (!(await waitForPort(config.port, pid))) {
    stopGroup(pid);
    throw new Error(`the server did not start listening on ${config.port}; see ${context.paths.serverLog}`);
  }
  return pid;
}

export async function share({ mode, lifetime }) {
  const context = getContext();
  const config = loadShareConfig();
  const binary = findCloudflared();
  if (!binary) throw new Error('cloudflared not found: run `pnpm share:init`');
  const lifetimeText = lifetime ?? DEFAULT_LIFETIME[mode];
  const seconds = lifetimeText ? parseDuration(lifetimeText) : null;
  if (mode === PROTECTED && !readEmails(context.env).length) throw new Error('set CF_ACCESS_EMAILS in .env.local');

  if (readSession(context.paths.session)) {
    console.log('closing the previous session first');
    await close(context);
  }

  // A new secret each session, so links from earlier ones stop working
  if (context.env.CF_LINK_SECRET) saveEnvValue(context.env, 'CF_LINK_SECRET', '');

  const record = { port: config.port, startedAt: Date.now() };
  const remember = (fields) => saveSession(context.paths.session, Object.assign(record, fields));
  const interrupt = () => void close(context).finally(() => process.exit(130));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);

  try {
    await startServer(context, config, (serverPid) => remember({ serverPid }));
    // Guard first, checked from outside, and only then point the tunnel at the app
    await route(context, null);
    await applyMode(context, mode);
    const connectorPid = startDetached(binary, ['tunnel', '--no-autoupdate', 'run'], {
      logPath: context.paths.connectorLog,
      env: { ...process.env, TUNNEL_TOKEN: context.env.CF_TUNNEL_TOKEN },
    });
    remember({ connectorPid });
    await confirmGuard(context, mode);
    await route(context, config.port);
    await sleep(1000);
    if (!isAlive(connectorPid)) throw new Error(`cloudflared exited; see ${context.paths.connectorLog}`);
  } catch (error) {
    await close(context).catch((closeError) => console.error(closeError.message));
    throw error;
  }
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);

  console.log(`sharing ${context.publicUrl} -> 127.0.0.1:${config.port}, ${describeMode[mode]}`);
  if (seconds) {
    // The limit asked for, which `protect on` goes back to
    const endsAt = setTimer(context, seconds);
    saveSession(context.paths.session, { ...readSession(context.paths.session), requestedEndsAt: endsAt });
  }
  if (mode === LINK) printLink(context, seconds);
  console.log('stop with: pnpm unshare');
}

// --- while running ---------------------------------------------------------

function requireRunning(context) {
  const session = readSession(context.paths.session);
  if (!session || !isAlive(session.connectorPid)) throw new Error('nothing is being shared');
  return session;
}

export async function protect(setting, lifetime) {
  const mode = { on: PROTECTED, off: OPEN, link: LINK }[setting];
  if (!mode) throw new Error('usage: pnpm tunnel protect on|off|link [--for 15m]');
  const context = getContext();
  const session = requireRunning(context);
  const lifetimeText = lifetime ?? DEFAULT_LIFETIME[mode];
  const seconds = lifetimeText ? parseDuration(lifetimeText) : null;

  if (mode === OPEN) {
    await applyMode(context, mode);
  } else {
    // Take the app off the tunnel until the new guard is seen to be working
    try {
      await route(context, null);
      await applyMode(context, mode);
      await confirmGuard(context, mode);
      await route(context, session.port);
    } catch (error) {
      await close(context).catch((closeError) => console.error(closeError.message));
      throw new Error(`${error.message}\nThe session has been stopped.`);
    }
  }
  console.log(`mode: ${describeMode[mode]}`);

  if (mode === PROTECTED) {
    if (seconds) setTimer(context, seconds);
    else if (session.requestedEndsAt) setTimer(context, secondsUntil(session.requestedEndsAt));
    else clearTimer(context);
    return;
  }
  // Less protection is always time-boxed, and never extends a session on its own
  const remaining = session.endsAt ? secondsUntil(session.endsAt) : Infinity;
  const endsAt = lifetime === undefined && remaining <= seconds ? session.endsAt : setTimer(context, seconds);
  if (mode === LINK) printLink(context, secondsUntil(endsAt));
}

export async function link(lifetime) {
  const context = getContext();
  const session = requireRunning(context);
  if ((await readMode(context)) !== LINK) throw new Error('not in link mode: run `pnpm tunnel protect link`');
  const remaining = session.endsAt ? secondsUntil(session.endsAt) : Infinity;
  printLink(context, Math.min(remaining, parseDuration(lifetime ?? DEFAULT_LIFETIME[LINK])));
}

export async function status() {
  const context = getContext();
  const session = readSession(context.paths.session);
  console.log(`hostname: ${context.publicUrl}`);
  console.log(`mode:     ${describeMode[await readMode(context)]}`);
  console.log(`server:   ${isAlive(session?.serverPid) ? `127.0.0.1:${session.port} (pid ${session.serverPid})` : 'not running'}`);
  console.log(`tunnel:   ${isAlive(session?.connectorPid) ? `running (pid ${session.connectorPid})` : 'not running'}`);
  console.log(`ends:     ${session?.endsAt ?? (session ? 'no time limit' : '-')}`);
}

// --- who may log in ----------------------------------------------------------

export function who() {
  console.log(readEmails(loadEnv()).join('\n'));
}

export async function changeAllowed(action, argument) {
  const email = (argument || '').trim().toLowerCase();
  if (!email.includes('@')) throw new Error(`usage: pnpm tunnel ${action} <email>`);
  const context = getContext();
  const current = readEmails(context.env);
  const updated = action === 'allow' ? [...new Set([...current, email])] : current.filter((other) => other !== email);
  if (!updated.length) throw new Error('refusing to remove the last allowed email');

  // In link and open mode there is no login to update; the list applies when protected again
  if ((await readMode(context)) === PROTECTED) {
    await cloudflare.saveAccessApp(context.cf, context.account, context.hostname, updated);
  }
  // End existing logins, or a revoked person stays in for up to a day
  if (action === 'revoke') await cloudflare.revokeAccessSessions(context.cf, context.account, context.hostname);
  saveEnvValue(context.env, 'CF_ACCESS_EMAILS', updated.join(','));
  console.log(`allowed to log in: ${updated.join(', ')}`);
}
