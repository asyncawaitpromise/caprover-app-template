import { useState, type FormEvent } from 'react'
import { Trash2 } from 'react-feather'
import Navbar from '../components/Navbar.tsx'
import { useSyncStore } from '../offline/syncStore.ts'
import type { Widget } from '../offline/widgetStore.ts'

const MAX_TITLE_LENGTH = 200

function WidgetRow({ widget }: { widget: Widget }) {
  const mutate = useSyncStore((state) => state.mutate)
  // null when not being edited, so changes from other devices keep showing
  const [draft, setDraft] = useState<string | null>(null)

  const saveTitle = () => {
    const title = draft?.trim()
    setDraft(null)
    if (title && title !== widget.title) void mutate((store) => store.update(widget.id, { title }))
  }

  return (
    <li className="flex items-center gap-2 bg-base-200 rounded-box px-3 py-2">
      <input
        type="checkbox"
        className="checkbox checkbox-sm"
        aria-label={`Done: ${widget.title}`}
        checked={widget.done}
        onChange={(e) => void mutate((store) => store.update(widget.id, { done: e.target.checked }))}
      />
      <input
        className={`input input-sm input-ghost flex-1 min-w-0 ${widget.done ? 'line-through opacity-60' : ''}`}
        aria-label="Title"
        maxLength={MAX_TITLE_LENGTH}
        value={draft ?? widget.title}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={saveTitle}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
      />
      <button
        className="btn btn-ghost btn-sm btn-square"
        aria-label={`Delete ${widget.title}`}
        onClick={() => void mutate((store) => store.remove(widget.id))}
      >
        <Trash2 size={15} />
      </button>
    </li>
  )
}

export default function Widgets() {
  const { widgets, mutate } = useSyncStore()
  const [title, setTitle] = useState('')

  const add = (e: FormEvent) => {
    e.preventDefault()
    const trimmed = title.trim()
    if (!trimmed) return
    setTitle('')
    void mutate((store) => store.create(trimmed))
  }

  return (
    <div className="min-h-screen flex flex-col">
      <Navbar />

      <main className="flex-1 p-6 max-w-xl mx-auto w-full">
        <h1 className="text-2xl font-bold mb-1">Widgets</h1>
        <p className="opacity-60 text-sm mb-4">Offline-first example. Changes save on this device and sync when online.</p>

        <form className="join w-full mb-4" onSubmit={add}>
          <input
            className="input input-bordered join-item flex-1 min-w-0"
            placeholder="New widget"
            maxLength={MAX_TITLE_LENGTH}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <button className="btn btn-primary join-item">Add</button>
        </form>

        <ul className="space-y-2">
          {widgets.map((widget) => <WidgetRow key={widget.id} widget={widget} />)}
        </ul>
        {!widgets.length && <p className="opacity-50 text-center py-8">No widgets yet.</p>}
      </main>
    </div>
  )
}
