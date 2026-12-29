/**
 * Local-first store for the example "widgets" resource. No React in here.
 *
 * - `widgets` holds the local copy, including deletions not yet sent.
 * - `outbox` lists the ids with unsent changes. Several edits to one record
 *   collapse into a single request carrying its latest state.
 * - `meta` holds the server cursor for catching up.
 */

import { deleteDB, openDB, type DBSchema, type IDBPDatabase } from 'idb'

export interface Widget {
  id: string
  title: string
  done: boolean
  deleted: boolean
  updatedAt: number
}

export interface OutboxEntry {
  id: string
  /** Set when the server refused the change; it is not retried until edited again. */
  error?: string
}

interface Schema extends DBSchema {
  widgets: { key: string; value: Widget }
  outbox: { key: string; value: OutboxEntry }
  meta: { key: string; value: number }
}

export type Send = (path: string, init?: RequestInit) => Promise<Response>

export class UnauthorizedError extends Error {}

// Worth retrying later. Every other 4xx means this particular change is bad.
const RETRYABLE_STATUSES = new Set([408, 425, 429])

// crypto.randomUUID only exists on HTTPS and localhost
export function newId(): string {
  if (crypto.randomUUID) return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
}

export async function openWidgetStore(userId: string) {
  const name = `offline-${userId}`
  const db: IDBPDatabase<Schema> = await openDB<Schema>(name, 1, {
    upgrade(upgradeDb) {
      upgradeDb.createObjectStore('widgets', { keyPath: 'id' })
      upgradeDb.createObjectStore('outbox', { keyPath: 'id' })
      upgradeDb.createObjectStore('meta')
    },
    // Another tab is deleting (signed out there) or upgrading the database.
    // Reload so this tab doesn't carry on writing into a closed one.
    blocking: () => {
      db.close()
      globalThis.location?.reload()
    },
  })

  async function write(record: Widget) {
    const tx = db.transaction(['widgets', 'outbox'], 'readwrite')
    await tx.objectStore('widgets').put(record)
    await tx.objectStore('outbox').put({ id: record.id })
    await tx.done
  }

  async function edit(id: string, patch: Partial<Pick<Widget, 'title' | 'done' | 'deleted'>>) {
    const current = await db.get('widgets', id)
    if (!current) return
    // Always later than the version being edited, even if this device's clock is behind
    await write({ ...current, ...patch, updatedAt: Math.max(Date.now(), current.updatedAt + 1) })
  }

  // The server's answer wins unless the record was edited again while in flight.
  async function acknowledge(sent: Widget, saved: Widget) {
    const tx = db.transaction(['widgets', 'outbox'], 'readwrite')
    const current = await tx.objectStore('widgets').get(sent.id)
    if (current?.updatedAt === sent.updatedAt) {
      await tx.objectStore('widgets').put(saved)
      await tx.objectStore('outbox').delete(sent.id)
    }
    await tx.done
  }

  async function push(send: Send) {
    for (const entry of await db.getAll('outbox')) {
      if (entry.error) continue
      const record = await db.get('widgets', entry.id)
      if (!record) {
        await db.delete('outbox', entry.id)
        continue
      }
      const res = record.deleted
        ? await send(`/api/widgets/${record.id}?updatedAt=${record.updatedAt}`, { method: 'DELETE' })
        : await send(`/api/widgets/${record.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: record.title, done: record.done, updatedAt: record.updatedAt }),
          })

      if (res.ok) {
        const { record: saved } = (await res.json()) as { record: Widget }
        await acknowledge(record, saved)
      } else if (res.status === 401) {
        throw new UnauthorizedError()
      } else if (res.status < 500 && !RETRYABLE_STATUSES.has(res.status)) {
        await db.put('outbox', { id: entry.id, error: `Rejected by the server (${res.status})` })
      } else {
        throw new Error(`Sync failed: HTTP ${res.status}`)
      }
    }
  }

  async function pull(send: Send) {
    let hasMore = true
    while (hasMore) {
      const since = (await db.get('meta', 'cursor')) ?? 0
      const res = await send(`/api/widgets?since=${since}`)
      if (res.status === 401) throw new UnauthorizedError()
      if (!res.ok) throw new Error(`Sync failed: HTTP ${res.status}`)
      const page = (await res.json()) as { changes: Widget[]; cursor: number; hasMore: boolean }

      const tx = db.transaction(['widgets', 'outbox', 'meta'], 'readwrite')
      for (const change of page.changes) {
        // Records with unsent edits are settled by the server's reply to the push
        if (!(await tx.objectStore('outbox').get(change.id))) await tx.objectStore('widgets').put(change)
      }
      await tx.objectStore('meta').put(page.cursor, 'cursor')
      await tx.done
      hasMore = page.hasMore
    }
  }

  return {
    async list() {
      const all = await db.getAll('widgets')
      return all.filter((w) => !w.deleted).sort((a, b) => a.title.localeCompare(b.title))
    },
    async counts() {
      const entries = await db.getAll('outbox')
      return { pending: entries.length, failed: entries.filter((e) => e.error).length }
    },
    create: (title: string) => write({ id: newId(), title, done: false, deleted: false, updatedAt: Date.now() }),
    update: (id: string, patch: Partial<Pick<Widget, 'title' | 'done'>>) => edit(id, patch),
    remove: (id: string) => edit(id, { deleted: true }),
    async sync(send: Send) {
      await push(send)
      await pull(send)
    },
    close: () => db.close(),
    /** Removes the local copy, unless that would lose unsent changes. */
    async discardIfSynced() {
      const unsent = await db.count('outbox')
      db.close()
      if (!unsent) await deleteDB(name)
    },
  }
}

export type WidgetStore = Awaited<ReturnType<typeof openWidgetStore>>
