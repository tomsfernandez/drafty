import { execFile } from 'node:child_process'
import { lstat, readdir, readFile, readlink } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { DOTCOM, normalizeHost, repoKey, type ChangedFile, type PrRef, type RepoRef } from './types.ts'

const MAX = 64 * 1024 * 1024
const SHA = /^[0-9a-f]{40,64}$/
const env = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }

function git(dir: string, args: string[], timeout = 30_000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => execFile('git', args, { cwd: dir, env, timeout, maxBuffer: MAX, encoding: 'utf8' }, (e, out, err) => {
    if (e && typeof e.code !== 'number') reject(new Error(`git ${args[0]}: ${e.message}`))
    else resolve({ code: e ? Number(e.code) : 0, out, err })
  }))
}
async function ok(dir: string, args: string[], timeout?: number) {
  const r = await git(dir, args, timeout)
  if (r.code) throw new Error(`git ${args[0]}: ${r.err.trim().slice(0, 300)}`)
  return r.out
}

export interface Remote extends RepoRef { name: string }
/** Salida de `git remote -v`. Un host sin puntos puede ser un alias de ~/.ssh/config. */
export const parseRemotes = (out: string): Remote[] =>
  [...out.matchAll(/^(\S+)\t(\S+) \(fetch\)/gm)].flatMap(([, name, url]) => {
    const m = url.match(/^(?:(https?|ssh|git):\/\/)?(?:[^@/]+@)?([\w.-]+)(?::(\d+)(?=\/))?[:/]\/?(?:.*\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/)
    if (!m) return []
    // El puerto importa en https (es parte del host de GHES), no en ssh. ssh.github.com es github.com.
    const host = normalizeHost(m[2].replace(/^ssh\.github\.com$/, DOTCOM) + (m[1]?.startsWith('http') && m[3] ? `:${m[3]}` : ''))
    return [{ name, ...(host ? { host } : {}), owner: m[4], repo: m[5] }]
  })
const sameName = (a: RepoRef, b: RepoRef) => `${a.owner}/${a.repo}`.toLowerCase() === `${b.owner}/${b.repo}`.toLowerCase()
const isAlias = (host?: string) => !!host && !host.includes('.') && !host.includes(':')
export const matchRemote = (remotes: Remote[], r: RepoRef) =>
  remotes.find(x => sameName(x, r) && x.host === r.host) ?? remotes.find(x => sameName(x, r) && (isAlias(x.host) || x.host === r.host?.replace(/:\d+$/, '')))

export async function remotesOf(dir: string): Promise<Remote[]> {
  const { code, out } = await git(dir, ['remote', '-v']).catch(() => ({ code: 1, out: '' }))
  return code ? [] : Promise.all(parseRemotes(out).map(async x => {
    if (!isAlias(x.host)) return x
    const real = await new Promise<string>(res => execFile('ssh', ['-G', '--', x.host!], { timeout: 5000 }, (_, o) => res(/^hostname (\S+)$/m.exec(o ?? '')?.[1] ?? '')))
    const { host: alias, ...rest } = x
    const host = real ? normalizeHost(real.replace(/^ssh\.github\.com$/, DOTCOM)) : alias
    return { ...rest, ...(host ? { host } : {}) }
  }))
}

/** Busca repos en una carpeta (o ella misma), sin meterse adentro de cada repo. */
export async function findCheckouts(root: string, depth = 4): Promise<Record<string, string>> {
  const found: Record<string, string> = {}
  const walk = async (dir: string, left: number): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    const dotGit = entries.find(e => e.name === '.git')
    if (dotGit) {
      // `.git` como archivo es un worktree o submódulo; alcanza con el repo principal, salvo que lo hayan elegido a mano.
      if (dotGit.isDirectory() || dir === root) for (const r of await remotesOf(dir)) found[repoKey(r).toLowerCase()] ??= dir
      return
    }
    if (!left) return
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && !['node_modules', 'Library'].includes(e.name)) await walk(join(dir, e.name), left - 1)
  }
  await walk(root, depth)
  return found
}

function parseChanges(status: string, numstat: string): ChangedFile[] {
  const counts = new Map<string, [number, number]>()
  const nums = numstat.split('\0')
  for (let i = 0; i < nums.length - 1; i++) {
    const [add, del, path] = nums[i].split('\t')
    // En un rename el path viene vacío y siguen el viejo y el nuevo.
    counts.set(path || nums[i += 2], [Number(add) || 0, Number(del) || 0])
  }
  const files: ChangedFile[] = []
  const parts = status.split('\0')
  for (let i = 0; i < parts.length - 1;) {
    const kind = parts[i++][0], oldPath = parts[i++]
    const path = kind === 'R' || kind === 'C' ? parts[i++] : oldPath
    const [additions, deletions] = counts.get(path) ?? [0, 0]
    files.push({
      path, oldPath, additions, deletions, patch: null, viewed: false,
      status: ({ A: 'added', D: 'removed', R: 'renamed', C: 'copied' } as const)[kind as 'A'] ?? 'modified',
    })
  }
  return files
}
const DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules', '-M', '-z']

export interface Worktree {
  dir: string
  /** null: HEAD suelto. */
  branch: string | null
  head: string; main: boolean
  /** Archivos sin commitear, contando los nuevos. */
  dirty: number
  message: string; date: string
}
export interface LocalChanges { dir: string; branch: string | null; base: string; files: ChangedFile[] }

/**
 * El repo que la persona ya tiene clonado. Solo lectura: nunca cambia de branch,
 * ni toca el working tree, ni mueve refs. Lo único que agrega son objetos, vía fetch.
 */
export class Checkout {
  readonly dir: string
  private readonly fetches = new Map<string, Promise<boolean>>()
  constructor(dir: string) { this.dir = dir }

  private async has(sha: string) { return SHA.test(sha) && (await git(this.dir, ['cat-file', '-e', `${sha}^{commit}`])).code === 0 }

  /** true si el commit está, trayéndolo si hace falta. Un fallo se recuerda un minuto. */
  async ensure(r: PrRef, sha: string): Promise<boolean> {
    if (await this.has(sha)) return true
    if (!SHA.test(sha)) return false
    let run = this.fetches.get(sha)
    if (!run) {
      run = (async () => {
        const remote = matchRemote(await remotesOf(this.dir), r)?.name
        if (!remote) return false
        await git(this.dir, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', '--recurse-submodules=no', '--end-of-options', remote, sha], 120_000)
        return this.has(sha)
      })().catch(() => false)
      this.fetches.set(sha, run)
      void run.then(good => setTimeout(() => this.fetches.delete(sha), good ? 0 : 60_000).unref())
    }
    return run
  }

  async content(sha: string, path: string): Promise<string> {
    const r = await git(this.dir, ['cat-file', 'blob', `${sha}:${path}`])
    return r.code ? '' : r.out // el archivo no existe en ese commit
  }

  isAncestor = async (a: string, b: string) => (await git(this.dir, ['merge-base', '--is-ancestor', a, b])).code === 0

  async compare(base: string, head: string): Promise<ChangedFile[]> {
    const [status, nums] = await Promise.all([ok(this.dir, [...DIFF, '--name-status', base, head, '--']), ok(this.dir, [...DIFF, '--numstat', base, head, '--'])])
    return parseChanges(status, nums)
  }

  /** Todos los worktrees del repo. El primero es el principal. */
  async worktrees(): Promise<Worktree[]> {
    const out = await ok(this.dir, ['worktree', 'list', '--porcelain', '-z'])
    const found = await Promise.all(out.split('\0\0').map(async (block, i): Promise<Worktree | null> => {
      const lines = block.split('\0')
      const value = (k: string) => lines.find(l => l.startsWith(`${k} `))?.slice(k.length + 1)
      const dir = value('worktree'), head = value('HEAD')
      if (!dir || !head || lines.includes('bare') || lines.some(l => l.startsWith('prunable'))) return null
      const [status, log] = await Promise.all([git(dir, ['status', '--porcelain', '-z', '--no-renames']), git(dir, ['log', '-1', '--format=%s%x00%cI'])]).catch(() => [null, null])
      if (!status || !log) return null
      const [message = '', date = ''] = log.out.trim().split('\0')
      return { dir, head, branch: value('branch')?.replace('refs/heads/', '') ?? null, main: i === 0, dirty: status.out.split('\0').length - 1, message, date }
    }))
    return found.filter(w => w !== null)
  }

  /** Lo que tiene cada worktree relacionado con el PR y todavía no se pusheó: commits, cambios sin commitear y archivos nuevos. */
  async localChanges(r: PrRef, branch: string, prHead: string): Promise<LocalChanges[]> {
    const worktrees = await this.worktrees()
    if (!await this.ensure(r, prHead)) return []
    const related = await Promise.all(worktrees.map(async w => w.branch === branch || await this.isAncestor(prHead, w.head)))
    const out = await Promise.all(worktrees.filter((_, i) => related[i]).map(w => this.changesIn(w, prHead)))
    return out.sort((a, b) => Number(b.branch === branch) - Number(a.branch === branch))
  }

  private async changesIn(wt: Worktree, prHead: string): Promise<LocalChanges> {
    // Si falta hacer pull, comparar contra el PR mostraría sus commits al revés.
    const base = wt.head !== prHead && await this.isAncestor(wt.head, prHead) ? wt.head : prHead
    const [status, nums, untracked] = await Promise.all([
      ok(wt.dir, [...DIFF, '--name-status', base, '--']), ok(wt.dir, [...DIFF, '--numstat', base, '--']),
      ok(wt.dir, ['ls-files', '--others', '--exclude-standard', '-z']),
    ])
    const files = parseChanges(status, nums)
    for (const path of untracked.split('\0').filter(p => p && !p.endsWith('/'))) {
      if (files.some(f => f.path === path && f.status !== 'removed')) continue
      const text = await this.readWorktree(wt.dir, path).catch(() => '')
      const was = files.findIndex(f => f.path === path)
      if (was >= 0) files.splice(was, 1)
      files.push({ path, oldPath: path, status: was >= 0 ? 'modified' : 'added', additions: text ? text.split('\n').length - Number(text.endsWith('\n')) : 0, deletions: 0, patch: null, viewed: false })
    }
    for (const f of files) {
      const s = await lstat(join(wt.dir, f.path)).catch(() => null)
      f.version = s ? `${s.mtimeMs}-${s.size}` : 'x'
    }
    return { dir: wt.dir, branch: wt.branch, base, files }
  }

  async readWorktree(dir: string, path: string): Promise<string> {
    if (path.split(/[/\\]/).includes('..')) throw new Error('Path inválido')
    const full = join(dir, ...path.split('/').join(sep).split(sep))
    const s = await lstat(full).catch(() => null)
    if (!s) return ''
    if (s.isSymbolicLink()) return readlink(full) // lo mismo que guarda git; no se sigue el link
    if (!s.isFile()) return ''
    if (s.size > MAX) throw new Error('El archivo es demasiado grande')
    return readFile(full, 'utf8')
  }
}
