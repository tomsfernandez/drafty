// GitHub de mentira para tests y demo. Las queries se validan y ejecutan contra el schema oficial de GitHub.
import { createServer } from 'node:http'
import { schema as octokit } from '@octokit/graphql-schema'
import { buildSchema, graphql } from 'graphql'

const schema = buildSchema(octokit.idl, { assumeValid: true })
const conn = nodes => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null } })
const user = login => ({ __typename: 'User', login })

export async function startFakeGitHub({
  files,
  title = 'Un PR',
  body = '',
  headRef = 'feature',
  author = 'ana',
  viewer = 'tom',
  timeline = [],
}) {
  // files: [{ path, before, after, patch, status }]
  const db = {
    viewer,
    head: 'h'.padEnd(40, '1'),
    prevHead: 'p'.padEnd(40, '3'),
    base: 'b'.padEnd(40, '2'),
    prevFiles: {},
    paths: [],
    threads: [],
    reviews: [],
    comments: timeline,
    viewed: new Set(),
    log: [],
    fail: null,
    n: 0,
    lastReviewed: null,
    commits: null,
    searches: [],
    sso: false,
    token: null,
  }
  const id = kind => `${kind}_${++db.n}`
  const now = () => new Date().toISOString()
  const addThread = (t, reviewId, login = viewer) => {
    const thread = {
      id: id('PRRT'),
      path: t.path,
      diffSide: t.side ?? 'RIGHT',
      line: t.line,
      startLine: t.startLine ?? null,
      originalLine: t.line,
      isResolved: false,
      isOutdated: false,
      list: [],
      comments: () => conn(thread.list),
    }
    thread.list.push(comment(t.body, reviewId, login))
    db.threads.push(thread)
    return thread
  }
  const comment = (text, reviewId, login = viewer) => ({
    id: id('PRRC'),
    body: text,
    createdAt: now(),
    state: 'SUBMITTED',
    viewerDidAuthor: login === viewer,
    author: user(login),
    pullRequestReview: { id: reviewId ?? id('PRR') },
  })
  const stat = f => ({
    additions: (f.patch.match(/^\+/gm) ?? []).length,
    deletions: (f.patch.match(/^-/gm) ?? []).length,
  })
  const total = k => files.reduce((n, f) => n + stat(f)[k], 0)
  const rollup = {
    state: 'SUCCESS',
    contexts: conn([
      {
        __typename: 'CheckRun',
        name: 'test',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        detailsUrl: 'https://example.com/ci',
      },
      { __typename: 'StatusContext', context: 'lint', state: 'SUCCESS', targetUrl: null },
    ]),
  }
  const commits = () =>
    (
      db.commits ?? [
        [db.prevHead, db.base, 'Primera versión'],
        [db.head, db.prevHead, 'Cambios del review'],
      ]
    ).map(([oid, parent, messageHeadline]) => ({
      commit: {
        oid,
        messageHeadline,
        committedDate: now(),
        author: { name: author },
        parents: conn([{ oid: parent }]),
        statusCheckRollup: rollup,
      },
    }))
  const pr = () => ({
    __typename: 'PullRequest',
    id: 'PR_1',
    number: 7,
    url: 'https://github.com/acme/shop/pull/7',
    title,
    body,
    isDraft: false,
    state: 'OPEN',
    createdAt: now(),
    updatedAt: now(),
    additions: total('additions'),
    deletions: total('deletions'),
    changedFiles: files.length,
    reviewDecision: 'REVIEW_REQUIRED',
    totalCommentsCount: db.threads.length,
    author: user(author),
    repository: { name: 'shop', owner: user('acme') },
    headRepositoryOwner: user('acme'),
    baseRefName: 'main',
    headRefName: headRef,
    baseRefOid: db.base,
    headRefOid: db.head,
    viewerLatestReview: db.lastReviewed && { state: 'COMMENTED', commit: { oid: db.lastReviewed } },
    reviews: a => conn(a.states ? [] : db.reviews),
    comments: conn(db.comments),
    commits: a => conn(commits().slice(-(a.last ?? 100))),
    reviewThreads: conn(db.threads),
    files: conn(files.map(f => ({ path: f.path, viewerViewedState: db.viewed.has(f.path) ? 'VIEWED' : 'UNVIEWED' }))),
  })
  const repo = (owner, name, open = 0, isPrivate = true) => ({
    __typename: 'Repository',
    name,
    isPrivate,
    pushedAt: new Date(Date.now() - 36e5 * (open ? 1 : 60)).toISOString(),
    owner: user(owner),
    pullRequests: conn(Array(open).fill({})),
  })
  const repos = [repo('acme', 'shop', 1), repo('acme', 'website'), repo('tom', 'dotfiles', 0, false)]
  const search = a => {
    db.searches.push(a.query)
    if (a.type === 'REPOSITORY')
      return {
        nodes: [...repos, repo('oss', 'shop-kit', 12, false)].filter(r =>
          r.name.includes(a.query.replace(/\S+:\S+/g, '').trim()),
        ),
      }
    const hit = /repo:/.test(a.query)
      ? /repo:acme\/shop /.test(a.query) && !/is:(merged|closed)|nothing/.test(a.query)
      : !/author:@me/.test(a.query.replace('-author:@me', ''))
    return { issueCount: hit ? 1 : 0, nodes: hit ? [pr()] : [] }
  }
  const root = {
    // Un Error en la lista es lo que deja una organización que exige SSO: un hueco y un mensaje.
    viewer: {
      ...user(viewer),
      repositories: () =>
        conn(db.sso ? [...repos, new Error('Resource protected by organization SAML enforcement')] : repos),
    },
    search,
    repository: { pullRequest: pr },
    node: pr,
    addPullRequestReview: ({ input: i }) => {
      for (const t of i.threads ?? [])
        if (!files.some(f => f.path === t.path)) throw new Error('Path could not be resolved')
      const review = {
        id: id('PRR'),
        state: { COMMENT: 'COMMENTED', APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED' }[i.event],
        body: i.body ?? '',
        createdAt: now(),
        author: user(viewer),
      }
      db.reviews.push(review)
      db.lastReviewed = i.commitOID
      for (const t of i.threads ?? []) addThread(t, review.id)
      return { pullRequestReview: review }
    },
    addPullRequestReviewThreadReply: ({ input: i }) => {
      const c = comment(i.body)
      db.threads.find(t => t.id === i.pullRequestReviewThreadId).list.push(c)
      return { comment: c }
    },
    resolveReviewThread: ({ input: i }) => {
      const t = db.threads.find(t => t.id === i.threadId)
      t.isResolved = true
      return { thread: t }
    },
    unresolveReviewThread: ({ input: i }) => {
      const t = db.threads.find(t => t.id === i.threadId)
      t.isResolved = false
      return { thread: t }
    },
    addComment: ({ input: i }) => {
      const c = { id: id('IC'), body: i.body, createdAt: now(), author: user(viewer) }
      db.comments.push(c)
      return { commentEdge: { node: c } }
    },
    markFileAsViewed: ({ input: i }) => {
      db.viewed.add(i.path)
      return {}
    },
    unmarkFileAsViewed: ({ input: i }) => {
      db.viewed.delete(i.path)
      return {}
    },
  }
  const restFile = f => ({ filename: f.path, status: f.status ?? 'modified', patch: f.patch, ...stat(f) })
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const url = new URL(req.url, 'http://x'),
      send = (status, x) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(typeof x === 'string' ? x : JSON.stringify(x))
      }
    if (db.token && req.headers.authorization !== `Bearer ${db.token}`) return send(401, { message: 'Bad credentials' })
    if (/^(\/api)?\/graphql$/.test(url.pathname)) {
      const { query, variables } = JSON.parse(raw),
        name = query.match(/\) \{ (\w+)/)?.[1] ?? 'viewer'
      db.log.push(query.startsWith('mutation') ? name : 'query')
      if (db.fail && db.fail.match === name) {
        const f = db.fail
        if (!f.sticky) db.fail = null
        if (f.applied) await graphql({ schema, source: query, rootValue: root, variableValues: variables })
        if (f.drop) return req.socket.destroy()
        return send(f.status, { message: f.message })
      }
      const out = await graphql({ schema, source: query, rootValue: root, variableValues: variables })
      if (out.errors && !db.quiet) console.error(out.errors.map(e => e.message))
      return send(200, out)
    }
    db.log.push('rest')
    db.paths.push(url.pathname)
    const compared = url.pathname.match(/\/compare\/(\w+)\.\.\.(\w+)$/)
    const content = url.pathname.match(/\/contents\/(.+)$/)
    if (/\/pulls\/7\/files$/.test(url.pathname)) return send(200, files.map(restFile))
    if (compared) {
      return send(200, {
        merge_base_commit: { sha: compared[1] },
        files: files.filter(f => compared[1] !== db.prevHead || f.path in db.prevFiles).map(restFile),
      })
    }
    if (/\/commits$/.test(url.pathname)) {
      const path = url.searchParams.get('path')
      const touched = [files.some(f => f.path === path) && db.prevHead, path in db.prevFiles && db.head]
      return send(
        200,
        touched
          .filter(Boolean)
          .toReversed()
          .map(sha => ({ sha })),
      )
    }
    if (content) {
      const f = files.find(f => f.path === decodeURIComponent(content[1])),
        ref = url.searchParams.get('ref')
      const text = ref === db.base ? f?.before : ref === db.prevHead ? (db.prevFiles[f?.path] ?? f?.after) : f?.after
      return text === undefined ? send(404, { message: 'Not Found' }) : send(200, text)
    }
    send(404, { message: 'Not Found' })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    db,
    addThread,
    comment,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}
