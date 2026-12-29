// Everything that talks to the Cloudflare API.

import { readFileSync } from 'node:fs';
import { gateSourcePath } from './config.mjs';

const API_BASE = process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4';
const COMPATIBILITY_DATE = '2025-06-01';
const DETACH_ATTEMPTS = 4;

export const PERMISSIONS = {
  tunnel: 'Account › Cloudflare Tunnel › Edit',
  accessApps: 'Account › Access: Apps and Policies › Edit',
  accessOrg: 'Account › Access: Organizations, Identity Providers, and Groups › Edit',
  dns: 'Zone › DNS › Edit',
  workers: 'Account › Workers Scripts › Edit',
  routes: 'Zone › Workers Routes › Edit',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class CloudflareError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function createClient(token) {
  async function send(method, path, { json, form, permission } = {}) {
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(json ? { 'Content-Type': 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : form,
      signal: AbortSignal.timeout(30_000),
    });
    const data = await response.json().catch(() => ({}));
    if (data.success) return data.result;

    const reasons = (data.errors || []).map((error) => error.message).join('; ') || `HTTP ${response.status}`;
    const isDenied = response.status === 401 || response.status === 403;
    const hint = isDenied && permission ? ` (does the API token have "${permission}"?)` : '';
    throw new CloudflareError(`${method} ${path}: ${reasons}${hint}`, response.status);
  }

  return {
    get: (path, permission) => send('GET', path, { permission }),
    post: (path, json, permission) => send('POST', path, { json, permission }),
    put: (path, json, permission) => send('PUT', path, { json, permission }),
    delete: (path, permission) => send('DELETE', path, { permission }),
    upload: (path, form, permission) => send('PUT', path, { form, permission }),
  };
}

/** The zone is the longest suffix of the hostname that the token can see. */
export async function findZone(cf, hostname) {
  const labels = hostname.split('.');
  for (let start = 0; start < labels.length - 1; start++) {
    const [zone] = await cf.get(`/zones?name=${labels.slice(start).join('.')}`, PERMISSIONS.dns);
    if (zone) return zone;
  }
  throw new Error(`no zone for ${hostname}: is the domain on this Cloudflare account, and is the token allowed to see it?`);
}

export const resourceNames = (hostname) => ({
  tunnel: `share-${hostname}`,
  accessApp: `share (${hostname})`,
  worker: `share-gate-${hostname.replaceAll('.', '-')}`.slice(0, 63),
});

export async function ensureTunnel(cf, account, hostname) {
  const { tunnel: name } = resourceNames(hostname);
  const base = `/accounts/${account}/cfd_tunnel`;
  const [found] = await cf.get(`${base}?name=${name}&is_deleted=false`, PERMISSIONS.tunnel);
  const tunnel = found || (await cf.post(base, { name, config_src: 'cloudflare' }, PERMISSIONS.tunnel));
  return { id: tunnel.id, token: await cf.get(`${base}/${tunnel.id}/token`, PERMISSIONS.tunnel) };
}

export async function ensureDnsRecord(cf, zoneId, hostname, tunnelId) {
  const record = { type: 'CNAME', name: hostname, content: `${tunnelId}.cfargotunnel.com`, proxied: true };
  const existing = await cf.get(`/zones/${zoneId}/dns_records?name=${hostname}`, PERMISSIONS.dns);
  if (!existing.length) return cf.post(`/zones/${zoneId}/dns_records`, record, PERMISSIONS.dns);
  // Never take over a hostname that is doing something else
  if (existing.length > 1 || existing[0].content !== record.content) {
    throw new Error(
      `${hostname} already has a DNS record (${existing[0].type} ${existing[0].content}). ` +
        'Use an unused hostname, or delete that record first.',
    );
  }
  return cf.put(`/zones/${zoneId}/dns_records/${existing[0].id}`, record, PERMISSIONS.dns);
}

export async function routeTunnel(cf, account, tunnelId, hostname, service) {
  const ingress = service
    ? [{ hostname, service, originRequest: { httpHostHeader: 'localhost' } }, { service: 'http_status:404' }]
    : [{ service: 'http_status:404' }];
  await cf.put(`/accounts/${account}/cfd_tunnel/${tunnelId}/configurations`, { config: { ingress } }, PERMISSIONS.tunnel);
}

// Zero Trust: an organization (the login domain) and a way to log in.
export async function ensureZeroTrust(cf, account, teamName) {
  const orgPath = `/accounts/${account}/access/organizations`;
  try {
    await cf.get(orgPath, PERMISSIONS.accessOrg);
  } catch (error) {
    if (error.status === 401 || error.status === 403) throw error;
    await createOrganization(cf, orgPath, teamName);
  }
  const providersPath = `/accounts/${account}/access/identity_providers`;
  const providers = await cf.get(providersPath, PERMISSIONS.accessOrg);
  if (!providers.some((provider) => provider.type === 'onetimepin')) {
    await cf.post(providersPath, { name: 'One-time PIN', type: 'onetimepin', config: {} }, PERMISSIONS.accessOrg);
  }
}

async function createOrganization(cf, orgPath, teamName) {
  // Team names are unique across all of Cloudflare, so try a suffix if taken
  const candidates = [teamName, `${teamName}-${Math.random().toString(36).slice(2, 6)}`];
  let lastError;
  for (const name of candidates) {
    try {
      await cf.post(orgPath, { name, auth_domain: `${name}.cloudflareaccess.com` }, PERMISSIONS.accessOrg);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `could not create the Zero Trust organization (${lastError.message}). ` +
      'Open https://one.dash.cloudflare.com once to finish onboarding, or set CF_TEAM_NAME to a different name.',
  );
}

export async function findAccessApp(cf, account, hostname) {
  const apps = await cf.get(`/accounts/${account}/access/apps`, PERMISSIONS.accessApps);
  return apps.find((app) => app.domain === hostname);
}

/** With emails: they must log in. Without: Access lets everyone past. */
export async function saveAccessApp(cf, account, hostname, emails) {
  const policy = emails
    ? { name: 'allowed emails', decision: 'allow', include: emails.map((email) => ({ email: { email } })) }
    : { name: 'no login (gated by Worker, or open)', decision: 'bypass', include: [{ everyone: {} }] };
  const app = {
    name: resourceNames(hostname).accessApp,
    type: 'self_hosted',
    domain: hostname,
    session_duration: '24h',
    app_launcher_visible: false,
    policies: [policy],
  };
  const base = `/accounts/${account}/access/apps`;
  const existing = await findAccessApp(cf, account, hostname);
  // Never rewrite a login someone else set up
  if (existing && existing.name !== app.name) {
    throw new Error(`an Access application "${existing.name}" already protects ${hostname}; use another hostname or remove it`);
  }
  if (existing) await cf.put(`${base}/${existing.id}`, app, PERMISSIONS.accessApps);
  else await cf.post(base, app, PERMISSIONS.accessApps);
}

export async function revokeAccessSessions(cf, account, hostname) {
  const app = await findAccessApp(cf, account, hostname);
  if (app) await cf.post(`/accounts/${account}/access/apps/${app.id}/revoke_tokens`, {}, PERMISSIONS.accessApps);
}

export async function deployGate(cf, account, hostname, linkSecret) {
  const form = new FormData();
  const metadata = {
    main_module: 'gate.js',
    compatibility_date: COMPATIBILITY_DATE,
    bindings: [{ type: 'secret_text', name: 'LINK_SECRET', text: linkSecret }],
  };
  form.set('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.set('gate.js', new Blob([readFileSync(gateSourcePath)], { type: 'application/javascript+module' }), 'gate.js');
  await cf.upload(`/accounts/${account}/workers/scripts/${resourceNames(hostname).worker}`, form, PERMISSIONS.workers);
}

const findRoute = async (cf, zoneId, hostname) =>
  (await cf.get(`/zones/${zoneId}/workers/routes`, PERMISSIONS.routes)).find((route) => route.pattern === `${hostname}/*`);

const isOurs = (route, hostname) => route?.script === resourceNames(hostname).worker;

/** Our Worker's route on the hostname, if it is attached. */
export async function findGateRoute(cf, zoneId, hostname) {
  const route = await findRoute(cf, zoneId, hostname);
  return isOurs(route, hostname) ? route : undefined;
}

export async function assertRouteFree(cf, zoneId, hostname) {
  const route = await findRoute(cf, zoneId, hostname);
  if (route && !isOurs(route, hostname)) {
    throw new Error(`a Workers route for ${hostname}/* already runs "${route.script}"; use another hostname or remove it`);
  }
}

export async function attachGate(cf, zoneId, hostname) {
  await assertRouteFree(cf, zoneId, hostname);
  if (await findGateRoute(cf, zoneId, hostname)) return;
  const route = { pattern: `${hostname}/*`, script: resourceNames(hostname).worker };
  await cf.post(`/zones/${zoneId}/workers/routes`, route, PERMISSIONS.routes);
}

export async function detachGate(cf, zoneId, hostname) {
  let route;
  try {
    route = await findGateRoute(cf, zoneId, hostname);
  } catch (error) {
    // A token without the link-mode permissions can never have attached a route
    if (error.status === 403) return;
    throw error;
  }
  for (let attempt = 1; route && attempt <= DETACH_ATTEMPTS; attempt++) {
    try {
      await cf.delete(`/zones/${zoneId}/workers/routes/${route.id}`, PERMISSIONS.routes);
    } catch (error) {
      // A route created moments ago can be reported missing; the re-check decides
      if (!error.message.includes('does not exist')) throw error;
    }
    await sleep(500);
    route = await findGateRoute(cf, zoneId, hostname);
  }
  if (route) throw new Error(`could not remove the Worker route for ${hostname}`);
}
