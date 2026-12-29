import { useEffect, useState } from 'react'
import { useAuthStore } from '../store/authStore.ts'
import {
  currentSubscription, disablePush, enablePush, fetchPublicKey, isPushSupported,
  matchesKey, needsHomeScreenInstall, sendTestNotification,
} from './push.ts'

/** Settings card. Renders nothing unless the server has push configured. */
export default function NotificationSettings() {
  const token = useAuthStore((state) => state.token)!
  const [publicKey, setPublicKey] = useState<string | null>(null)
  const [isEnabled, setIsEnabled] = useState(false)
  const [isBusy, setIsBusy] = useState(false)
  const [message, setMessage] = useState('')

  useEffect(() => {
    void (async () => {
      const key = await fetchPublicKey(token)
      const subscription = await currentSubscription()
      setIsEnabled(!!key && !!subscription && matchesKey(subscription, key) && Notification.permission === 'granted')
      setPublicKey(key)
    })().catch(() => {})
  }, [token])

  if (!publicKey) return null

  const run = async (action: () => Promise<string>) => {
    setIsBusy(true)
    setMessage('')
    try {
      setMessage(await action())
    } catch (error) {
      setMessage((error as Error).message)
    } finally {
      setIsBusy(false)
    }
  }

  const toggle = (shouldEnable: boolean) =>
    run(async () => {
      if (shouldEnable) await enablePush(token, publicKey)
      else await disablePush(token)
      setIsEnabled(shouldEnable)
      return ''
    })

  const test = () =>
    run(async () => {
      const { sent } = await sendTestNotification(token)
      return sent ? 'Test notification sent.' : 'Nothing was sent. Try turning notifications off and on.'
    })

  const unavailable = needsHomeScreenInstall()
    ? 'On iPhone and iPad, add this app to your home screen first (Share → Add to Home Screen), then open it from there.'
    : !isPushSupported()
      ? 'This browser does not support push notifications.'
      : null

  return (
    <div className="card bg-base-200 p-5 space-y-3 mt-6">
      <h2 className="font-semibold">Notifications</h2>
      {unavailable ? (
        <p className="text-sm opacity-70">{unavailable}</p>
      ) : (
        <>
          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <span className="text-sm">Push notifications on this device</span>
            <input
              type="checkbox"
              className="toggle toggle-primary"
              checked={isEnabled}
              disabled={isBusy}
              onChange={(e) => void toggle(e.target.checked)}
            />
          </label>
          {isEnabled && (
            <button type="button" className="btn btn-sm" disabled={isBusy} onClick={() => void test()}>
              Send test notification
            </button>
          )}
        </>
      )}
      {message && <p role="status" className="text-sm opacity-70">{message}</p>}
    </div>
  )
}
