import type { ReviewEvent } from '../core/github.ts'
import type { ChangedFile, Op, PrListItem, PrRef, Settings, Side, Snapshot, Thread } from '../core/types.ts'

export interface PrView { snapshot: Snapshot; threads: Thread[]; stuck: Op[] }
export interface AppState { viewer: string | null; authError: string | null; settings: Settings; tokenSource: 'env' | 'saved' | 'gh' | null }
export interface InboxGroup { title: string; items: PrListItem[]; error?: string }
export interface FileContents { original: string; modified: string; binary: boolean }
export interface AgentSetup { cli: string; claude: string; codex: string; json: string; folder: string }

/** Todo lo que el renderer le puede pedir al proceso principal. */
export interface Api {
  state(): Promise<AppState>
  login(token: string): Promise<AppState>
  logout(): Promise<AppState>
  saveSettings(patch: Partial<Settings>): Promise<Settings>
  inbox(): Promise<InboxGroup[]>
  cached(ref: PrRef): Promise<PrView | null>
  open(ref: PrRef): Promise<PrView>
  leave(): Promise<void>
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
