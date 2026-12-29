// Finds cloudflared, or downloads it for the current user after checking its checksum.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const RELEASE_URL = 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest';
const installPath = path.join(homedir(), '.local/bin/cloudflared');

const assets = {
  'linux-x64': 'cloudflared-linux-amd64',
  'linux-arm64': 'cloudflared-linux-arm64',
  'linux-arm': 'cloudflared-linux-arm',
  'darwin-x64': 'cloudflared-darwin-amd64.tgz',
  'darwin-arm64': 'cloudflared-darwin-arm64.tgz',
};

function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findCloudflared() {
  if (process.env.CLOUDFLARED_BIN) return process.env.CLOUDFLARED_BIN;
  const onPath = (process.env.PATH || '').split(path.delimiter).map((dir) => path.join(dir, 'cloudflared'));
  return [...onPath, installPath].find(isExecutable) ?? null;
}

export function verifyChecksum(bytes, digest) {
  const actual = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  if (!digest || actual !== digest) throw new Error(`cloudflared download failed its checksum (${actual} != ${digest})`);
}

export async function installCloudflared(target = installPath) {
  const name = assets[`${process.platform}-${process.arch}`];
  if (!name) {
    throw new Error(`no cloudflared download for ${process.platform}-${process.arch}: install it yourself (Termux: pkg install cloudflared)`);
  }
  const release = await (await fetch(RELEASE_URL, { headers: { 'User-Agent': 'share-init' } })).json();
  const asset = release.assets?.find((candidate) => candidate.name === name);
  if (!asset) throw new Error(`could not find ${name} in the latest cloudflared release`);
  const bytes = Buffer.from(await (await fetch(asset.browser_download_url)).arrayBuffer());
  verifyChecksum(bytes, asset.digest);

  mkdirSync(path.dirname(target), { recursive: true });
  const partial = `${target}.download`;
  writeFileSync(partial, bytes);
  if (name.endsWith('.tgz')) {
    execFileSync('tar', ['-xzf', partial, '-C', path.dirname(target), 'cloudflared']);
    rmSync(partial);
    if (path.basename(target) !== 'cloudflared') renameSync(path.join(path.dirname(target), 'cloudflared'), target);
  } else {
    renameSync(partial, target);
  }
  chmodSync(target, 0o755);
  return { path: target, version: release.tag_name };
}
