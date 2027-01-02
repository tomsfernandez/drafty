import type { ChangedFile, Op, PrListItem, PrRef, RepoRef, Settings, Side, Snapshot, Thread } from './types.ts'

export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'
export interface Worktree {
  dir: string /** null: HEAD suelto. */
  branch: string | null
  head: string
  main: boolean
  /** Archivos sin commitear, contando los nuevos. */
  dirty: number
  message: string
  date: string
}
export interface LocalChanges {
  dir: string
  branch: string | null
  base: string
  files: ChangedFile[]
}
export interface FileCommit {
  sha: string
  path: string
}
/** La arquitectura a lo largo del PR, dibujada por un agente. Los diagramas son Mermaid. */
export interface Architecture {
  agent: string
  /** Head del PR cuando se dibujó. */
  head: string
  createdAt: string
  summary: string
  /** Antes del PR. */
  before: string
  /** Solo los commits que la cambian, en orden. */
  steps: { sha: string; summary: string /** Completo, después del commit. */; diagram: string }[]
}
export interface PrView {
  snapshot: Snapshot
  threads: Thread[]
  stuck: Op[]
}
export interface Account {
  host?: string
  viewer: string | null
  error: string | null
  source: 'env' | 'saved' | 'gh' | null /** Hay un token y no fue rechazado. */
  usable: boolean
}
export interface AppState {
  accounts: Account[]
  settings: Settings /** Está la CLI de GitHub, que hace falta para entrar desde el navegador. */
  gh: boolean
}
export interface RepoItem extends RepoRef {
  private: boolean
  pushedAt: string | null
  openPrs: number
}
/** `errors`: lo que una cuenta no pudo listar; el resto igual sirve. */
export interface RepoList {
  items: RepoItem[]
  errors: string[]
}
export type PrState = 'open' | 'merged' | 'closed' | 'all'
export interface WorktreeItem extends Worktree {
  repos: string[]
  pr: PrListItem | null
}
/** `head` de `file()` cuando el lado derecho es el disco. */
export const WORKTREE = 'worktree:'
export interface InboxGroup {
  title: string
  items: PrListItem[]
  error?: string
}
export interface FileContents {
  original: string
  modified: string
  binary: boolean
}
export interface AgentSetup {
  cli: string
  claude: string
  codex: string
  json: string
}

/** Un agente al que se le puede pedir un review. */
export interface Reviewer {
  id: string
  name: string
  installed: boolean
}
export interface Font {
  name: string
  mono: boolean
}
export type Focus = 'bugs' | 'security' | 'tests' | 'performance' | 'design' | 'diagram'
export interface ReviewRequest {
  agents: string[]
  focus: Focus[]
  notes: string
  /** En vez de un review, dibujar cómo cambia la arquitectura commit a commit. */
  architecture?: boolean
}
export interface ReviewRun {
  id: string
  agent: string
  architecture: boolean
  startedAt: string
  status: 'running' | 'done' | 'failed' | 'cancelled'
  /** El resumen del agente, o el error. */
  summary: string
  comments: number /** Apuntaban a algo que no existe, o estaban repetidos. */
  skipped: number
}
/** Documento que los agentes leen como contexto del proyecto. */
export interface ContextDocument {
  source: string /** Copia local; null si nunca se pudo traer. */
  path: string | null
  error?: string
}

/** Todo lo que la UI le puede pedir a la app. Lo atiende `call` en src-tauri/src/app.rs. */
export interface Api {
  state(): Promise<AppState>
  login(host: string, token: string): Promise<AppState>
  /** Arranca el ingreso por navegador: hay que escribir `code` en `url`. */
  startLogin(host: string): Promise<{ code: string; url: string }>
  /** Espera a que termine; null si se canceló. */
  finishLogin(): Promise<AppState | null>
  cancelLogin(): Promise<void>
  logout(host: string | null): Promise<AppState>
  saveSettings(patch: Partial<Settings>): Promise<Settings>
  inbox(): Promise<InboxGroup[]>
  /** Los repos de todas las cuentas, del último push al más viejo. */
  repos(): Promise<RepoList>
  /** Busca en los servidores, por nombre o por owner/nombre. */
  findRepos(q: string): Promise<RepoList>
  /** `text` admite la sintaxis de búsqueda de GitHub. Trae hasta 50. */
  repoPrs(repo: RepoRef, state: PrState, text: string): Promise<{ items: PrListItem[]; total: number }>
  cached(ref: PrRef): Promise<PrView | null>
  open(ref: PrRef): Promise<PrView>
  leave(): Promise<void>
  /** Elegir una carpeta y vincular los repos que tenga. null si canceló. */
  linkFolder(): Promise<{ settings: Settings; found: string[] } | null>
  worktrees(): Promise<WorktreeItem[]>
  findPr(repos: string[], branch: string): Promise<PrRef | null>
  /** null si el repo del PR no está vinculado. */
  local(ref: PrRef): Promise<LocalChanges[] | null>
  openInEditor(at: { ref?: PrRef; dir?: string; path?: string; line?: number }): Promise<void>
  range(ref: PrRef, base: string, head: string): Promise<ChangedFile[]>
  /** Los commits del PR que tocaron un archivo, en orden, con el nombre que tenía en cada uno. */
  history(ref: PrRef, path: string): Promise<FileCommit[]>
  /** null si nadie la dibujó todavía. */
  architecture(ref: PrRef): Promise<Architecture | null>
  file(ref: PrRef, base: string, head: string, file: ChangedFile): Promise<FileContents>
  addThread(
    ref: PrRef,
    t: {
      path: string
      side: Side
      line: number
      startLine: number | null
      body: string
      mode: 'local' | 'draft' | 'now'
    },
  ): Promise<string>
  reply(ref: PrRef, threadId: string, body: string): Promise<void>
  resolve(ref: PrRef, threadId: string, resolved: boolean): Promise<void>
  comment(ref: PrRef, body: string): Promise<void>
  editOp(ref: PrRef, id: string, patch: { body?: string; status?: 'local' | 'draft' | 'queued' }): Promise<void>
  discard(ref: PrRef, id: string): Promise<void>
  retry(ref: PrRef, id: string): Promise<void>
  submitReview(ref: PrRef, event: ReviewEvent, body: string, sha: string): Promise<void>
  setViewed(ref: PrRef, path: string, viewed: boolean): Promise<void>
  reviewers(): Promise<Reviewer[]>
  startReview(ref: PrRef, request: ReviewRequest): Promise<void>
  runs(ref: PrRef): Promise<ReviewRun[]>
  /** Corta un review que está corriendo, o saca de la lista uno que terminó. */
  stopRun(id: string): Promise<void>
  context(ref: PrRef): Promise<ContextDocument[]>
  setContext(ref: PrRef, sources: string[]): Promise<ContextDocument[]>
  pickContext(folder: boolean): Promise<string | null>
  /** Las fuentes instaladas. */
  fonts(): Promise<Font[]>
  agentSetup(): Promise<AgentSetup>
  openExternal(url: string): Promise<void>
  copy(text: string): Promise<void>
}
export type AppEvent = { type: 'pr' | 'runs'; ref: PrRef } | { type: 'syncError'; ref: PrRef; message: string }
