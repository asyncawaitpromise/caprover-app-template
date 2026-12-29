// The background processes of a session and the record that lets us stop them.

import { spawn } from 'node:child_process';
import { existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export const readSession = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);
export const saveSession = (file, session) => writeFileSync(file, JSON.stringify(session, null, 2), { mode: 0o600 });
export const clearSession = (file) => rmSync(file, { force: true });

export function startDetached(command, args, { logPath, ...options }) {
  const log = openSync(logPath, 'w', 0o600);
  const child = spawn(command, args, { ...options, detached: true, stdio: ['ignore', log, log] });
  child.on('error', () => {});
  child.unref();
  if (!child.pid) throw new Error(`could not start ${command}`);
  return child.pid;
}

/** Stops a detached process and everything it started (a shell, pnpm, node...). */
export function stopGroup(pid) {
  if (!pid || pid === process.pid) return;
  try {
    process.kill(-pid);
  } catch {
    // already gone
  }
}

export function isPortTaken(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => resolve(!!socket.end()));
    socket.once('error', () => resolve(false));
  });
}

export async function waitForPort(port, pid, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortTaken(port)) return true;
    if (!isAlive(pid)) return false;
    await sleep(250);
  }
  return false;
}
