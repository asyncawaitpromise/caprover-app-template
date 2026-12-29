// Web Push. Off unless VAPID keys are set.
//
//   import { sendPush } from './push.mjs';
//   await sendPush(userId, { title: 'My App', body: 'You have an update', url: '/dashboard' });
//
// Notifications can show on a lock screen, so keep the text generic.

import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import webpush from 'web-push';
import db from './db.mjs';

const TIME_TO_LIVE_SECONDS = 24 * 60 * 60;
const SEND_TIMEOUT_MS = 10_000;
// The push service no longer knows the subscription
const GONE_STATUSES = new Set([404, 410]);

// Endpoints come from users. A public-looking name can still resolve to our own
// network, so the address is checked when the connection is made.
const privateAddresses = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16], ['198.18.0.0', 15],
]) privateAddresses.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 127], ['fc00::', 7], ['fe80::', 10]]) {
  privateAddresses.addSubnet(address, prefix, 'ipv6');
}

export function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (addresses.some(({ address, family }) => privateAddresses.check(address, `ipv${family}`))) {
      return callback(new Error(`${hostname} resolves to a private address`));
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

const agent = new https.Agent({ lookup: publicLookup });
let hasWarnedAboutSubject = false;

// Read on each use: .env.local is loaded after this module is imported.
function vapidDetails() {
  const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: subject } = process.env;
  if (!publicKey || !privateKey) return null;
  // Apple refuses a made-up contact, so don't pretend to work without one
  if (!subject) {
    if (!hasWarnedAboutSubject) console.warn('Push is off: set VAPID_SUBJECT to a mailto: or https: URL you control');
    hasWarnedAboutSubject = true;
    return null;
  }
  return { subject, publicKey, privateKey };
}

export const pushPublicKey = () => vapidDetails()?.publicKey ?? null;

const userSubscriptions = db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?');
const deleteSubscription = db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?');

/** Sends to every device of one user. Resolves to counts and never rejects for a failed device. */
export async function sendPush(userId, payload) {
  const details = vapidDetails();
  const result = { sent: 0, failed: 0, removed: 0 };
  if (!details) return result;

  await Promise.all(userSubscriptions.all(userId).map(async ({ endpoint, p256dh, auth }) => {
    try {
      await webpush.sendNotification(
        { endpoint, keys: { p256dh, auth } },
        JSON.stringify(payload),
        { vapidDetails: details, TTL: TIME_TO_LIVE_SECONDS, timeout: SEND_TIMEOUT_MS, agent },
      );
      result.sent++;
    } catch (error) {
      if (GONE_STATUSES.has(error.statusCode)) {
        deleteSubscription.run(endpoint);
        result.removed++;
      } else {
        // Endpoints are secrets, so log only the push service's host
        const host = URL.canParse(endpoint) ? new URL(endpoint).host : 'unknown host';
        console.warn(`Push to ${host} failed: ${error.statusCode ?? ''} ${error.message}`);
        result.failed++;
      }
    }
  }));
  return result;
}
