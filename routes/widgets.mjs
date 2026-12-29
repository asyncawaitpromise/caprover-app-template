// Example offline-first resource. The client works from its own local copy and
// syncs through three calls:
//
//   GET    /api/widgets?since=<cursor>   everything that changed after <cursor>
//   PUT    /api/widgets/:id              create or update; the client picks the id
//   DELETE /api/widgets/:id?updatedAt=   leaves a tombstone
//
// Writes are safe to retry: send the same Idempotency-Key header again and the
// write is applied only once, even if someone else has edited the record since.

import { Router } from 'express';
import { requireAuth } from '../middlewares/requireAuth.mjs';
import appEvents from '../events.mjs';
import db from '../db.mjs';

const MAX_TITLE_LENGTH = 200;
const MAX_CLOCK_AHEAD_MS = 5 * 60 * 1000;
const PAGE_SIZE = 500;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Conflict rule: last write wins, judged by when the edit was made (updatedAt),
// not by when it arrived. To merge per field instead, return a combined record.
export function resolveConflict(stored, incoming) {
  return incoming.updatedAt >= stored.updatedAt ? incoming : stored;
}

const toRecord = (row) => ({
  id: row.id,
  title: row.title,
  done: !!row.done,
  deleted: !!row.deleted,
  updatedAt: row.updated_at,
});

const findRow = db.prepare('SELECT * FROM widgets WHERE user_id = ? AND id = ?');
// seq is the sync cursor: it only goes up, whatever the clients' clocks say.
const nextSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM widgets WHERE user_id = ?');
const saveRow = db.prepare(`
  INSERT INTO widgets (id, user_id, title, done, deleted, updated_at, seq)
  VALUES (@id, @userId, @title, @done, @deleted, @updatedAt, @seq)
  ON CONFLICT (user_id, id) DO UPDATE SET
    title = @title, done = @done, deleted = @deleted, updated_at = @updatedAt, seq = @seq
`);
const changesSince = db.prepare('SELECT * FROM widgets WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?');

const isSameRecord = (a, b) =>
  a.title === b.title && a.done === b.done && a.deleted === b.deleted && a.updatedAt === b.updatedAt;

const findWrite = db.prepare('SELECT 1 FROM widget_writes WHERE user_id = ? AND key = ?');
const saveWrite = db.prepare('INSERT INTO widget_writes (user_id, key) VALUES (?, ?)');

const applyWrite = db.transaction((userId, key, incoming) => {
  const row = findRow.get(userId, incoming.id);
  const stored = row && toRecord(row);
  if (key) {
    // Judged by key, not timestamp: capping a fast clock gives a retry a later time
    if (stored && findWrite.get(userId, key)) return { record: stored, changed: false };
    if (!findWrite.get(userId, key)) saveWrite.run(userId, key);
  }
  const merged = stored ? resolveConflict(stored, incoming) : incoming;
  if (stored && isSameRecord(stored, merged)) return { record: stored, changed: false };

  saveRow.run({
    ...merged,
    userId,
    done: Number(merged.done),
    deleted: Number(merged.deleted),
    seq: nextSeq.get(userId).seq,
  });
  return { record: merged, changed: true };
});

function write(req, res, fields) {
  const { id } = req.params;
  if (!UUID_PATTERN.test(id)) return res.status(400).json({ error: 'id must be a UUID' });
  if (!Number.isSafeInteger(fields.updatedAt) || fields.updatedAt <= 0) {
    return res.status(400).json({ error: 'updatedAt must be a time in milliseconds' });
  }
  // A device with a fast clock must not win every future conflict
  const updatedAt = Math.min(fields.updatedAt, Date.now() + MAX_CLOCK_AHEAD_MS);

  const { record, changed } = applyWrite(req.user.id, req.get('Idempotency-Key')?.slice(0, 100), {
    ...fields, id, updatedAt,
  });
  if (changed) appEvents.emit(`update:${req.user.id}`, { type: 'widgets' });
  res.json({ record });
}

const router = Router();
router.use(requireAuth);

router.get('/', (req, res) => {
  const since = Number(req.query.since ?? 0);
  if (!Number.isSafeInteger(since) || since < 0) return res.status(400).json({ error: 'Invalid cursor' });

  const rows = changesSince.all(req.user.id, since, PAGE_SIZE + 1);
  const page = rows.slice(0, PAGE_SIZE);
  res.json({
    changes: page.map(toRecord),
    cursor: page.at(-1)?.seq ?? since,
    hasMore: rows.length > PAGE_SIZE,
  });
});

router.put('/:id', (req, res) => {
  const { title, done = false, updatedAt } = req.body ?? {};
  if (typeof title !== 'string' || !title.trim() || title.length > MAX_TITLE_LENGTH) {
    return res.status(400).json({ error: `title must be 1-${MAX_TITLE_LENGTH} characters` });
  }
  if (typeof done !== 'boolean') return res.status(400).json({ error: 'done must be true or false' });
  write(req, res, { title, done, deleted: false, updatedAt });
});

router.delete('/:id', (req, res) => {
  const stored = findRow.get(req.user.id, req.params.id);
  write(req, res, {
    title: stored?.title ?? '',
    done: !!stored?.done,
    deleted: true,
    updatedAt: Number(req.query.updatedAt),
  });
});

export default router;
