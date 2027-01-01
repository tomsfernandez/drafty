import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  type AgentSetup,
  type AppState,
  type InboxGroup,
  type LocalChanges,
  type PrView,
  type ReviewEvent,
  WORKTREE,
  type WorktreeItem,
} from '../shared/api.ts'
import {
  type ChangedFile,
  type PrListItem,
  type PrRef,
  parsePrRef,
  parseRepoRef,
  prKey,
  repoKey,
  type Settings,
  type Side,
  type Thread,
} from '../shared/types.ts'
import './app.css'
import { Accounts, Login } from './accounts.tsx'
import { AgentReviewDialog, Runs, useRuns } from './agents.tsx'
import { ago, api, isMac, mod, onEvent } from './client.ts'
import { Dialog, errText, n, usePersisted } from './common.tsx'
import { canPreview, type DiffHandle, type DiffOptions, DiffView } from './diff.tsx'
import { codeFont, FontSettings, useFonts } from './fonts.tsx'
import { DECISION, type HomeState, PrRow, Repos } from './repos.tsx'
import { Editor, Markdown, type Run } from './threads.tsx'

const EDITOR = { idea: 'IntelliJ', vscode: 'VS Code', cursor: 'Cursor' }

function useDark(theme: Settings['theme']) {
  const q = useMemo(() => matchMedia('(prefers-color-scheme: dark)'), [])
  const [sys, setSys] = useState(q.matches)
  useEffect(() => {
    const f = () => setSys(q.matches)
    q.addEventListener('change', f)
    return () => q.removeEventListener('change', f)
  }, [q])
  return theme === 'system' ? sys : theme === 'dark'
}

function App() {
  const [state, setState] = useState<AppState | null>(null)
  const [pr, setPr] = useState<PrRef | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [dialog, setDialog] = useState<'agent' | 'settings' | 'accounts' | null>(null)
  const [home, setHome] = usePersisted<HomeState>('home', { view: 'inbox', repo: null, state: 'open' })
  const dark = useDark(state?.settings.theme ?? 'system')
  useFonts(state?.settings)
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  }, [dark])
  useEffect(() => {
    void api.state().then(setState)
  }, [])
  useEffect(() => {
    if (toast) {
      const t = setTimeout(() => setToast(null), 8000)
      return () => clearTimeout(t)
    }
  }, [toast])
  const run: Run = useCallback(p => {
    p.catch(e => setToast(errText(e)))
  }, [])
  const link = () =>
    run(
      api.linkFolder().then(r => {
        if (!r) return
        setState(s => s && { ...s, settings: r.settings })
        if (!r.found.length) setToast('No git repos with a remote in that folder')
      }),
    )
  if (!state) return <div className="empty">Connecting to GitHub…</div>
  const nav = (
    <nav className="seg" aria-label="View" data-tauri-drag-region>
      {(
        [
          ['inbox', 'Inbox'],
          ['repos', 'Repositories'],
        ] as const
      ).map(([k, label]) => (
        <button
          key={k}
          aria-current={home.view === k ? 'page' : undefined}
          className={home.view === k ? 'on' : ''}
          onClick={() => setHome({ ...home, view: k })}
        >
          {label}
        </button>
      ))}
    </nav>
  )
  const save = (patch: Partial<Settings>) =>
    run(api.saveSettings(patch).then(settings => setState(s => s && { ...s, settings })))
  return (
    <>
      {!state.accounts.some(a => a.usable) ? (
        <Login state={state} onState={setState} />
      ) : pr ? (
        <Review
          key={prKey(pr)}
          pr={pr}
          dark={dark}
          run={run}
          settings={state.settings}
          onLink={link}
          onBack={() => {
            setPr(null)
            void api.leave()
          }}
          onAgent={() => setDialog('agent')}
        />
      ) : home.view === 'repos' ? (
        <Repos
          state={state}
          home={home}
          setHome={setHome}
          nav={nav}
          save={save}
          onOpen={setPr}
          onAccounts={() => setDialog('accounts')}
          onAgent={() => setDialog('agent')}
          onSettings={() => setDialog('settings')}
        />
      ) : (
        <Inbox
          state={state}
          nav={nav}
          run={run}
          onLink={link}
          onToast={setToast}
          onOpen={setPr}
          onAgent={() => setDialog('agent')}
          onSettings={() => setDialog('settings')}
        />
      )}
      {dialog === 'agent' && <AgentDialog settings={state.settings} save={save} onClose={() => setDialog(null)} />}
      {dialog === 'accounts' && (
        <Dialog title="Accounts" onClose={() => setDialog(null)}>
          <Accounts state={state} onState={setState} />
          <div className="row">
            <button onClick={() => setDialog(null)}>Done</button>
          </div>
        </Dialog>
      )}
      {dialog === 'settings' && (
        <SettingsDialog state={state} save={save} onLink={link} onState={setState} onClose={() => setDialog(null)} />
      )}
      {toast && (
        <div className="toast" role="alert">
          {toast}
          <button className="ghost" aria-label="Close" onClick={() => setToast(null)}>
            ✕
          </button>
        </div>
      )}
    </>
  )
}

function Inbox({
  state,
  nav,
  run,
  onOpen,
  onAgent,
  onSettings,
  onLink,
  onToast,
}: {
  state: AppState
  nav: React.ReactNode
  run: Run
  onLink: () => void
  onToast: (s: string) => void
  onOpen: (r: PrRef) => void
  onAgent: () => void
  onSettings: () => void
}) {
  const [groups, setGroups] = useState<InboxGroup[] | null>(null)
  const [q, setQ] = useState('')
  const [trees, setTrees] = useState<WorktreeItem[] | null>(null)
  const linked = Object.keys(state.settings.checkouts).length > 0
  const load = useCallback(() => {
    void api.worktrees().then(setTrees)
    void api.inbox().then(g => {
      setGroups(g)
      void api.worktrees().then(setTrees)
    }) // ahora sí con sus PRs
  }, [])
  const openTree = (w: WorktreeItem) => {
    if (w.pr) return onOpen(w.pr)
    if (w.branch)
      run(api.findPr(w.repos, w.branch).then(p => (p ? onOpen(p) : onToast(`There is no PR for ${w.branch} yet`))))
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: cambió lo que se lista, hay que volver a pedirlo
  useEffect(() => {
    load()
    const t = setInterval(load, 120_000)
    return () => clearInterval(t)
  }, [load, state.settings.repos, state.settings.checkouts, state.accounts])
  const direct = parsePrRef(q)
  const match = (p: PrListItem) => !q || `${prKey(p)} ${p.title} ${p.author}`.toLowerCase().includes(q.toLowerCase())
  return (
    <div className="inbox">
      <header className="bar" data-tauri-drag-region>
        {nav}
        <input
          autoFocus
          className="grow"
          aria-label="Filter or open a PR"
          placeholder="Filter, or paste a PR URL and press Enter"
          value={q}
          onChange={e => setQ(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && direct) onOpen(direct)
          }}
        />
        <button onClick={load}>Refresh</button>
        <button onClick={onAgent}>✦ Connect agent</button>
        <button onClick={onSettings}>Settings</button>
      </header>
      <main>
        {direct && (
          <button className="pr-row" onClick={() => onOpen(direct)}>
            <span className="title">Open {prKey(direct)}</span>
          </button>
        )}
        {!groups && <div className="empty">Looking for your PRs…</div>}
        {groups?.map(g => {
          const items = g.items.filter(match)
          return (
            <section key={g.title}>
              <h3>
                {g.title} <span className="dim">{items.length}</span>
              </h3>
              {g.error && <div className="error">{g.error}</div>}
              {!g.error && !items.length && <div className="dim none">Nothing here</div>}
              {items.map(p => (
                <PrRow key={prKey(p)} pr={p} onOpen={onOpen} />
              ))}
            </section>
          )
        })}
        <section>
          <h3>Local worktrees {trees && <span className="dim">{trees.length}</span>}</h3>
          {!linked ? (
            <div className="none dim">
              Link the folder that contains your repos to see their worktrees and read code from your disk.{' '}
              <button onClick={onLink}>Choose folder…</button>
            </div>
          ) : (
            trees
              ?.filter(w => !q || `${w.repos.join(' ')} ${w.branch} ${w.dir}`.toLowerCase().includes(q.toLowerCase()))
              .map(w => (
                <div className="pr-row wt" key={w.dir}>
                  <button
                    className="title"
                    disabled={!w.branch}
                    title={w.pr ? `Open ${prKey(w.pr)}` : 'Find the PR for this branch'}
                    onClick={() => openTree(w)}
                  >
                    {w.branch ?? `Detached HEAD at ${w.head.slice(0, 7)}`}
                    {w.main && <span className="tag">main</span>}
                    {w.dirty > 0 && <span className="tag wait">{n(w.dirty, 'file', 'files')} uncommitted</span>}
                    {w.pr && (
                      <span className="tag">
                        #{w.pr.number} {w.pr.title}
                      </span>
                    )}
                    <small>
                      {w.repos[0]} · {w.message} · {ago(w.date)}
                    </small>
                    <small className="mono">{w.dir}</small>
                  </button>
                  <button onClick={() => run(api.openInEditor({ dir: w.dir }))}>
                    Open in {EDITOR[state.settings.editor]}
                  </button>
                </div>
              ))
          )}
        </section>
      </main>
    </div>
  )
}

interface TreeNode {
  name: string
  path: string
  file?: ChangedFile
  children: TreeNode[]
}
/** Árbol con carpetas de un solo hijo compactadas, como IntelliJ. */
function buildTree(files: ChangedFile[]): TreeNode[] {
  const root: TreeNode = { name: '', path: '', children: [] }
  for (const f of files) {
    let at = root
    const parts = f.path.split('/')
    parts.forEach((name, i) => {
      if (i === parts.length - 1) {
        at.children.push({ name, path: f.path, file: f, children: [] })
        return
      }
      let n = at.children.find(c => !c.file && c.name === name)
      if (!n) {
        n = { name, path: parts.slice(0, i + 1).join('/'), children: [] }
        at.children.push(n)
      }
      at = n
    })
  }
  const tidy = (n: TreeNode): TreeNode => {
    if (!n.file && n.children.length === 1 && !n.children[0].file)
      return tidy({ ...n.children[0], name: `${n.name}/${n.children[0].name}` })
    return {
      ...n,
      children: n.children
        .map(tidy)
        .sort((a, b) => Number(!!a.file) - Number(!!b.file) || a.name.localeCompare(b.name)),
    }
  }
  return root.children.map(tidy).sort((a, b) => Number(!!a.file) - Number(!!b.file) || a.name.localeCompare(b.name))
}
const leaves = (nodes: TreeNode[]): ChangedFile[] => nodes.flatMap(n => (n.file ? [n.file] : leaves(n.children)))

type Scope = { kind: 'all' } | { kind: 'since' } | { kind: 'commit'; sha: string } | { kind: 'local'; dir: string }

function Review({
  pr,
  dark,
  run,
  settings,
  onLink,
  onBack,
  onAgent,
}: {
  pr: PrRef
  dark: boolean
  run: Run
  settings: Settings
  onLink: () => void
  onBack: () => void
  onAgent: () => void
}) {
  const [view, setView] = useState<PrView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<'files' | 'threads'>('files')
  const [path, setPath] = useState<string | null>(null)
  const [startAt, setStartAt] = useState<'first' | 'last' | Thread>('first')
  const [filter, setFilter] = useState('')
  const [scope, setScope] = useState<Scope>({ kind: 'all' })
  const [ranged, setRanged] = useState<{ key: string; files: ChangedFile[] } | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [help, setHelp] = useState(false)
  const [asking, setAsking] = useState(false)
  const [rendered, setRendered] = usePersisted('preview', { on: false })
  const runs = useRuns(pr)
  const [options, setOptions] = usePersisted<DiffOptions>('diff', {
    sideBySide: true,
    collapse: true,
    ignoreWhitespace: false,
    wrap: false,
  })
  const [viewedNow, setViewedNow] = useState<Record<string, boolean>>({})
  const diff = useRef<DiffHandle>(null)
  const search = useRef<HTMLInputElement>(null)

  const refresh = useCallback(() => {
    void api.cached(pr).then(v => v && setView(v))
  }, [pr])
  useEffect(() => {
    let live = true
    refresh()
    api.open(pr).then(
      v => {
        if (live) {
          setView(v)
          setError(null)
        }
      },
      e => live && setError(errText(e)),
    )
    const off = onEvent(e => {
      if (e.type === 'runs' || prKey(e.ref) !== prKey(pr)) return
      if (e.type === 'syncError') setError(e.message)
      else {
        refresh()
        setError(null)
      }
    })
    return () => {
      live = false
      off()
    }
  }, [pr, refresh])

  const s = view?.snapshot
  // El código en pantalla no cambia solo si entra un push: se avisa y lo actualiza la persona.
  const [pinned, setPinned] = useState<{ head: string; base: string } | null>(null)
  useEffect(() => {
    if (s && !pinned) setPinned({ head: s.headSha, base: s.mergeBaseSha })
  }, [s, pinned])
  const stale = !!s && !!pinned && s.headSha !== pinned.head

  // Lo que hay en el disco cambia mientras el agente trabaja: se vuelve a mirar cada pocos segundos.
  const [local, setLocal] = useState<LocalChanges[] | null>(null)
  const hasSnapshot = !!s
  // biome-ignore lint/correctness/useExhaustiveDependencies: con otra carpeta vinculada, `local` responde otra cosa
  useEffect(() => {
    if (!hasSnapshot) return
    let live = true,
      timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      if (!document.hidden) {
        const next = await api.local(pr).catch(() => null)
        if (live) setLocal(old => (JSON.stringify(old) === JSON.stringify(next) ? old : next))
      }
      if (live) timer = setTimeout(poll, 4000)
    }
    void poll()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [pr, hasSnapshot, settings.checkouts])
  const worktree = scope.kind === 'local' ? local?.find(l => l.dir === scope.dir) : undefined

  const commit = scope.kind === 'commit' ? s?.commits.find(c => c.sha === scope.sha) : undefined
  const range =
    !s || !pinned
      ? null
      : worktree
        ? { base: worktree.base, head: WORKTREE + worktree.dir }
        : scope.kind === 'since' && s.lastReviewedSha
          ? { base: s.lastReviewedSha, head: pinned.head }
          : commit?.parent
            ? { base: commit.parent, head: commit.sha }
            : { base: pinned.base, head: pinned.head }
  const rangeKey = range ? `${range.base}..${range.head}` : ''
  // biome-ignore lint/correctness/useExhaustiveDependencies: `rangeKey` resume a `range`, que es un objeto nuevo en cada render
  useEffect(() => {
    if (!range || scope.kind === 'all' || scope.kind === 'local') return
    let live = true
    api.range(pr, range.base, range.head).then(
      files => live && setRanged({ key: rangeKey, files }),
      e => live && setError(errText(e)),
    )
    return () => {
      live = false
    }
  }, [rangeKey, scope.kind])

  const allFiles = useMemo(
    () =>
      (scope.kind === 'all'
        ? (s?.files ?? [])
        : scope.kind === 'local'
          ? (worktree?.files ?? [])
          : ranged?.key === rangeKey
            ? ranged.files
            : []
      ).map(f => ({ ...f, viewed: viewedNow[f.path] ?? f.viewed })),
    [s, scope.kind, worktree, ranged, rangeKey, viewedNow],
  )
  const tree = useMemo(
    () => buildTree(allFiles.filter(f => f.path.toLowerCase().includes(filter.toLowerCase()))),
    [allFiles, filter],
  )
  const files = useMemo(() => leaves(tree), [tree])
  const file = allFiles.find(f => f.path === path)
  const threads = useMemo(() => view?.threads ?? [], [view])
  const open = threads.filter(t => !t.resolved)
  const proposals = threads.filter(t => t.visibility === 'proposed')
  const drafts = threads.filter(t => t.visibility === 'draft')
  const viewedCount = allFiles.filter(f => f.viewed).length
  // Los números de línea de un thread son los del head del PR (o de la base, del lado izquierdo).
  const sides: Side[] = useMemo(
    () =>
      scope.kind === 'commit' || scope.kind === 'local' || stale
        ? []
        : scope.kind === 'since'
          ? ['RIGHT']
          : ['LEFT', 'RIGHT'],
    [scope.kind, stale],
  )
  const fileThreads = useMemo(() => threads.filter(t => t.path === path), [threads, path])

  const select = (p: string | null, at: 'first' | 'last' | Thread = 'first') => {
    setStartAt(at)
    setPath(p)
  }
  const move = (d: 1 | -1, at: 'first' | 'last' = 'first') => {
    const i = files.findIndex(f => f.path === path)
    const next = i < 0 ? files[d > 0 ? 0 : -1] : files[i + d]
    if (next) select(next.path, at)
    else if (d < 0 && i === 0) select(null)
  }
  const jump = (t: Thread) => {
    if (scope.kind !== 'all') setScope({ kind: 'all' })
    if (t.path === path && scope.kind === 'all') diff.current?.reveal(t)
    else select(t.path, t)
  }
  const setViewed = (f: ChangedFile, viewed: boolean) => {
    setViewedNow(v => ({ ...v, [f.path]: viewed }))
    run(
      api
        .setViewed(pr, f.path, viewed)
        .then(() => api.cached(pr))
        .then(v => v && setView(v))
        .finally(() => setViewedNow(({ [f.path]: _, ...rest }) => rest)),
    )
  }
  const openEditor = () => {
    if (file) run(api.openInEditor({ ref: pr, dir: worktree?.dir, path: file.path, line: diff.current?.line() }))
  }
  const lastThread = useRef<string | null>(null)

  const keys = useRef<(e: KeyboardEvent) => void>(() => {})
  keys.current = e => {
    if (document.querySelector('dialog[open]')) return
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') {
      e.preventDefault()
      setTab('files')
      requestAnimationFrame(() => search.current?.select())
      return
    }
    if (e.key === 'F7') {
      e.preventDefault()
      e.stopPropagation()
      if (!file || !diff.current?.step(e.shiftKey ? 'previous' : 'next'))
        move(e.shiftKey ? -1 : 1, e.shiftKey ? 'last' : 'first')
      return
    }
    const el = e.target as HTMLElement
    const typing =
      /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) &&
      !el.closest('.monaco-editor .overflow-guard > .inputarea, .monaco-editor .ime-text-area')
    if (e.metaKey || e.ctrlKey || e.altKey || typing) return
    const act: Record<string, () => void> = {
      ']': () => move(1),
      '[': () => move(-1),
      c: () => diff.current?.comment(),
      o: openEditor,
      v: () => {
        if (file && scope.kind !== 'local') {
          setViewed(file, !file.viewed)
          if (!file.viewed) move(1)
        }
      },
      n: () => {
        const i = open.findIndex(t => t.id === lastThread.current),
          t = open[(i + 1) % open.length]
        if (t) {
          lastThread.current = t.id
          jump(t)
        }
      },
      u: () => setOptions({ ...options, sideBySide: !options.sideBySide }),
      w: () => setOptions({ ...options, ignoreWhitespace: !options.ignoreWhitespace }),
      r: () => setAsking(true),
      p: () => {
        if (file && canPreview(file.path)) setRendered({ on: !rendered.on })
      },
      '?': () => setHelp(true),
    }
    if (act[e.key]) {
      e.preventDefault()
      e.stopPropagation()
      act[e.key]()
    }
  }
  useEffect(() => {
    const f = (e: KeyboardEvent) => keys.current(e)
    addEventListener('keydown', f, true)
    return () => removeEventListener('keydown', f, true)
  }, [])

  if (!s || !range)
    return (
      <div className="empty">
        {error ? (
          <>
            <p className="error">{error}</p>
            <button onClick={onBack}>Back</button>
          </>
        ) : (
          `Loading ${prKey(pr)}…`
        )}
      </div>
    )
  const toggle = (k: keyof DiffOptions, label: string, title: string) => (
    <button
      className={options[k] ? 'on' : ''}
      aria-pressed={options[k]}
      title={title}
      onClick={() => setOptions({ ...options, [k]: !options[k] })}
    >
      {label}
    </button>
  )
  return (
    <div className="review">
      <header className="bar" data-tauri-drag-region>
        <button className="ghost" aria-label="Back to the list" onClick={onBack}>
          ←
        </button>
        <div className="heading" data-tauri-drag-region>
          <b data-tauri-drag-region>{s.title}</b>
          <small data-tauri-drag-region>
            {prKey(s)} · {s.headRef} → {s.baseRef}
          </small>
        </div>
        <button onClick={onAgent} title="Let an agent read and answer your comments">
          Connect agent
          {open.filter(t => t.awaitsAgent).length > 0 && (
            <span className="count">{open.filter(t => t.awaitsAgent).length}</span>
          )}
        </button>
        <button title="Ask one or more agents to review this PR (R)" onClick={() => setAsking(true)}>
          ✦ Agent review
        </button>
        <button className="primary" onClick={() => setSubmitting(true)}>
          Submit review{drafts.length > 0 && <span className="count">{drafts.length}</span>}
        </button>
      </header>
      <Runs runs={runs} run={run} onSee={() => setTab('threads')} />
      {stale && (
        <div className="banner">
          There are new commits. Update the diff to see and add comments.{' '}
          <button onClick={() => setPinned({ head: s.headSha, base: s.mergeBaseSha })}>Update</button>
        </div>
      )}
      {error && <div className="banner bad">Sync: {error}</div>}
      {view.stuck.map(o => (
        <div className="banner bad" key={o.id}>
          {o.kind === 'comment' ? `Not sent: “${o.body.slice(0, 60)}”` : 'Could not change the state of a thread'} (
          {o.error}) <button onClick={() => run(api.retry(pr, o.id))}>Retry</button>{' '}
          <button onClick={() => run(api.discard(pr, o.id))}>Discard</button>
        </div>
      ))}
      <div className="body">
        <aside>
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={tab === 'files'} onClick={() => setTab('files')}>
              Files{' '}
              <span className="dim">
                {scope.kind === 'local' ? allFiles.length : `${viewedCount}/${allFiles.length}`}
              </span>
            </button>
            <button role="tab" aria-selected={tab === 'threads'} onClick={() => setTab('threads')}>
              Comments <span className="dim">{open.length}</span>
            </button>
          </div>
          {tab === 'files' ? (
            <>
              <div className="pad">
                <select
                  aria-label="Which changes to show"
                  value={
                    scope.kind === 'commit' ? scope.sha : scope.kind === 'local' ? WORKTREE + scope.dir : scope.kind
                  }
                  onChange={e => {
                    const v = e.target.value
                    setPath(null)
                    setScope(
                      v === 'all' || v === 'since'
                        ? { kind: v }
                        : v.startsWith(WORKTREE)
                          ? { kind: 'local', dir: v.slice(WORKTREE.length) }
                          : { kind: 'commit', sha: v },
                    )
                  }}
                >
                  <option value="all">All changes</option>
                  <option value="since" disabled={!s.lastReviewedSha || s.lastReviewedSha === pinned?.head}>
                    Since your last review{s.lastReviewedSha === pinned?.head ? ' (nothing new)' : ''}
                  </option>
                  {!!local?.length && (
                    <optgroup label="On your disk, not pushed">
                      {local.map(l => (
                        <option key={l.dir} value={WORKTREE + l.dir}>
                          {l.branch ?? 'Detached HEAD'} ({n(l.files.length, 'file', 'files')}) ·{' '}
                          {l.dir.split('/').at(-1)}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <optgroup label="One commit">
                    {s.commits
                      .filter(c => c.parent)
                      .toReversed()
                      .map(c => (
                        <option key={c.sha} value={c.sha}>
                          {c.sha.slice(0, 7)} {c.message}
                        </option>
                      ))}
                  </optgroup>
                </select>
                {hasSnapshot && local === null && !settings.checkouts[repoKey(pr).toLowerCase()] && (
                  <button onClick={onLink}>Link your local repo…</button>
                )}
                <input
                  ref={search}
                  aria-label="Filter files"
                  placeholder={`Filter files (${mod}P)`}
                  value={filter}
                  onChange={e => setFilter(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && files[0]) select(files[0].path)
                    if (e.key === 'Escape') {
                      setFilter('')
                      e.currentTarget.blur()
                    }
                  }}
                />
                {scope.kind !== 'local' && (
                  <div className="progress" title={`${viewedCount} of ${allFiles.length} viewed`}>
                    <i style={{ width: `${allFiles.length ? (viewedCount / allFiles.length) * 100 : 0}%` }} />
                  </div>
                )}
              </div>
              <div className="tree">
                <button className={`node overview ${path === null ? 'sel' : ''}`} onClick={() => select(null)}>
                  PR overview
                </button>
                {scope.kind !== 'all' && scope.kind !== 'local' && ranged?.key !== rangeKey && (
                  <div className="dim none">Comparing…</div>
                )}
                {scope.kind === 'local' && !allFiles.length && (
                  <div className="dim none">No unpushed changes here.</div>
                )}
                <Tree
                  readOnly={scope.kind === 'local'}
                  nodes={tree}
                  depth={0}
                  selected={path}
                  threads={open}
                  onSelect={p => select(p)}
                  onViewed={setViewed}
                />
              </div>
            </>
          ) : (
            <div className="tree">
              {!threads.length && <div className="dim none">No comments yet. Hover the diff margin, or press C.</div>}
              {proposals.length > 0 && (
                <div className="pad proposals">
                  <b>{n(proposals.length, 'proposal', 'proposals')} from agents</b>
                  <div className="row">
                    <button
                      onClick={() =>
                        run(Promise.all(proposals.map(t => api.editOp(pr, t.comments[0].id, { status: 'draft' }))))
                      }
                    >
                      Add all to review
                    </button>
                    <button onClick={() => run(Promise.all(proposals.map(t => api.discard(pr, t.comments[0].id))))}>
                      Discard all
                    </button>
                  </div>
                </div>
              )}
              {[...proposals, ...open.filter(t => t.visibility !== 'proposed'), ...threads.filter(t => t.resolved)].map(
                t => (
                  <button key={t.id} className={`thread-row ${t.resolved ? 'done' : ''}`} onClick={() => jump(t)}>
                    <span className="where">
                      {t.path.split('/').at(-1)}:{t.line ?? 'outdated'}
                      {t.visibility === 'local' && <span className="tag local">local</span>}
                      {t.visibility === 'draft' && <span className="tag draft">draft</span>}
                      {t.visibility === 'proposed' && <span className="tag agent">proposed</span>}
                      {t.resolved ? (
                        <span className="tag">resolved</span>
                      ) : t.awaitsAgent ? (
                        <span className="tag wait">waiting for agent</span>
                      ) : (
                        t.comments.length > 1 &&
                        t.comments.at(-1)?.author.kind === 'agent' && <span className="tag agent">✦ replied</span>
                      )}
                    </span>
                    <span className="snippet">
                      {t.comments.at(-1)?.author.name}: {t.comments.at(-1)?.body.slice(0, 120)}
                    </span>
                  </button>
                ),
              )}
            </div>
          )}
        </aside>
        <main>
          {file ? (
            <>
              <div className="toolbar">
                <button
                  title="Previous change (⇧F7)"
                  aria-label="Previous change"
                  onClick={() => {
                    if (!diff.current?.step('previous')) move(-1, 'last')
                  }}
                >
                  ↑
                </button>
                <button
                  title="Next change (F7)"
                  aria-label="Next change"
                  onClick={() => {
                    if (!diff.current?.step('next')) move(1)
                  }}
                >
                  ↓
                </button>
                <span className="path" title={file.path}>
                  {file.oldPath !== file.path && <span className="dim">{file.oldPath} → </span>}
                  {file.path}
                </span>
                <span>
                  <i className="add">+{file.additions}</i> <i className="del">−{file.deletions}</i>
                </span>
                {canPreview(file.path) && (
                  <button
                    className={`end ${rendered.on ? 'on' : ''}`}
                    aria-pressed={rendered.on}
                    title="Show rendered (P)"
                    onClick={() => setRendered({ on: !rendered.on })}
                  >
                    Preview
                  </button>
                )}
                <span className={`seg ${canPreview(file.path) ? '' : 'end'}`}>
                  {toggle('sideBySide', 'Side by side', 'Side by side or unified (U)')}
                  {toggle('collapse', 'Collapse', 'Hide unchanged code')}
                  {toggle('ignoreWhitespace', 'Ignore whitespace', 'Ignore whitespace changes (W)')}
                  {toggle('wrap', 'Wrap', 'Wrap long lines')}
                </span>
                {settings.checkouts[repoKey(pr).toLowerCase()] && (
                  <button title={`Open in ${EDITOR[settings.editor]} (O)`} onClick={openEditor}>
                    {EDITOR[settings.editor]}
                  </button>
                )}
                {scope.kind !== 'local' && (
                  <label title="Mark as viewed and go to the next file (V)">
                    <input type="checkbox" checked={file.viewed} onChange={e => setViewed(file, e.target.checked)} />{' '}
                    Viewed
                  </label>
                )}
              </div>
              <DiffView
                ref={diff}
                pr={pr}
                file={file}
                prFile={s.files.find(f => f.path === file.path)}
                base={range.base}
                head={range.head}
                commentSides={sides}
                threads={fileThreads}
                options={options}
                preview={rendered.on && canPreview(file.path)}
                dark={dark}
                font={{ family: codeFont(settings), size: settings.codeSize }}
                startAt={startAt}
                run={run}
              />
            </>
          ) : (
            <Overview view={view} pr={pr} run={run} onStart={() => move(1)} />
          )}
        </main>
      </div>
      {asking && (
        <AgentReviewDialog
          pr={pr}
          run={run}
          linked={!!settings.checkouts[repoKey(pr).toLowerCase()]}
          onLink={onLink}
          onConnect={onAgent}
          onClose={() => setAsking(false)}
        />
      )}
      {submitting && (
        <SubmitDialog
          drafts={drafts}
          own={s.author === s.viewer}
          viewed={s.files.filter(f => viewedNow[f.path] ?? f.viewed).length}
          total={s.files.length}
          onClose={() => setSubmitting(false)}
          submit={(event, body) => api.submitReview(pr, event, body, pinned!.head)}
        />
      )}
      {help && (
        <Dialog title="Shortcuts" onClose={() => setHelp(false)}>
          <dl className="keys">
            {(
              [
                ['F7 / ⇧F7', 'Next / previous change (moves across files)'],
                ['] / [', 'Next / previous file'],
                ['C', 'Comment on the line or selection'],
                ['N', 'Next open comment'],
                ['V', 'Mark as viewed and continue'],
                ['U', 'Side by side / unified'],
                ['R', 'Ask agents for a review'],
                ['P', 'Preview Markdown and Mermaid files'],
                ['W', 'Ignore whitespace'],
                ['O', 'Open in your editor at that line'],
                [`${mod}P`, 'Find file'],
                [`${mod}↵`, 'Add to review'],
                [`${mod}⇧↵`, 'Comment for the agent only'],
              ] as const
            ).map(([k, d]) => (
              <div key={k}>
                <dt>
                  <kbd>{k}</kbd>
                </dt>
                <dd>{d}</dd>
              </div>
            ))}
          </dl>
        </Dialog>
      )}
    </div>
  )
}

function Tree({
  readOnly,
  nodes,
  depth,
  selected,
  threads,
  onSelect,
  onViewed,
}: {
  readOnly: boolean
  nodes: TreeNode[]
  depth: number
  selected: string | null
  threads: Thread[]
  onSelect: (p: string) => void
  onViewed: (f: ChangedFile, v: boolean) => void
}) {
  const [closed, setClosed] = useState<Record<string, boolean>>({})
  return nodes.map(n => {
    const pad = { paddingLeft: 10 + depth * 14 }
    if (!n.file)
      return (
        <div key={n.path}>
          <button
            className="node dir"
            style={pad}
            aria-expanded={!closed[n.path]}
            onClick={() => setClosed({ ...closed, [n.path]: !closed[n.path] })}
          >
            {closed[n.path] ? '▸' : '▾'} {n.name}
          </button>
          {!closed[n.path] && (
            <Tree
              readOnly={readOnly}
              nodes={n.children}
              depth={depth + 1}
              selected={selected}
              threads={threads}
              onSelect={onSelect}
              onViewed={onViewed}
            />
          )}
        </div>
      )
    const f = n.file,
      count = threads.filter(t => t.path === f.path).length
    return (
      <div
        key={n.path}
        className={`node file ${f.status} ${selected === f.path ? 'sel' : ''} ${f.viewed ? 'viewed' : ''}`}
        style={pad}
        ref={el => {
          if (selected === f.path) el?.scrollIntoView({ block: 'nearest' })
        }}
      >
        {!readOnly && (
          <input
            type="checkbox"
            aria-label={`Viewed: ${f.path}`}
            checked={f.viewed}
            onChange={e => onViewed(f, e.target.checked)}
          />
        )}
        <button title={f.path} onClick={() => onSelect(f.path)}>
          {n.name}
        </button>
        {count > 0 && <span className="count">{count}</span>}
      </div>
    )
  })
}

const REVIEW_STATE: Record<string, string> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'requested changes',
  COMMENTED: 'commented',
  DISMISSED: 'review dismissed',
}
function Overview({
  view: { snapshot: s, threads },
  pr,
  run,
  onStart,
}: {
  view: PrView
  pr: PrRef
  run: Run
  onStart: () => void
}) {
  const failed = s.checkRuns.filter(c => /FAIL|ERROR|TIMED|CANCEL|ACTION/.test(c.status))
  const pending = s.checkRuns.filter(c => /PENDING|QUEUED|PROGRESS|EXPECTED|WAITING/.test(c.status))
  return (
    <div className="overview-page">
      <div className="facts">
        <span>{s.author}</span>
        <span>
          <i className="add">+{s.additions}</i> <i className="del">−{s.deletions}</i> in{' '}
          {n(s.files.length, 'file', 'files')}
        </span>
        <span>{n(s.commits.length, 'commit', 'commits')}</span>
        {s.reviewDecision && <span className={`tag ${s.reviewDecision}`}>{DECISION[s.reviewDecision]}</span>}
        <span>{n(threads.filter(t => !t.resolved).length, 'open comment', 'open comments')}</span>
        <button className="ghost end" onClick={() => run(api.openExternal(s.url))}>
          View on GitHub
        </button>
        <button className="primary" onClick={onStart}>
          Start review (F7)
        </button>
      </div>
      {s.checkRuns.length > 0 && (
        <details className="checks" open={failed.length > 0}>
          <summary>
            {failed.length
              ? `✕ ${failed.length} checks failed`
              : pending.length
                ? `● ${pending.length} checks running`
                : `✓ ${s.checkRuns.length} checks passed`}
          </summary>
          {[...failed, ...pending, ...s.checkRuns.filter(c => !failed.includes(c) && !pending.includes(c))].map(
            (c, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: dos checks pueden llamarse igual, y las filas no guardan estado
              <button key={i} className="ghost" disabled={!c.url} onClick={() => run(api.openExternal(c.url!))}>
                {failed.includes(c) ? '✕' : pending.includes(c) ? '●' : '✓'} {c.name}
              </button>
            ),
          )}
        </details>
      )}
      <article>{s.body ? <Markdown text={s.body} /> : <p className="dim">No description.</p>}</article>
      {s.timeline.map(t => (
        <article key={t.id}>
          <div className="meta">
            <b>{t.author}</b>{' '}
            <span className={`tag ${t.state ?? ''}`}>
              {t.kind === 'review' ? REVIEW_STATE[t.state ?? ''] : 'commented'}
            </span>{' '}
            <span className="dim">{ago(t.createdAt)}</span>
          </div>
          {t.body && <Markdown text={t.body} />}
        </article>
      ))}
      <Editor
        draftKey={`pr:${prKey(pr)}`}
        autoFocus={false}
        placeholder="Comment on the PR"
        actions={[{ label: 'Comment', primary: true, run: body => run(api.comment(pr, body)) }]}
      />
    </div>
  )
}

function SubmitDialog({
  drafts,
  own,
  viewed,
  total,
  submit,
  onClose,
}: {
  drafts: Thread[]
  own: boolean
  viewed: number
  total: number
  submit: (e: ReviewEvent, body: string) => Promise<void>
  onClose: () => void
}) {
  const [event, setEvent] = useState<ReviewEvent>('COMMENT')
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fromAgent = drafts.filter(t => t.comments[0].author.kind === 'agent').length
  const go = () => {
    setBusy(true)
    setError('')
    submit(event, body).then(onClose, e => {
      setError(errText(e))
      setBusy(false)
    })
  }
  return (
    <Dialog title="Submit review" onClose={onClose}>
      <p className="dim">
        {n(drafts.length, 'comment', 'comments')} in draft{fromAgent > 0 && ` (${fromAgent} written by agents)`} ·{' '}
        {viewed} of {total} files viewed
      </p>
      <textarea
        autoFocus
        rows={5}
        aria-label="Review summary"
        placeholder="Summary (optional)"
        value={body}
        onChange={e => setBody(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) go()
        }}
      />
      <div className="choices">
        {(
          [
            ['COMMENT', 'Comment'],
            ['APPROVE', 'Approve'],
            ['REQUEST_CHANGES', 'Request changes'],
          ] as const
        ).map(([v, label]) => (
          <label key={v}>
            <input
              type="radio"
              name="event"
              disabled={own && v !== 'COMMENT'}
              checked={event === v}
              onChange={() => setEvent(v)}
            />{' '}
            {label}
          </label>
        ))}
      </div>
      {own && <p className="dim">This is your own PR: GitHub only allows comments.</p>}
      {error && <div className="error">{error}</div>}
      <div className="row">
        <button
          className="primary"
          disabled={busy || (event !== 'APPROVE' && !body.trim() && !drafts.length)}
          onClick={go}
        >
          {busy ? 'Submitting…' : 'Submit'}
        </button>
        <button onClick={onClose}>Cancel</button>
      </div>
    </Dialog>
  )
}

function AgentDialog({
  settings,
  save,
  onClose,
}: {
  settings: Settings
  save: (p: Partial<Settings>) => void
  onClose: () => void
}) {
  const [setup, setSetup] = useState<AgentSetup | null>(null)
  useEffect(() => {
    void api.agentSetup().then(setSetup)
  }, [])
  const line = (label: string, text: string) => (
    <div className="snippet-box">
      <span>{label}</span>
      <pre>{text}</pre>
      <button onClick={() => void api.copy(text)}>Copy</button>
    </div>
  )
  return (
    <Dialog title="Connect an agent" onClose={onClose}>
      <p>
        The agent reads and answers your comments from disk. It needs no token and never talks to GitHub: the app takes
        care of that.
      </p>
      {setup && (
        <>
          {line('Claude Code', setup.claude)}
          {line('Codex', setup.codex)}
          {line('Another MCP client', setup.json)}
          {line('CLI', setup.cli)}
        </>
      )}
      <p className="dim">Then, from the PR branch: “address the review comments in Drafty”.</p>
      <label className="check-line">
        <input
          type="checkbox"
          checked={settings.agentReplies === 'approve'}
          onChange={e => save({ agentReplies: e.target.checked ? 'approve' : 'auto' })}
        />
        <span>
          Ask me before publishing an agent's replies
          <small>
            When off, replies in public threads go to GitHub on their own, under your user and marked as written by an
            agent.
          </small>
        </span>
      </label>
      <div className="row">
        <button className="primary" onClick={onClose}>
          Done
        </button>
      </div>
    </Dialog>
  )
}

function SettingsDialog({
  state,
  save,
  onLink,
  onState,
  onClose,
}: {
  state: AppState
  onLink: () => void
  save: (p: Partial<Settings>) => void
  onState: (s: AppState) => void
  onClose: () => void
}) {
  const [repos, setRepos] = useState(state.settings.repos.join('\n'))
  const [agents, setAgents] = useState(state.settings.reviewers.map(r => `${r.name} = ${r.command}`).join('\n'))
  const reviewers = agents
    .split('\n')
    .filter(l => l.trim())
    .map(l => {
      const i = l.indexOf('=')
      return {
        name: l.slice(0, i).trim(),
        command: l.slice(i + 1).trim(),
        ok: /^[\w .-]{1,40}$/.test(l.slice(0, i).trim()) && !!l.slice(i + 1).trim(),
      }
    })
  const list = repos.split(/\s+/).filter(Boolean)
  const bad = list.filter(r => !parseRepoRef(r))
  return (
    <Dialog title="Settings" onClose={onClose}>
      <label className="field">
        Repos to follow (owner/repo, or server/owner/repo; one per line)
        <textarea rows={4} value={repos} onChange={e => setRepos(e.target.value)} />
      </label>
      {bad.length > 0 && <div className="error">Invalid format: {bad.join(', ')}</div>}
      <label className="field">
        Theme
        <select value={state.settings.theme} onChange={e => save({ theme: e.target.value as Settings['theme'] })}>
          <option value="system">System</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </label>
      <FontSettings settings={state.settings} save={save} />
      <label className="field">
        Editor
        <select value={state.settings.editor} onChange={e => save({ editor: e.target.value as Settings['editor'] })}>
          {Object.entries(EDITOR).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        Your own review agents (name = command, one per line)
        <textarea
          rows={2}
          className="mono"
          placeholder="local = my-agent --read-only"
          value={agents}
          onChange={e => setAgents(e.target.value)}
        />
        <small>
          The command runs in a copy of the PR's code, gets the request on stdin and prints its answer. Unlike the
          built-in ones, Drafty can't restrict what it does.
        </small>
      </label>
      {reviewers.some(r => !r.ok) && <div className="error">Each line needs a name and a command: name = command</div>}
      <h3>Repos on your disk</h3>
      {Object.entries(state.settings.checkouts).map(([key, dir]) => (
        <div className="line" key={key}>
          <span>
            {key}
            <small className="mono">{dir}</small>
          </span>
          <button
            className="link end"
            onClick={() =>
              save({
                checkouts: Object.fromEntries(Object.entries(state.settings.checkouts).filter(([k]) => k !== key)),
              })
            }
          >
            Unlink
          </button>
        </div>
      ))}
      <button onClick={onLink}>Choose folder…</button>
      <h3>Accounts</h3>
      <Accounts state={state} onState={onState} />
      <div className="row">
        <button
          className="primary"
          disabled={bad.length > 0 || reviewers.some(r => !r.ok)}
          onClick={() => {
            save({ repos: list, reviewers: reviewers.map(({ name, command }) => ({ name, command })) })
            onClose()
          }}
        >
          Save
        </button>
        <button onClick={onClose}>Cancel</button>
      </div>
    </Dialog>
  )
}

document.documentElement.classList.toggle('mac', isMac)
createRoot(document.getElementById('root')!).render(<App />)
