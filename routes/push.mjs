import { Router } from 'express';
import net from 'node:net';
import { requireAuth } from '../middlewares/requireAuth.mjs';
import { pushPublicKey, sendPush } from '../push.mjs';
import db from '../db.mjs';

const MAX_DEVICES_PER_USER = 20;
const MAX_FIELD_LENGTH = 2000;

// The server makes requests to this URL, so it must look like a public push
// service. Where the name actually resolves is checked again when sending.
function isPublicHttpsUrl(value) {
  if (typeof value !== 'string' || value.length > MAX_FIELD_LENGTH || !URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  return protocol === 'https:' && !net.isIP(host) && host.includes('.') && !/\.(local|internal|localhost)$/.test(host);
}

const isKey = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{8,200}=*$/.test(value);

// One endpoint is one browser; whoever signed in there last owns it
const saveSubscription = db.prepare(`
  INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth)
  VALUES (@endpoint, @userId, @p256dh, @auth)
  ON CONFLICT (endpoint) DO UPDATE SET user_id = @userId, p256dh = @p256dh, auth = @auth
`);
const dropOldest = db.prepare(`
  DELETE FROM push_subscriptions WHERE user_id = @userId AND endpoint NOT IN (
    SELECT endpoint FROM push_subscriptions WHERE user_id = @userId ORDER BY rowid DESC LIMIT ${MAX_DEVICES_PER_USER}
  )
`);
const removeSubscription = db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?');

const router = Router();
router.use(requireAuth);

// publicKey is null when push is not configured
router.get('/config', (_req, res) => res.json({ publicKey: pushPublicKey() }));

router.use((_req, res, next) => {
  if (!pushPublicKey()) return res.status(404).json({ error: 'Push notifications are not configured' });
  next();
});

router.post('/subscribe', (req, res) => {
  const { endpoint, keys } = req.body ?? {};
  if (!isPublicHttpsUrl(endpoint) || !isKey(keys?.p256dh) || !isKey(keys?.auth)) {
    return res.status(400).json({ error: 'Invalid subscription' });
  }
  saveSubscription.run({ endpoint, userId: req.user.id, p256dh: keys.p256dh, auth: keys.auth });
  dropOldest.run({ userId: req.user.id });
  res.status(204).end();
});

router.post('/unsubscribe', (req, res) => {
  const { endpoint } = req.body ?? {};
  if (typeof endpoint !== 'string') return res.status(400).json({ error: 'endpoint required' });
  removeSubscription.run(endpoint, req.user.id);
  res.status(204).end();
});

router.post('/test', async (req, res) => {
  res.json(await sendPush(req.user.id, { title: 'My App', body: 'Test notification', url: '/settings' }));
});

export default router;
