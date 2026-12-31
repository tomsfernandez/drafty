export type Side = 'LEFT' | 'RIGHT'
export type ThreadId = string

export interface PrRef { owner: string; repo: string; number: number }
export const prKey = (r: PrRef) => `${r.owner}/${r.repo}#${r.number}`
export function parsePrRef(s: string): PrRef | null {
  const m = s.trim().match(/^(?:https?:\/\/[^/]+\/)?([\w.-]+)\/([\w.-]+)(?:#|\/pull\/)(\d+)(?:[/?#].*)?$/)
  if (!m || /^\.+$/.test(m[1]) || /^\.+$/.test(m[2])) return null
  return { owner: m[1], repo: m[2], number: Number(m[3]) }
}

export interface PrListItem extends PrRef {
  title: string; author: string; isDraft: boolean; updatedAt: string; state: string
  additions: number; deletions: number; changedFiles: number
  reviewDecision: string | null; checks: string | null; comments: number
}

export interface ChangedFile {
  path: string; oldPath: string; status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged'
  additions: number; deletions: number; patch: string | null; viewed: boolean
}

export interface Author { kind: 'user' | 'agent'; name: string }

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
  path: string; side: Side
  line: number | null; startLine: number | null; originalLine: number | null
  resolved: boolean; outdated: boolean
  visibility: 'local' | 'draft' | 'github'
  /** Una persona dijo lo último y le corresponde contestar a tu agente. */
  awaitsAgent: boolean
  comments: Comment[]
  /** Un agente propuso resolverlo y espera tu OK (id de la op). */
  heldResolve?: string
}

export interface TimelineItem {
  id: string; kind: 'comment' | 'review'; author: string; body: string; createdAt: string; state?: string
}
export interface Commit { sha: string; parent: string | null; message: string; author: string; date: string }
export interface Check { name: string; status: string; url: string | null }

export interface RemoteComment { id: string; reviewId: string | null; login: string; mine: boolean; body: string; createdAt: string; pending: boolean }
export interface RemoteThread {
  id: string; path: string; side: Side; line: number | null; startLine: number | null; originalLine: number | null
  resolved: boolean; outdated: boolean; comments: RemoteComment[]
}

/** Foto de GitHub. La escribe únicamente la app. */
export interface Snapshot extends PrListItem {
  id: string; url: string; body: string; viewer: string
  baseRef: string; headRef: string; headOwner: string | null
  baseSha: string; headSha: string; mergeBaseSha: string
  lastReviewedSha: string | null; hasRemotePendingReview: boolean
  files: ChangedFile[]; commits: Commit[]; timeline: TimelineItem[]; checkRuns: Check[]
  threads: RemoteThread[]
  /** id local de un thread creado acá -> node id en GitHub */
  aliases: Record<ThreadId, string>
  syncedAt: string
}

interface OpBase {
  id: string; createdAt: string; author: Author
  status: 'local' | 'draft' | 'held' | 'queued' | 'sending' | 'sent' | 'failed'
  error?: string; remoteId?: string
}
export interface ThreadOp extends OpBase {
  kind: 'thread'; threadId: ThreadId; path: string; side: Side; line: number; startLine: number | null; body: string
  /** Commit al que se refieren las líneas. */
  sha: string
  /** El código cambió y no se encontró dónde quedó. */
  outdated?: boolean
}
export interface ReplyOp extends OpBase { kind: 'reply'; threadId: ThreadId; body: string }
export interface ResolveOp extends OpBase { kind: 'resolve'; threadId: ThreadId; resolved: boolean }
export interface CommentOp extends OpBase { kind: 'comment'; body: string }
export type Op = ThreadOp | ReplyOp | ResolveOp | CommentOp

export interface Settings {
  /** auto: lo que responde un agente se publica solo. approve: espera un OK en la app. */
  agentReplies: 'auto' | 'approve'
  repos: string[]
  theme: 'system' | 'light' | 'dark'
}
export const defaultSettings: Settings = { agentReplies: 'auto', repos: [], theme: 'system' }
