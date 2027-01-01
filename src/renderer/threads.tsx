import DOMPurify from 'dompurify'
import { Marked } from 'marked'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Comment, PrRef, Thread } from '../shared/types.ts'
import { ago, api, mod } from './client.ts'
import { drawDiagrams } from './mermaid.tsx'
import { paintCode } from './syntax.ts'

const marked = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    // GitHub pinta este bloque como un diff común, porque solo mira la primera palabra.
    code({ text, lang }) {
      if (!/^(diff\s+mermaid|mermaid[-\s]diff)\b/.test(lang ?? '')) return false
      const safe = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      return `<pre><code class="language-mermaid-diff">${safe}</code></pre>`
    },
  },
})

export function Markdown({ text }: { text: string }) {
  const html = useMemo(
    () =>
      DOMPurify.sanitize(marked.parse(text, { async: false }), {
        FORBID_TAGS: ['style', 'form', 'input'],
        FORBID_ATTR: ['style'],
      }),
    [text],
  )
  const ref = useRef<HTMLDivElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: dibuja sobre el `html` ya puesto en la página
  useEffect(() => {
    paintCode(ref.current!)
    return drawDiagrams(ref.current!)
  }, [html])
  // biome-ignore lint/security/noDangerouslySetInnerHtml: saneado con DOMPurify más arriba
  return useMemo(() => <div ref={ref} className="md" dangerouslySetInnerHTML={{ __html: html }} />, [html])
}

const SYNC: Partial<Record<Comment['sync'], [string, string]>> = {
  local: ['Local only', 'Never published to GitHub'],
  draft: ['Draft', 'Goes out when you submit your review'],
  held: ['Needs your OK', 'Written by an agent'],
  queued: ['Queued', 'Will be published on the next sync'],
  sending: ['Sending…', ''],
  failed: ['Not sent', ''],
}

export type Run = (p: Promise<unknown>) => void
interface Action {
  label: string
  hint?: string
  primary?: boolean
  run: (body: string) => void
}

/** El borrador del texto vive afuera del componente: scrollear o cambiar de archivo no lo pierde. */
const drafts = new Map<string, string>()

export function Editor({
  draftKey,
  initial = '',
  placeholder,
  actions,
  onCancel,
  suggestion,
  autoFocus = true,
}: {
  draftKey: string
  initial?: string
  placeholder: string
  actions: Action[]
  onCancel?: () => void
  suggestion?: string
  autoFocus?: boolean
}) {
  const [body, setBody] = useState(drafts.get(draftKey) ?? initial)
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (autoFocus) requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }))
  }, [autoFocus])
  useEffect(() => {
    const el = ref.current!
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight + 2, 320)}px`
    if (body) drafts.set(draftKey, body)
    else drafts.delete(draftKey)
  }, [body, draftKey])
  const run = (a: Action | undefined) => {
    if (a && body.trim()) {
      drafts.delete(draftKey)
      a.run(body.trim())
      setBody('')
    }
  }
  return (
    <div className="editor">
      <textarea
        ref={ref}
        rows={3}
        aria-label={placeholder}
        placeholder={placeholder}
        value={body}
        onChange={e => setBody(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            run(e.shiftKey ? actions[1] : actions[0])
          }
          if (e.key === 'Escape' && onCancel) {
            e.stopPropagation()
            onCancel()
          }
        }}
      />
      <div className="row">
        {actions.map(a => (
          <button
            key={a.label}
            className={a.primary ? 'primary' : ''}
            title={a.hint}
            disabled={!body.trim()}
            onClick={() => run(a)}
          >
            {a.label}
          </button>
        ))}
        {onCancel && (
          <button
            className="ghost"
            onClick={() => {
              drafts.delete(draftKey)
              onCancel()
            }}
          >
            Cancel
          </button>
        )}
        {suggestion !== undefined && (
          <button
            className="ghost end"
            title="Proposes a replacement that can be applied with one click on GitHub"
            onClick={() =>
              setBody(b => `${b}${b && !b.endsWith('\n') ? '\n' : ''}\`\`\`suggestion\n${suggestion}\n\`\`\``)
            }
          >
            ± Suggest change
          </button>
        )}
      </div>
    </div>
  )
}

function CommentView({
  pr,
  c,
  thread,
  run,
  first,
  publishable,
}: {
  pr: PrRef
  c: Comment
  thread: Thread
  run: Run
  first: boolean
  publishable: boolean
}) {
  const [editing, setEditing] = useState(false)
  const proposal = first && thread.visibility === 'proposed'
  const badge = proposal ? ['Proposed', 'Found by an agent. Add it to your review or discard it.'] : SYNC[c.sync]
  const editable = c.sync !== 'remote' && c.sync !== 'sending'
  return (
    <div className={`comment ${c.author.kind}`}>
      <div className="meta">
        <span className="avatar" aria-hidden>
          {c.author.kind === 'agent' ? '✦' : c.author.name[0]?.toUpperCase()}
        </span>
        <b>{c.author.name}</b>
        {c.author.kind === 'agent' && <span className="tag agent">agent</span>}
        <span className="dim">{ago(c.createdAt)}</span>
        {badge && (
          <span className={`tag ${c.sync}`} title={c.error ?? badge[1]}>
            {badge[0]}
          </span>
        )}
        <span className="end actions">
          {proposal && (
            <button className="link" onClick={() => run(api.editOp(pr, c.id, { status: 'draft' }))}>
              Add to review
            </button>
          )}
          {!proposal && (c.sync === 'held' || c.sync === 'failed') && (
            <button className="link" onClick={() => run(api.retry(pr, c.id))}>
              {c.sync === 'held' ? 'Publish' : 'Retry'}
            </button>
          )}
          {first && publishable && thread.visibility === 'local' && (
            <button
              className="link"
              title="Adds it to your review. Local replies are not published."
              onClick={() => run(api.editOp(pr, c.id, { status: 'draft' }))}
            >
              Move to review
            </button>
          )}
          {editable && (
            <button className="link" onClick={() => setEditing(true)}>
              Edit
            </button>
          )}
          {editable && (
            <button className="link" onClick={() => run(api.discard(pr, c.id))}>
              Discard
            </button>
          )}
        </span>
      </div>
      {editing ? (
        <Editor
          draftKey={`edit:${c.id}`}
          initial={c.body}
          placeholder="Edit comment"
          onCancel={() => setEditing(false)}
          actions={[
            {
              label: 'Save',
              primary: true,
              run: body => {
                run(api.editOp(pr, c.id, { body }))
                setEditing(false)
              },
            },
          ]}
        />
      ) : (
        <Markdown text={c.body} />
      )}
      {c.error && <div className="error">{c.error}</div>}
    </div>
  )
}

export function ThreadView({
  pr,
  thread,
  run,
  publishable = false,
}: {
  pr: PrRef
  thread: Thread
  run: Run
  publishable?: boolean
}) {
  const [open, setOpen] = useState(!thread.resolved)
  const [replying, setReplying] = useState(false)
  useEffect(() => setOpen(!thread.resolved), [thread.resolved])
  if (!open) {
    const c = thread.comments[0]
    return (
      <button className="thread collapsed" onClick={() => setOpen(true)}>
        ✓ Resolved · {c.author.name}: {c.body.slice(0, 90)}
      </button>
    )
  }
  return (
    <div className={`thread ${thread.visibility}`} data-thread={thread.id}>
      {thread.outdated && <div className="note">The code changed after this comment (line {thread.originalLine}).</div>}
      {thread.comments.map((c, i) => (
        <CommentView key={c.id} pr={pr} c={c} thread={thread} run={run} first={i === 0} publishable={publishable} />
      ))}
      {thread.heldResolve && (
        <div className="note">
          The agent proposes to resolve this.{' '}
          <button className="link" onClick={() => run(api.retry(pr, thread.heldResolve!))}>
            Accept
          </button>{' '}
          <button className="link" onClick={() => run(api.discard(pr, thread.heldResolve!))}>
            Reject
          </button>
        </div>
      )}
      {thread.visibility === 'proposed' ? null : replying ? (
        <Editor
          draftKey={`reply:${thread.id}`}
          placeholder="Reply"
          onCancel={() => setReplying(false)}
          actions={[
            {
              label: 'Reply',
              hint: `${mod}↵`,
              primary: true,
              run: body => {
                run(api.reply(pr, thread.id, body))
                setReplying(false)
              },
            },
          ]}
        />
      ) : (
        <div className="row foot">
          <button onClick={() => setReplying(true)}>Reply</button>
          <button onClick={() => run(api.resolve(pr, thread.id, !thread.resolved))}>
            {thread.resolved ? 'Reopen' : 'Resolve'}
          </button>
          {thread.resolved && (
            <button className="ghost" onClick={() => setOpen(false)}>
              Collapse
            </button>
          )}
          <button
            className="ghost end mono"
            title="Copy the id to give it to an agent"
            onClick={() => void api.copy(thread.id)}
          >
            {thread.id}
          </button>
        </div>
      )}
    </div>
  )
}
