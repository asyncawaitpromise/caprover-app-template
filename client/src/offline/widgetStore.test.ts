import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { openWidgetStore, UnauthorizedError, type Send, type Widget } from './widgetStore.ts'

let userCount = 0
const freshStore = () => openWidgetStore(`user-${userCount++}`)

// A stand-in for routes/widgets.mjs: stores what it is sent and serves it back.
function fakeServer() {
  const records = new Map<string, Widget & { seq: number }>()
  let seq = 0
  const requests: string[] = []
  const send: Send = async (path, init) => {
    const url = new URL(path, 'http://x')
    const method = init?.method ?? 'GET'
    requests.push(method)
    if (method === 'GET') {
      const since = Number(url.searchParams.get('since'))
      const changes = [...records.values()].filter((r) => r.seq > since)
      return Response.json({ changes, cursor: seq, hasMore: false })
    }
    const id = url.pathname.split('/').pop()!
    const record: Widget =
      method === 'DELETE'
        ? { ...records.get(id)!, id, deleted: true, updatedAt: Number(url.searchParams.get('updatedAt')) }
        : { id, deleted: false, ...JSON.parse(init!.body as string) }
    records.set(id, { ...record, seq: ++seq })
    return Response.json({ record })
  }
  return { records, requests, send }
}

const offline: Send = () => Promise.reject(new TypeError('Failed to fetch'))
const answer = (status: number): Send => async () => Response.json({}, { status })

describe('widget store', () => {
  it('shows writes at once and keeps them queued while offline', async () => {
    const store = await freshStore()
    await store.create('milk')
    await expect(store.sync(offline)).rejects.toThrow()
    expect((await store.list()).map((w) => w.title)).toEqual(['milk'])
    expect(await store.counts()).toEqual({ pending: 1, failed: 0 })
  })

  it('sends several offline edits of one record as a single write', async () => {
    const store = await freshStore()
    const server = fakeServer()
    await store.create('a')
    const [{ id }] = await store.list()
    await store.update(id, { title: 'b' })
    await store.update(id, { done: true })
    await store.sync(server.send)
    expect(server.requests).toEqual(['PUT', 'GET'])
    expect(server.records.get(id)).toMatchObject({ title: 'b', done: true })
    expect((await store.counts()).pending).toBe(0)
  })

  it('keeps an edit made while the previous one is in flight', async () => {
    const store = await freshStore()
    const server = fakeServer()
    await store.create('first')
    const [{ id }] = await store.list()
    let edited = false
    await store.sync(async (path, init) => {
      const res = await server.send(path, init)
      if (!edited && init?.method === 'PUT') {
        edited = true
        await store.update(id, { title: 'second' })
      }
      return res
    })
    expect((await store.list())[0].title).toBe('second')
    expect((await store.counts()).pending).toBe(1)
    await store.sync(server.send)
    expect(server.records.get(id)!.title).toBe('second')
  })

  it('pauses on 401 and retries on server errors without dropping anything', async () => {
    const store = await freshStore()
    await store.create('a')
    await expect(store.sync(answer(401))).rejects.toBeInstanceOf(UnauthorizedError)
    await expect(store.sync(answer(503))).rejects.toThrow('503')
    expect(await store.counts()).toEqual({ pending: 1, failed: 0 })
  })

  it('sets aside a refused change instead of blocking the queue', async () => {
    const store = await freshStore()
    const server = fakeServer()
    await store.create('bad')
    await store.sync((path, init) => (init?.method === 'PUT' ? answer(400)(path) : server.send(path, init)))
    await store.create('good')
    await store.sync(server.send)
    expect([...server.records.values()].map((r) => r.title)).toEqual(['good'])
    expect(await store.counts()).toEqual({ pending: 1, failed: 1 })
  })

  it('keeps both changes when two edits overlap', async () => {
    const store = await freshStore()
    await store.create('old')
    const [{ id }] = await store.list()
    await Promise.all([store.update(id, { title: 'new' }), store.update(id, { done: true })])
    expect((await store.list())[0]).toMatchObject({ title: 'new', done: true })
  })

  it('retries after a passing 403 or 404 instead of giving up', async () => {
    const store = await freshStore()
    await store.create('a')
    for (const status of [403, 404]) await expect(store.sync(answer(status))).rejects.toThrow(String(status))
    expect(await store.counts()).toEqual({ pending: 1, failed: 0 })
  })

  it('can discard a refused delete and get the record back', async () => {
    const store = await freshStore()
    const server = fakeServer()
    await store.create('keep')
    await store.sync(server.send)
    const [{ id }] = await store.list()
    await store.remove(id)
    await store.sync((path, init) => (init?.method === 'DELETE' ? answer(400)(path) : server.send(path, init)))
    expect(await store.counts()).toEqual({ pending: 1, failed: 1 })
    await store.discardFailed()
    await store.sync(server.send)
    expect((await store.list()).map((w) => w.title)).toEqual(['keep'])
    expect(await store.counts()).toEqual({ pending: 0, failed: 0 })
  })

  it('restores a discarded record even if a fetch was in flight', async () => {
    const store = await freshStore()
    const server = fakeServer()
    await store.create('keep')
    await store.sync(server.send)
    const [{ id }] = await store.list()
    await store.remove(id)
    await store.sync((path, init) => (init?.method === 'DELETE' ? answer(400)(path) : server.send(path, init)))
    let discarded = false
    await store.sync(async (path, init) => {
      const res = await server.send(path, init)
      if (!discarded) {
        discarded = true
        await store.discardFailed()
      }
      return res
    })
    expect((await store.list()).map((w) => w.title)).toEqual(['keep'])
  })

  it('clears the local copy only when nothing is waiting to be sent', async () => {
    const userId = `user-${userCount++}`
    const server = fakeServer()
    let store = await openWidgetStore(userId)
    await store.create('unsent')
    await store.clearIfSynced()
    store = await openWidgetStore(userId)
    expect(await store.list()).toHaveLength(1)
    await store.sync(server.send)
    await store.clearIfSynced()
    store = await openWidgetStore(userId)
    expect(await store.list()).toEqual([])
  })

  it('catches up with changes and deletions made elsewhere', async () => {
    const store = await freshStore()
    const server = fakeServer()
    const id = '00000000-0000-4000-8000-000000000000'
    await server.send(`/api/widgets/${id}`, { method: 'PUT', body: JSON.stringify({ title: 'remote', done: false, updatedAt: 1 }) })
    await store.sync(server.send)
    expect((await store.list()).map((w) => w.title)).toEqual(['remote'])
    await server.send(`/api/widgets/${id}?updatedAt=2`, { method: 'DELETE' })
    await store.sync(server.send)
    expect(await store.list()).toEqual([])
  })
})
