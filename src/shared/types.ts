// Espejo de src-tauri/src/types.rs, que es quien lee y escribe estos datos.
export type Side = 'LEFT' | 'RIGHT'
export type ThreadId = string

/** `host` solo va en GitHub Enterprise Server; sin host es github.com. */
export interface RepoRef {
  host?: string
  owner: string
  repo: string
}
export interface PrRef extends RepoRef {
  number: number
}
export const DOTCOM = 'github.com'
export const repoKey = (r: RepoRef) => `${r.host ? `${r.host}/` : ''}${r.owner}/${r.repo}`
export const prKey = (r: PrRef) => `${repoKey(r)}#${r.number}`
export function normalizeHost(s: string | undefined): string | undefined {
  const h = s
    ?.trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
  return !h || h === DOTCOM || h === 'www.github.com' ? undefined : h
}
export const isHost = (s: string) => /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/.test(s)
export function parseRepoRef(s: string): RepoRef | null {
  const m = s.trim().match(/^(?:https?:\/\/)?(?:([\w.-]+(?::\d+)?)\/)?([\w.-]+)\/([\w.-]+)$/)
  if (!m || /^\.+$/.test(m[2]) || /^\.+$/.test(m[3])) return null
  const host = normalizeHost(m[1])
  if (host && !isHost(host)) return null
  return { ...(host ? { host } : {}), owner: m[2], repo: m[3] }
}
export function parsePrRef(s: string): PrRef | null {
  const m = s.trim().match(/^(.+?)(?:#|\/pull\/)(\d+)(?:[/?#].*)?$/)
  const repo = m && parseRepoRef(m[1])
  return repo ? { ...repo, number: Number(m[2]) } : null
}

export interface PrListItem extends PrRef {
  title: string
  headRef: string
  headSha: string
  author: string
  isDraft: boolean
  updatedAt: string
  state: string
  additions: number
  deletions: number
  changedFiles: number
  reviewDecision: string | null
  checks: string | null
  comments: number
}

export interface ChangedFile {
  path: string
  oldPath: string
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged'
  additions: number
  deletions: number
  patch: string | null
  viewed: boolean
  /** Solo en archivos del disco: cambia cuando se edita el archivo. */
  version?: string
}

export interface Author {
  kind: 'user' | 'agent'
  name: string
}

/** Un comentario tal como lo ven la UI y los agentes, venga de GitHub o del disco. */
export interface Comment {
  id: string
  author: Author
  /** Escrito por el dueño de esta instalación (y no por un tercero en GitHub). */
  mine: boolean
  body: string
  createdAt: string
  /** remote: ya está en GitHub. local: nunca sale. El resto describe la cola de sync. */
  sync: 'remote' | 'local' | 'draft' | 'held' | 'queued' | 'sending' | 'failed'
  error?: string
}

export interface Thread {
  id: ThreadId
  path: string
  side: Side
  line: number | null
  startLine: number | null
  originalLine: number | null
  resolved: boolean
  outdated: boolean
  /** proposed: lo encontró un agente y falta que lo aceptes. */
  visibility: 'local' | 'proposed' | 'draft' | 'github'
  /** Una persona dijo lo último y le corresponde contestar a tu agente. */
  awaitsAgent: boolean
  comments: Comment[]
  /** Un agente propuso resolverlo y espera tu OK (id de la op). */
  heldResolve?: string
}

export interface TimelineItem {
  id: string
  kind: 'comment' | 'review'
  author: string
  body: string
  createdAt: string
  state?: string
}
export interface Commit {
  sha: string
  parent: string | null
  message: string
  author: string
  date: string
}
export interface Check {
  name: string
  status: string
  url: string | null
}

export interface RemoteComment {
  id: string
  reviewId: string | null
  login: string
  mine: boolean
  body: string
  createdAt: string
  pending: boolean
}
export interface RemoteThread {
  id: string
  path: string
  side: Side
  line: number | null
  startLine: number | null
  originalLine: number | null
  resolved: boolean
  outdated: boolean
  comments: RemoteComment[]
}

/** Foto de GitHub. La escribe únicamente la app. */
export interface Snapshot extends PrListItem {
  id: string
  url: string
  body: string
  viewer: string
  baseRef: string
  headOwner: string | null
  baseSha: string
  mergeBaseSha: string
  lastReviewedSha: string | null
  hasRemotePendingReview: boolean
  files: ChangedFile[]
  commits: Commit[]
  timeline: TimelineItem[]
  checkRuns: Check[]
  threads: RemoteThread[]
  /** id local de un thread creado acá -> node id en GitHub */
  aliases: Record<ThreadId, string>
  syncedAt: string
}

interface OpBase {
  id: string
  createdAt: string
  author: Author
  status: 'local' | 'draft' | 'held' | 'queued' | 'sending' | 'sent' | 'failed'
  error?: string
  remoteId?: string
}
export interface ThreadOp extends OpBase {
  kind: 'thread'
  threadId: ThreadId
  path: string
  side: Side
  line: number
  startLine: number | null
  body: string
  /** Commit al que se refieren las líneas. */
  sha: string
  /** El código cambió y no se encontró dónde quedó. */
  outdated?: boolean
}
export interface ReplyOp extends OpBase {
  kind: 'reply'
  threadId: ThreadId
  body: string
}
export interface ResolveOp extends OpBase {
  kind: 'resolve'
  threadId: ThreadId
  resolved: boolean
}
export interface CommentOp extends OpBase {
  kind: 'comment'
  body: string
}
export type Op = ThreadOp | ReplyOp | ResolveOp | CommentOp

export interface Settings {
  /** auto: lo que responde un agente se publica solo. approve: espera un OK en la app. */
  agentReplies: 'auto' | 'approve'
  repos: string[]
  /** Servidores de GitHub Enterprise, además de github.com. */
  hosts: string[]
  /** repoKey en minúsculas -> carpeta donde está clonado. */
  checkouts: Record<string, string>
  /** repoKey en minúsculas -> links y archivos que los agentes leen como contexto. */
  context: Record<string, string[]>
  /** Agentes propios para pedir reviews: reciben el pedido por stdin y contestan por stdout. */
  reviewers: { name: string; command: string }[]
  editor: 'idea' | 'vscode' | 'cursor'
  theme: 'system' | 'light' | 'dark'
  /** Fuentes instaladas en la máquina. Vacío: la de siempre. */
  uiFont: string
  codeFont: string
  codeSize: number
}
