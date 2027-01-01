import type { Api, AppEvent } from '../main/api.ts'

declare global {
  interface Window {
    drafty: { platform: string; call(m: string, a: unknown[]): Promise<{ ok?: unknown; error?: string }>; onEvent(fn: (e: AppEvent) => void): () => void }
  }
}
export const api = new Proxy({} as Api, {
  get: (_, method: string) => async (...args: unknown[]) => {
    const r = await window.drafty.call(method, args)
    if (r.error !== undefined) throw new Error(r.error)
    return r.ok
  },
})
export const onEvent = (fn: (e: AppEvent) => void) => window.drafty.onEvent(fn)
export const isMac = window.drafty.platform === 'darwin'
export const mod = isMac ? '⌘' : 'Ctrl+'
export function ago(iso: string) {
  const s = (Date.now() - Date.parse(iso)) / 1000
  if (s < 60) return 'recién'
  if (s < 3600) return `${Math.floor(s / 60)} min`
  if (s < 86400) return `${Math.floor(s / 3600)} h`
  return s < 86400 * 30 ? `${Math.floor(s / 86400)} d` : new Date(iso).toLocaleDateString('es')
}
