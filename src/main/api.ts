import type { LocalChanges, Worktree } from '../core/checkout.ts'
import type { ReviewEvent } from '../core/github.ts'
import type { ChangedFile, Op, PrListItem, PrRef, Settings, Side, Snapshot, Thread } from '../core/types.ts'

export interface PrView { snapshot: Snapshot; threads: Thread[]; stuck: Op[] }
export interface Account { host?: string; viewer: string | null; error: string | null; source: 'env' | 'saved' | 'gh' | null; /** Hay un token y no fue rechazado. */ usable: boolean }
export interface AppState { accounts: Account[]; settings: Settings }
export interface WorktreeItem extends Worktree { repos: string[]; pr: PrListItem | null }
/** `head` de `file()` cuando el lado derecho es el disco. */
export const WORKTREE = 'worktree:'
export interface InboxGroup { title: string; items: PrListItem[]; error?: string }
export interface FileContents { original: string; modified: string; binary: boolean }
export interface AgentSetup { cli: string; claude: string; codex: string; json: string; folder: string }

/** Todo lo que el renderer le puede pedir al proceso principal. */
export interface Api {
  state(): Promise<AppState>
  login(host: string, token: string): Promise<AppState>
  logout(host?: string): Promise<AppState>
  saveSettings(patch: Partial<Settings>): Promise<Settings>
  inbox(): Promise<InboxGroup[]>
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
  file(ref: PrRef, base: string, head: string, file: ChangedFile): Promise<FileContents>
  addThread(ref: PrRef, t: { path: string; side: Side; line: number; startLine: number | null; body: string; mode: 'local' | 'draft' | 'now' }): Promise<string>
  reply(ref: PrRef, threadId: string, body: string): Promise<void>
  resolve(ref: PrRef, threadId: string, resolved: boolean): Promise<void>
  comment(ref: PrRef, body: string): Promise<void>
  editOp(ref: PrRef, id: string, patch: { body?: string; status?: 'local' | 'draft' | 'queued' }): Promise<void>
  discard(ref: PrRef, id: string): Promise<void>
  retry(ref: PrRef, id: string): Promise<void>
  submitReview(ref: PrRef, event: ReviewEvent, body: string, sha: string): Promise<void>
  setViewed(ref: PrRef, path: string, viewed: boolean): Promise<void>
  agentSetup(): Promise<AgentSetup>
  openExternal(url: string): Promise<void>
}
export type AppEvent = { type: 'pr'; ref: PrRef } | { type: 'open'; ref: PrRef } | { type: 'syncError'; ref: PrRef; message: string }
