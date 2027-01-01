import { mkdirSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, Notification, shell } from 'electron'
import { watch } from 'chokidar'
import { GitHub, GitHubError } from '../core/github.ts'
import { Checkout, findCheckouts } from '../core/checkout.ts'
import { refFromPath, Store } from '../core/store.ts'
import { Syncer } from '../core/sync.ts'
import { DOTCOM, isHost, normalizeHost, parseRepoRef, prKey, repoKey, type Author, type Op, type PrListItem, type PrRef, type RepoRef } from '../core/types.ts'
import { WORKTREE, type Account, type Api, type AppEvent, type AppState, type InboxGroup, type PrView } from './api.ts'
import { findToken, forgetToken, ghHosts, saveToken } from './auth.ts'

const POLL_MS = 45_000
const store = new Store()
mkdirSync(join(store.root, 'prs'), { recursive: true, mode: 0o700 })

interface Session { account: Account; gh: GitHub | null }
const sessions = new Map<string | undefined, Session>()
/** Lo último que trajo el inbox, para saber qué PR es cada worktree. */
let inboxItems: PrListItem[] = []
let win: BrowserWindow | null = null
let active: PrRef | null = null

function githubFor(host?: string): GitHub {
  const gh = sessions.get(host)?.gh
  if (!gh) throw new Error(`Falta conectar ${host ?? DOTCOM}. Agregalo en Ajustes.`)
  return gh
}
const checkouts = new Map<string, Checkout>()
function checkoutFor(r: RepoRef): Checkout | null {
  const dir = store.settings().checkouts[repoKey(r).toLowerCase()]
  if (!dir) return null
  if (!checkouts.has(dir)) checkouts.set(dir, new Checkout(dir))
  return checkouts.get(dir)!
}
const syncer = new Syncer(store, r => githubFor(r.host), checkoutFor)
const me = (r: PrRef): Author => ({ kind: 'user', name: sessions.get(r.host)?.account.viewer ?? store.snapshot(r)?.viewer ?? 'yo' })
const emit = (e: AppEvent) => win?.webContents.send('event', e)
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

// El fetch de Chromium usa los certificados y el proxy del sistema: con un GitHub on-prem suele hacer falta.
const systemFetch = ((url: string, init?: RequestInit) => net.fetch(url, init)) as typeof fetch
const newGitHub = (token: string, host?: string) => new GitHub(token, host, systemFetch)
const state = (): AppState => ({ accounts: [...sessions.values()].map(s => s.account), settings: store.settings() })

async function connectHost(host?: string) {
  const found = await findToken(app.getPath('userData'), host)
  const gh = found && newGitHub(found.token, host)
  const account: Account = { ...(host ? { host } : {}), viewer: null, error: null, source: found?.source ?? null, usable: !!gh }
  if (gh) {
    try { account.viewer = await gh.viewer() } catch (e) {
      account.error = message(e)
      account.usable = !(e instanceof GitHubError && e.status === 401) // sin red igual se puede leer lo que ya está
    }
  }
  sessions.set(host, { account, gh: account.usable ? gh : null })
}
async function connect(): Promise<AppState> {
  const hosts = [undefined, ...new Set([...store.settings().hosts, ...ghHosts()])]
  for (const h of hosts) if (!sessions.has(h)) sessions.set(h, { account: { ...(h ? { host: h } : {}), viewer: null, error: null, source: null, usable: false }, gh: null })
  await Promise.all(hosts.map(connectHost))
  return state()
}

function view(ref: PrRef): PrView | null {
  const snapshot = store.snapshot(ref)
  if (!snapshot) return null
  const ops = store.ops(ref)
  return { snapshot, threads: store.threads(ref, snapshot, ops), stuck: ops.filter(o => o.status === 'failed' && (o.kind === 'comment' || o.kind === 'resolve')) }
}

async function sync(ref: PrRef) {
  await syncer.sync(ref)
  emit({ type: 'pr', ref })
  syncer.cacheThreadFiles(ref).catch(() => {}) // solo contexto para el agente
}
/** Escribe en disco y deja que la red vaya por atrás. */
function changed(ref: PrRef) {
  emit({ type: 'pr', ref })
  if (!sessions.get(ref.host)?.gh) return
  syncer.flush(ref).then(() => syncer.cacheThreadFiles(ref))
    .catch(e => emit({ type: 'syncError', ref, message: message(e) }))
    .finally(() => emit({ type: 'pr', ref }))
}

const api: Api = {
  state: async () => ([...sessions.values()].some(s => s.account.viewer) ? state() : connect()),
  login: async (rawHost, token) => {
    const host = normalizeHost(rawHost)
    if (host && !isHost(host)) throw new Error('Ese servidor no es válido. Poné solo el nombre, por ejemplo github.miempresa.com')
    const known = host ? [...new Set([...store.settings().hosts, host])] : store.settings().hosts
    if (token.trim()) {
      await newGitHub(token.trim(), host).viewer() // valida antes de guardar
      saveToken(app.getPath('userData'), host, token.trim())
    }
    await connectHost(host)
    const { account } = sessions.get(host)!
    if (!account.viewer) {
      if (host && !store.settings().hosts.includes(host)) sessions.delete(host)
      throw new Error(account.error ?? `No encontré una sesión de gh para ${host ?? DOTCOM}. Corré \`gh auth login --hostname ${host ?? DOTCOM}\` o pegá un token.`)
    }
    store.saveSettings({ hosts: known })
    return state()
  },
  logout: async host => {
    forgetToken(app.getPath('userData'), host)
    store.saveSettings({ hosts: store.settings().hosts.filter(h => h !== host) })
    sessions.delete(host)
    return connect()
  },
  saveSettings: async patch => {
    const s = store.saveSettings(patch)
    nativeTheme.themeSource = s.theme
    return s
  },
  inbox: async () => {
    const live = [...sessions.values()].filter(s => s.gh)
    const items: PrListItem[] = []
    let waiting = 0
    const perHost = await Promise.all(live.map(async ({ gh, account }) => {
      const where = live.length > 1 ? ` · ${account.host ?? DOTCOM}` : ''
      const group = async (title: string, q: string): Promise<InboxGroup> => {
        try { return { title, items: await gh!.search(`is:pr archived:false sort:updated-desc ${q}`) } } catch (e) { return { title, items: [], error: message(e) } }
      }
      const repos = store.settings().repos.map(parseRepoRef).filter((r): r is RepoRef => !!r && r.host === account.host)
      const groups = await Promise.all([
        group(`Esperan tu review${where}`, 'is:open review-requested:@me'),
        group(`Tus PRs${where}`, 'is:open author:@me'),
        group(`Ya revisaste${where}`, 'is:open reviewed-by:@me -author:@me'),
        ...repos.map(r => group(repoKey(r), `is:open repo:${r.owner}/${r.repo}`)),
      ])
      waiting += groups[0].items.length
      items.push(...groups.flatMap(g => g.items))
      return groups
    }))
    inboxItems = items
    app.setBadgeCount(waiting)
    return perHost.flat()
  },
  linkFolder: async () => {
    const picked = await dialog.showOpenDialog(win!, { title: 'Elegí un repo, o la carpeta donde tenés tus repos', properties: ['openDirectory'] })
    if (picked.canceled || !picked.filePaths[0]) return null
    const found = await findCheckouts(picked.filePaths[0])
    return { settings: store.saveSettings({ checkouts: { ...store.settings().checkouts, ...found } }), found: Object.keys(found) }
  },
  worktrees: async () => {
    const dirs = Map.groupBy(Object.entries(store.settings().checkouts), ([, dir]) => dir)
    const prs: PrListItem[] = [...inboxItems, ...store.listPrs()]
    const all = await Promise.all([...dirs].map(async ([, entries]) => {
      const repos = entries.map(([key]) => key)
      const checkout = checkoutFor(parseRepoRef(repos[0])!)!
      const mine = <T extends PrListItem>(all: T[]) => all.filter(p => p.state === 'OPEN' && repos.includes(repoKey(p).toLowerCase()))
      return Promise.all((await checkout.worktrees().catch(() => [])).map(async w => {
        let pr: PrListItem | null = mine(prs).find(p => p.headRef === w.branch) ?? null
        // El branch de un agente que salió del PR también es de ese PR.
        for (const p of pr ? [] : mine(prs)) if (await checkout.isAncestor(p.headSha, w.head)) { pr = p; break }
        return { ...w, repos, pr }
      }))
    }))
    return all.flat().sort((a, b) => b.date.localeCompare(a.date))
  },
  findPr: async (repos, branch) => {
    const found = await Promise.all(repos.map(parseRepoRef).filter(r => r !== null && !!sessions.get(r.host)?.gh).map(r =>
      githubFor(r!.host).search(`is:pr repo:${r!.owner}/${r!.repo} head:"${branch.replace(/"/g, '')}" sort:updated-desc`)))
    const hits = found.flat().filter(p => p.headRef === branch)
    return hits.find(p => p.state === 'OPEN') ?? hits[0] ?? null
  },
  local: async ref => {
    const c = checkoutFor(ref), s = store.snapshot(ref)
    return c && s ? c.localChanges(ref, s.headRef, s.headSha) : null
  },
  openInEditor: async ({ ref, dir, path, line }) => {
    if (!dir && ref) {
      const c = checkoutFor(ref), branch = store.snapshot(ref)?.headRef
      if (!c) throw new Error('Ese repo no está vinculado a una carpeta')
      dir = (await c.worktrees()).find(w => w.branch === branch)?.dir ?? c.dir
    }
    if (!dir || !isAbsolute(dir) || path?.split('/').includes('..')) throw new Error('Path inválido')
    const file = path ? join(dir, path) : dir
    const { editor } = store.settings()
    await shell.openExternal(editor === 'idea' ? `idea://open?file=${encodeURIComponent(file)}${line ? `&line=${line}` : ''}`
      : `${editor}://file${encodeURI(file)}${line ? `:${line}` : ''}`)
      .catch(() => { throw new Error('No pude abrir el editor. Fijate en Ajustes cuál está elegido.') })
  },
  cached: async ref => { active = ref; return view(ref) },
  open: async ref => { active = ref; await sync(ref); return view(ref)! },
  leave: async () => { active = null },
  range: (ref, base, head) => syncer.range(ref, base, head),
  file: async (ref, base, head, f) => {
    if (head.startsWith(WORKTREE)) {
      const dir = head.slice(WORKTREE.length), c = checkoutFor(ref)
      if (!c || !(await c.worktrees()).some(w => w.dir === dir)) throw new Error('Ese worktree ya no existe')
      const [original, disk] = await Promise.all([f.status === 'added' ? '' : syncer.content(ref, base, f.oldPath), f.status === 'removed' ? '' : c.readWorktree(dir, f.path)])
      const binary = original.includes('\0') || disk.includes('\0')
      // autocrlf: git guarda LF aunque en el disco haya CRLF.
      return binary ? { original: '', modified: '', binary } : { original, modified: original && !original.includes('\r\n') ? disk.replaceAll('\r\n', '\n') : disk, binary }
    }
    const [original, modified] = await Promise.all([
      f.status === 'added' ? '' : syncer.content(ref, base, f.oldPath),
      f.status === 'removed' ? '' : syncer.content(ref, head, f.path),
    ])
    const binary = original.includes('\0') || modified.includes('\0')
    return binary ? { original: '', modified: '', binary } : { original, modified, binary }
  },
  addThread: async (ref, t) => { const id = store.addThread(ref, t, me(ref)); changed(ref); return id },
  reply: async (ref, id, body) => { store.reply(ref, id, body, me(ref)); changed(ref) },
  resolve: async (ref, id, resolved) => { store.resolve(ref, id, resolved, me(ref)); changed(ref) },
  comment: async (ref, body) => { store.addComment(ref, body, me(ref)); changed(ref) },
  editOp: async (ref, id, patch) => { store.editOp(ref, id, patch); changed(ref) },
  discard: async (ref, id) => { store.discard(ref, id); changed(ref) },
  retry: async (ref, id) => { await syncer.retry(ref, id); emit({ type: 'pr', ref }) },
  submitReview: async (ref, event, body, sha) => { await syncer.submitReview(ref, event, body, sha); emit({ type: 'pr', ref }) },
  setViewed: async (ref, path, viewed) => { await syncer.setViewed(ref, path, viewed) },
  agentSetup: async () => {
    const cli = app.isPackaged ? join(process.resourcesPath, 'app', 'bin', 'drafty') : join(app.getAppPath(), 'bin', 'drafty')
    const q = `'${cli.replace(/'/g, `'\\''`)}'`
    return {
      cli: `ln -s ${q} /usr/local/bin/drafty`, claude: `claude mcp add --scope user drafty -- ${q} mcp`, codex: `codex mcp add drafty -- ${q} mcp`,
      json: JSON.stringify({ mcpServers: { drafty: { command: cli, args: ['mcp'] } } }, null, 2), folder: join(store.root, 'prs'),
    }
  },
  openExternal: async url => { if (/^https?:\/\//i.test(url)) await shell.openExternal(url) },
}
ipcMain.handle('call', async (e, method: string, args: unknown[]) => {
  if (e.senderFrame !== win?.webContents.mainFrame || !Object.hasOwn(api, method)) throw new Error('Llamada no permitida')
  try {
    return { ok: await (api[method as keyof Api] as (...a: unknown[]) => Promise<unknown>)(...args) }
  } catch (err) { return { error: message(err) } }
})

/** Lo que un agente escribe con la CLI o el MCP entra por acá. */
function watchAgents() {
  const base = join(store.root, 'prs')
  const onFile = (added: boolean) => (file: string) => {
    const parsed = refFromPath(relative(base, file).split(sep))
    if (!parsed) return
    const { ref, rest: [dir, name] } = parsed
    if (dir !== 'ops' || !name?.endsWith('.json')) return
    emit({ type: 'pr', ref })
    const op = store.ops(ref).find((o: Op) => `${o.id}.json` === name)
    if (!op || op.author.kind !== 'agent') return
    // Con error ya anotado espera al próximo poll; si no, cada reintento dispararía otro.
    if (op.status === 'queued' && !op.error) changed(ref)
    if (added && op.kind !== 'resolve' && !win?.isFocused() && Notification.isSupported()) {
      const note = new Notification({ title: `${op.author.name} · ${prKey(ref)}`, body: op.body.slice(0, 180) })
      note.on('click', () => { win?.show(); emit({ type: 'open', ref }) })
      note.show()
    }
  }
  watch(base, { ignoreInitial: true, ignored: p => p.endsWith('.tmp') }).on('add', onFile(true)).on('change', onFile(false))
}

setInterval(() => {
  for (const pr of store.listPrs()) {
    if (!sessions.get(pr.host)?.gh) continue
    const isActive = active && prKey(active) === prKey(pr)
    if (isActive || store.ops(pr).some(o => o.status === 'queued')) sync(pr).catch(e => emit({ type: 'syncError', ref: pr, message: message(e) }))
  }
}, POLL_MS)

function createWindow() {
  win = new BrowserWindow({
    width: 1480, height: 940, minWidth: 900, minHeight: 560, title: 'Drafty',
    titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 14 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#ffffff',
    webPreferences: { preload: join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  win.webContents.setWindowOpenHandler(({ url }) => { void api.openExternal(url); return { action: 'deny' } })
  win.webContents.on('will-navigate', (e, url) => { e.preventDefault(); void api.openExternal(url) })
  win.on('closed', () => { win = null; active = null })
  void win.loadFile(join(__dirname, 'renderer', 'index.html'))
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => { win?.show(); win?.focus() })
  void app.whenReady().then(() => {
    nativeTheme.themeSource = store.settings().theme
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }]))
    createWindow()
    watchAgents()
    app.on('activate', () => { if (!win) createWindow() })
  })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
}
