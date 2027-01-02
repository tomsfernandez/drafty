import { useEffect, useState } from 'react'
import type { Architecture as Drawn, Reviewer, ReviewRun } from '../shared/api.ts'
import type { Commit, PrRef } from '../shared/types.ts'
import { nameOf } from './agents.tsx'
import { ago, api } from './client.ts'
import { usePersisted } from './common.tsx'
import { DiagramDiff } from './mermaid.tsx'
import type { Run } from './threads.tsx'

/** Cómo cambia la arquitectura: en todo el PR, o en los commits elegidos. La dibuja un agente, a pedido. */
export function Architecture({
  pr,
  commits,
  from,
  to,
  head,
  runs,
  linked,
  run,
  onLink,
  onPick,
}: {
  pr: PrRef
  commits: Commit[]
  /** Índices del primer y el último commit que se muestran. */
  from: number
  to: number
  head: string
  runs: ReviewRun[]
  linked: boolean
  run: Run
  onLink: () => void
  /** null: todo el PR. */
  onPick: (sha: string | null) => void
}) {
  const [drawn, setDrawn] = useState<Drawn | null>()
  const [agents, setAgents] = useState<Reviewer[]>([])
  const [last, setLast] = usePersisted('architecture-agent', { id: '' })
  const mine = runs.filter(r => r.architecture)
  const busy = mine.some(r => r.status === 'running')
  const finished = mine
    .filter(r => r.status === 'done')
    .map(r => r.id)
    .join()
  // biome-ignore lint/correctness/useExhaustiveDependencies: cuando termina un agente hay un dibujo nuevo
  useEffect(() => {
    void api.architecture(pr).then(setDrawn)
  }, [pr, finished])
  useEffect(() => {
    void api.reviewers().then(all => setAgents(all.filter(a => a.installed)))
  }, [])
  const agent = agents.find(a => a.id === last.id) ?? agents[0]
  const draw = (
    <div className="row">
      {agents.length > 1 && (
        <select
          aria-label="Agent that draws"
          value={agent?.id}
          disabled={busy}
          onChange={e => setLast({ id: e.target.value })}
        >
          {agents.map(a => (
            <option key={a.id} value={a.id}>
              ✦ {a.name}
            </option>
          ))}
        </select>
      )}
      <button
        className={drawn ? '' : 'primary'}
        disabled={!linked || !agent || busy}
        onClick={() => run(api.startReview(pr, { agents: [agent.id], focus: [], notes: '', architecture: true }))}
      >
        {busy ? 'Drawing…' : drawn ? 'Draw again' : `Draw with ${agent?.name ?? 'an agent'}`}
      </button>
    </div>
  )
  if (drawn === undefined) return null
  if (!drawn)
    return (
      <div className="overview-page architecture">
        <h3>Architecture</h3>
        <p>
          An agent reads the PR and draws the architecture before it and after each commit that changes it. Drafty
          highlights what each one adds and removes.
        </p>
        {!linked && (
          <div className="banner">
            Agents need the code. <button onClick={onLink}>Link your local repo…</button>
          </div>
        )}
        {linked && !agents.length && (
          <p className="dim">Install Claude Code, Codex or Gemini CLI, or add your own command in Settings.</p>
        )}
        {draw}
      </div>
    )
  const steps = drawn.steps.map(s => ({ ...s, at: commits.findIndex(c => c.sha === s.sha) })).filter(s => s.at >= 0)
  const until = (i: number) => steps.filter(s => s.at <= i).at(-1)?.diagram ?? drawn.before
  const [before, after] = [until(from - 1), until(to)]
  const whole = from === 0 && to === commits.length - 1
  const shown = steps.filter(s => s.at >= from && s.at <= to)
  return (
    <div className="overview-page architecture">
      <div className="facts">
        <h3>Architecture</h3>
        <span className="dim">
          Drawn by {nameOf(drawn.agent)} {ago(drawn.createdAt)}
        </span>
        <span className="end">{draw}</span>
      </div>
      {drawn.head !== head && (
        <div className="banner">There are commits newer than this drawing. Draw it again to include them.</div>
      )}
      <div className="chips" role="group" aria-label="Commits that change the architecture">
        <button className={whole ? 'on' : ''} aria-pressed={whole} onClick={() => onPick(null)}>
          Whole PR
        </button>
        {steps.map(s => (
          <button
            key={s.sha}
            className={!whole && shown.includes(s) ? 'on' : ''}
            aria-pressed={!whole && shown.includes(s)}
            title={s.sha.slice(0, 7)}
            onClick={() => onPick(s.sha)}
          >
            {commits[s.at].message}
          </button>
        ))}
      </div>
      {before === after && (
        <p className="dim">
          {whole ? 'This PR does' : from === to ? 'This commit does' : 'These commits do'} not change the architecture.
        </p>
      )}
      {before !== after && (whole || !shown.length) && drawn.summary && <p>{drawn.summary}</p>}
      {!whole && shown.map(s => s.summary && <p key={s.sha}>{s.summary}</p>)}
      <DiagramDiff before={before} after={after} />
    </div>
  )
}
