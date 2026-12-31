import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { safeStorage } from 'electron'
import { DOTCOM, isHost, normalizeHost } from '../core/types.ts'

const run = promisify(execFile)
export type TokenSource = 'env' | 'saved' | 'gh'
const tokenFile = (dir: string, host?: string) => join(dir, host ? `token@${encodeURIComponent(host)}` : 'token')

/** Servidores en los que ya hay sesión de `gh`: son las claves de primer nivel de hosts.yml. */
export function ghHosts(): string[] {
  try {
    const yml = readFileSync(join(process.env.GH_CONFIG_DIR ?? join(homedir(), '.config', 'gh'), 'hosts.yml'), 'utf8')
    return [...yml.matchAll(/^"?([^\s"#]+?)"?:\s*$/gm)].map(m => normalizeHost(m[1])).filter((h): h is string => !!h && isHost(h))
  } catch { return [] }
}

/** Orden: COTEJO_TOKEN (solo github.com), el token guardado (cifrado con el Keychain), y si no la sesión de `gh`. */
export async function findToken(dir: string, host?: string): Promise<{ token: string; source: TokenSource } | null> {
  if (!host && process.env.COTEJO_TOKEN) return { token: process.env.COTEJO_TOKEN, source: 'env' }
  const file = tokenFile(dir, host)
  if (existsSync(file)) {
    try { return { token: safeStorage.decryptString(readFileSync(file)), source: 'saved' } } catch { /* cambió el Keychain */ }
  }
  // Una app abierta desde Finder no hereda el PATH de la shell.
  for (const gh of ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh']) {
    try {
      const token = (await run(gh, ['auth', 'token', '--hostname', host ?? DOTCOM])).stdout.trim()
      if (token) return { token, source: 'gh' }
    } catch { /* no está, o no hay sesión */ }
  }
  return null
}
export function saveToken(dir: string, host: string | undefined, token: string) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error(`No hay un llavero del sistema donde guardar el token. Usá \`gh auth login --hostname ${host ?? DOTCOM}\`.`)
  writeFileSync(tokenFile(dir, host), safeStorage.encryptString(token), { mode: 0o600 })
}
export const forgetToken = (dir: string, host?: string) => rmSync(tokenFile(dir, host), { force: true })
