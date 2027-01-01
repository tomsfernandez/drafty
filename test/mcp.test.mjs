// El servidor MCP contra el cliente oficial, sobre archivos escritos a mano: el formato en disco es parte del contrato.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const snapshot = {
  owner: 'acme',
  repo: 'shop',
  number: 7,
  title: 'Un PR',
  headRef: 'feature',
  headSha: '1'.repeat(40),
  author: 'ana',
  isDraft: false,
  updatedAt: '2026-01-01T00:00:00Z',
  state: 'OPEN',
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  reviewDecision: null,
  checks: null,
  comments: 0,
  id: 'PR_1',
  url: '',
  body: '',
  viewer: 'tom',
  baseRef: 'main',
  headOwner: 'acme',
  baseSha: '2'.repeat(40),
  mergeBaseSha: '2'.repeat(40),
  lastReviewedSha: null,
  hasRemotePendingReview: false,
  commits: [],
  timeline: [],
  checkRuns: [],
  threads: [],
  aliases: {},
  syncedAt: '',
  files: [
    {
      path: 'src/a.ts',
      oldPath: 'src/a.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch: '@@ -1,3 +1,3 @@',
      viewed: false,
    },
  ],
}

test('MCP: detecta el PR por branch, espera un comentario, responde y propone', async t => {
  const root = mkdtempSync(join(tmpdir(), 'drafty-')),
    dir = join(root, 'prs/acme/shop/7'),
    repo = mkdtempSync(join(tmpdir(), 'repo-'))
  mkdirSync(join(dir, 'ops'), { recursive: true })
  writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(snapshot))
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ context: { 'acme/shop': ['docs/spec.md'] } }))
  const git = (...a) => execFileSync('git', a, { cwd: repo })
  git('init', '-q', '-b', 'feature')
  git('remote', 'add', 'origin', 'git@github.com:acme/shop.git')
  writeFileSync(join(repo, 'x'), '')
  git('add', '.')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x')

  const client = new Client({ name: 'claude-code', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: resolve('src-tauri/target/debug/drafty'),
      args: ['mcp'],
      cwd: repo,
      env: { ...process.env, DRAFTY_HOME: root },
    }),
  )
  t.after(() => client.close())
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args })
    assert.ok(!r.isError, r.content[0].text)
    return JSON.parse(r.content[0].text)
  }
  assert.match(client.getInstructions(), /third_party/)
  assert.equal((await client.listTools()).tools.length, 6)

  const waiting = call('wait_for_comments', { timeout_seconds: 10 })
  assert.deepEqual((await call('list_comments')).threads, [], 'esperar no frena al resto')
  const op = {
    id: 'op_1',
    createdAt: '2026-01-01T00:00:00.000Z',
    author: { kind: 'user', name: 'tom' },
    status: 'local',
    kind: 'thread',
    threadId: 't_1',
    path: 'src/a.ts',
    side: 'RIGHT',
    line: 2,
    startLine: null,
    body: 'renombralo',
    sha: snapshot.headSha,
  }
  writeFileSync(join(dir, 'ops/op_1.json'), JSON.stringify(op))
  const { threads } = await waiting
  assert.deepEqual(
    [threads[0].thread, threads[0].comments[0].role, threads[0].comments[0].body],
    ['t_1', 'reviewer', 'renombralo'],
  )
  await call('reply_comment', { thread: 't_1', body: 'ok' })
  assert.deepEqual((await call('list_comments')).threads, [])
  await call('propose_comment', { file: 'src/a.ts', line: 3, body: 'falta un test' })
  const saved = readdirSync(join(dir, 'ops')).map(f => JSON.parse(readFileSync(join(dir, 'ops', f))))
  assert.deepEqual(
    saved
      .filter(o => o.author.kind === 'agent')
      .map(o => [o.author.name, o.kind, o.status])
      .sort(),
    [
      ['claude-code', 'reply', 'local'],
      ['claude-code', 'thread', 'held'],
    ],
  )
  assert.deepEqual((await call('project_context')).documents, [{ source: 'docs/spec.md', path: null }])

  const bad = await client.callTool({ name: 'reply_comment', arguments: { thread: 't_nope', body: 'x' } })
  assert.ok(bad.isError)
  assert.match(bad.content[0].text, /No such thread/)
  const stop = new AbortController(),
    cancelled = client.callTool({ name: 'wait_for_comments', arguments: { timeout_seconds: 60 } }, undefined, {
      signal: stop.signal,
    })
  stop.abort()
  await assert.rejects(cancelled)
  await assert.rejects(client.request({ method: 'nope' }, { parse: x => x }))
})
