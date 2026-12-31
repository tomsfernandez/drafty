import { mkdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { app, BrowserWindow, ipcMain, Menu, nativeTheme, Notification, shell } from 'electron'
import { watch } from 'chokidar'
import { GitHub } from '../core/github.ts'
import { Store } from '../core/store.ts'
import { Syncer } from '../core/sync.ts'
import { prKey, type Author, type Op, type PrRef } from '../core/types.ts'
import type { Api, AppEvent, AppState, InboxGroup, PrView } from './api.ts'
import { findToken, forgetToken, saveToken } from './auth.ts'

const POLL_MS = 45_000
const store = new Store()
mkdirSync(join(store.root, 'prs'), { recursive: true, mode: 0o700 })

let github: GitHub | null = null
let session: Pick<AppState, 'viewer' | 'authError' | 'tokenSource'> = { viewer: null, authError: null, tokenSource: null }
let win: BrowserWindow | null = null
let active: PrRef | null = null

const syncer = new Syncer(store, () => {
  if (!github) throw new Error('Falta conectar GitHub')
  return github
})
const me = (): Author => ({ kind: 'user', name: session.viewer ?? 'yo' })
const emit = (e: AppEvent) => win?.webContents.send('event', e)
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

async function connect(): Promise<AppState> {
  const found = await findToken(app.getPath('userData'))
  github = found && new GitHub(found.token)
  session = { viewer: null, authError: null, tokenSource: found?.source ?? null }
  if (github) {
    try { session.viewer = await github.viewer() } catch (e) { session.authError = message(e) }
  }
  return { ...session, settings: store.settings() }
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
  if (!github) return
  syncer.flush(ref).then(() => syncer.cacheThreadFiles(ref))
    .catch(e => emit({ type: 'syncError', ref, message: message(e) }))
    .finally(() => emit({ type: 'pr', ref }))
}

const api: Api = {
  state: async () => (session.viewer ? { ...session, settings: store.settings() } : connect()),
  login: async token => {
    const viewer = await new GitHub(token.trim()).viewer() // valida antes de guardar
    saveToken(app.getPath('userData'), token.trim())
    return { ...(await connect()), viewer }
  },
  logout: async () => { forgetToken(app.getPath('userData')); return connect() },
  saveSettings: async patch => {
    const s = store.saveSettings(patch)
    nativeTheme.themeSource = s.theme
    return s
  },
  inbox: async () => {
    const gh = github
    if (!gh) return []
    const group = async (title: string, q: string): Promise<InboxGroup> => {
      try { return { title, items: await gh.search(`is:pr archived:false sort:updated-desc ${q}`) } } catch (e) { return { title, items: [], error: message(e) } }
    }
    const groups = await Promise.all([
      group('Esperan tu review', 'is:open review-requested:@me'),
      group('Tus PRs', 'is:open author:@me'),
      group('Ya revisaste', 'is:open reviewed-by:@me -author:@me'),
      ...store.settings().repos.map(r => group(r, `is:open repo:${r}`)),
    ])
    app.setBadgeCount(groups[0].items.length)
    return groups
  },
  cached: async ref => { active = ref; return view(ref) },
  open: async ref => { active = ref; await sync(ref); return view(ref)! },
  leave: async () => { active = null },
  range: (ref, base, head) => syncer.range(ref, base, head),
  file: async (ref, base, head, f) => {
    const [original, modified] = await Promise.all([
      f.status === 'added' ? '' : syncer.content(ref, base, f.oldPath),
      f.status === 'removed' ? '' : syncer.content(ref, head, f.path),
    ])
    const binary = original.includes('\0') || modified.includes('\0')
    return binary ? { original: '', modified: '', binary } : { original, modified, binary }
  },
  addThread: async (ref, t) => { const id = store.addThread(ref, t, me()); changed(ref); return id },
  reply: async (ref, id, body) => { store.reply(ref, id, body, me()); changed(ref) },
  resolve: async (ref, id, resolved) => { store.resolve(ref, id, resolved, me()); changed(ref) },
  comment: async (ref, body) => { store.addComment(ref, body, me()); changed(ref) },
  editOp: async (ref, id, patch) => { store.editOp(ref, id, patch); changed(ref) },
  discard: async (ref, id) => { store.discard(ref, id); changed(ref) },
  retry: async (ref, id) => { await syncer.retry(ref, id); emit({ type: 'pr', ref }) },
  submitReview: async (ref, event, body, sha) => { await syncer.submitReview(ref, event, body, sha); emit({ type: 'pr', ref }) },
  setViewed: async (ref, path, viewed) => { await syncer.setViewed(ref, path, viewed) },
  agentSetup: async () => {
    const cli = app.isPackaged ? join(process.resourcesPath, 'app', 'bin', 'cotejo') : join(app.getAppPath(), 'bin', 'cotejo')
    const q = `'${cli.replace(/'/g, `'\\''`)}'`
    return {
      cli: `ln -s ${q} /usr/local/bin/cotejo`, claude: `claude mcp add --scope user cotejo -- ${q} mcp`, codex: `codex mcp add cotejo -- ${q} mcp`,
      json: JSON.stringify({ mcpServers: { cotejo: { command: cli, args: ['mcp'] } } }, null, 2), folder: join(store.root, 'prs'),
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
    const [owner, repo, n, dir, name] = relative(base, file).split(sep)
    if (dir !== 'ops' || !name?.endsWith('.json')) return
    const ref = { owner, repo, number: Number(n) }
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
  if (!github) return
  for (const pr of store.listPrs()) {
    const isActive = active && prKey(active) === prKey(pr)
    if (isActive || store.ops(pr).some(o => o.status === 'queued')) sync(pr).catch(e => emit({ type: 'syncError', ref: pr, message: message(e) }))
  }
}, POLL_MS)

function createWindow() {
  win = new BrowserWindow({
    width: 1480, height: 940, minWidth: 900, minHeight: 560, title: 'Cotejo',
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
