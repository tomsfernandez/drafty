import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { Api, AppEvent } from '../shared/api.ts'

export const api = new Proxy({} as Api, {
  get:
    (_, method: string) =>
    (...args: unknown[]) =>
      invoke('call', { method, args }).catch(e => {
        throw new Error(String(e))
      }),
})
export function onEvent(fn: (e: AppEvent) => void) {
  const off = listen<AppEvent>('event', e => fn(e.payload))
  return () => void off.then(f => f())
}
export const isMac = navigator.userAgent.includes('Mac')
export const mod = isMac ? '⌘' : 'Ctrl+'
export function ago(iso: string) {
  const s = (Date.now() - Date.parse(iso)) / 1000
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return s < 86400 * 30
    ? `${Math.floor(s / 86400)} d ago`
    : new Date(iso).toLocaleDateString('en', { year: 'numeric', month: 'short', day: 'numeric' })
}
