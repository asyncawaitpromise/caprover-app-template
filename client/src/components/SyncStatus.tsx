import { useSyncStore } from '../offline/syncStore.ts'

const changes = (count: number) => `${count} change${count === 1 ? '' : 's'}`

export default function SyncStatus() {
  const { isOffline, pending, failed } = useSyncStore()
  const waiting = pending - failed

  const parts = [
    isOffline && 'Offline',
    waiting > 0 && `${changes(waiting)} pending`,
    failed > 0 && `${changes(failed)} couldn't sync`,
  ].filter(Boolean)

  if (!parts.length) return null

  return (
    <span role="status" className={`badge badge-sm whitespace-nowrap ${failed ? 'badge-error' : 'badge-warning'}`}>
      {parts.join(', ')}
    </span>
  )
}
