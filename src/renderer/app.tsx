import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { ReviewEvent } from '../core/github.ts'
import { DOTCOM, parsePrRef, parseRepoRef, prKey, repoKey, type ChangedFile, type PrListItem, type PrRef, type Settings, type Side, type Thread } from '../core/types.ts'
import type { LocalChanges } from '../core/checkout.ts'
import { WORKTREE, type AgentSetup, type AppState, type InboxGroup, type PrView, type WorktreeItem } from '../main/api.ts'
import './app.css'
import { ago, api, isMac, mod, onEvent } from './client.ts'
import { DiffView, type DiffHandle, type DiffOptions } from './diff.tsx'
import { Editor, Markdown, ThreadView, type Run } from './threads.tsx'

const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const CHECK: Record<string, [string, string]> = { SUCCESS: ['✓', 'ok'], FAILURE: ['✕', 'bad'], ERROR: ['✕', 'bad'], PENDING: ['●', 'wait'], EXPECTED: ['●', 'wait'] }
const EDITOR = { idea: 'IntelliJ', vscode: 'VS Code', cursor: 'Cursor' }
const DECISION: Record<string, string> = { APPROVED: 'Aprobado', CHANGES_REQUESTED: 'Pidieron cambios', REVIEW_REQUIRED: 'Falta review' }

function usePersisted<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, set] = useState<T>(() => { try { return { ...initial, ...JSON.parse(localStorage.getItem(key)!) } } catch { return initial } })
  return [v, useCallback((n: T) => { set(n); localStorage.setItem(key, JSON.stringify(n)) }, [key])]
}
function useDark(theme: Settings['theme']) {
  const q = useMemo(() => matchMedia('(prefers-color-scheme: dark)'), [])
  const [sys, setSys] = useState(q.matches)
  useEffect(() => { const f = () => setSys(q.matches); q.addEventListener('change', f); return () => q.removeEventListener('change', f) }, [q])
  return theme === 'system' ? sys : theme === 'dark'
}

function App() {
  const [state, setState] = useState<AppState | null>(null)
  const [pr, setPr] = useState<PrRef | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [dialog, setDialog] = useState<'agent' | 'settings' | null>(null)
  const dark = useDark(state?.settings.theme ?? 'system')
  useEffect(() => { document.documentElement.dataset.theme = dark ? 'dark' : 'light' }, [dark])
  useEffect(() => { void api.state().then(setState) }, [])
  useEffect(() => onEvent(e => { if (e.type === 'open') setPr(e.ref) }), [])
  useEffect(() => { if (toast) { const t = setTimeout(() => setToast(null), 8000); return () => clearTimeout(t) } }, [toast])
  const run: Run = useCallback(p => { p.catch(e => setToast(errText(e))) }, [])
  const link = () => run(api.linkFolder().then(r => {
    if (!r) return
    setState(s => s && { ...s, settings: r.settings })
    if (!r.found.length) setToast('No encontré repos de git con un remoto en esa carpeta')
  }))
  if (!state) return <div className="empty">Conectando con GitHub…</div>
  const save = (patch: Partial<Settings>) => run(api.saveSettings(patch).then(settings => setState(s => s && { ...s, settings })))
  return (
    <>
      {!state.accounts.some(a => a.usable) ? <Login state={state} onState={setState} />
        : pr ? <Review key={prKey(pr)} pr={pr} dark={dark} run={run} settings={state.settings} onLink={link} onBack={() => { setPr(null); void api.leave() }} onAgent={() => setDialog('agent')} />
        : <Inbox state={state} run={run} onLink={link} onToast={setToast} onOpen={setPr} onAgent={() => setDialog('agent')} onSettings={() => setDialog('settings')} />}
      {dialog === 'agent' && <AgentDialog settings={state.settings} save={save} onClose={() => setDialog(null)} />}
      {dialog === 'settings' && <SettingsDialog state={state} save={save} onLink={link} onState={setState} onClose={() => setDialog(null)} />}
      {toast && <div className="toast" role="alert">{toast}<button className="ghost" aria-label="Cerrar" onClick={() => setToast(null)}>✕</button></div>}
    </>
  )
}

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current?.showModal() }, [])
  return <dialog ref={ref} onClose={onClose} onMouseDown={e => { if (e.target === ref.current) onClose() }}><div className="dialog"><h2>{title}</h2>{children}</div></dialog>
}

function ConnectForm({ onState, initialHost = '', autoFocus }: { onState: (s: AppState) => void; initialHost?: string; autoFocus?: boolean }) {
  const [host, setHost] = useState(initialHost)
  const [token, setToken] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <form onSubmit={e => {
      e.preventDefault(); setBusy(true); setError('')
      api.login(host, token).then(s => { setToken(''); setHost(''); onState(s) }, x => setError(errText(x))).finally(() => setBusy(false))
    }}>
      <label className="field">Servidor<input autoFocus={autoFocus} placeholder={`${DOTCOM}, o github.miempresa.com`} value={host} onChange={e => setHost(e.target.value)} /></label>
      <label className="field">Token con permiso <code>repo</code> (vacío usa tu sesión de <code>gh</code>)<input type="password" placeholder="ghp_… o github_pat_…" value={token} onChange={e => setToken(e.target.value)} /></label>
      {error && <div className="error">{error}</div>}
      <div className="row"><button className="primary" disabled={busy}>{busy ? 'Conectando…' : 'Conectar'}</button></div>
    </form>
  )
}
function Login({ state, onState }: { state: AppState; onState: (s: AppState) => void }) {
  const errors = state.accounts.filter(a => a.error)
  return (
    <div className="login"><div className="drag" /><div>
      <h1>Cotejo</h1>
      <p>Conectate a github.com o al GitHub Enterprise de tu empresa.</p>
      {errors.map(a => <div className="error" key={a.host ?? ''}>{a.host ?? DOTCOM}: {a.error}</div>)}
      <ConnectForm autoFocus onState={onState} />
    </div></div>
  )
}

function Inbox({ state, run, onOpen, onAgent, onSettings, onLink, onToast }: { state: AppState; run: Run; onLink: () => void; onToast: (s: string) => void; onOpen: (r: PrRef) => void; onAgent: () => void; onSettings: () => void }) {
  const [groups, setGroups] = useState<InboxGroup[] | null>(null)
  const [q, setQ] = useState('')
  const [trees, setTrees] = useState<WorktreeItem[] | null>(null)
  const linked = Object.keys(state.settings.checkouts).length > 0
  const load = useCallback(() => {
    void api.worktrees().then(setTrees)
    void api.inbox().then(g => { setGroups(g); void api.worktrees().then(setTrees) }) // ahora sí con sus PRs
  }, [])
  const openTree = (w: WorktreeItem) => {
    if (w.pr) return onOpen(w.pr)
    if (w.branch) run(api.findPr(w.repos, w.branch).then(p => p ? onOpen(p) : onToast(`Todavía no hay un PR para ${w.branch}`)))
  }
  useEffect(() => { load(); const t = setInterval(load, 120_000); return () => clearInterval(t) }, [load, state.settings.repos, state.settings.checkouts, state.accounts])
  const direct = parsePrRef(q)
  const match = (p: PrListItem) => !q || `${prKey(p)} ${p.title} ${p.author}`.toLowerCase().includes(q.toLowerCase())
  return (
    <div className="inbox">
      <header className="bar"><b>Pull requests</b>
        <input autoFocus className="grow" aria-label="Filtrar o abrir un PR" placeholder="Filtrá, o pegá la URL de un PR y Enter" value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && direct) onOpen(direct) }} />
        <button onClick={load}>Actualizar</button><button onClick={onAgent}>✦ Conectar agente</button><button onClick={onSettings}>Ajustes</button></header>
      <main>
        {direct && <button className="pr-row" onClick={() => onOpen(direct)}><span className="title">Abrir {prKey(direct)}</span></button>}
        {!groups && <div className="empty">Buscando tus PRs…</div>}
        {groups?.map(g => {
          const items = g.items.filter(match)
          return <section key={g.title}><h3>{g.title} <span className="dim">{items.length}</span></h3>
            {g.error && <div className="error">{g.error}</div>}
            {!g.error && !items.length && <div className="dim none">Nada por acá</div>}
            {items.map(p => {
              const check = p.checks ? CHECK[p.checks] : null
              return <button className="pr-row" key={prKey(p)} onClick={() => onOpen(p)}>
                <span className={`check ${check?.[1] ?? ''}`} title={p.checks ? `Checks: ${p.checks}` : 'Sin checks'}>{check?.[0] ?? '·'}</span>
                <span className="title">{p.title}{p.isDraft && <span className="tag">Draft</span>}{p.reviewDecision && <span className={`tag ${p.reviewDecision}`}>{DECISION[p.reviewDecision]}</span>}
                  <small>{prKey(p)} · {p.author} · {ago(p.updatedAt)}{p.comments ? ` · ${n(p.comments, 'comentario', 'comentarios')}` : ''}</small></span>
                <span className="size"><i className="add">+{p.additions}</i> <i className="del">−{p.deletions}</i><small>{n(p.changedFiles, 'archivo', 'archivos')}</small></span>
              </button>
            })}</section>
        })}
        <section><h3>Worktrees locales {trees && <span className="dim">{trees.length}</span>}</h3>
          {!linked ? <div className="none dim">Vinculá la carpeta donde tenés tus repos para ver los worktrees y leer el código desde tu disco. <button onClick={onLink}>Elegir carpeta…</button></div>
            : trees?.filter(w => !q || `${w.repos.join(' ')} ${w.branch} ${w.dir}`.toLowerCase().includes(q.toLowerCase())).map(w => <div className="pr-row wt" key={w.dir}>
              <button className="title" disabled={!w.branch} title={w.pr ? `Abrir ${prKey(w.pr)}` : 'Buscar el PR de este branch'} onClick={() => openTree(w)}>
                {w.branch ?? `HEAD suelto en ${w.head.slice(0, 7)}`}{w.main && <span className="tag">principal</span>}{w.dirty > 0 && <span className="tag wait">{n(w.dirty, 'archivo', 'archivos')} sin commitear</span>}{w.pr && <span className="tag">#{w.pr.number} {w.pr.title}</span>}
                <small>{w.repos[0]} · {w.message} · {ago(w.date)}</small><small className="mono">{w.dir}</small></button>
              <button onClick={() => run(api.openInEditor({ dir: w.dir }))}>Abrir en {EDITOR[state.settings.editor]}</button>
            </div>)}
        </section>
      </main>
    </div>
  )
}

interface TreeNode { name: string; path: string; file?: ChangedFile; children: TreeNode[] }
/** Árbol con carpetas de un solo hijo compactadas, como IntelliJ. */
function buildTree(files: ChangedFile[]): TreeNode[] {
  const root: TreeNode = { name: '', path: '', children: [] }
  for (const f of files) {
    let at = root
    const parts = f.path.split('/')
    parts.forEach((name, i) => {
      if (i === parts.length - 1) return void at.children.push({ name, path: f.path, file: f, children: [] })
      let n = at.children.find(c => !c.file && c.name === name)
      if (!n) at.children.push(n = { name, path: parts.slice(0, i + 1).join('/'), children: [] })
      at = n
    })
  }
  const tidy = (n: TreeNode): TreeNode => {
    if (!n.file && n.children.length === 1 && !n.children[0].file) return tidy({ ...n.children[0], name: `${n.name}/${n.children[0].name}` })
    return { ...n, children: n.children.map(tidy).sort((a, b) => Number(!!a.file) - Number(!!b.file) || a.name.localeCompare(b.name)) }
  }
  return root.children.map(tidy).sort((a, b) => Number(!!a.file) - Number(!!b.file) || a.name.localeCompare(b.name))
}
const leaves = (nodes: TreeNode[]): ChangedFile[] => nodes.flatMap(n => n.file ? [n.file] : leaves(n.children))

type Scope = { kind: 'all' } | { kind: 'since' } | { kind: 'commit'; sha: string } | { kind: 'local'; dir: string }

function Review({ pr, dark, run, settings, onLink, onBack, onAgent }: { pr: PrRef; dark: boolean; run: Run; settings: Settings; onLink: () => void; onBack: () => void; onAgent: () => void }) {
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
  const [options, setOptions] = usePersisted<DiffOptions>('diff', { sideBySide: true, collapse: true, ignoreWhitespace: false, wrap: false })
  const [viewedNow, setViewedNow] = useState<Record<string, boolean>>({})
  const diff = useRef<DiffHandle>(null)
  const search = useRef<HTMLInputElement>(null)

  const refresh = useCallback(() => { void api.cached(pr).then(v => v && setView(v)) }, [pr])
  useEffect(() => {
    let live = true
    refresh()
    api.open(pr).then(v => { if (live) { setView(v); setError(null) } }, e => live && setError(errText(e)))
    const off = onEvent(e => {
      if (e.type === 'open' || prKey(e.ref) !== prKey(pr)) return
      if (e.type === 'syncError') setError(e.message); else { refresh(); setError(null) }
    })
    return () => { live = false; off() }
  }, [pr, refresh])

  const s = view?.snapshot
  // El código en pantalla no cambia solo si entra un push: se avisa y lo actualiza la persona.
  const [pinned, setPinned] = useState<{ head: string; base: string } | null>(null)
  useEffect(() => { if (s && !pinned) setPinned({ head: s.headSha, base: s.mergeBaseSha }) }, [s, pinned])
  const stale = !!s && !!pinned && s.headSha !== pinned.head

  // Lo que hay en el disco cambia mientras el agente trabaja: se vuelve a mirar cada pocos segundos.
  const [local, setLocal] = useState<LocalChanges[] | null>(null)
  const hasSnapshot = !!s
  useEffect(() => {
    if (!hasSnapshot) return
    let live = true, timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      if (!document.hidden) {
        const next = await api.local(pr).catch(() => null)
        if (live) setLocal(old => JSON.stringify(old) === JSON.stringify(next) ? old : next)
      }
      if (live) timer = setTimeout(poll, 4000)
    }
    void poll()
    return () => { live = false; clearTimeout(timer) }
  }, [pr, hasSnapshot, settings.checkouts])
  const worktree = scope.kind === 'local' ? local?.find(l => l.dir === scope.dir) : undefined

  const commit = scope.kind === 'commit' ? s?.commits.find(c => c.sha === scope.sha) : undefined
  const range = !s || !pinned ? null
    : worktree ? { base: worktree.base, head: WORKTREE + worktree.dir }
    : scope.kind === 'since' && s.lastReviewedSha ? { base: s.lastReviewedSha, head: pinned.head }
    : commit?.parent ? { base: commit.parent, head: commit.sha } : { base: pinned.base, head: pinned.head }
  const rangeKey = range ? `${range.base}..${range.head}` : ''
  useEffect(() => {
    if (!range || scope.kind === 'all' || scope.kind === 'local') return
    let live = true
    api.range(pr, range.base, range.head).then(files => live && setRanged({ key: rangeKey, files }), e => live && setError(errText(e)))
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rangeKey, scope.kind])

  const allFiles = useMemo(() => (scope.kind === 'all' ? s?.files ?? [] : scope.kind === 'local' ? worktree?.files ?? [] : ranged?.key === rangeKey ? ranged.files : [])
    .map(f => ({ ...f, viewed: viewedNow[f.path] ?? f.viewed })), [s, scope.kind, worktree, ranged, rangeKey, viewedNow])
  const tree = useMemo(() => buildTree(allFiles.filter(f => f.path.toLowerCase().includes(filter.toLowerCase()))), [allFiles, filter])
  const files = useMemo(() => leaves(tree), [tree])
  const file = allFiles.find(f => f.path === path)
  const threads = view?.threads ?? []
  const open = threads.filter(t => !t.resolved)
  const drafts = threads.filter(t => t.visibility === 'draft')
  const viewedCount = allFiles.filter(f => f.viewed).length
  // Los números de línea de un thread son los del head del PR (o de la base, del lado izquierdo).
  const sides: Side[] = useMemo(() => scope.kind === 'commit' || scope.kind === 'local' || stale ? [] : scope.kind === 'since' ? ['RIGHT'] : ['LEFT', 'RIGHT'], [scope.kind, stale])
  const fileThreads = useMemo(() => threads.filter(t => t.path === path), [view, path])

  const select = (p: string | null, at: 'first' | 'last' | Thread = 'first') => { setStartAt(at); setPath(p) }
  const move = (d: 1 | -1, at: 'first' | 'last' = 'first') => {
    const i = files.findIndex(f => f.path === path)
    const next = i < 0 ? files[d > 0 ? 0 : -1] : files[i + d]
    if (next) select(next.path, at)
    else if (d < 0 && i === 0) select(null)
  }
  const jump = (t: Thread) => {
    if (scope.kind !== 'all') setScope({ kind: 'all' })
    if (t.path === path && scope.kind === 'all') diff.current?.reveal(t); else select(t.path, t)
  }
  const setViewed = (f: ChangedFile, viewed: boolean) => {
    setViewedNow(v => ({ ...v, [f.path]: viewed }))
    run(api.setViewed(pr, f.path, viewed).then(() => api.cached(pr)).then(v => v && setView(v)).finally(() => setViewedNow(({ [f.path]: _, ...rest }) => rest)))
  }
  const openEditor = () => { if (file) run(api.openInEditor({ ref: pr, dir: worktree?.dir, path: file.path, line: diff.current?.line() })) }
  const lastThread = useRef<string | null>(null)

  const keys = useRef<(e: KeyboardEvent) => void>(() => {})
  keys.current = e => {
    if (document.querySelector('dialog[open]')) return
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') { e.preventDefault(); setTab('files'); requestAnimationFrame(() => search.current?.select()); return }
    if (e.key === 'F7') {
      e.preventDefault(); e.stopPropagation()
      if (!file || !diff.current?.step(e.shiftKey ? 'previous' : 'next')) move(e.shiftKey ? -1 : 1, e.shiftKey ? 'last' : 'first')
      return
    }
    const el = e.target as HTMLElement
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !el.closest('.monaco-editor .overflow-guard > .inputarea, .monaco-editor .ime-text-area')
    if (e.metaKey || e.ctrlKey || e.altKey || typing) return
    const act: Record<string, () => void> = {
      ']': () => move(1), '[': () => move(-1), c: () => diff.current?.comment(),
      o: openEditor,
      v: () => { if (file && scope.kind !== 'local') { setViewed(file, !file.viewed); if (!file.viewed) move(1) } },
      n: () => { const i = open.findIndex(t => t.id === lastThread.current), t = open[(i + 1) % open.length]; if (t) { lastThread.current = t.id; jump(t) } },
      u: () => setOptions({ ...options, sideBySide: !options.sideBySide }), w: () => setOptions({ ...options, ignoreWhitespace: !options.ignoreWhitespace }),
      '?': () => setHelp(true),
    }
    if (act[e.key]) { e.preventDefault(); e.stopPropagation(); act[e.key]() }
  }
  useEffect(() => { const f = (e: KeyboardEvent) => keys.current(e); addEventListener('keydown', f, true); return () => removeEventListener('keydown', f, true) }, [])

  if (!s || !range) return <div className="empty">{error ? <><p className="error">{error}</p><button onClick={onBack}>Volver</button></> : `Bajando ${prKey(pr)}…`}</div>
  const toggle = (k: keyof DiffOptions, label: string, title: string) =>
    <button className={options[k] ? 'on' : ''} aria-pressed={options[k]} title={title} onClick={() => setOptions({ ...options, [k]: !options[k] })}>{label}</button>
  return (
    <div className="review">
      <header className="bar">
        <button className="ghost" aria-label="Volver a la lista" onClick={onBack}>←</button>
        <div className="heading"><b>{s.title}</b><small>{prKey(s)} · {s.headRef} → {s.baseRef}</small></div>
        <button onClick={onAgent} title="Conectar un agente">✦ Agente{open.filter(t => t.awaitsAgent).length > 0 && <span className="count">{open.filter(t => t.awaitsAgent).length}</span>}</button>
        <button className="primary" onClick={() => setSubmitting(true)}>Enviar review{drafts.length > 0 && <span className="count">{drafts.length}</span>}</button>
      </header>
      {stale && <div className="banner">Hay commits nuevos. Para ver y agregar comentarios, actualizá el diff. <button onClick={() => setPinned({ head: s.headSha, base: s.mergeBaseSha })}>Actualizar</button></div>}
      {error && <div className="banner bad">Sync: {error}</div>}
      {view.stuck.map(o => <div className="banner bad" key={o.id}>{o.kind === 'comment' ? `No se envió: “${o.body.slice(0, 60)}”` : 'No se pudo cambiar el estado de un thread'} ({o.error}) <button onClick={() => run(api.retry(pr, o.id))}>Reintentar</button> <button onClick={() => run(api.discard(pr, o.id))}>Descartar</button></div>)}
      <div className="body">
        <aside>
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={tab === 'files'} onClick={() => setTab('files')}>Archivos <span className="dim">{scope.kind === 'local' ? allFiles.length : `${viewedCount}/${allFiles.length}`}</span></button>
            <button role="tab" aria-selected={tab === 'threads'} onClick={() => setTab('threads')}>Comentarios <span className="dim">{open.length}</span></button>
          </div>
          {tab === 'files' ? <>
            <div className="pad">
              <select aria-label="Qué cambios ver" value={scope.kind === 'commit' ? scope.sha : scope.kind === 'local' ? WORKTREE + scope.dir : scope.kind} onChange={e => { const v = e.target.value; setPath(null); setScope(v === 'all' || v === 'since' ? { kind: v } : v.startsWith(WORKTREE) ? { kind: 'local', dir: v.slice(WORKTREE.length) } : { kind: 'commit', sha: v }) }}>
                <option value="all">Todos los cambios</option>
                <option value="since" disabled={!s.lastReviewedSha || s.lastReviewedSha === pinned?.head}>Desde tu último review{s.lastReviewedSha === pinned?.head ? ' (nada nuevo)' : ''}</option>
                {!!local?.length && <optgroup label="En tu disco, sin pushear">{local.map(l => <option key={l.dir} value={WORKTREE + l.dir}>{l.branch ?? 'HEAD suelto'} ({n(l.files.length, 'archivo', 'archivos')}) · {l.dir.split('/').at(-1)}</option>)}</optgroup>}
                <optgroup label="Un commit">{s.commits.filter(c => c.parent).toReversed().map(c => <option key={c.sha} value={c.sha}>{c.sha.slice(0, 7)} {c.message}</option>)}</optgroup>
              </select>
              {hasSnapshot && local === null && !settings.checkouts[repoKey(pr).toLowerCase()] && <button onClick={onLink}>Vincular tu repo local…</button>}
              <input ref={search} aria-label="Filtrar archivos" placeholder={`Filtrar archivos (${mod}P)`} value={filter} onChange={e => setFilter(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && files[0]) select(files[0].path); if (e.key === 'Escape') { setFilter(''); e.currentTarget.blur() } }} />
              {scope.kind !== 'local' && <div className="progress" title={`${viewedCount} de ${allFiles.length} vistos`}><i style={{ width: `${allFiles.length ? viewedCount / allFiles.length * 100 : 0}%` }} /></div>}
            </div>
            <div className="tree">
              <button className={`node overview ${path === null ? 'sel' : ''}`} onClick={() => select(null)}>Resumen del PR</button>
              {scope.kind !== 'all' && scope.kind !== 'local' && ranged?.key !== rangeKey && <div className="dim none">Comparando…</div>}
              {scope.kind === 'local' && !allFiles.length && <div className="dim none">No hay cambios sin pushear acá.</div>}
              <Tree readOnly={scope.kind === 'local'} nodes={tree} depth={0} selected={path} threads={open} onSelect={p => select(p)} onViewed={setViewed} />
            </div>
          </> : <div className="tree">
            {!threads.length && <div className="dim none">Todavía no hay comentarios. Pasá el mouse por el margen del diff, o apretá C.</div>}
            {[...open, ...threads.filter(t => t.resolved)].map(t => <button key={t.id} className={`thread-row ${t.resolved ? 'done' : ''}`} onClick={() => jump(t)}>
              <span className="where">{t.path.split('/').at(-1)}:{t.line ?? 'outdated'}{t.visibility === 'local' && <span className="tag local">local</span>}{t.visibility === 'draft' && <span className="tag draft">draft</span>}
                {t.resolved ? <span className="tag">resuelto</span> : t.awaitsAgent ? <span className="tag wait">espera al agente</span> : t.comments.at(-1)?.author.kind === 'agent' && <span className="tag agent">✦ respondió</span>}</span>
              <span className="snippet">{t.comments.at(-1)?.author.name}: {t.comments.at(-1)?.body.slice(0, 120)}</span></button>)}
          </div>}
        </aside>
        <main>
          {file ? <>
            <div className="toolbar">
              <button title="Cambio anterior (⇧F7)" aria-label="Cambio anterior" onClick={() => { if (!diff.current?.step('previous')) move(-1, 'last') }}>↑</button>
              <button title="Cambio siguiente (F7)" aria-label="Cambio siguiente" onClick={() => { if (!diff.current?.step('next')) move(1) }}>↓</button>
              <span className="path" title={file.path}>{file.oldPath !== file.path && <span className="dim">{file.oldPath} → </span>}{file.path}</span>
              <span><i className="add">+{file.additions}</i> <i className="del">−{file.deletions}</i></span>
              <span className="end seg">{toggle('sideBySide', 'Lado a lado', 'Lado a lado o unificado (U)')}{toggle('collapse', 'Colapsar', 'Esconder lo que no cambió')}{toggle('ignoreWhitespace', 'Ignorar espacios', 'Ignorar cambios de espacios (W)')}{toggle('wrap', 'Wrap', 'Cortar líneas largas')}</span>
              {settings.checkouts[repoKey(pr).toLowerCase()] && <button title={`Abrir en ${EDITOR[settings.editor]} (O)`} onClick={openEditor}>{EDITOR[settings.editor]}</button>}
              {scope.kind !== 'local' && <label title="Marca y pasa al siguiente (V)"><input type="checkbox" checked={file.viewed} onChange={e => setViewed(file, e.target.checked)} /> Visto</label>}
            </div>
            <DiffView ref={diff} pr={pr} file={file} prFile={s.files.find(f => f.path === file.path)} base={range.base} head={range.head} commentSides={sides} threads={fileThreads} options={options} dark={dark} startAt={startAt} run={run} />
          </> : <Overview view={view} pr={pr} run={run} onStart={() => move(1)} />}
        </main>
      </div>
      {submitting && <SubmitDialog drafts={drafts} own={s.author === s.viewer} viewed={s.files.filter(f => viewedNow[f.path] ?? f.viewed).length} total={s.files.length} onClose={() => setSubmitting(false)}
        submit={(event, body) => api.submitReview(pr, event, body, pinned!.head)} />}
      {help && <Dialog title="Atajos" onClose={() => setHelp(false)}><dl className="keys">{([['F7 / ⇧F7', 'Cambio siguiente / anterior (pasa de archivo al llegar al final)'], ['] / [', 'Archivo siguiente / anterior'], ['C', 'Comentar la línea o la selección'],
        ['N', 'Próximo comentario abierto'], ['V', 'Marcar visto y seguir'], ['U', 'Lado a lado / unificado'], ['W', 'Ignorar espacios'], ['O', 'Abrir en el editor, en esa línea'], [`${mod}P`, 'Buscar archivo'], [`${mod}↵`, 'Agregar al review'], [`${mod}⇧↵`, 'Comentar solo para el agente']] as const)
        .map(([k, d]) => <div key={k}><dt><kbd>{k}</kbd></dt><dd>{d}</dd></div>)}</dl></Dialog>}
    </div>
  )
}

function Tree({ readOnly, nodes, depth, selected, threads, onSelect, onViewed }: { readOnly: boolean; nodes: TreeNode[]; depth: number; selected: string | null; threads: Thread[]; onSelect: (p: string) => void; onViewed: (f: ChangedFile, v: boolean) => void }) {
  const [closed, setClosed] = useState<Record<string, boolean>>({})
  return nodes.map(n => {
    const pad = { paddingLeft: 10 + depth * 14 }
    if (!n.file) return <div key={n.path}>
      <button className="node dir" style={pad} aria-expanded={!closed[n.path]} onClick={() => setClosed({ ...closed, [n.path]: !closed[n.path] })}>{closed[n.path] ? '▸' : '▾'} {n.name}</button>
      {!closed[n.path] && <Tree readOnly={readOnly} nodes={n.children} depth={depth + 1} selected={selected} threads={threads} onSelect={onSelect} onViewed={onViewed} />}</div>
    const f = n.file, count = threads.filter(t => t.path === f.path).length
    return <div key={n.path} className={`node file ${f.status} ${selected === f.path ? 'sel' : ''} ${f.viewed ? 'viewed' : ''}`} style={pad} ref={el => { if (selected === f.path) el?.scrollIntoView({ block: 'nearest' }) }}>
      {!readOnly && <input type="checkbox" aria-label={`Visto: ${f.path}`} checked={f.viewed} onChange={e => onViewed(f, e.target.checked)} />}
      <button title={f.path} onClick={() => onSelect(f.path)}>{n.name}</button>
      {count > 0 && <span className="count">{count}</span>}
    </div>
  })
}

const REVIEW_STATE: Record<string, string> = { APPROVED: 'aprobó', CHANGES_REQUESTED: 'pidió cambios', COMMENTED: 'comentó', DISMISSED: 'review descartado' }
function Overview({ view: { snapshot: s, threads }, pr, run, onStart }: { view: PrView; pr: PrRef; run: Run; onStart: () => void }) {
  const failed = s.checkRuns.filter(c => /FAIL|ERROR|TIMED|CANCEL|ACTION/.test(c.status))
  const pending = s.checkRuns.filter(c => /PENDING|QUEUED|PROGRESS|EXPECTED|WAITING/.test(c.status))
  return (
    <div className="overview-page">
      <div className="facts">
        <span>{s.author}</span><span><i className="add">+{s.additions}</i> <i className="del">−{s.deletions}</i> en {n(s.files.length, 'archivo', 'archivos')}</span><span>{n(s.commits.length, 'commit', 'commits')}</span>
        {s.reviewDecision && <span className={`tag ${s.reviewDecision}`}>{DECISION[s.reviewDecision]}</span>}
        <span>{n(threads.filter(t => !t.resolved).length, 'comentario abierto', 'comentarios abiertos')}</span>
        <button className="ghost end" onClick={() => run(api.openExternal(s.url))}>Ver en GitHub</button><button className="primary" onClick={onStart}>Empezar review (F7)</button>
      </div>
      {s.checkRuns.length > 0 && <details className="checks" open={failed.length > 0}><summary>{failed.length ? `✕ ${failed.length} checks fallaron` : pending.length ? `● ${pending.length} checks corriendo` : `✓ ${s.checkRuns.length} checks pasaron`}</summary>
        {[...failed, ...pending, ...s.checkRuns.filter(c => !failed.includes(c) && !pending.includes(c))].map((c, i) => <button key={i} className="ghost" disabled={!c.url} onClick={() => run(api.openExternal(c.url!))}>{failed.includes(c) ? '✕' : pending.includes(c) ? '●' : '✓'} {c.name}</button>)}</details>}
      <article>{s.body ? <Markdown text={s.body} /> : <p className="dim">Sin descripción.</p>}</article>
      {s.timeline.map(t => <article key={t.id}><div className="meta"><b>{t.author}</b> <span className={`tag ${t.state ?? ''}`}>{t.kind === 'review' ? REVIEW_STATE[t.state ?? ''] : 'comentó'}</span> <span className="dim">{ago(t.createdAt)}</span></div>{t.body && <Markdown text={t.body} />}</article>)}
      <Editor draftKey={`pr:${prKey(pr)}`} autoFocus={false} placeholder="Comentar en el PR" actions={[{ label: 'Comentar', primary: true, run: body => run(api.comment(pr, body)) }]} />
    </div>
  )
}

function SubmitDialog({ drafts, own, viewed, total, submit, onClose }: { drafts: Thread[]; own: boolean; viewed: number; total: number; submit: (e: ReviewEvent, body: string) => Promise<void>; onClose: () => void }) {
  const [event, setEvent] = useState<ReviewEvent>('COMMENT')
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fromAgent = drafts.filter(t => t.comments[0].author.kind === 'agent').length
  const go = () => { setBusy(true); setError(''); submit(event, body).then(onClose, e => { setError(errText(e)); setBusy(false) }) }
  return (
    <Dialog title="Enviar review" onClose={onClose}>
      <p className="dim">{n(drafts.length, 'comentario', 'comentarios')} en draft{fromAgent > 0 && ` (${fromAgent} propuestos por un agente)`} · {viewed} de {total} archivos vistos</p>
      <textarea autoFocus rows={5} aria-label="Resumen del review" placeholder="Resumen (opcional)" value={body} onChange={e => setBody(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) go() }} />
      <div className="choices">{([['COMMENT', 'Comentar'], ['APPROVE', 'Aprobar'], ['REQUEST_CHANGES', 'Pedir cambios']] as const).map(([v, label]) =>
        <label key={v}><input type="radio" name="event" disabled={own && v !== 'COMMENT'} checked={event === v} onChange={() => setEvent(v)} /> {label}</label>)}</div>
      {own && <p className="dim">Es tu propio PR: GitHub solo deja comentar.</p>}
      {error && <div className="error">{error}</div>}
      <div className="row"><button className="primary" disabled={busy || (event !== 'APPROVE' && !body.trim() && !drafts.length)} onClick={go}>{busy ? 'Enviando…' : 'Enviar'}</button><button onClick={onClose}>Cancelar</button></div>
    </Dialog>
  )
}

function AgentDialog({ settings, save, onClose }: { settings: Settings; save: (p: Partial<Settings>) => void; onClose: () => void }) {
  const [setup, setSetup] = useState<AgentSetup | null>(null)
  useEffect(() => { void api.agentSetup().then(setSetup) }, [])
  const line = (label: string, text: string) => <div className="snippet-box"><span>{label}</span><pre>{text}</pre><button onClick={() => void navigator.clipboard.writeText(text)}>Copiar</button></div>
  return (
    <Dialog title="Conectar un agente" onClose={onClose}>
      <p>El agente lee y responde tus comentarios desde el disco. No necesita token ni habla con GitHub: de eso se encarga la app.</p>
      {setup && <>{line('Claude Code', setup.claude)}{line('Codex', setup.codex)}{line('Otro cliente MCP', setup.json)}{line('CLI', setup.cli)}</>}
      <p className="dim">Después, parado en el branch del PR: “respondé los comentarios de review en Cotejo”.</p>
      <label className="check-line"><input type="checkbox" checked={settings.agentReplies === 'approve'} onChange={e => save({ agentReplies: e.target.checked ? 'approve' : 'auto' })} />
        <span>Pedirme OK antes de publicar lo que responde un agente<small>Si está apagado, las respuestas en threads públicos salen solas a GitHub, con tu usuario y marcadas como de un agente.</small></span></label>
      <div className="row"><button className="primary" onClick={onClose}>Listo</button></div>
    </Dialog>
  )
}

function SettingsDialog({ state, save, onLink, onState, onClose }: { state: AppState; onLink: () => void; save: (p: Partial<Settings>) => void; onState: (s: AppState) => void; onClose: () => void }) {
  const [repos, setRepos] = useState(state.settings.repos.join('\n'))
  const list = repos.split(/\s+/).filter(Boolean)
  const bad = list.filter(r => !parseRepoRef(r))
  return (
    <Dialog title="Ajustes" onClose={onClose}>
      <label className="field">Repos para seguir (owner/repo, o servidor/owner/repo; uno por línea)<textarea rows={4} value={repos} onChange={e => setRepos(e.target.value)} /></label>
      {bad.length > 0 && <div className="error">Formato inválido: {bad.join(', ')}</div>}
      <label className="field">Tema<select value={state.settings.theme} onChange={e => save({ theme: e.target.value as Settings['theme'] })}><option value="system">El del sistema</option><option value="light">Claro</option><option value="dark">Oscuro</option></select></label>
      <label className="field">Editor<select value={state.settings.editor} onChange={e => save({ editor: e.target.value as Settings['editor'] })}>{Object.entries(EDITOR).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
      <h3>Repos en tu disco</h3>
      {Object.entries(state.settings.checkouts).map(([key, dir]) => <div className="line" key={key}><span>{key}<small className="mono">{dir}</small></span><button className="link end" onClick={() => save({ checkouts: Object.fromEntries(Object.entries(state.settings.checkouts).filter(([k]) => k !== key)) })}>Desvincular</button></div>)}
      <button onClick={onLink}>Elegir carpeta…</button>
      <h3>Cuentas</h3>
      {state.accounts.filter(a => a.source || a.host).map(a => <div className="line" key={a.host ?? ''}><span>{a.host ?? DOTCOM}<small>{a.viewer ? `${a.viewer} · ${{ env: 'COTEJO_TOKEN', saved: 'token en el Keychain', gh: 'sesión de gh' }[a.source!]}` : a.error ?? 'Sin conectar'}</small></span>
        {(a.source === 'saved' || state.settings.hosts.includes(a.host ?? '')) && <button className="link end" onClick={() => void api.logout(a.host).then(onState)}>Quitar</button>}</div>)}
      <details><summary>Agregar un servidor o cambiar un token</summary><ConnectForm onState={onState} /></details>
      <div className="row"><button className="primary" disabled={bad.length > 0} onClick={() => { save({ repos: list }); onClose() }}>Guardar</button><button onClick={onClose}>Cancelar</button></div>
    </Dialog>
  )
}

document.documentElement.classList.toggle('mac', isMac)
createRoot(document.getElementById('root')!).render(<App />)
