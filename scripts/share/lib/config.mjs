// Settings for `pnpm share`: .env.local for Cloudflare, share.config.json for the app.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const envPath = process.env.SHARE_ENV_FILE || path.join(projectRoot, '.env.local');
export const cliPath = path.join(projectRoot, 'scripts/share/cli.mjs');
export const gateSourcePath = path.join(projectRoot, 'worker/gate.js');

export function loadEnv() {
  if (!existsSync(envPath)) throw new Error(`${envPath} not found: copy .env.example to .env.local`);
  const env = {};
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    // Quoted values are taken whole; otherwise " #" starts a comment, as in dotenv
    const quoted = match[2].trim().match(/^(["'])(.*?)\1/);
    env[match[1]] = quoted ? quoted[2] : match[2].replace(/(^|\s)#.*$/, '').trim();
  }
  return env;
}

/** Sets or, with an empty value, blanks one key, leaving the rest of the file alone. */
export function saveEnvValue(env, key, value) {
  const lines = readFileSync(envPath, 'utf8').split('\n');
  const index = lines.findIndex((line) => line.startsWith(`${key}=`));
  if (index >= 0) lines[index] = `${key}=${value}`;
  else lines.splice(lines.at(-1) === '' ? lines.length - 1 : lines.length, 0, `${key}=${value}`);
  writeFileSync(envPath, lines.join('\n'), { mode: 0o600 });
  env[key] = value;
}

export function requireKeys(env, keys, hint = '') {
  const missing = keys.filter((key) => !env[key]);
  if (missing.length) throw new Error(`missing ${missing.join(', ')} in ${envPath}${hint}`);
}

export function requireHostname(env) {
  requireKeys(env, ['CF_TUNNEL_HOSTNAME']);
  const hostname = env.CF_TUNNEL_HOSTNAME.toLowerCase();
  if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(hostname)) {
    throw new Error(`CF_TUNNEL_HOSTNAME must be a bare hostname like tun.example.com, not "${env.CF_TUNNEL_HOSTNAME}"`);
  }
  return hostname;
}

export const readEmails = (env) =>
  (env.CF_ACCESS_EMAILS || '').split(',').map((email) => email.trim().toLowerCase()).filter(Boolean);

export function loadShareConfig() {
  const configPath = process.env.SHARE_CONFIG || path.join(projectRoot, 'share.config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!Number.isInteger(config.port) || !config.start) {
    throw new Error(`${configPath} needs a numeric "port" and a "start" command`);
  }
  return config;
}

const stateBase = () =>
  process.env.SHARE_STATE_DIR || path.join(process.env.XDG_STATE_HOME || path.join(homedir(), '.local/state'), 'share');

/** Every hostname that has ever had a session on this machine. */
export const knownHostnames = () => (existsSync(stateBase()) ? readdirSync(stateBase()) : []);

// Per user and hostname, not per project: one hostname serves one app at a time,
// so sharing from another project has to find and close the running session.
export function statePaths(hostname) {
  const directory = path.join(stateBase(), hostname);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return {
    session: path.join(directory, 'session.json'),
    serverLog: path.join(directory, 'server.log'),
    connectorLog: path.join(directory, 'connector.log'),
    monitorLog: path.join(directory, 'monitor.log'),
  };
}
