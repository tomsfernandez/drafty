import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { Checkout, findCheckouts, GitHub, matchRemote, parsePrRef, parseRemotes, prKey, refFromPath, resolvePr, Store, Syncer } from '../dist/core.mjs'
import { startFakeGitHub } from './fake-github.mjs'

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'drafty-')))
const pr = { owner: 'acme', repo: 'shop', number: 7 }
const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...a], { cwd, encoding: 'utf8' }).trim()
const commit = (dir, files, msg) => {
  for (const [p, text] of Object.entries(files)) text === null ? rmSync(join(dir, p)) : writeFileSync(join(dir, p), text)
  g(dir, 'add', '-A'); g(dir, 'commit', '-qm', msg); return g(dir, 'rev-parse', 'HEAD')
}

/** Un "GitHub" en disco, y un clon parado en feature que todavía no tiene el último push. */
function repos() {
  const root = tmp(), origin = join(root, 'acme', 'shop'), clone = join(root, 'code', 'shop')
  mkdirSync(origin, { recursive: true }); mkdirSync(join(root, 'code'))
  g(origin, 'init', '-q', '-b', 'main'); g(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  const base = commit(origin, { 'a.ts': 'one\ntwo\n', 'old name.ts': 'x1\nx2\nx3\nx4\n', 'ñandú.ts': 'a\n' }, 'base')
  g(origin, 'checkout', '-qb', 'feature')
  const first = commit(origin, { 'a.ts': 'one\nTWO\n' }, 'primero')
  // Un "ssh" que corre el comando acá mismo, configurado como quien usa otra clave para el trabajo.
  const ssh = join(root, 'ssh'); writeFileSync(ssh, '#!/bin/sh\nfor last; do :; done\neval "$last"\n', { mode: 0o755 })
  g(root, '-c', `core.sshCommand=${ssh}`, 'clone', '-q', '-b', 'feature', `ssh://git@github.com${origin}`, clone)
  g(clone, 'config', 'core.sshCommand', ssh)
  const head = commit(origin, { 'a.ts': 'one\nTWO\nthree\n' }, 'segundo')
  return { root, origin, clone, base, first, head }
}

test('remotos: ssh, https, puertos, alias y on-prem', () => {
  const line = u => parseRemotes(`origin\t${u} (fetch)\norigin\t${u} (push)\n`)[0]
  const dotcom = { name: 'origin', owner: 'acme', repo: 'shop' }
  for (const u of ['git@github.com:acme/shop.git', 'https://github.com/acme/shop', 'https://tom:x@github.com/acme/shop.git', 'ssh://git@ssh.github.com:443/acme/shop.git']) assert.deepEqual(line(u), dotcom, u)
  assert.deepEqual(line('git@ghe.corp.com:acme/shop.git'), { ...dotcom, host: 'ghe.corp.com' })
  assert.deepEqual(line('ssh://git@ghe.corp.com:2222/acme/shop.git'), { ...dotcom, host: 'ghe.corp.com' })
  assert.deepEqual(line('https://ghe.corp.com:8443/acme/shop.git'), { ...dotcom, host: 'ghe.corp.com:8443' })
  assert.ok(matchRemote([line('git@trabajo:acme/shop.git')], pr), 'alias de ssh')
  assert.ok(!matchRemote([line('git@ghe.corp.com:acme/shop.git')], pr), 'mismo nombre en otro servidor')
})

test('refs con servidor propio', () => {
  const ghe = { host: 'ghe.corp.com:8443', ...pr }
  assert.deepEqual(parsePrRef('https://GHE.corp.com:8443/acme/shop/pull/7/files#x'), ghe)
  assert.deepEqual(parsePrRef(prKey(ghe)), ghe)
  assert.deepEqual(parsePrRef('https://github.com/acme/shop/pull/7'), pr)
  const store = new Store('/r')
  for (const r of [pr, ghe]) assert.deepEqual(refFromPath(store.prDir(r).split('/prs/')[1].split('/').concat('ops', 'x')), { ref: r, rest: ['ops', 'x'] })
})

test('GitHub Enterprise: mismo flujo, otro API, y no se mezcla con github.com', async t => {
  const gh = await startFakeGitHub({ files: [{ path: 'a.ts', before: 'one\n', after: 'two\n', patch: '@@ -1 +1 @@\n-one\n+two' }] })
  t.after(gh.close)
  process.env.DRAFTY_ENDPOINTS = JSON.stringify({ 'ghe.corp.com': gh.url }); t.after(() => delete process.env.DRAFTY_ENDPOINTS)
  const root = tmp(), store = new Store(root), ref = { host: 'ghe.corp.com', ...pr }
  const syncer = new Syncer(store, r => { assert.equal(r.host, 'ghe.corp.com'); return new GitHub('x', r.host) })
  await syncer.sync(ref)
  assert.ok(gh.db.paths.every(p => p.startsWith('/api/v3/')))
  assert.equal(store.snapshot(pr), null); assert.equal(store.listPrs()[0].host, 'ghe.corp.com')
  const id = store.addThread(ref, { path: 'a.ts', side: 'RIGHT', line: 1, body: 'hola', mode: 'now' }, { kind: 'user', name: 'tom' })
  const cli = (...a) => execFileSync(resolve('bin/drafty'), ['--pr', 'ghe.corp.com/acme/shop#7', ...a], { env: { ...process.env, DRAFTY_HOME: root }, encoding: 'utf8' })
  cli('reply', id, 'listo')
  await syncer.sync(ref)
  assert.equal(gh.db.threads[0].list.length, 2)
})

test('encuentra los repos de una carpeta', async () => {
  const dir = tmp()
  for (const [d, url] of [['work/shop', 'git@ghe.corp.com:Acme/Shop.git'], ['oss/lib', 'https://github.com/o/lib'], ['node_modules/x', 'https://github.com/no/no']]) {
    mkdirSync(join(dir, d), { recursive: true }); g(join(dir, d), 'init', '-q'); g(join(dir, d), 'remote', 'add', 'origin', url)
  }
  assert.deepEqual(await findCheckouts(dir), { 'ghe.corp.com/acme/shop': join(dir, 'work/shop'), 'o/lib': join(dir, 'oss/lib') })
})

test('trae los commits que faltan sin tocar branch, refs ni working tree', async () => {
  const { clone, head, base } = repos()
  writeFileSync(join(clone, 'a.ts'), 'sin guardar\n')
  const state = () => [g(clone, 'for-each-ref'), g(clone, 'status', '--porcelain'), g(clone, 'rev-parse', 'HEAD')]
  const before = state(), c = new Checkout(clone)
  const [a, b] = await Promise.all([c.ensure(pr, head), c.ensure(pr, head)])
  assert.ok(a && b)
  assert.equal(await c.content(head, 'a.ts'), 'one\nTWO\nthree\n')
  assert.equal(await c.content(head, 'no-existe.ts'), '')
  assert.equal(await c.content(base, 'ñandú.ts'), 'a\n')
  assert.equal(await c.ensure(pr, '9'.repeat(40)), false)
  assert.deepEqual(state(), before)
})

test('cambios locales: atrasado, sin commitear, nuevos, renombrados y con commits propios', async () => {
  const { clone, first, head } = repos(), c = new Checkout(clone)
  let [l] = await c.localChanges(pr, 'feature', head)
  assert.equal(l.base, first, 'falta el pull: no se muestran los commits del PR al revés'); assert.deepEqual(l.files, [])
  g(clone, 'pull', '-q')
  g(clone, 'mv', 'old name.ts', 'new name.ts')
  writeFileSync(join(clone, 'a.ts'), 'one\nTWO\n3\n'); writeFileSync(join(clone, 'nuevo.ts'), 'x\ny\n'); rmSync(join(clone, 'ñandú.ts'))
  ;[l] = await c.localChanges(pr, 'feature', head)
  assert.equal(l.base, head)
  assert.deepEqual(l.files.map(f => [f.status, f.oldPath, f.path, f.additions, f.deletions]), [
    ['modified', 'a.ts', 'a.ts', 1, 1], ['renamed', 'old name.ts', 'new name.ts', 0, 0], ['removed', 'ñandú.ts', 'ñandú.ts', 0, 1], ['added', 'nuevo.ts', 'nuevo.ts', 2, 0]])
  g(clone, 'add', '-A'); g(clone, 'commit', '-qm', 'fix')
  assert.equal((await c.localChanges(pr, 'feature', head))[0].files.length, 4, 'un commit sin pushear también cuenta')
})

test('lista los worktrees y relaciona el del agente aunque use otro branch', async () => {
  const { root, clone, head } = repos(), c = new Checkout(clone)
  g(clone, 'pull', '-q')
  const agent = join(root, 'code', 'agente'), other = join(root, 'code', 'otro')
  g(clone, 'worktree', 'add', '-q', '-b', 'claude/fix', agent); g(clone, 'worktree', 'add', '-q', '--detach', other, 'origin/main')
  writeFileSync(join(agent, 'a.ts'), 'arreglado\n'); writeFileSync(join(agent, 'b.ts'), '')
  const list = await c.worktrees()
  assert.deepEqual(list.map(w => [w.dir, w.branch, w.main, w.dirty]), [[clone, 'feature', true, 0], [agent, 'claude/fix', false, 2], [other, null, false, 0]])
  assert.equal(list[0].message, 'segundo')
  assert.deepEqual((await c.localChanges(pr, 'feature', head)).map(l => [l.dir, l.files.length]), [[clone, 0], [agent, 2]])
  const store = new Store(tmp())
  store.saveSnapshot({ ...pr, title: '', headRef: 'feature', headSha: head, state: 'OPEN', updatedAt: '', aliases: {}, threads: [], files: [] })
  assert.equal(resolvePr(store, clone).number, 7); assert.equal(resolvePr(store, agent).number, 7)
  assert.throws(() => resolvePr(store, other), /Ningún PR/)
  rmSync(other, { recursive: true })
  assert.equal((await c.worktrees()).length, 2, 'uno borrado a mano no aparece')
})

test('con repo vinculado el código sale del disco y no del API', async t => {
  const { clone, base, first, head } = repos()
  const gh = await startFakeGitHub({ files: [{ path: 'a.ts', before: 'API', after: 'API', patch: '@@ -1,2 +1,3 @@' }] })
  t.after(gh.close)
  Object.assign(gh.db, { base, head })
  const store = new Store(tmp())
  let c = new Checkout(clone)
  const syncer = new Syncer(store, () => new GitHub('x', undefined), () => c)
  process.env.DRAFTY_API = gh.url; t.after(() => delete process.env.DRAFTY_API)
  await syncer.sync(pr)
  gh.db.paths.length = 0
  assert.equal(await syncer.content(pr, head, 'a.ts'), 'one\nTWO\nthree\n')
  assert.deepEqual((await syncer.range(pr, first, head)).map(f => [f.path, f.additions]), [['a.ts', 1]])
  assert.deepEqual(gh.db.paths, [])
  c = new Checkout(tmp()) // vinculado a algo que no sirve: cae al API
  assert.equal(await syncer.content(pr, base, 'a.ts'), 'API')
})
