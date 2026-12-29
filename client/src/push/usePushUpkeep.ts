import { useEffect } from 'react'
import { useAuthStore } from '../store/authStore.ts'
import { currentSubscription, disablePush, register } from './push.ts'

export function usePushUpkeep() {
  const token = useAuthStore((state) => state.token)
  const isInitialized = useAuthStore((state) => state.isInitialized)

  useEffect(() => {
    if (!isInitialized) return
    // Signed out by an expired token rather than the menu: stop here too
    if (!token) {
      void disablePush(null)
      return
    }
    // The server may have lost this device (new database, earlier failure)
    void currentSubscription()
      .then((subscription) => subscription && register(token, subscription))
      .catch(() => {})
  }, [token, isInitialized])
}
