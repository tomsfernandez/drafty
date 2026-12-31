import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Comment, PrRef, Thread } from '../core/types.ts'
import { ago, api, mod } from './client.ts'

export function Markdown({ text }: { text: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true, breaks: true }), { FORBID_TAGS: ['style', 'form', 'input'], FORBID_ATTR: ['style'] }), [text])
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />
}

const SYNC: Partial<Record<Comment['sync'], [string, string]>> = {
  local: ['Solo local', 'No se publica en GitHub'], draft: ['Draft', 'Sale cuando envíes el review'], held: ['Espera tu OK', 'Lo escribió un agente'],
  queued: ['En cola', 'Se publica en el próximo sync'], sending: ['Enviando…', ''], failed: ['No se envió', ''],
}

export type Run = (p: Promise<unknown>) => void
interface Action { label: string; hint?: string; primary?: boolean; run: (body: string) => void }

/** El borrador del texto vive afuera del componente: scrollear o cambiar de archivo no lo pierde. */
const drafts = new Map<string, string>()

export function Editor({ draftKey, initial = '', placeholder, actions, onCancel, suggestion, autoFocus = true }: {
  draftKey: string; initial?: string; placeholder: string; actions: Action[]; onCancel?: () => void; suggestion?: string; autoFocus?: boolean
}) {
  const [body, setBody] = useState(drafts.get(draftKey) ?? initial)
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (autoFocus) requestAnimationFrame(() => ref.current?.focus({ preventScroll: true })) }, [autoFocus])
  useEffect(() => {
    const el = ref.current!
    el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight + 2, 320)}px`
    if (body) drafts.set(draftKey, body); else drafts.delete(draftKey)
  }, [body, draftKey])
  const run = (a: Action | undefined) => { if (a && body.trim()) { drafts.delete(draftKey); a.run(body.trim()); setBody('') } }
  return (
    <div className="editor">
      <textarea ref={ref} rows={3} aria-label={placeholder} placeholder={placeholder} value={body} onChange={e => setBody(e.target.value)} onKeyDown={e => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); run(e.shiftKey ? actions[1] : actions[0]) }
        if (e.key === 'Escape' && onCancel) { e.stopPropagation(); onCancel() }
      }} />
      <div className="row">
        {actions.map(a => <button key={a.label} className={a.primary ? 'primary' : ''} title={a.hint} disabled={!body.trim()} onClick={() => run(a)}>{a.label}</button>)}
        {onCancel && <button className="ghost" onClick={() => { drafts.delete(draftKey); onCancel() }}>Cancelar</button>}
        {suggestion !== undefined && <button className="ghost end" title="Propone un reemplazo que se aplica con un click en GitHub"
          onClick={() => setBody(b => `${b}${b && !b.endsWith('\n') ? '\n' : ''}\`\`\`suggestion\n${suggestion}\n\`\`\``)}>± Sugerir cambio</button>}
      </div>
    </div>
  )
}

function CommentView({ pr, c, thread, run, first }: { pr: PrRef; c: Comment; thread: Thread; run: Run; first: boolean }) {
  const [editing, setEditing] = useState(false)
  const badge = SYNC[c.sync]
  const editable = c.sync !== 'remote' && c.sync !== 'sending'
  return (
    <div className={`comment ${c.author.kind}`}>
      <div className="meta">
        <span className="avatar" aria-hidden>{c.author.kind === 'agent' ? '✦' : c.author.name[0]?.toUpperCase()}</span>
        <b>{c.author.name}</b>{c.author.kind === 'agent' && <span className="tag agent">agente</span>}
        <span className="dim">{ago(c.createdAt)}</span>
        {badge && <span className={`tag ${c.sync}`} title={c.error ?? badge[1]}>{badge[0]}</span>}
        <span className="end actions">
          {(c.sync === 'held' || c.sync === 'failed') && <button className="link" onClick={() => run(api.retry(pr, c.id))}>{c.sync === 'held' ? 'Publicar' : 'Reintentar'}</button>}
          {first && thread.visibility === 'local' && <button className="link" title="Lo suma a tu review. Las respuestas locales no se publican." onClick={() => run(api.editOp(pr, c.id, { status: 'draft' }))}>Pasar al review</button>}
          {editable && <button className="link" onClick={() => setEditing(true)}>Editar</button>}
          {editable && <button className="link" onClick={() => run(api.discard(pr, c.id))}>Descartar</button>}
        </span>
      </div>
      {editing
        ? <Editor draftKey={`edit:${c.id}`} initial={c.body} placeholder="Editar comentario" onCancel={() => setEditing(false)}
            actions={[{ label: 'Guardar', primary: true, run: body => { run(api.editOp(pr, c.id, { body })); setEditing(false) } }]} />
        : <Markdown text={c.body} />}
      {c.error && <div className="error">{c.error}</div>}
    </div>
  )
}

export function ThreadView({ pr, thread, run }: { pr: PrRef; thread: Thread; run: Run }) {
  const [open, setOpen] = useState(!thread.resolved)
  const [replying, setReplying] = useState(false)
  useEffect(() => setOpen(!thread.resolved), [thread.resolved])
  if (!open) {
    const c = thread.comments[0]
    return <button className="thread collapsed" onClick={() => setOpen(true)}>✓ Resuelto · {c.author.name}: {c.body.slice(0, 90)}</button>
  }
  return (
    <div className={`thread ${thread.visibility}`} data-thread={thread.id}>
      {thread.outdated && <div className="note">El código cambió después de este comentario (línea {thread.originalLine}).</div>}
      {thread.comments.map((c, i) => <CommentView key={c.id} pr={pr} c={c} thread={thread} run={run} first={i === 0} />)}
      {thread.heldResolve && <div className="note">El agente propone resolverlo. <button className="link" onClick={() => run(api.retry(pr, thread.heldResolve!))}>Aceptar</button> <button className="link" onClick={() => run(api.discard(pr, thread.heldResolve!))}>Rechazar</button></div>}
      {replying
        ? <Editor draftKey={`reply:${thread.id}`} placeholder="Responder" onCancel={() => setReplying(false)}
            actions={[{ label: 'Responder', hint: `${mod}↵`, primary: true, run: body => { run(api.reply(pr, thread.id, body)); setReplying(false) } }]} />
        : <div className="row foot">
            <button onClick={() => setReplying(true)}>Responder</button>
            <button onClick={() => run(api.resolve(pr, thread.id, !thread.resolved))}>{thread.resolved ? 'Reabrir' : 'Resolver'}</button>
            {thread.resolved && <button className="ghost" onClick={() => setOpen(false)}>Colapsar</button>}
            <button className="ghost end mono" title="Copiar id para pasárselo a un agente" onClick={() => void navigator.clipboard.writeText(thread.id)}>{thread.id}</button>
          </div>}
    </div>
  )
}
