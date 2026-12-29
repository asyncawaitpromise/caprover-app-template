import { useRegisterSW } from 'virtual:pwa-register/react'

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000

// Installed apps can stay open for days, and the browser only looks for a new
// service worker on navigation, so ask periodically and on returning to the app.
function watchForUpdates(registration: ServiceWorkerRegistration) {
  const check = () => {
    if (navigator.onLine) registration.update().catch(() => {})
  }
  setInterval(check, UPDATE_CHECK_INTERVAL_MS)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') check()
  })
}

export default function UpdatePrompt() {
  const {
    needRefresh: [needRefresh, setNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisteredSW: (_url, registration) => {
      if (registration) watchForUpdates(registration)
    },
  })

  if (!needRefresh) return null

  return (
    <div className="toast toast-center z-50">
      <div role="alert" className="flex items-center gap-2 rounded-box border border-base-300 bg-base-200 py-2 pl-4 pr-2 shadow-lg">
        <span className="text-sm">New version available</span>
        <button className="btn btn-primary btn-sm" onClick={() => updateServiceWorker(true)}>
          Reload
        </button>
        <button className="btn btn-ghost btn-sm" onClick={() => setNeedRefresh(false)}>
          Later
        </button>
      </div>
    </div>
  )
}
