// The three protection modes, and checking from outside that one is in force.

import { randomBytes } from 'node:crypto';
import * as cloudflare from './cloudflare.mjs';
import { readEmails, saveEnvValue } from './config.mjs';

export const PROTECTED = 'protected';
export const LINK = 'link';
export const OPEN = 'open';

export const describeMode = {
  [PROTECTED]: 'PROTECTED (Cloudflare Access login)',
  [LINK]: 'LINK (only holders of a valid magic link)',
  [OPEN]: 'OPEN (no protection, anyone with the hostname gets in)',
};

const CONFIRM_TIMEOUT_MS = Number(process.env.SHARE_CONFIRM_TIMEOUT_MS) || 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function ensureLinkSecret(context) {
  if (!context.env.CF_LINK_SECRET) saveEnvValue(context.env, 'CF_LINK_SECRET', randomBytes(32).toString('base64url'));
  return context.env.CF_LINK_SECRET;
}

export async function readMode({ cf, account, zoneId, hostname }) {
  const app = await cloudflare.findAccessApp(cf, account, hostname);
  if (!app?.policies?.some((policy) => policy.decision === 'bypass')) return PROTECTED;
  return (await cloudflare.findGateRoute(cf, zoneId, hostname).catch(() => null)) ? LINK : OPEN;
}

function allowedEmails(env) {
  const emails = readEmails(env);
  if (!emails.length) throw new Error('set CF_ACCESS_EMAILS in .env.local');
  return emails;
}

// Order matters, so there is never a moment less protected than the target:
// the Worker route goes on before the login comes off, and the login goes on
// before the route comes off.
export async function applyMode(context, mode) {
  const { cf, account, zoneId, hostname, env } = context;
  if (mode === PROTECTED) {
    await cloudflare.saveAccessApp(cf, account, hostname, allowedEmails(env));
    await cloudflare.detachGate(cf, zoneId, hostname);
  } else if (mode === LINK) {
    await cloudflare.deployGate(cf, account, hostname, ensureLinkSecret(context));
    await cloudflare.attachGate(cf, zoneId, hostname);
    await cloudflare.saveAccessApp(cf, account, hostname, null);
  } else {
    await cloudflare.saveAccessApp(cf, account, hostname, null);
    await cloudflare.detachGate(cf, zoneId, hostname);
  }
}

async function guardIsUp(url, mode) {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  if (mode === LINK) return response.status === 404 && response.headers.get('x-share-gate') === '1';
  return response.status >= 300 && response.status < 400
    && (response.headers.get('location') || '').includes('cloudflareaccess.com');
}

// Changes take a few seconds to reach the edge. Nothing is called active, and
// no app is routed, until a stranger's request is actually turned away.
export async function confirmGuard({ publicUrl }, mode, checkpoint = () => {}) {
  if (mode === OPEN) return;
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  let inARow = 0;
  while (Date.now() < deadline) {
    checkpoint();
    inARow = (await guardIsUp(publicUrl, mode).catch(() => false)) ? inARow + 1 : 0;
    if (inARow === 3) return;
    await sleep(inARow ? 500 : 1500);
  }
  throw new Error(
    `could not confirm that ${publicUrl} is ${mode}. Nothing new was exposed. ` +
      'A brand new DNS record can take a few minutes: try again.',
  );
}
