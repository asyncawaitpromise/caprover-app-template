import { create } from 'zustand'
import type { Widget, WidgetStore } from './widgetStore.ts'

interface SyncState {
  store: WidgetStore | null
  widgets: Widget[]
  pending: number
  failed: number
  isOffline: boolean
  /** IndexedDB could not be opened (some private browsing modes). */
  openError: boolean
  /** Apply a change locally, then ask for a sync. */
  mutate: (change: (store: WidgetStore) => Promise<void>) => Promise<void>
  requestSync: () => void
  refresh: () => Promise<void>
}

export const useSyncStore = create<SyncState>()((set, get) => ({
  store: null,
  widgets: [],
  pending: 0,
  failed: 0,
  isOffline: !navigator.onLine,
  openError: false,

  mutate: async (change) => {
    const { store } = get()
    if (!store) return
    await change(store)
    await get().refresh()
    get().requestSync()
  },

  // Replaced by the sync loop once it is running
  requestSync: () => {},

  refresh: async () => {
    const { store } = get()
    if (!store) return
    const [widgets, counts] = await Promise.all([store.list(), store.counts()])
    if (get().store === store) set({ widgets, ...counts })
  },
}))
