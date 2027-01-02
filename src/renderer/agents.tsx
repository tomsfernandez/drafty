import { useCallback, useEffect, useState } from 'react'
import type { ContextDocument, Focus, Reviewer, ReviewRun } from '../shared/api.ts'
import { type PrRef, prKey, repoKey } from '../shared/types.ts'
import { api, onEvent } from './client.ts'
import { Dialog, errText, n, usePersisted } from './common.tsx'
import type { Run } from './threads.tsx'

const FOCUS: [Focus, string][] = [
  ['bugs', 'Bugs'],
  ['security', 'Security'],
  ['tests', 'Tests'],
  ['performance', 'Performance'],
  ['design', 'Design'],
  ['diagram', 'Draw the change'],
]
export const nameOf = (id: string) =>
  ({ claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini' })[id] ?? id.replace(/^custom:/, '')

export function useRuns(pr: PrRef): ReviewRun[] {
  const [runs, setRuns] = useState<ReviewRun[]>([])
  useEffect(() => {
    const load = () => void api.runs(pr).then(setRuns)
    load()
    return onEvent(e => {
      if (e.type === 'runs' && prKey(e.ref) === prKey(pr)) load()
    })
  }, [pr])
  return runs
}

function Elapsed({ since }: { since: string }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const s = Math.max(0, Math.floor((now - Date.parse(since)) / 1000))
  return (
    <>
      {Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}
    </>
  )
}
export function Runs({
  runs,
  run,
  onSee,
  onArchitecture,
}: {
  runs: ReviewRun[]
  run: Run
  onSee: () => void
  onArchitecture: () => void
}) {
  return runs.map(r => (
    <div key={r.id} className={`banner agent-run ${r.status === 'failed' ? 'bad' : ''}`}>
      <b>✦ {nameOf(r.agent)}</b>
      {r.status === 'running' ? (
        <span>
          {r.architecture ? 'drawing the architecture…' : 'reviewing…'} <Elapsed since={r.startedAt} />
        </span>
      ) : (
        <span className="what" title={r.summary}>
          {r.status === 'cancelled'
            ? 'stopped'
            : r.status === 'failed'
              ? r.summary
              : r.architecture
                ? `Architecture drawn. ${r.summary}`
                : `${n(r.comments, 'comment', 'comments')}${r.skipped ? ` (${r.skipped} skipped)` : ''}. ${r.summary}`}
        </span>
      )}
      {r.status === 'done' && r.comments > 0 && <button onClick={onSee}>See comments</button>}
      {r.status === 'done' && r.architecture && <button onClick={onArchitecture}>See architecture</button>}
      <button className="ghost end" onClick={() => run(api.stopRun(r.id))}>
        {r.status === 'running' ? 'Stop' : 'Dismiss'}
      </button>
    </div>
  ))
}

/** Links, archivos y carpetas que todos los agentes reciben al trabajar en este repo. */
function ProjectContext({ pr }: { pr: PrRef }) {
  const [docs, setDocs] = useState<ContextDocument[]>([])
  const [adding, setAdding] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    void api.context(pr).then(setDocs)
  }, [pr])
  const set = useCallback(
    (sources: string[]) => {
      setBusy(true)
      setError('')
      return api
        .setContext(pr, sources)
        .then(
          d => {
            setDocs(d)
            setAdding('')
          },
          e => setError(errText(e)),
        )
        .finally(() => setBusy(false))
    },
    [pr],
  )
  const all = docs.map(d => d.source)
  const add = () => {
    if (adding.trim()) void set([...all, adding])
  }
  const pick = (folder: boolean) =>
    void api.pickContext(folder).then(async p => {
      if (p) await set([...all, p])
    })
  return (
    <fieldset>
      <legend>Project context for {repoKey(pr)}</legend>
      <small>
        Specs, guidelines, architecture docs. Agents check the change against them, and use them when they answer your
        comments.
      </small>
      {docs.map(d => (
        <div className="line" key={d.source}>
          <span className="source">
            {d.source}
            {d.error && (
              <small className="error">
                {d.error}
                {d.path && ' Using the last copy.'}
              </small>
            )}
          </span>
          <button className="link end" disabled={busy} onClick={() => void set(all.filter(s => s !== d.source))}>
            Remove
          </button>
        </div>
      ))}
      <form
        className="row"
        onSubmit={e => {
          e.preventDefault()
          add()
        }}
      >
        <input
          className="grow"
          aria-label="Add context"
          placeholder="Paste a link or a path, e.g. docs/architecture.md"
          value={adding}
          onChange={e => setAdding(e.target.value)}
        />
        <button disabled={busy || !adding.trim()}>{busy ? 'Loading…' : 'Add'}</button>
        <button type="button" disabled={busy} onClick={() => pick(false)}>
          File…
        </button>
        <button type="button" disabled={busy} onClick={() => pick(true)}>
          Folder…
        </button>
      </form>
      {error && <div className="error">{error}</div>}
    </fieldset>
  )
}

export function AgentReviewDialog({
  pr,
  linked,
  run,
  onLink,
  onConnect,
  onClose,
}: {
  pr: PrRef
  linked: boolean
  run: Run
  onLink: () => void
  onConnect: () => void
  onClose: () => void
}) {
  const [agents, setAgents] = useState<Reviewer[] | null>(null)
  const [last, setLast] = usePersisted<{ agents: string[] | null; focus: Focus[] }>('agent-review', {
    agents: null,
    focus: [],
  })
  const [notes, setNotes] = useState('')
  useEffect(() => {
    void api.reviewers().then(setAgents)
  }, [])
  const ready = agents?.filter(a => a.installed) ?? []
  // La primera vez, el primero que haya: queda a dos clicks.
  const selected = ready.filter((a, i) => (last.agents ? last.agents.includes(a.id) : i === 0)).map(a => a.id)
  const flip = <T,>(list: T[], x: T) => (list.includes(x) ? list.filter(y => y !== x) : [...list, x])
  const start = () => {
    setLast({ agents: selected, focus: last.focus })
    run(api.startReview(pr, { agents: selected, focus: last.focus, notes }))
    onClose()
  }
  return (
    <Dialog title="Ask agents to review" onClose={onClose}>
      {!linked && (
        <div className="banner">
          Agents need the code. <button onClick={onLink}>Link your local repo…</button>
        </div>
      )}
      <div className="chips" role="group" aria-label="Agents">
        {agents?.map(a => (
          <button
            key={a.id}
            className={selected.includes(a.id) ? 'on' : ''}
            aria-pressed={selected.includes(a.id)}
            disabled={!a.installed}
            title={a.installed ? undefined : 'Not installed on this computer'}
            onClick={() => setLast({ ...last, agents: flip(selected, a.id) })}
          >
            ✦ {a.name}
            {!a.installed && ' (not installed)'}
          </button>
        ))}
      </div>
      {agents && !ready.length && (
        <p className="dim">Install Claude Code, Codex or Gemini CLI, or add your own command in Settings.</p>
      )}
      <div className="chips" role="group" aria-label="Focus">
        <span className="dim">Focus</span>
        {FOCUS.map(([id, label]) => (
          <button
            key={id}
            className={last.focus.includes(id) ? 'on' : ''}
            aria-pressed={last.focus.includes(id)}
            onClick={() => setLast({ agents: selected, focus: flip(last.focus, id) })}
          >
            {label}
          </button>
        ))}
      </div>
      <label className="field">
        Anything else? (optional)
        <textarea
          rows={2}
          placeholder="e.g. Check that the retry can't charge twice"
          value={notes}
          onChange={e => setNotes(e.target.value)}
        />
      </label>
      <ProjectContext pr={pr} />
      <p className="dim">
        They read a copy of the code and can't change anything. What they find shows up as proposals: nothing goes to
        GitHub until you add it to your review.
      </p>
      <div className="row">
        <button className="primary" autoFocus disabled={!linked || !selected.length} onClick={start}>
          Start {selected.length > 1 ? `${selected.length} reviews` : 'review'}
        </button>
        <button onClick={onClose}>Cancel</button>
        <button
          className="ghost end"
          onClick={() => {
            onClose()
            onConnect()
          }}
        >
          Connect an agent to answer comments…
        </button>
      </div>
    </Dialog>
  )
}
