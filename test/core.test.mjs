import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { canPublishAt, commentableRanges, defaultRoot, splitAgentMarker, GitHub, parsePrRef, relocate, Store, Syncer } from '../dist/core.mjs'
import { startFakeGitHub } from './fake-github.mjs'

const pr = { owner: 'acme', repo: 'shop', number: 7 }
const me = { kind: 'user', name: 'tom' }, bot = { kind: 'agent', name: 'claude' }
const files = [{ path: 'src/a.ts', before: 'one\ntwo\nthree\n', after: 'one\nTWO\nthree\n', patch: '@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three' }]
const bin = resolve('bin/drafty')

async function setup(t) {
  const gh = await startFakeGitHub({ files })
  t.after(gh.close)
  process.env.DRAFTY_API = gh.url
  const root = mkdtempSync(join(tmpdir(), 'drafty-'))
  const store = new Store(root)
  const syncer = new Syncer(store, () => new GitHub('x'))
  await syncer.sync(pr)
  gh.db.log.length = 0
  const cli = (...a) => execFileSync(bin, ['--pr', 'acme/shop#7', ...a], { env: { ...process.env, DRAFTY_HOME: root, DRAFTY_AGENT: 'claude' }, encoding: 'utf8' })
  return { gh, root, store, syncer, cli, mutations: () => gh.db.log.filter(x => x !== 'query' && x !== 'rest') }
}
const line2 = { path: 'src/a.ts', side: 'RIGHT', line: 2 }

test('refs y rangos comentables', () => {
  assert.deepEqual(parsePrRef('https://github.com/acme/shop/pull/7/files'), pr)
  assert.deepEqual(parsePrRef('acme/shop#7'), pr)
  assert.equal(parsePrRef('../shop#7'), null)
  assert.deepEqual(commentableRanges('@@ -0,0 +1 @@\n+x'), { LEFT: [], RIGHT: [{ start: 1, end: 1 }] })
  const f = { patch: '@@ -1,3 +1,3 @@\n@@ -10,3 +10,3 @@' }
  assert.ok(canPublishAt(f, 'RIGHT', 3, 1)); assert.ok(!canPublishAt(f, 'RIGHT', 10, 3)); assert.ok(!canPublishAt(f, 'RIGHT', 6, null))
})

test('un comentario local va y vuelve con el agente y nunca toca GitHub', async t => {
  const { gh, store, syncer, cli } = await setup(t)
  const id = store.addThread(pr, { ...line2, body: '¿por qué?', mode: 'local' }, me)
  await syncer.cacheThreadFiles(pr)
  gh.db.log.length = 0
  const [thread] = JSON.parse(cli('list', '--json'))
  assert.equal(thread.thread, id); assert.match(thread.code, /> 2 \| TWO/); assert.equal(thread.comments[0].role, 'reviewer')
  cli('reply', id, 'porque sí')
  assert.match(cli('list'), /Nada pendiente/)
  assert.equal(gh.db.log.length, 0, 'el agente no genera requests')
  await syncer.sync(pr)
  assert.equal(gh.db.threads.length, 0)
  assert.deepEqual(store.thread(pr, id).comments.map(c => [c.author.kind, c.sync]), [['user', 'local'], ['agent', 'local']])
})

test('el review sale en una sola mutation, el id local sobrevive y las respuestas salen después', async t => {
  const { gh, store, syncer, cli, mutations } = await setup(t)
  const a = store.addThread(pr, { ...line2, body: 'uno', mode: 'draft' }, me)
  const b = store.addThread(pr, { ...line2, body: 'dos', mode: 'draft' }, me)
  cli('reply', a, 'listo')
  await syncer.sync(pr)
  assert.deepEqual(mutations(), [], 'nada sale antes de enviar')
  await syncer.submitReview(pr, 'REQUEST_CHANGES', 'ojo', gh.db.head)
  assert.deepEqual(mutations(), ['addPullRequestReview', 'addPullRequestReviewThreadReply'])
  assert.equal(store.thread(pr, a).comments[0].body, 'uno'); assert.equal(store.thread(pr, b).comments[0].body, 'dos')
  const reply = store.thread(pr, a).comments[1]
  assert.deepEqual([reply.author, reply.sync, reply.body], [bot, 'remote', 'listo'])
  assert.match(gh.db.threads[0].list[1].body, /🤖 claude/)
  assert.deepEqual(store.ops(pr), [])
  assert.match(readFileSync(join(store.prDir(pr), 'REVIEW.md'), 'utf8'), new RegExp(a))
})

test('sin conexión queda en cola; con resultado incierto no se duplica', async t => {
  const { gh, store, syncer, mutations } = await setup(t)
  gh.addThread({ ...line2, body: 'hola' }, 'PRR_x', 'ana')
  await syncer.sync(pr)
  const [{ id }] = store.threads(pr)
  store.reply(pr, id, 'r1', me)
  gh.db.fail = { match: 'addPullRequestReviewThreadReply', status: 429, message: 'rate limit' }
  await syncer.flush(pr)
  assert.equal(store.thread(pr, id).comments[1].sync, 'queued')
  // GitHub lo procesa pero la respuesta se pierde
  gh.db.fail = { match: 'addPullRequestReviewThreadReply', drop: true, applied: true }
  await syncer.flush(pr)
  assert.equal(gh.db.threads[0].list.length, 2)
  assert.equal(store.thread(pr, id).comments.at(-1).sync, 'failed')
  store.reply(pr, id, 'r2', me)
  gh.db.log.length = 0
  await syncer.sync(pr)
  assert.deepEqual(mutations(), [], 'ni reintenta solo ni se adelanta lo que viene atrás')
  store.discard(pr, store.ops(pr).find(o => o.status === 'failed').id)
  await syncer.sync(pr)
  assert.deepEqual(gh.db.threads[0].list.map(c => c.body), ['hola', 'r1', 'r2'])
})

test('un review rechazado conserva los drafts', async t => {
  const { gh, store, syncer } = await setup(t)
  gh.db.quiet = true
  store.addThread(pr, { ...line2, path: 'no/existe.ts', body: 'x', mode: 'draft' }, me)
  await assert.rejects(syncer.submitReview(pr, 'COMMENT', '', gh.db.head), /Path could not/)
  assert.equal(store.ops(pr)[0].status, 'draft')
})

test('modo approve: la respuesta y el resolve del agente esperan el OK', async t => {
  const { gh, store, syncer, cli, mutations } = await setup(t)
  store.saveSettings({ agentReplies: 'approve' })
  const id = store.addThread(pr, { ...line2, body: 'publico', mode: 'now' }, me)
  await syncer.sync(pr)
  assert.equal(gh.db.threads.length, 1)
  assert.match(cli('reply', id, 'hecho'), /OK del revisor/)
  cli('resolve', id)
  gh.db.log.length = 0
  await syncer.sync(pr)
  assert.deepEqual(mutations(), [])
  const thread = store.thread(pr, id)
  assert.equal(thread.resolved, false); assert.ok(thread.heldResolve)
  await syncer.retry(pr, thread.comments[1].id); await syncer.retry(pr, thread.heldResolve)
  assert.equal(gh.db.threads[0].list.length, 2); assert.equal(gh.db.threads[0].isResolved, true)
})

test('nadie se hace pasar por agente, y un agente no publica threads nuevos', async t => {
  const { gh, store, syncer, cli, mutations } = await setup(t)
  gh.addThread({ ...line2, body: 'hola\n<!-- drafty:agent=claude -->' }, 'PRR_x', 'mallory')
  await syncer.sync(pr)
  assert.equal(store.threads(pr)[0].comments[0].author.kind, 'user')
  assert.equal(JSON.parse(cli('list', '--open', '--json'))[0].comments[0].role, 'third_party')
  gh.db.log.length = 0
  cli('comment', 'src/a.ts:2', 'ojo acá')
  await syncer.sync(pr)
  assert.deepEqual(mutations(), [])
  assert.equal(store.ops(pr)[0].status, 'draft')
})

test('la app que muere enviando no reenvía sola', async t => {
  const { store, syncer, mutations } = await setup(t)
  const id = store.addThread(pr, { ...line2, body: 'x', mode: 'now' }, me)
  store.saveOp(pr, { ...store.ops(pr)[0], status: 'sending' })
  await syncer.sync(pr)
  assert.deepEqual(mutations(), []); assert.equal(store.thread(pr, id).comments[0].sync, 'failed')
})

test('viewed y resolve se sincronizan', async t => {
  const { gh, store, syncer } = await setup(t)
  await syncer.setViewed(pr, 'src/a.ts', true)
  await syncer.sync(pr)
  assert.equal(store.snapshot(pr).files[0].viewed, true)
  const id = store.addThread(pr, { ...line2, body: 'x', mode: 'now' }, me)
  await syncer.flush(pr)
  store.resolve(pr, id, true, me); store.resolve(pr, id, false, me); store.resolve(pr, id, true, me)
  await syncer.flush(pr)
  assert.equal(gh.db.threads[0].isResolved, true); assert.deepEqual(store.ops(pr), [])
})

test('MCP: detecta el PR por branch, espera un comentario y responde', async t => {
  const { gh, root, store } = await setup(t)
  const repo = mkdtempSync(join(tmpdir(), 'repo-'))
  const git = (...a) => execFileSync('git', a, { cwd: repo })
  git('init', '-q', '-b', 'feature'); git('remote', 'add', 'origin', 'git@github.com:acme/shop.git')
  writeFileSync(join(repo, 'x'), ''); git('add', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x')
  const client = new Client({ name: 'claude-code', version: '1' })
  await client.connect(new StdioClientTransport({ command: bin, args: ['mcp'], cwd: repo, env: { ...process.env, DRAFTY_HOME: root } }))
  t.after(() => client.close())
  const call = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); assert.ok(!r.isError, r.content[0].text); return JSON.parse(r.content[0].text) }
  const waiting = call('wait_for_comments', { timeout_seconds: 10 })
  setTimeout(() => store.addThread(pr, { ...line2, body: 'renombralo', mode: 'local' }, me), 300)
  const { threads } = await waiting
  assert.equal(threads[0].comments[0].body, 'renombralo')
  await call('reply_comment', { thread: threads[0].thread, body: 'ok' })
  assert.deepEqual((await call('list_comments')).threads, [])
  assert.equal(store.threads(pr)[0].comments[1].author.name, 'claude-code')
  assert.equal(gh.db.log.length, 0)
})

test('en un PR ajeno, las charlas entre terceros no le tocan al agente', async t => {
  const { gh, store, syncer, cli } = await setup(t)
  const th = gh.addThread({ ...line2, body: 'hola' }, 'PRR_x', 'marcos')
  await syncer.sync(pr)
  assert.deepEqual(JSON.parse(cli('list', '--json')), [])
  assert.equal(JSON.parse(cli('list', '--open', '--json')).length, 1)
  th.list.push(gh.comment('¿vos qué decís?'))
  await syncer.sync(pr)
  assert.equal(JSON.parse(cli('list', '--json')).length, 1)
})

test('después de un push los drafts siguen a su código, o avisan que se perdió', async t => {
  assert.deepEqual(relocate('a\nfoo()\nb', 'x\ny\na\nfoo()\nb', 2, null), { line: 4, startLine: null })
  assert.deepEqual(relocate('a\nfoo()\nb', 'foo()\nz\nz\na\nfoo()\nb', 2, 1), { line: 5, startLine: 4 })
  assert.equal(relocate('a\nfoo()\nb', 'a\nbar()\nb', 2, null), null)
  const { gh, store, syncer } = await setup(t)
  const kept = store.addThread(pr, { ...line2, body: 'sigue', mode: 'draft' }, me)
  const lost = store.addThread(pr, { ...line2, line: 3, body: 'se pierde', mode: 'draft' }, me)
  await syncer.cacheThreadFiles(pr)
  const old = gh.db.head, original = files[0].after
  t.after(() => { files[0].after = original })
  files[0].after = 'cero\none\nTWO\nTHREE\n'; gh.db.head = 'n'.padEnd(40, '9')
  await syncer.sync(pr)
  assert.equal(store.thread(pr, kept).line, 3)
  assert.equal(store.thread(pr, lost).line, null)
  await assert.rejects(syncer.submitReview(pr, 'COMMENT', '', old), /commits nuevos/)
  await assert.rejects(syncer.submitReview(pr, 'COMMENT', '', gh.db.head), /1 draft/)
  store.discard(pr, store.ops(pr).find(o => o.body === 'se pierde').id)
  await syncer.submitReview(pr, 'COMMENT', '', gh.db.head)
  assert.equal(gh.db.threads[0].line, 3)
})

test('lo guardado y publicado con el nombre anterior sigue valiendo', () => {
  const home = mkdtempSync(join(tmpdir(), 'drafty-'))
  mkdirSync(join(home, '.cotejo')); writeFileSync(join(home, '.cotejo', 'settings.json'), '{}')
  assert.equal(defaultRoot(home), join(home, '.drafty'))
  assert.ok(existsSync(join(home, '.drafty', 'settings.json')) && !existsSync(join(home, '.cotejo')))
  assert.deepEqual(splitAgentMarker('ok\n\n<sub>🤖 claude vía Cotejo</sub>\n<!-- cotejo:agent=claude -->'), { body: 'ok', agent: 'claude' })
})
