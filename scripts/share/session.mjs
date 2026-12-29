// Starting, changing and ending a sharing session.

import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { uptime } from 'node:os';
import * as cloudflare from './lib/cloudflare.mjs';
import { findCloudflared } from './lib/cloudflared.mjs';
import { cliPath, knownHostnames, loadEnv, loadShareConfig, projectRoot, readEmails, requireHostname, requireKeys, saveEnvValue, statePaths } from './lib/config.mjs';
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

// --- session record ----------------------------------------------------------

const update = (context, fields) =>
  saveSession(context.paths.session, { ...readSession(context.paths.session), ...fields });

function setEnd(context, seconds) {
  const endsAt = seconds ? new Date(Date.now() + seconds * 1000).toISOString() : null;
  update(context, { endsAt });
  if (endsAt) console.log(`session ends ${endsAt}: the tunnel and server stop on their own`);
  return endsAt;
}

// --- ending ----------------------------------------------------------------

/**
 * Stops the server and tunnel. Needs no Cloudflare settings, so a broken
 * .env.local can't keep anything running.
 */
async function stopProcesses(paths) {
  const session = readSession(paths.session);
  if (!session) return;
  // After a reboot the recorded process ids may belong to something else
  if (session.startedAt > Date.now() - uptime() * 1000) {
    await stopGroup(session.monitorPid);
    await stopGroup(session.connectorPid);
    await stopGroup(session.serverPid);
  }
  // A monitor doing this stays on record while it restores, so that the next
  // `share` or `unshare` can stop it
  const monitorPid = session.monitorPid === process.pid ? process.pid : null;
  saveSession(paths.session, { ...session, monitorPid, connectorPid: null, serverPid: null, endsAt: null });
}

/** Points the tunnel at a local port, or at nothing. */
const route = (context, port) =>
  cloudflare.routeTunnel(context.cf, context.account, context.tunnelId, context.hostname, port && `http://127.0.0.1:${port}`);

async function restore(context) {
  const id = readSession(context.paths.session)?.id;
  await route(context, null);
  await applyMode(context, PROTECTED);
  // Not if another session has started meanwhile: that record is how it is stopped
  if (readSession(context.paths.session)?.id === id) clearSession(context.paths.session);
}

// Current settings (the allowed emails or token may have changed), or else the
// ones the session started with
function latestContext(started) {
  try {
    const current = getContext();
    return current.hostname === started.hostname ? current : started;
  } catch {
    return started;
  }
}

/** Stops the processes first (nothing is reachable after that), then puts Cloudflare back. */
export async function close(context) {
  await stopProcesses(context.paths);
  for (let attempt = 1; ; attempt++) {
    try {
      return await restore(context);
    } catch (error) {
      if (attempt === RESTORE_ATTEMPTS) {
        throw new Error(`server and tunnel are stopped, but Cloudflare could not be reset to protected: ${error.message}\nRun \`pnpm unshare\` again.`);
      }
      await sleep(attempt * 1000);
    }
  }
}

export async function unshare() {
  for (const hostname of knownHostnames()) await stopProcesses(statePaths(hostname));
  console.log('server and tunnel stopped');
  await close(getContext());
  console.log('nothing is routed, and the hostname is back to PROTECTED');
}

/**
 * Runs detached beside every session. Ends it when its time is up, or when the
 * server dies, so that nothing else taking over the port gets exposed.
 */
export async function monitor(hostname, id) {
  const paths = statePaths(hostname);
  const context = getContext();
  let reason;
  while (!reason) {
    await sleep(500);
    const session = readSession(paths.session);
    if (session?.id !== id) return;
    // Compared with the wall clock each time, so sleeping the machine can't delay it
    if (session.endsAt && Date.now() >= Date.parse(session.endsAt)) reason = 'session over';
    else if (!isAlive(session.serverPid)) reason = 'the server exited';
  }
  console.log(`${new Date().toISOString()} ${reason}`);
  await stopProcesses(paths);
  // Keeps trying (offline, asleep, API trouble) until done or a new session starts
  for (let delay = 2000; readSession(paths.session)?.id === id; delay = Math.min(delay * 2, 60_000)) {
    try {
      await restore(latestContext(context));
    } catch (error) {
      console.error(`${new Date().toISOString()} could not restore protected mode: ${error.message}`);
      await sleep(delay);
    }
  }
}

// --- starting --------------------------------------------------------------

async function startServer(context, config, onStarted) {
  if (await isPortTaken(config.port)) {
    throw new Error(`port ${config.port} is already in use. Stop that process (is \`pnpm dev\` running?): share only exposes a server it started itself.`);
  }
  // Production, or a shell with NODE_ENV set would ship a development bundle
  const buildEnv = { ...process.env, NODE_ENV: 'production' };
  if (config.build) execSync(config.build, { cwd: projectRoot, stdio: 'inherit', env: buildEnv });
  const env = {
    ...process.env,
    // Production mode: no passwordless dev login for guests
    NODE_ENV: 'production',
    BIND_HOST: '127.0.0.1',
    PORT: String(config.port),
  };
  // The app has no use for the Cloudflare credentials. Set but empty, so that
  // loading .env.local (dotenv) doesn't fill them in again.
  for (const key of Object.keys({ ...process.env, ...context.env })) {
    if (key.startsWith('CF_')) env[key] = '';
  }
  // The app needs a signing secret; make a throwaway one if the project has none
  if (!context.env.JWT_SECRET) env.JWT_SECRET = randomBytes(48).toString('hex');
  const pid = startDetached('sh', ['-c', config.start], { logPath: context.paths.serverLog, cwd: projectRoot, env });
  onStarted(pid);
  if (!(await waitForPort(config.port, pid))) {
    throw new Error(`the server did not start listening on ${config.port}; see ${context.paths.serverLog}`);
  }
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

  // A signal only raises a flag: cleaning up while a step is still running could
  // let that step undo the cleanup.
  let interrupted = false;
  const interrupt = () => (interrupted = true);
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  signals.forEach((signal) => process.on(signal, interrupt));

  const id = randomBytes(8).toString('hex');
  saveSession(context.paths.session, { id, port: config.port, startedAt: Date.now() });
  const checkpoint = () => {
    if (interrupted) throw new Error('interrupted');
    const { serverPid } = readSession(context.paths.session) ?? {};
    if (!isAlive(serverPid)) throw new Error(`the server exited; see ${context.paths.serverLog}`);
  };

  let endsAt;
  try {
    await startServer(context, config, (serverPid) => update(context, { serverPid }));
    checkpoint();
    // Guard first, checked from outside, and only then point the tunnel at the app
    await route(context, null);
    await applyMode(context, mode);
    checkpoint();
    const connectorPid = startDetached(binary, ['tunnel', '--no-autoupdate', 'run'], {
      logPath: context.paths.connectorLog,
      env: { ...process.env, TUNNEL_TOKEN: context.env.CF_TUNNEL_TOKEN },
    });
    update(context, { connectorPid });
    await confirmGuard(context, mode, checkpoint);
    checkpoint();
    // The time limit and the watch on the server are in place before anything is reachable
    endsAt = setEnd(context, seconds);
    update(context, { requestedEndsAt: endsAt });
    const monitorPid = startDetached(process.execPath, [cliPath, 'monitor', context.hostname, id], {
      logPath: context.paths.monitorLog,
      cwd: projectRoot,
    });
    update(context, { monitorPid });
    await route(context, config.port);
    await sleep(1000);
    checkpoint();
    if (!isAlive(connectorPid)) throw new Error(`cloudflared exited; see ${context.paths.connectorLog}`);
  } catch (error) {
    await close(context).catch((closeError) => console.error(closeError.message));
    throw error;
  } finally {
    signals.forEach((signal) => process.off(signal, interrupt));
  }

  console.log(`sharing ${context.publicUrl} -> 127.0.0.1:${config.port}, ${describeMode[mode]}`);
  if (mode === LINK) printLink(context, seconds);
  console.log('stop with: pnpm unshare');
}

// --- while running ---------------------------------------------------------

function requireRunning(context) {
  const session = readSession(context.paths.session);
  if (!session || !isAlive(session.connectorPid) || !isAlive(session.serverPid)) throw new Error('nothing is being shared');
  return session;
}

export async function protect(setting, lifetime) {
  const mode = { on: PROTECTED, off: OPEN, link: LINK }[setting];
  if (!mode) throw new Error('usage: pnpm tunnel protect on|off|link [--for 15m]');
  const context = getContext();
  const session = requireRunning(context);
  const lifetimeText = lifetime ?? DEFAULT_LIFETIME[mode];
  const seconds = lifetimeText ? parseDuration(lifetimeText) : null;

  let { endsAt } = session;
  // Less protection is always time-boxed (before it is applied), and never
  // extends a session on its own
  if (mode !== PROTECTED && !(lifetime === undefined && endsAt && secondsUntil(endsAt) <= seconds)) {
    endsAt = setEnd(context, seconds);
  }

  try {
    // Unless opening up, take the app off the tunnel until the new guard is seen to work
    if (mode !== OPEN) await route(context, null);
    await applyMode(context, mode);
    if (mode !== OPEN) {
      await confirmGuard(context, mode, () => requireRunning(context));
      await route(context, session.port);
      requireRunning(context);
    }
  } catch (error) {
    await close(context).catch((closeError) => console.error(closeError.message));
    throw new Error(`${error.message}\nThe session has been stopped.`);
  }
  console.log(`mode: ${describeMode[mode]}`);

  if (mode === PROTECTED) {
    const original = session.requestedEndsAt ? secondsUntil(session.requestedEndsAt) : null;
    setEnd(context, seconds ?? original);
  }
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
  console.log(`ends:     ${session?.endsAt ?? (isAlive(session?.serverPid) ? 'no time limit' : '-')}`);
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
