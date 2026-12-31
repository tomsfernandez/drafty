import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { safeStorage } from 'electron'

const run = promisify(execFile)

/** Orden: COTEJO_TOKEN, el token guardado (cifrado con el Keychain), y si no la sesión de `gh`. */
export async function findToken(dir: string): Promise<{ token: string; source: 'env' | 'saved' | 'gh' } | null> {
  if (process.env.COTEJO_TOKEN) return { token: process.env.COTEJO_TOKEN, source: 'env' }
  const file = join(dir, 'token')
  if (existsSync(file)) {
    try { return { token: safeStorage.decryptString(readFileSync(file)), source: 'saved' } } catch { /* cambió el Keychain */ }
  }
  // Una app abierta desde Finder no hereda el PATH de la shell.
  for (const gh of ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh']) {
    try {
      const token = (await run(gh, ['auth', 'token', '--hostname', 'github.com'])).stdout.trim()
      if (token) return { token, source: 'gh' }
    } catch { /* no está, o no hay sesión */ }
  }
  return null
}
export function saveToken(dir: string, token: string) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('No hay un llavero del sistema donde guardar el token. Usá `gh auth login`.')
  writeFileSync(join(dir, 'token'), safeStorage.encryptString(token), { mode: 0o600 })
}
export const forgetToken = (dir: string) => rmSync(join(dir, 'token'), { force: true })
