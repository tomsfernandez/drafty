import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('cotejo', {
  platform: process.platform,
  call: (method: string, args: unknown[]) => ipcRenderer.invoke('call', method, args),
  onEvent: (fn: (e: unknown) => void) => {
    const listener = (_: unknown, e: unknown) => fn(e)
    ipcRenderer.on('event', listener)
    return () => ipcRenderer.off('event', listener)
  },
})
