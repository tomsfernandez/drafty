import { useCallback, useEffect, useRef, useState } from 'react'

export const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`
export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function usePersisted<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, set] = useState<T>(() => {
    try {
      return { ...initial, ...JSON.parse(localStorage.getItem(key)!) }
    } catch {
      return initial
    }
  })
  return [
    v,
    useCallback(
      (n: T) => {
        set(n)
        localStorage.setItem(key, JSON.stringify(n))
      },
      [key],
    ),
  ]
}

export function Dialog({
  title,
  wide,
  onClose,
  children,
}: {
  title: string
  wide?: boolean
  onClose: () => void
  children: React.ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  return (
    <dialog
      ref={ref}
      className={wide ? 'wide' : ''}
      onClose={onClose}
      onMouseDown={e => {
        if (e.target === ref.current) onClose()
      }}
    >
      <div className="dialog">
        <h2>{title}</h2>
        {children}
      </div>
    </dialog>
  )
}
