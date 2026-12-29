// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync(new URL('../../public/push-sw.js', import.meta.url), 'utf8')
const origin = 'https://app.example.com'

// Runs push-sw.js against a stand-in for the service worker global
function load(windows: object[] = []) {
  const handlers: Record<string, (event: object) => void> = {}
  const self = {
    location: { origin },
    registration: { showNotification: vi.fn() },
    clients: { matchAll: async () => windows, openWindow: vi.fn() },
    addEventListener: (type: string, handler: (event: object) => void) => (handlers[type] = handler),
  }
  new Function('self', source)(self)
  async function dispatch(type: string, event: object) {
    let work: unknown
    handlers[type]({ ...event, waitUntil: (promise: unknown) => (work = promise) })
    await work
  }
  return { self, dispatch }
}

const click = (url?: string) => ({ notification: { close: vi.fn(), data: { url } } })

describe('push-sw.js', () => {
  it('shows the payload', async () => {
    const { self, dispatch } = load()
    await dispatch('push', { data: { json: () => ({ title: 'T', body: 'B', url: '/x' }) } })
    expect(self.registration.showNotification).toHaveBeenCalledWith('T', expect.objectContaining({ body: 'B', data: { url: '/x' } }))
  })

  it('still shows a notification for an empty or unreadable payload', async () => {
    const { self, dispatch } = load()
    await dispatch('push', { data: null })
    await dispatch('push', { data: { json: () => JSON.parse('nope') } })
    expect(self.registration.showNotification).toHaveBeenCalledTimes(2)
  })

  it('focuses an open window and takes it to the linked page', async () => {
    const window = { url: `${origin}/`, focus: vi.fn(), navigate: vi.fn(async () => {}) }
    const { self, dispatch } = load([window])
    await dispatch('notificationclick', click('/settings'))
    expect(window.focus).toHaveBeenCalled()
    expect(window.navigate).toHaveBeenCalledWith(`${origin}/settings`)
    expect(self.clients.openWindow).not.toHaveBeenCalled()
  })

  it('opens a window when none is open, and never another site', async () => {
    const { self, dispatch } = load()
    await dispatch('notificationclick', click('https://evil.example.net/'))
    expect(self.clients.openWindow).toHaveBeenCalledWith(origin)
  })
})
