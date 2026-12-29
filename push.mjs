// Web Push. Off unless VAPID keys are set.
//
//   import { sendPush } from './push.mjs';
//   await sendPush(userId, { title: 'My App', body: 'You have an update', url: '/dashboard' });
//
// Notifications can show on a lock screen, so keep the text generic.

import webpush from 'web-push';
import db from './db.mjs';

const TIME_TO_LIVE_SECONDS = 24 * 60 * 60;
const SEND_TIMEOUT_MS = 10_000;
// The push service no longer knows the subscription
const GONE_STATUSES = new Set([404, 410]);

// Read on each use: .env.local is loaded after this module is imported.
function vapidDetails() {
  const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey } = process.env;
  if (!publicKey || !privateKey) return null;
  const subject = process.env.VAPID_SUBJECT || 'mailto:admin@example.com';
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
        { vapidDetails: details, TTL: TIME_TO_LIVE_SECONDS, timeout: SEND_TIMEOUT_MS },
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
