// One-time (and safe to repeat) setup of the Cloudflare pieces, from an API token.

import { execFileSync } from 'node:child_process';
import * as cloudflare from './lib/cloudflare.mjs';
import { findCloudflared, installCloudflared } from './lib/cloudflared.mjs';
import { loadEnv, readEmails, requireHostname, requireKeys, saveEnvValue } from './lib/config.mjs';

const { PERMISSIONS } = cloudflare;

/** Reads with the token find most missing permissions before anything is created. */
async function checkPermissions(cf, account, zoneId) {
  const probes = [
    [PERMISSIONS.tunnel, `/accounts/${account}/cfd_tunnel?per_page=1`],
    [PERMISSIONS.accessApps, `/accounts/${account}/access/apps`],
    [PERMISSIONS.accessOrg, `/accounts/${account}/access/identity_providers`],
    [PERMISSIONS.dns, `/zones/${zoneId}/dns_records?per_page=5`],
    [PERMISSIONS.workers, `/accounts/${account}/workers/scripts`, 'link'],
    [PERMISSIONS.routes, `/zones/${zoneId}/workers/routes`, 'link'],
  ];
  const results = await Promise.all(probes.map(async ([permission, path, onlyFor]) => {
    try {
      await cf.get(path);
      return null;
    } catch (error) {
      if (error.status !== 401 && error.status !== 403) return null;
      return { permission, onlyFor };
    }
  }));
  const missing = results.filter(Boolean);
  const required = missing.filter((result) => !result.onlyFor);
  if (required.length) {
    throw new Error(`the API token is missing:\n${required.map((r) => `  - ${r.permission}`).join('\n')}\nAdd them and run again.`);
  }
  for (const { permission } of missing) console.log(`note: link mode also needs "${permission}"`);
}

export async function init() {
  const env = loadEnv();
  requireKeys(env, ['CF_API_TOKEN', 'CF_TUNNEL_HOSTNAME', 'CF_ACCESS_EMAILS']);
  const hostname = requireHostname(env);
  const emails = readEmails(env);
  if (!emails.every((email) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) throw new Error('CF_ACCESS_EMAILS must be a comma-separated list of emails');

  const cf = cloudflare.createClient(env.CF_API_TOKEN);
  const zone = await cloudflare.findZone(cf, hostname);
  const account = env.CF_ACCOUNT_ID || zone.account.id;
  await checkPermissions(cf, account, zone.id);
  console.log(`✓ token works; zone ${zone.name}`);

  let binary = findCloudflared();
  if (!binary) {
    const installed = await installCloudflared();
    binary = installed.path;
    console.log(`✓ downloaded cloudflared ${installed.version} to ${binary} (checksum verified)`);
  } else {
    console.log(`✓ cloudflared found: ${execFileSync(binary, ['--version']).toString().split('\n')[0]}`);
  }

  await cloudflare.ensureZeroTrust(cf, account, env.CF_TEAM_NAME || zone.name.split('.')[0]);
  console.log('✓ Zero Trust organization and One-time PIN login');

  const tunnel = await cloudflare.ensureTunnel(cf, account, hostname);
  await cloudflare.ensureDnsRecord(cf, zone.id, hostname, tunnel.id);
  console.log(`✓ tunnel and DNS record for ${hostname}`);

  const existing = await cloudflare.findAccessApp(cf, account, hostname);
  if (existing && existing.name !== cloudflare.resourceNames(hostname).accessApp) {
    throw new Error(`an Access application "${existing.name}" already protects ${hostname}; use another hostname or remove it`);
  }
  await cloudflare.saveAccessApp(cf, account, hostname, emails);
  console.log(`✓ Access login for ${emails.join(', ')}`);

  saveEnvValue(env, 'CF_ACCOUNT_ID', account);
  saveEnvValue(env, 'CF_ZONE_ID', zone.id);
  saveEnvValue(env, 'CF_TUNNEL_ID', tunnel.id);
  saveEnvValue(env, 'CF_TUNNEL_TOKEN', tunnel.token);
  console.log('\nReady. Run: pnpm share');
}
