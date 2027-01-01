import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  defaultSettings, prKey, type Author, type Comment, type Op, type PrRef, type RepoRef, type Settings, type Snapshot, type Thread, type ThreadId,
} from './types.ts'

/**
 * El disco es la API entre la app y los agentes.
 *
 *   <root>/prs/<owner>/<repo>/<n>/snapshot.json   foto de GitHub; la escribe solo la app
 *   <root>/prs/<owner>/<repo>/<n>/ops/<id>.json   una acción por archivo; la crea cualquiera
 *   <root>/prs/<owner>/<repo>/<n>/REVIEW.md       vista legible para agentes que solo leen archivos
 *   <root>/prs/@<host>/<owner>/...                 lo mismo, para GitHub Enterprise
 *   <root>/blobs/...                              contenido de archivos por commit (inmutable)
 *
 * Un archivo por acción y rename atómico: app, CLI y MCP escriben a la vez sin locks.
 */
export function defaultRoot(home = homedir()): string {
  if (process.env.DRAFTY_HOME) return process.env.DRAFTY_HOME
  const root = join(home, '.drafty'), old = join(home, '.cotejo') // el nombre anterior
  if (!existsSync(root) && existsSync(old)) { try { renameSync(old, root) } catch { /* otro proceso ganó de mano */ } }
  return root
}

// La app se llamó Cotejo: los comentarios que ya se publicaron con esa marca siguen valiendo.
const MARKER = /\n*<!-- (?:drafty|cotejo):agent=([\w .-]{1,40}) -->\s*$/
const FOOTER = /\n*<sub>🤖 [^\n<]*<\/sub>\s*$/
export const cleanAgentName = (s: string) => s.replace(/[^\w .-]/g, '').slice(0, 40).trim() || 'agent'
export const withAgentMarker = (body: string, name: string) =>
  `${body}\n\n<sub>🤖 ${name} vía Drafty</sub>\n<!-- drafty:agent=${name} -->`
export function splitAgentMarker(body: string): { body: string; agent: string | null } {
  const m = body.match(MARKER)
  return m ? { body: body.replace(MARKER, '').replace(FOOTER, ''), agent: m[1] } : { body, agent: null }
}

const readJson = <T>(file: string): T | null => {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T } catch { return null }
}
function writeAtomic(file: string, data: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, data, { mode: 0o600 })
  renameSync(tmp, file)
}

let lastStamp = 0
/** ISO estrictamente creciente dentro del proceso, para que el orden de las ops sea estable. */
const stamp = () => new Date((lastStamp = Math.max(Date.now(), lastStamp + 1))).toISOString()

// "@" no puede aparecer en un owner, así que no se confunde. encodeURIComponent por el ":" del puerto.
const hostDir = (r: RepoRef) => (r.host ? [`@${encodeURIComponent(r.host)}`] : [])
/** Inversa de prDir: segmentos relativos a prs/ -> PR y lo que quede del path. */
export function refFromPath(parts: string[]): { ref: PrRef; rest: string[] } | null {
  const host = parts[0]?.startsWith('@') ? decodeURIComponent(parts[0].slice(1)) : undefined
  const [owner, repo, n, ...rest] = host ? parts.slice(1) : parts
  return owner && repo && /^\d+$/.test(n ?? '') ? { ref: { ...(host ? { host } : {}), owner, repo, number: Number(n) }, rest } : null
}

export class Store {
  readonly root: string
  constructor(root = defaultRoot()) { this.root = root }

  prDir(r: PrRef) { return join(this.root, 'prs', ...hostDir(r), r.owner, r.repo, String(r.number)) }

  settings(): Settings { return { ...defaultSettings, ...readJson<Partial<Settings>>(join(this.root, 'settings.json')) } }
  saveSettings(patch: Partial<Settings>): Settings {
    const next = { ...this.settings(), ...patch }
    writeAtomic(join(this.root, 'settings.json'), JSON.stringify(next, null, 2))
    return next
  }

  listPrs(): Snapshot[] {
    const out: Snapshot[] = []
    const ls = (d: string) => { try { return readdirSync(d) } catch { return [] } }
    const root = join(this.root, 'prs')
    const bases = [root, ...ls(root).filter(d => d.startsWith('@')).map(d => join(root, d))]
    for (const base of bases) for (const o of ls(base).filter(o => !o.startsWith('@'))) for (const r of ls(join(base, o))) for (const n of ls(join(base, o, r))) {
      const s = readJson<Snapshot>(join(base, o, r, n, 'snapshot.json'))
      if (s) out.push(s)
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
  snapshot(r: PrRef) { return readJson<Snapshot>(join(this.prDir(r), 'snapshot.json')) }
  saveSnapshot(s: Snapshot) { writeAtomic(join(this.prDir(s), 'snapshot.json'), JSON.stringify(s, null, 1)); this.renderMarkdown(s) }

  ops(r: PrRef): Op[] {
    const dir = join(this.prDir(r), 'ops')
    if (!existsSync(dir)) return []
    return readdirSync(dir).filter(f => f.endsWith('.json'))
      .map(f => readJson<Op>(join(dir, f))).filter((o): o is Op => !!o)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  }
  saveOp(r: PrRef, op: Op) { writeAtomic(join(this.prDir(r), 'ops', `${op.id}.json`), JSON.stringify(op, null, 1)) }
  deleteOp(r: PrRef, id: string) { rmSync(join(this.prDir(r), 'ops', `${id}.json`), { force: true }) }

  private stampOp(author: Author) { return { id: `op_${randomBytes(6).toString('hex')}`, createdAt: stamp(), author } }

  addThread(r: PrRef, t: { path: string; side: 'LEFT' | 'RIGHT'; line: number; startLine?: number | null; body: string; mode: 'local' | 'draft' | 'now' }, author: Author): ThreadId {
    const threadId = `t_${randomBytes(4).toString('hex')}`
    // Un thread abierto por un agente nunca se publica directo: a lo sumo queda como draft tuyo.
    const status = t.mode === 'now' ? (author.kind === 'agent' ? 'draft' : 'queued') : t.mode
    const snap = this.snapshot(r)
    if (!snap) throw new Error('El PR no está sincronizado')
    this.saveOp(r, {
      ...this.stampOp(author), kind: 'thread', sha: t.side === 'LEFT' ? snap.mergeBaseSha : snap.headSha, threadId, path: t.path, side: t.side, line: t.line,
      startLine: t.startLine && t.startLine !== t.line ? t.startLine : null, body: t.body, status,
    })
    this.renderMarkdown(r)
    return threadId
  }

  reply(r: PrRef, threadId: ThreadId, body: string, author: Author): Comment {
    const thread = this.requireThread(r, threadId)
    const status = thread.visibility === 'local' ? 'local'
      : author.kind === 'agent' && this.settings().agentReplies === 'approve' ? 'held' : 'queued'
    const op: Op = { ...this.stampOp(author), kind: 'reply', threadId: thread.id, body, status }
    this.saveOp(r, op)
    this.renderMarkdown(r)
    return this.requireThread(r, threadId).comments.find(c => c.id === op.id)!
  }

  resolve(r: PrRef, threadId: ThreadId, resolved: boolean, author: Author) {
    const thread = this.requireThread(r, threadId)
    for (const o of this.ops(r)) if (o.kind === 'resolve' && o.threadId === thread.id && o.status !== 'sending') this.deleteOp(r, o.id)
    if (this.requireThread(r, threadId).resolved !== resolved) {
      const status = thread.visibility === 'local' ? 'local'
        : author.kind === 'agent' && this.settings().agentReplies === 'approve' ? 'held' : 'queued'
      this.saveOp(r, { ...this.stampOp(author), kind: 'resolve', threadId: thread.id, resolved, status })
    }
    this.renderMarkdown(r)
  }

  addComment(r: PrRef, body: string, author: Author) {
    this.saveOp(r, { ...this.stampOp(author), kind: 'comment', body, status: 'queued' })
  }

  /** Edita algo que todavía no salió. */
  editOp(r: PrRef, id: string, patch: { body?: string; status?: 'local' | 'draft' | 'queued' }) {
    const o = this.ops(r).find(o => o.id === id)
    if (!o || o.status === 'sending' || o.status === 'sent') throw new Error('Ya se envió; no se puede editar desde acá')
    this.saveOp(r, { ...o, ...patch } as Op)
    this.renderMarkdown(r)
  }
  /** Descarta algo que todavía no salió. Un thread se va con sus respuestas. */
  discard(r: PrRef, id: string) {
    const ops = this.ops(r)
    const o = ops.find(o => o.id === id)
    if (!o || o.status === 'sending' || o.status === 'sent') throw new Error('Ya se envió; no se puede descartar desde acá')
    if (o.kind === 'thread') for (const x of ops) if ('threadId' in x && x.threadId === o.threadId) this.deleteOp(r, x.id)
    this.deleteOp(r, id)
    this.renderMarkdown(r)
  }

  threads(r: PrRef, snap = this.snapshot(r), ops = this.ops(r)): Thread[] {
    return snap ? mergeThreads(snap, ops) : []
  }
  thread(r: PrRef, id: ThreadId) { return this.threads(r).find(t => t.id === id) }
  private requireThread(r: PrRef, id: ThreadId): Thread {
    const t = this.thread(r, id)
    if (!t) throw new Error(`No existe el thread ${id}`)
    return t
  }

  blobPath(r: PrRef, sha: string, path: string) {
    return join(this.root, 'blobs', ...hostDir(r), r.owner, r.repo, sha.slice(0, 12), createHash('sha1').update(path).digest('hex'))
  }
  readBlob(r: PrRef, sha: string, path: string): string | null {
    try { return readFileSync(this.blobPath(r, sha, path), 'utf8') } catch { return null }
  }
  writeBlob(r: PrRef, sha: string, path: string, text: string) { writeAtomic(this.blobPath(r, sha, path), text) }

  renderMarkdown(r: PrRef) {
    const s = this.snapshot(r)
    if (s) writeAtomic(join(this.prDir(r), 'REVIEW.md'), renderReview(s, this.threads(r, s)))
  }
}

export const remoteThreadId = (nodeId: string): ThreadId => `t_${createHash('sha1').update(nodeId).digest('hex').slice(0, 8)}`

/** Foto de GitHub + acciones locales = lo que se muestra. Función pura. */
export function mergeThreads(s: Snapshot, ops: Op[]): Thread[] {
  const localId = new Map(Object.entries(s.aliases).map(([local, remote]) => [remote, local]))
  const byId = new Map<ThreadId, Thread>()
  const seen = new Set<string>()
  for (const t of s.threads) {
    const id = localId.get(t.id) ?? remoteThreadId(t.id)
    byId.set(id, {
      id, path: t.path, side: t.side, line: t.line, startLine: t.startLine, originalLine: t.originalLine,
      resolved: t.resolved, outdated: t.outdated, visibility: 'github', awaitsAgent: false,
      comments: t.comments.map((c): Comment => {
        seen.add(c.id)
        const { body, agent } = splitAgentMarker(c.body)
        // El marcador solo vale en comentarios propios: cualquiera puede escribirlo en GitHub.
        const isAgent = agent !== null && c.mine
        return {
          id: c.id, mine: c.mine, createdAt: c.createdAt, sync: 'remote', body: isAgent ? body : c.body,
          author: isAgent ? { kind: 'agent', name: agent } : { kind: 'user', name: c.login },
        }
      }),
    })
  }
  const sync = (o: Op): Comment['sync'] => (o.status === 'sent' ? 'remote' : o.status)
  for (const o of ops) {
    if (o.remoteId && seen.has(o.remoteId)) continue
    if (o.kind === 'thread' && !byId.has(o.threadId)) {
      byId.set(o.threadId, {
        id: o.threadId, path: o.path, side: o.side, line: o.outdated ? null : o.line, startLine: o.outdated ? null : o.startLine, originalLine: o.line,
        resolved: false, outdated: !!o.outdated, awaitsAgent: false,
        visibility: o.status === 'local' ? 'local' : o.status === 'draft' ? 'draft' : 'github',
        comments: [{ id: o.id, author: o.author, mine: true, body: o.body, createdAt: o.createdAt, sync: sync(o), error: o.error }],
      })
    } else if (o.kind === 'reply') {
      byId.get(o.threadId)?.comments.push({ id: o.id, author: o.author, mine: true, body: o.body, createdAt: o.createdAt, sync: sync(o), error: o.error })
    } else if (o.kind === 'resolve') {
      const t = byId.get(o.threadId)
      if (t && o.status === 'held') t.heldResolve = o.id
      if (t && o.status !== 'held' && o.status !== 'failed') t.resolved = o.resolved
    }
  }
  // En un PR ajeno, una charla entre terceros no es para tu agente. En uno tuyo, sí.
  for (const t of byId.values()) {
    const last = t.comments.at(-1)
    t.awaitsAgent = !t.resolved && last?.author.kind === 'user' && (last.mine || s.author === s.viewer)
  }
  return [...byId.values()].sort((a, b) => a.path.localeCompare(b.path) || (a.line ?? 1e9) - (b.line ?? 1e9))
}

export function renderReview(s: Snapshot, threads: Thread[]): string {
  const open = threads.filter(t => !t.resolved)
  const out = [
    `# ${prKey(s)}: ${s.title}`, '',
    `Branch \`${s.headRef}\` → \`${s.baseRef}\` · head \`${s.headSha.slice(0, 10)}\` · sync ${s.syncedAt}`, '',
    `${open.length} threads abiertos, ${open.filter(t => t.awaitsAgent).length} esperando respuesta.`,
    'Para responder: `drafty reply <thread> "texto"`. No hace falta llamar a GitHub.', '',
  ]
  for (const t of open) {
    out.push(`## ${t.id} · ${t.path}:${t.line ?? `${t.originalLine} (outdated)`}${t.awaitsAgent ? ' · PENDIENTE' : ''}`, '')
    for (const c of t.comments) {
      out.push(`**${c.author.name}**${c.author.kind === 'agent' ? ' (agente)' : c.mine ? ' (revisor)' : ' (tercero en GitHub)'}:`, '',
        ...c.body.split('\n').map(l => `> ${l}`), '')
    }
  }
  return out.join('\n')
}
