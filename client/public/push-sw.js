// Web Push handlers, pulled into the generated service worker by
// `importScripts` in vite.config.ts.

self.addEventListener('push', (event) => {
  let data = {}
  try {
    data = event.data?.json() ?? {}
  } catch {
    // Not JSON: still show something, as browsers require a notification per push
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'My App', {
      body: data.body,
      icon: '/icons/icon-192.png',
      data: { url: data.url || '/' },
    }),
  )
})

async function openApp(path) {
  const target = new URL(path, self.location.origin)
  // Only ever open this app, whatever the payload says
  const url = target.origin === self.location.origin ? target.href : self.location.origin
  const [existing] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  if (!existing) return self.clients.openWindow(url)
  await existing.focus()
  if (existing.url !== url) await existing.navigate(url).catch(() => self.clients.openWindow(url))
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(openApp(event.notification.data?.url || '/'))
})
