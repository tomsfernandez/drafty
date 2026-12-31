import { execFileSync } from 'node:child_process'
import { matchRemote, parseRemotes } from './checkout.ts'
import type { Store } from './store.ts'
import { parsePrRef, prKey, type PrRef, type Snapshot, type Thread } from './types.ts'

const git = (cwd: string, ...args: string[]) => {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return '' }
}

/** Qué PR mira el agente: el que diga, o el del branch en el que está parado. Solo lee git local. */
export function resolvePr(store: Store, cwd: string, explicit?: string): PrRef {
  if (explicit) {
    const ref = parsePrRef(explicit)
    if (!ref) throw new Error(`PR inválido: "${explicit}". Formato: owner/repo#123, o host/owner/repo#123 en GitHub Enterprise`)
    if (!store.snapshot(ref)) throw new Error(`${prKey(ref)} no está en Cotejo. Abrilo una vez en la app.`)
    return ref
  }
  const remotes = parseRemotes(git(cwd, 'remote', '-v') + '\n')
  const branch = git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD')
  const prs = store.listPrs()
  const inRepo = prs.filter(p => matchRemote(remotes, p))
  const matches = inRepo.filter(p => p.headRef === branch)
  // Un agente suele trabajar en un worktree con su propio branch, salido del PR.
  const best = matches.find(p => p.state === 'OPEN') ?? matches[0]
    ?? inRepo.find(p => p.state === 'OPEN' && git(cwd, 'merge-base', p.headSha, 'HEAD') === p.headSha)
  if (best) return best
  const list = (inRepo.length ? inRepo : prs).slice(0, 10).map(p => `  ${prKey(p)}  ${p.title}`).join('\n')
  throw new Error(`Ningún PR abierto en Cotejo coincide con el branch "${branch || '(sin git)'}". Indicá uno:\n${list || '  (todavía no hay PRs sincronizados)'}`)
}

export interface AgentThread {
  thread: string; file: string; line: number | null; start_line: number | null; side: 'old' | 'new'
  resolved: boolean; outdated: boolean; awaiting_reply: boolean; visibility: Thread['visibility']
  code: string | null
  comments: { from: string; role: 'reviewer' | 'agent' | 'third_party'; body: string; at: string }[]
}

export function describeThread(store: Store, s: Snapshot, t: Thread, context = 4): AgentThread {
  let code: string | null = null
  if (t.line !== null) {
    const old = t.side === 'LEFT'
    const text = store.readBlob(s, old ? s.mergeBaseSha : s.headSha, old ? s.files.find(f => f.path === t.path)?.oldPath ?? t.path : t.path)
    if (text) {
      const lines = text.split('\n'), first = t.startLine ?? t.line
      const from = Math.max(1, first - context), to = Math.min(lines.length, t.line + context)
      code = lines.slice(from - 1, to).map((l, i) => `${from + i >= first && from + i <= t.line! ? '>' : ' '} ${from + i} | ${l}`).join('\n')
    }
  }
  return {
    thread: t.id, file: t.path, line: t.line, start_line: t.startLine, side: t.side === 'LEFT' ? 'old' : 'new',
    resolved: t.resolved, outdated: t.outdated, awaiting_reply: t.awaitsAgent, visibility: t.visibility, code,
    comments: t.comments.map(c => ({
      from: c.author.name, role: c.author.kind === 'agent' ? 'agent' : c.mine ? 'reviewer' : 'third_party', body: c.body, at: c.createdAt,
    })),
  }
}

export function listThreads(store: Store, r: PrRef, filter: 'pending' | 'open' | 'all'): AgentThread[] {
  const s = store.snapshot(r)
  if (!s) return []
  return store.threads(r, s).filter(t => filter === 'all' || (filter === 'open' ? !t.resolved : t.awaitsAgent)).map(t => describeThread(store, s, t))
}

/** Bloquea hasta que haya algo para responder, o hasta el timeout. */
export async function waitForPending(store: Store, r: PrRef, timeoutMs: number, signal?: AbortSignal): Promise<AgentThread[]> {
  const end = Date.now() + timeoutMs
  for (;;) {
    const pending = listThreads(store, r, 'pending')
    if (pending.length || Date.now() >= end || signal?.aborted) return pending
    await new Promise(res => setTimeout(res, 700))
  }
}
