/**
 * Runs the sync loop while someone is signed in. It syncs after each local
 * write, when the connection or the tab comes back, on server change events,
 * and on a timer. Failures back off; a 401 waits for a new token.
 */

import { useEffect } from 'react'
import { useAuthStore } from '../store/authStore.ts'
import { useSyncStore } from './syncStore.ts'
import { openWidgetStore, UnauthorizedError, type Send, type WidgetStore } from './widgetStore.ts'

const SYNC_INTERVAL_MS = 30_000
const FIRST_RETRY_MS = 2_000
const MAX_RETRY_MS = 60_000
const REQUEST_TIMEOUT_MS = 15_000

function startSyncLoop(store: WidgetStore, token: string) {
  let isStopped = false
  let isRunning = false
  let isRequestedAgain = false
  let isUnauthorized = false
  let retryDelay = FIRST_RETRY_MS
  let retryTimer: number | undefined
  let events: EventSource | undefined

  const channel = 'BroadcastChannel' in window ? new BroadcastChannel('widgets') : undefined

  const send: Send = (path, init) =>
    fetch(path, {
      ...init,
      headers: { ...init?.headers, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })

  // Only one tab syncs at a time (the lock needs HTTPS or localhost)
  const syncExclusively = () =>
    navigator.locks ? navigator.locks.request('widget-sync', () => store.sync(send)) : store.sync(send)

  async function sync() {
    if (isStopped || isUnauthorized) return
    if (isRunning) {
      isRequestedAgain = true
      return
    }
    isRunning = true
    window.clearTimeout(retryTimer)
    try {
      await syncExclusively()
      retryDelay = FIRST_RETRY_MS
      useSyncStore.setState({ isOffline: false })
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        isUnauthorized = true
        // Signs the user out if the token really is no longer good
        void useAuthStore.getState().initialize()
      } else if (!isStopped) {
        // fetch rejects with TypeError or a timeout when the server can't be reached
        if (error instanceof TypeError || (error as Error).name === 'TimeoutError') {
          useSyncStore.setState({ isOffline: true })
        }
        retryTimer = window.setTimeout(() => void sync(), retryDelay)
        retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS)
      }
    } finally {
      isRunning = false
    }
    if (isStopped) return
    await useSyncStore.getState().refresh()
    channel?.postMessage('changed')
    if (isRequestedAgain) {
      isRequestedAgain = false
      void sync()
    }
  }

  // Held only while the tab is visible: browsers allow few connections per site
  function listen() {
    if (isStopped || document.visibilityState !== 'visible') return
    if (events && events.readyState !== EventSource.CLOSED) return
    events = new EventSource(`/api/sse/stream?token=${encodeURIComponent(token)}`)
    // "connected" also fires after a reconnect, which covers anything missed
    events.addEventListener('connected', () => void sync())
    events.addEventListener('update', (event) => {
      if ((JSON.parse(event.data) as { type?: string }).type === 'widgets') void sync()
    })
  }

  const wake = () => {
    listen()
    void sync()
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') wake()
    else events?.close()
  }
  const onOffline = () => useSyncStore.setState({ isOffline: true })

  window.addEventListener('online', wake)
  window.addEventListener('offline', onOffline)
  window.addEventListener('focus', wake)
  document.addEventListener('visibilitychange', onVisibilityChange)
  const interval = window.setInterval(wake, SYNC_INTERVAL_MS)
  if (channel) channel.onmessage = () => void useSyncStore.getState().refresh()

  useSyncStore.setState({ requestSync: () => void sync() })
  wake()

  return () => {
    isStopped = true
    window.removeEventListener('online', wake)
    window.removeEventListener('offline', onOffline)
    window.removeEventListener('focus', wake)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.clearInterval(interval)
    window.clearTimeout(retryTimer)
    events?.close()
    channel?.close()
    useSyncStore.setState({ requestSync: () => {} })
  }
}

export function useWidgetSync() {
  const userId = useAuthStore((state) => state.user?.id)
  const token = useAuthStore((state) => state.token)

  useEffect(() => {
    if (!userId || !token) return
    let isCancelled = false
    let stop: (() => void) | undefined

    void openWidgetStore(userId)
      .then(async (store) => {
        if (isCancelled) return store.close()
        useSyncStore.setState({ store, openError: false })
        await useSyncStore.getState().refresh()
        if (!isCancelled) stop = startSyncLoop(store, token)
      })
      .catch((error) => {
        console.error('Could not open local storage:', error)
        useSyncStore.setState({ openError: true })
      })

    return () => {
      isCancelled = true
      stop?.()
      const { store } = useSyncStore.getState()
      useSyncStore.setState({ store: null, widgets: [], pending: 0, failed: 0 })
      // Signed out: don't leave this account's data on the device once it's all sent
      if (!useAuthStore.getState().token) void store?.clearIfSynced()
      else store?.close()
    }
  }, [userId, token])
}
