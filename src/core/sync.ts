import { GitHubError, type GitHub, type ReviewEvent, type ReviewThreadInput } from './github.ts'
import type { Checkout } from './checkout.ts'
import { relocate } from './patch.ts'
import { withAgentMarker, type Store } from './store.ts'
import { prKey, type ChangedFile, type Op, type PrRef, type Snapshot, type ThreadOp } from './types.ts'

const outgoingBody = (o: { body: string; author: Op['author'] }) => o.author.kind === 'agent' ? withAgentMarker(o.body, o.author.name) : o.body
const threadInput = (o: ThreadOp): ReviewThreadInput => ({
  path: o.path, side: o.side, line: o.line, body: outgoingBody(o), ...(o.startLine ? { startLine: o.startLine, startSide: o.side } : {}),
})
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Único que habla con GitHub. Baja la foto y drena la cola de ops, de a un PR por vez. */
export class Syncer {
  private readonly locks = new Map<string, Promise<unknown>>()
  private readonly store: Store
  private readonly gh: (r: PrRef) => GitHub
  private readonly checkout: (r: PrRef) => Checkout | null
  constructor(store: Store, gh: (r: PrRef) => GitHub, checkout: (r: PrRef) => Checkout | null = () => null) {
    this.store = store; this.gh = gh; this.checkout = checkout
  }

  private exclusive<T>(r: PrRef, fn: () => Promise<T>): Promise<T> {
    const key = prKey(r)
    const run = (this.locks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn)
    this.locks.set(key, run)
    return run
  }

  sync(r: PrRef): Promise<Snapshot> {
    return this.exclusive(r, async () => {
      // Una op que quedó "sending" es de una corrida que murió a mitad de camino.
      for (const o of this.store.ops(r)) if (o.status === 'sending') this.fail(r, o, 'La app se cerró mientras se enviaba. Fijate si llegó a GitHub antes de reintentar.')
      await this.pull(r)
      await this.push(r)
      return this.store.snapshot(r)!
    })
  }

  /** Solo empuja la cola (cuando un agente o la UI escribe algo). */
  flush(r: PrRef): Promise<void> { return this.exclusive(r, () => this.push(r)) }

  private async pull(r: PrRef) {
    this.store.saveSnapshot(await this.gh(r).pullRequest(r, this.store.snapshot(r)))
    this.adoptSent(r)
    this.sweep(r)
    await this.reanchor(r)
  }

  /** Entró un push: lo que todavía no está en GitHub se muda a la línea nueva. */
  private async reanchor(r: PrRef) {
    const s = this.store.snapshot(r)!
    for (const o of this.store.ops(r)) {
      if (o.kind !== 'thread' || o.status === 'sent' || o.outdated) continue
      const sha = o.side === 'LEFT' ? s.mergeBaseSha : s.headSha
      if (o.sha === sha) continue
      const f = s.files.find(f => f.path === o.path)
      const path = o.side === 'LEFT' ? f?.oldPath ?? o.path : o.path
      const [before, after] = await Promise.all([this.content(r, o.sha, path), this.content(r, sha, path)])
      const to = relocate(before, after, o.line, o.startLine)
      this.store.saveOp(r, to ? { ...o, ...to, sha } : { ...o, outdated: true, ...(o.status === 'queued' ? { status: 'failed' as const, error: 'El código cambió antes de publicarlo' } : {}) })
    }
    this.store.renderMarkdown(r)
  }

  private async refreshThreads(r: PrRef) {
    const s = this.store.snapshot(r)!
    this.store.saveSnapshot({ ...s, threads: await this.gh(r).threads(s.id) })
    this.sweep(r)
  }

  /** Borra las ops enviadas que ya aparecen en la foto. */
  private sweep(r: PrRef) {
    const s = this.store.snapshot(r)!
    const known = new Set([...s.threads.flatMap(t => t.comments.map(c => c.id)), ...s.timeline.map(t => t.id)])
    for (const o of this.store.ops(r)) if (o.status === 'sent' && o.remoteId && known.has(o.remoteId)) this.store.deleteOp(r, o.id)
  }

  private fail(r: PrRef, o: Op, error: string) { this.store.saveOp(r, { ...o, status: 'failed', error }) }

  /** Marca "sending" antes de salir; si el resultado es incierto queda "failed" y decide la persona. */
  private async send(r: PrRef, ops: Op[], fn: () => Promise<void>): Promise<'ok' | 'failed' | 'offline'> {
    for (const o of ops) this.store.saveOp(r, { ...o, status: 'sending', error: undefined })
    try { await fn(); return 'ok' } catch (e) {
      const retry = e instanceof GitHubError && e.notSent
      for (const o of ops) {
        if (retry) this.store.saveOp(r, { ...o, error: errorText(e) })
        else this.fail(r, o, errorText(e))
      }
      return retry ? 'offline' : 'failed'
    }
  }

  private async push(r: PrRef) {
    let sent = false
    const stuck = new Set<string>()
    for (const o of this.store.ops(r)) {
      if (o.status === 'failed' && o.kind === 'reply') stuck.add(o.threadId)
      if (o.status !== 'queued') continue
      const snap = this.store.snapshot(r)
      if (!snap) return
      let result: 'ok' | 'failed' | 'offline'
      if (o.kind === 'thread') {
        result = await this.send(r, [o], async () => {
          const reviewId = await this.gh(r).submitReview(snap.id, snap.headSha, 'COMMENT', '', [threadInput(o)])
          await this.adopt(r, reviewId, [o])
        })
      } else if (o.kind === 'comment') {
        result = await this.send(r, [o], async () => {
          const remoteId = await this.gh(r).addComment(snap.id, outgoingBody(o))
          this.store.saveOp(r, { ...o, status: 'sent', remoteId })
          this.store.saveSnapshot({ ...snap, timeline: [...snap.timeline, { id: remoteId, kind: 'comment', author: snap.viewer, body: o.body, createdAt: o.createdAt }] })
          this.sweep(r)
        })
      } else {
        const remote = this.remoteThread(r, snap, o.threadId)
        if (!remote || stuck.has(o.threadId)) continue // el thread todavía es draft, o hay algo trabado antes: se respeta el orden
        result = await this.send(r, [o], async () => {
          if (o.kind === 'reply') {
            this.store.saveOp(r, { ...o, status: 'sent', remoteId: await this.gh(r).reply(remote, outgoingBody(o)) })
          } else {
            await this.gh(r).setResolved(remote, o.resolved)
            const now = this.store.snapshot(r)!
            this.store.saveSnapshot({ ...now, threads: now.threads.map(t => t.id === remote ? { ...t, resolved: o.resolved } : t) })
            this.store.deleteOp(r, o.id)
          }
        })
      }
      if (result === 'offline') break
      if (result === 'failed' && 'threadId' in o) stuck.add(o.threadId)
      sent ||= result === 'ok' && o.kind === 'reply'
    }
    // Lo enviado ya está a salvo; si esto falla, el próximo sync lo levanta.
    if (sent) await this.refreshThreads(r).catch(() => {})
    this.store.renderMarkdown(r)
  }

  private remoteThread(r: PrRef, snap: Snapshot, id: string): string | null {
    if (snap.aliases[id]) return snap.aliases[id]
    const merged = this.store.threads(r, snap, [])
    const i = merged.findIndex(t => t.id === id)
    return i < 0 ? null : snap.threads.find(t => t.comments[0]?.id === merged[i].comments[0]?.id)?.id ?? null
  }

  /** La mutation no devuelve los ids de los threads: se buscan por el review recién creado. */
  private async adopt(r: PrRef, reviewId: string, ops: ThreadOp[]) {
    for (const o of ops) this.store.saveOp(r, { ...o, status: 'sent', remoteId: reviewId, error: undefined })
    const threads = await this.gh(r).threads(this.store.snapshot(r)!.id).catch(() => null)
    if (!threads) return // el próximo pull los adopta
    this.store.saveSnapshot({ ...this.store.snapshot(r)!, threads })
    this.adoptSent(r)
  }

  private adoptSent(r: PrRef) {
    const s = this.store.snapshot(r)!
    const ops = this.store.ops(r).filter((o): o is ThreadOp => o.kind === 'thread' && o.status === 'sent')
    if (!ops.length) return
    const aliases = { ...s.aliases }
    const taken = new Set(Object.values(aliases))
    const done: string[] = []
    for (const o of ops) {
      const body = outgoingBody(o).trim()
      const matches = s.threads.filter(t => !taken.has(t.id) && t.path === o.path && t.comments[0]?.reviewId === o.remoteId && t.comments[0].body.trim() === body)
      const t = matches.find(t => t.line === o.line) ?? matches[0]
      if (!t) continue
      taken.add(t.id); aliases[o.threadId] = t.id; done.push(o.id)
    }
    this.store.saveSnapshot({ ...s, aliases })
    for (const id of done) this.store.deleteOp(r, id)
  }

  submitReview(r: PrRef, event: ReviewEvent, body: string, reviewedSha: string): Promise<void> {
    return this.exclusive(r, async () => {
      const snap = this.store.snapshot(r)
      if (!snap) throw new Error('El PR no está sincronizado')
      const drafts = this.store.ops(r).filter((o): o is ThreadOp => o.kind === 'thread' && o.status === 'draft')
      if (reviewedSha !== snap.headSha) throw new Error('Entraron commits nuevos. Actualizá el diff antes de enviar el review.')
      const lost = drafts.filter(o => o.outdated).length
      if (lost) throw new Error(`${lost} draft(s) apuntan a código que ya no está. Descartalos o volvé a comentarlos.`)
      if (event !== 'APPROVE' && !body.trim() && !drafts.length) throw new Error('Un review vacío solo puede ser Approve')
      try {
        const reviewId = await this.gh(r).submitReview(snap.id, reviewedSha, event, body, drafts.map(threadInput))
        await this.adopt(r, reviewId, drafts)
      } catch (e) {
        // Los drafts siguen siendo drafts: GitHub acepta o rechaza el review entero.
        const uncertain = e instanceof GitHubError && !e.notSent && (/^Sin conexión/.test(e.message) || e.status >= 500)
        const hint = uncertain ? ' No sabemos si llegó: revisalo en github.com antes de reenviar.'
          : snap.hasRemotePendingReview ? ' Tenés un review pendiente en github.com: envialo o descartalo ahí primero.' : ''
        throw new Error(errorText(e) + hint)
      }
      await this.push(r)
      await this.pull(r).catch(() => {})
    })
  }

  setViewed(r: PrRef, path: string, viewed: boolean): Promise<void> {
    return this.exclusive(r, async () => {
      const s = this.store.snapshot(r)!
      await this.gh(r).setViewed(s.id, path, viewed)
      this.store.saveSnapshot({ ...s, files: s.files.map(f => f.path === path ? { ...f, viewed } : f) })
    })
  }

  retry(r: PrRef, opId: string) {
    const o = this.store.ops(r).find(o => o.id === opId)
    if (o && (o.status === 'failed' || o.status === 'held')) this.store.saveOp(r, { ...o, status: 'queued', error: undefined })
    return this.flush(r)
  }

  async content(r: PrRef, sha: string, path: string): Promise<string> {
    const hit = this.store.readBlob(r, sha, path)
    if (hit !== null) return hit
    const local = this.checkout(r)
    const text = local && await local.ensure(r, sha) ? await local.content(sha, path) : await this.gh(r).content(r, sha, path)
    this.store.writeBlob(r, sha, path, text)
    return text
  }

  /** Archivos entre dos commits. Si hubo rebase/force-push compara árboles, limitado a los archivos del PR. */
  async range(r: PrRef, base: string, head: string): Promise<ChangedFile[]> {
    const snap = this.store.snapshot(r)!
    const viewed = new Set(snap.files.filter(f => f.viewed).map(f => f.path))
    const local = this.checkout(r)
    if (local && await local.ensure(r, base) && await local.ensure(r, head)) {
      const [files, linear] = await Promise.all([local.compare(base, head), local.isAncestor(base, head)])
      // Después de un rebase, el diff directo también trae lo que entró por la base: se queda con lo del PR.
      const mine = new Set(snap.files.flatMap(f => [f.path, f.oldPath]))
      return files.filter(f => linear || mine.has(f.path)).map(f => ({ ...f, viewed: viewed.has(f.path) }))
    }
    const c = await this.gh(r).compare(r, base, head)
    if (c.mergeBase === base) return c.files.map(f => ({ ...f, viewed: viewed.has(f.path) }))
    const [a, b] = await Promise.all([this.gh(r).tree(r, base), this.gh(r).tree(r, head)])
    return snap.files.filter(f => a.get(f.path) !== b.get(f.path)).map(f => ({
      ...f, oldPath: f.path, additions: 0, deletions: 0, status: !a.has(f.path) ? 'added' : !b.has(f.path) ? 'removed' : 'modified',
    }))
  }

  /** Deja en disco el código que rodea a cada thread, para que el agente tenga contexto sin red. */
  async cacheThreadFiles(r: PrRef) {
    const s = this.store.snapshot(r)
    if (!s) return
    for (const t of this.store.threads(r, s)) {
      if (t.resolved || t.line === null) continue
      const f = s.files.find(f => f.path === t.path)
      await this.content(r, t.side === 'LEFT' ? s.mergeBaseSha : s.headSha, t.side === 'LEFT' ? f?.oldPath ?? t.path : t.path)
    }
  }
}
