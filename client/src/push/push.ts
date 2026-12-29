/** This device's Web Push subscription. No React in here. */

export const isPushSupported = () =>
  'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

// On iPhone and iPad, push only exists once the app is on the home screen
export const needsHomeScreenInstall = () => {
  const isAppleMobile =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1)
  return isAppleMobile && !window.matchMedia('(display-mode: standalone)').matches
}

async function api(token: string, path: string, body?: unknown) {
  const res = await fetch(`/api/push${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error(`Request failed (${res.status})`)
  return res.status === 204 ? null : res.json()
}

export const fetchPublicKey = async (token: string) =>
  ((await api(token, '/config')) as { publicKey: string | null }).publicKey

export const sendTestNotification = (token: string) =>
  api(token, '/test', {}) as Promise<{ sent: number; failed: number; removed: number }>

// Not `serviceWorker.ready`: that never settles when none is registered (pnpm dev)
async function registration() {
  if (!isPushSupported()) return undefined
  return navigator.serviceWorker.getRegistration()
}

export async function currentSubscription() {
  return (await registration())?.pushManager.getSubscription() ?? null
}

const toBase64Url = (buffer: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** False once the server's VAPID keys have been changed. */
export function matchesKey(subscription: PushSubscription, publicKey: string) {
  const { applicationServerKey } = subscription.options
  return !!applicationServerKey && toBase64Url(applicationServerKey) === publicKey.replace(/=+$/, '')
}

export const register = (token: string, subscription: PushSubscription) =>
  api(token, '/subscribe', subscription.toJSON())

/** Call from a click: browsers only allow the permission prompt on a user action. */
export async function enablePush(token: string, publicKey: string) {
  if ((await Notification.requestPermission()) !== 'granted') {
    throw new Error('Notifications are blocked. Allow them in your browser settings.')
  }
  const worker = await registration()
  if (!worker) throw new Error('The app is not ready yet. Reload and try again.')

  let subscription = await worker.pushManager.getSubscription()
  if (subscription && !matchesKey(subscription, publicKey)) {
    await subscription.unsubscribe()
    subscription = null
  }
  subscription ??= await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })
  await register(token, subscription)
}

async function removeSubscription(token: string | null) {
  try {
    const subscription = await currentSubscription()
    if (!subscription) return
    const { endpoint } = subscription
    // Browser first, so it stops receiving even if the server can't be reached
    await subscription.unsubscribe()
    if (token) await api(token, '/unsubscribe', { endpoint })
  } catch (error) {
    console.warn('Could not fully remove the push subscription:', error)
  }
}

let removal = Promise.resolve()

/**
 * Without a token only the browser side is removed; the server drops it on its
 * next send. Calls run in order: signing out calls this with the token and then
 * without, and the second must not get there first.
 */
export function disablePush(token: string | null) {
  removal = removal.then(() => removeSubscription(token))
  return removal
}
