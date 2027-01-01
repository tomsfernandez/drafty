import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AppState, PrState, RepoItem, RepoList } from '../shared/api.ts'
import {
  DOTCOM,
  type PrListItem,
  type PrRef,
  parsePrRef,
  parseRepoRef,
  prKey,
  type RepoRef,
  repoKey,
  type Settings,
} from '../shared/types.ts'
import { ago, api } from './client.ts'
import { errText, n } from './common.tsx'

const CHECK: Record<string, [string, string]> = {
  SUCCESS: ['✓', 'ok'],
  FAILURE: ['✕', 'bad'],
  ERROR: ['✕', 'bad'],
  PENDING: ['●', 'wait'],
  EXPECTED: ['●', 'wait'],
}
export const DECISION: Record<string, string> = {
  APPROVED: 'Approved',
  CHANGES_REQUESTED: 'Changes requested',
  REVIEW_REQUIRED: 'Review required',
}
const STATES: [PrState, string][] = [
  ['open', 'Open'],
  ['merged', 'Merged'],
  ['closed', 'Closed'],
  ['all', 'All'],
]

export interface HomeState {
  view: 'inbox' | 'repos' /** El repo elegido, como lo escribe `repoKey`. */
  repo: string | null
  state: PrState
}

export function PrRow({ pr: p, onOpen }: { pr: PrListItem; onOpen: (r: PrRef) => void }) {
  const check = p.checks ? CHECK[p.checks] : null
  return (
    <button className="pr-row" onClick={() => onOpen(p)}>
      <span className={`check ${check?.[1] ?? ''}`} title={p.checks ? `Checks: ${p.checks}` : 'No checks'}>
        {check?.[0] ?? '·'}
      </span>
      <span className="title">
        {p.title}
        {p.isDraft && <span className="tag">Draft</span>}
        {p.state !== 'OPEN' && <span className="tag">{p.state === 'MERGED' ? 'Merged' : 'Closed'}</span>}
        {p.state === 'OPEN' && p.reviewDecision && (
          <span className={`tag ${p.reviewDecision}`}>{DECISION[p.reviewDecision]}</span>
        )}
        <small>
          {prKey(p)} · {p.author} · {ago(p.updatedAt)}
          {p.comments ? ` · ${n(p.comments, 'comment', 'comments')}` : ''}
        </small>
      </span>
      <span className="size">
        <i className="add">+{p.additions}</i> <i className="del">−{p.deletions}</i>
        <small>{n(p.changedFiles, 'file', 'files')}</small>
      </span>
    </button>
  )
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** Espera a que se deje de escribir. */
function useSettled(value: string, ms: number) {
  const [settled, set] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => set(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return settled
}

function RepoPrs({
  repo,
  state,
  onState,
  follows,
  onFollow,
  onOpen,
}: {
  repo: RepoRef
  state: PrState
  onState: (s: PrState) => void
  follows: boolean
  onFollow: () => void
  onOpen: (r: PrRef) => void
}) {
  const [text, setText] = useState('')
  const [again, setAgain] = useState(0)
  const [found, setFound] = useState<{ for: string; items: PrListItem[]; total: number; error?: string } | null>(null)
  const key = repoKey(repo),
    q = useSettled(text, 350),
    query = `${state} ${q}`
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` resume a `repo`, y `again` es el botón Refresh
  useEffect(() => {
    let on = true
    api.repoPrs(repo, state, q).then(
      r => {
        if (on) setFound({ for: query, ...r })
      },
      e => {
        if (on) setFound({ for: query, items: [], total: 0, error: errText(e) })
      },
    )
    return () => {
      on = false
    }
  }, [key, state, q, again])
  const loading = found?.for !== query || q !== text
  return (
    <>
      <div className="repo-head">
        <h2>{key}</h2>
        <button
          aria-pressed={follows}
          title={follows ? 'Remove it from your inbox' : 'Show its open PRs in your inbox'}
          onClick={onFollow}
        >
          {follows ? '★ Following' : '☆ Follow'}
        </button>
      </div>
      <div className="row">
        <div className="seg" role="group" aria-label="State">
          {STATES.map(([k, label]) => (
            <button key={k} aria-pressed={state === k} className={state === k ? 'on' : ''} onClick={() => onState(k)}>
              {label}
            </button>
          ))}
        </div>
        <input
          className="grow"
          aria-label="Filter PRs"
          placeholder="Filter by text, or author:ana label:bug"
          value={text}
          onChange={e => setText(e.target.value)}
        />
        <button
          onClick={() => {
            setFound(null)
            setAgain(x => x + 1)
          }}
        >
          Refresh
        </button>
      </div>
      {found?.error ? (
        <div className="error" role="alert">
          {found.error}
        </div>
      ) : (
        found?.items.map(p => <PrRow key={prKey(p)} pr={p} onOpen={onOpen} />)
      )}
      {loading ? (
        <div className="none dim">Loading…</div>
      ) : !found!.error && !found!.items.length ? (
        <div className="none dim">No pull requests match</div>
      ) : (
        found!.total > found!.items.length && (
          <div className="none dim">
            Showing {found!.items.length} of {found!.total}. Filter to narrow it down.
          </div>
        )
      )}
    </>
  )
}

export function Repos({
  state,
  home,
  setHome,
  nav,
  save,
  onOpen,
  onAccounts,
  onAgent,
  onSettings,
}: {
  state: AppState
  home: HomeState
  setHome: (h: HomeState) => void
  nav: React.ReactNode
  save: (p: Partial<Settings>) => void
  onOpen: (r: PrRef) => void
  onAccounts: () => void
  onAgent: () => void
  onSettings: () => void
}) {
  const [q, setQ] = useState('')
  const [mine, setMine] = useState<RepoList | null>(null)
  const [more, setMore] = useState<(RepoList & { for: string }) | null>(null)
  const text = q.trim(),
    settled = useSettled(text, 350)
  // biome-ignore lint/correctness/useExhaustiveDependencies: con otras cuentas hay otros repos
  useEffect(() => {
    let on = true
    void api.repos().then(r => {
      if (on) setMine(r)
    })
    return () => {
      on = false
    }
  }, [state.accounts])
  // biome-ignore lint/correctness/useExhaustiveDependencies: con otras cuentas hay otros repos
  useEffect(() => {
    if (settled.length < 2) return
    let on = true
    void api.findRepos(settled).then(r => {
      if (on) setMore({ for: settled, ...r })
    })
    return () => {
      on = false
    }
  }, [settled, state.accounts])

  const followed = state.settings.repos
  const follows = useCallback((key: string) => followed.some(f => same(f, key)), [followed])
  const { stars, rest, others } = useMemo(() => {
    const all = mine?.items ?? [],
      known = new Map(all.map(r => [repoKey(r).toLowerCase(), r]))
    const hit = (key: string) => key.toLowerCase().includes(text.toLowerCase())
    const stars = followed.flatMap((f): (RepoRef & Partial<RepoItem>)[] => {
      const r = known.get(f.toLowerCase()) ?? parseRepoRef(f)
      return r ? [r] : []
    })
    return {
      stars: stars.filter(r => hit(repoKey(r))),
      rest: all.filter(r => !follows(repoKey(r)) && hit(repoKey(r))),
      others:
        more && text && more.for === text
          ? more.items.filter(r => !known.has(repoKey(r).toLowerCase()) && !follows(repoKey(r)))
          : [],
    }
  }, [mine, more, followed, follows, text])
  const pr = parsePrRef(text),
    typed = pr ? null : parseRepoRef(text)
  const listed = [...stars, ...rest, ...others]
  const first = typed && !listed.some(r => same(repoKey(r), repoKey(typed))) ? typed : null
  const current = home.repo ? parseRepoRef(home.repo) : null
  const pick = (r: RepoRef) => setHome({ ...home, repo: repoKey(r) })
  const row = (r: RepoRef & Partial<RepoItem>) => {
    const key = repoKey(r),
      on = !!home.repo && same(home.repo, key)
    return (
      <button
        key={key}
        className={`repo-row${on ? ' sel' : ''}`}
        aria-current={on || undefined}
        title={key}
        onClick={() => pick(r)}
      >
        <span>
          {r.repo}
          {r.private && <span className="tag">Private</span>}
          <small>
            {r.host ? `${r.host}/` : ''}
            {r.owner}
            {r.pushedAt ? ` · ${ago(r.pushedAt)}` : ''}
          </small>
        </span>
        {!!r.openPrs && (
          <span className="dim" title={n(r.openPrs, 'open PR', 'open PRs')}>
            {r.openPrs}
          </span>
        )}
      </button>
    )
  }
  const searching = text.length >= 2 && more?.for !== text
  return (
    <div className="inbox">
      <header className="bar" data-tauri-drag-region>
        {nav}
        <span className="grow" data-tauri-drag-region />
        <button onClick={onAgent}>✦ Connect agent</button>
        <button onClick={onSettings}>Settings</button>
      </header>
      <div className="repos">
        <aside>
          <div className="pad">
            <input
              autoFocus
              aria-label="Find a repository"
              placeholder="Find a repo, or owner/repo"
              value={q}
              onChange={e => setQ(e.target.value)}
              onKeyDown={e => {
                if (e.key !== 'Enter') return
                const r = first ?? listed[0]
                if (pr) onOpen(pr)
                else if (r) pick(r)
              }}
            />
          </div>
          <div className="repo-list">
            {pr && (
              <button className="repo-row" onClick={() => onOpen(pr)}>
                Open {prKey(pr)}
              </button>
            )}
            {first && (
              <button className="repo-row" onClick={() => pick(first)}>
                Go to {repoKey(first)}
              </button>
            )}
            {stars.length > 0 && (
              <>
                <h3>Following</h3>
                {stars.map(row)}
              </>
            )}
            {rest.length > 0 && (
              <>
                <h3>Your repos</h3>
                {rest.map(row)}
              </>
            )}
            {others.length > 0 && (
              <>
                <h3>Elsewhere</h3>
                {others.map(row)}
              </>
            )}
            {!mine || searching ? (
              <div className="none dim">Looking for repos…</div>
            ) : (
              !listed.length && !first && !pr && <div className="none dim">No repos found</div>
            )}
            {[...new Set([...(mine?.errors ?? []), ...(text && more?.for === text ? more.errors : [])])].map(e => (
              <div className="error none" key={e}>
                {e}
              </div>
            ))}
          </div>
          <div className="accounts">
            {state.accounts
              .filter(a => a.source || a.host)
              .map(a => (
                <div key={a.host ?? ''} title={a.error ?? undefined}>
                  <span className={`check ${a.viewer ? 'ok' : 'bad'}`}>●</span> {a.viewer ?? 'Not connected'}{' '}
                  <span className="dim">{a.host ?? DOTCOM}</span>
                </div>
              ))}
            <button onClick={onAccounts}>Accounts…</button>
          </div>
        </aside>
        <main>
          {current ? (
            <section>
              <RepoPrs
                key={home.repo}
                repo={current}
                state={home.state}
                onState={s => setHome({ ...home, state: s })}
                onOpen={onOpen}
                follows={follows(home.repo!)}
                onFollow={() =>
                  save({
                    repos: follows(home.repo!) ? followed.filter(f => !same(f, home.repo!)) : [...followed, home.repo!],
                  })
                }
              />
            </section>
          ) : (
            <div className="empty">Pick a repository to see its pull requests</div>
          )}
        </main>
      </div>
    </div>
  )
}
