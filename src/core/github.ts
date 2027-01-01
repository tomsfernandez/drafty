import { prKey, type ChangedFile, type Check, type PrListItem, type PrRef, type RepoRef, type RemoteThread, type Side, type Snapshot } from './types.ts'

/** notSent: seguro que GitHub no lo procesó, así que se puede reintentar sin duplicar. */
export class GitHubError extends Error {
  readonly notSent: boolean
  readonly status: number
  constructor(message: string, opts: { notSent?: boolean; status?: number } = {}) {
    super(message)
    this.notSent = opts.notSent ?? false
    this.status = opts.status ?? 0
  }
}
const NEVER_LEFT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
  'ERR_INTERNET_DISCONNECTED', 'ERR_NAME_NOT_RESOLVED', 'ERR_CONNECTION_REFUSED', 'ERR_ADDRESS_UNREACHABLE', 'ERR_CERT_AUTHORITY_INVALID', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'])

export const queries = {
  viewer: `query { viewer { login } }`,
  search: `query($q: String!) { search(type: ISSUE, query: $q, first: 50) { nodes { ... on PullRequest {
    number title headRefName headRefOid isDraft state updatedAt additions deletions changedFiles reviewDecision totalCommentsCount
    author { login } repository { name owner { login } }
    commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } } } }`,
  pr: `query($owner: String!, $repo: String!, $number: Int!) { viewer { login }
    repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
      id number url title body isDraft state updatedAt createdAt additions deletions changedFiles reviewDecision totalCommentsCount
      author { login } baseRefName headRefName baseRefOid headRefOid headRepositoryOwner { login }
      viewerLatestReview { state commit { oid } }
      pending: reviews(first: 5, states: PENDING) { nodes { id viewerDidAuthor } }
      reviews(last: 100) { nodes { id state body createdAt author { login } } }
      comments(last: 100) { nodes { id body createdAt author { login } } }
      history: commits(last: 100) { nodes { commit { oid messageHeadline committedDate author { name } parents(first: 1) { nodes { oid } } } } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { nodes { __typename
        ... on CheckRun { name status conclusion detailsUrl } ... on StatusContext { context state targetUrl } } } } } } }
    } } }`,
  threads: `query($id: ID!, $after: String) { node(id: $id) { ... on PullRequest { reviewThreads(first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { id path diffSide line startLine originalLine isResolved isOutdated
      comments(first: 100) { nodes { id body createdAt state viewerDidAuthor author { login } pullRequestReview { id } } } } } } } }`,
  viewed: `query($id: ID!, $after: String) { node(id: $id) { ... on PullRequest { files(first: 100, after: $after) {
    pageInfo { hasNextPage endCursor } nodes { path viewerViewedState } } } } }`,
  addReview: `mutation($input: AddPullRequestReviewInput!) { addPullRequestReview(input: $input) { pullRequestReview { id } } }`,
  addReply: `mutation($input: AddPullRequestReviewThreadReplyInput!) { addPullRequestReviewThreadReply(input: $input) { comment { id } } }`,
  resolve: `mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }`,
  unresolve: `mutation($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { id } } }`,
  addComment: `mutation($input: AddCommentInput!) { addComment(input: $input) { commentEdge { node { id } } } }`,
  markViewed: `mutation($id: ID!, $path: String!) { markFileAsViewed(input: { pullRequestId: $id, path: $path }) { clientMutationId } }`,
  unmarkViewed: `mutation($id: ID!, $path: String!) { unmarkFileAsViewed(input: { pullRequestId: $id, path: $path }) { clientMutationId } }`,
}

const enc = (path: string) => path.split('/').map(encodeURIComponent).join('/')

export interface ReviewThreadInput { path: string; side: Side; line: number; startLine?: number; startSide?: Side; body: string }
export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'
/** Los overrides son para tests y demo: DRAFTY_API, y DRAFTY_ENDPOINTS como {"host": "http://…"}. */
function endpoints(host?: string): [string, string] {
  if (!host) { const api = process.env.DRAFTY_API || 'https://api.github.com'; return [api, `${api}/graphql`] }
  const base = (JSON.parse(process.env.DRAFTY_ENDPOINTS || '{}') as Record<string, string>)[host] ?? `https://${host}`
  return [`${base}/api/v3`, `${base}/api/graphql`]
}

/* eslint-disable @typescript-eslint/no-explicit-any -- respuestas JSON de GitHub, tipadas en el borde de cada método */

export class GitHub {
  readonly host: string | undefined
  private readonly token: string
  private readonly restUrl: string
  private readonly graphqlUrl: string
  private readonly fetch: typeof fetch
  /** `fetchImpl`: la app pasa el de Chromium, que usa los certificados y el proxy del sistema. */
  constructor(token: string, host?: string, fetchImpl: typeof fetch = fetch) {
    this.token = token; this.host = host; this.fetch = fetchImpl
    const [rest, graphql] = endpoints(host)
    this.restUrl = rest; this.graphqlUrl = graphql
  }

  private async request(url: string, init: { method?: string; body?: string; accept?: string } = {}) {
    let res: Response
    try {
      res = await this.fetch(url, {
        credentials: 'omit',
        method: init.method ?? 'GET', body: init.body, signal: AbortSignal.timeout(30_000),
        headers: {
          authorization: `Bearer ${this.token}`, accept: init.accept ?? 'application/vnd.github+json',
          'user-agent': 'drafty', ...(init.body ? { 'content-type': 'application/json' } : {}),
        },
      })
    } catch (e: any) {
      const code = e?.cause?.code ?? /net::(\w+)/.exec(e?.message)?.[1] ?? ''
      throw new GitHubError(`Sin conexión con ${this.host ?? 'GitHub'} (${code || e?.name || 'error'})`, { notSent: NEVER_LEFT.has(code) })
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const limited = res.status === 429 || (res.status === 403 && /rate limit/i.test(text))
      let message = text.slice(0, 300)
      try { message = JSON.parse(text).message ?? message } catch { /* no era JSON */ }
      if (res.status === 401) message = 'El token de GitHub no es válido o venció'
      throw new GitHubError(limited ? 'Rate limit de GitHub; se reintenta solo' : `GitHub ${res.status}: ${message}`, { status: res.status, notSent: limited || res.status === 401 })
    }
    return res
  }
  private rest = async (path: string) => (await this.request(this.restUrl + path)).json() as Promise<any>
  private async gql(query: string, variables: object = {}): Promise<any> {
    const json: any = await (await this.request(this.graphqlUrl, { method: 'POST', body: JSON.stringify({ query, variables }) })).json()
    if (json.errors?.length) {
      throw new GitHubError(json.errors.map((e: any) => e.message).join('; '), { notSent: json.errors.some((e: any) => e.type === 'RATE_LIMITED') })
    }
    return json.data
  }

  viewer = async (): Promise<string> => (await this.gql(queries.viewer)).viewer.login

  async search(q: string): Promise<PrListItem[]> {
    const nodes: any[] = (await this.gql(queries.search, { q })).search.nodes
    return nodes.filter(n => n?.number).map(n => listItem(n, { host: this.host, owner: n.repository.owner.login, repo: n.repository.name }))
  }

  private async pages(query: string, id: string, field: string): Promise<any[]> {
    const out: any[] = []
    for (let after: string | null = null; ;) {
      const page: any = (await this.gql(query, { id, after })).node[field]
      out.push(...page.nodes)
      if (!page.pageInfo.hasNextPage) return out
      after = page.pageInfo.endCursor
    }
  }

  threads = async (prId: string): Promise<RemoteThread[]> => (await this.pages(queries.threads, prId, 'reviewThreads')).map(t => ({
    id: t.id, path: t.path, side: t.diffSide, line: t.line, startLine: t.startLine, originalLine: t.originalLine,
    resolved: t.isResolved, outdated: t.isOutdated,
    comments: t.comments.nodes.map((c: any) => ({
      id: c.id, reviewId: c.pullRequestReview?.id ?? null, login: c.author?.login ?? 'ghost', mine: c.viewerDidAuthor,
      body: c.body, createdAt: c.createdAt, pending: c.state === 'PENDING',
    })),
  }))

  async files(r: PrRef): Promise<ChangedFile[]> {
    const out: any[] = []
    for (let page = 1; page <= 30; page++) {
      const batch = await this.rest(`/repos/${r.owner}/${r.repo}/pulls/${r.number}/files?per_page=100&page=${page}`)
      out.push(...batch)
      if (batch.length < 100) break
    }
    return out.map(changedFile)
  }

  compare = async (r: PrRef, base: string, head: string): Promise<{ mergeBase: string; files: ChangedFile[] }> => {
    const c = await this.rest(`/repos/${r.owner}/${r.repo}/compare/${base}...${head}`)
    return { mergeBase: c.merge_base_commit.sha, files: (c.files ?? []).map(changedFile) }
  }

  /** path -> sha del blob, para comparar dos commits sin historia en común. */
  async tree(r: PrRef, sha: string): Promise<Map<string, string>> {
    const t = await this.rest(`/repos/${r.owner}/${r.repo}/git/trees/${sha}?recursive=1`)
    return new Map(t.tree.filter((e: any) => e.type === 'blob').map((e: any) => [e.path, e.sha]))
  }

  async content(r: PrRef, sha: string, path: string): Promise<string> {
    try {
      const res = await this.request(`${this.restUrl}/repos/${r.owner}/${r.repo}/contents/${enc(path)}?ref=${sha}`, { accept: 'application/vnd.github.raw' })
      return await res.text()
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return ''
      throw e
    }
  }

  async pullRequest(r: PrRef, prev: Snapshot | null): Promise<Snapshot> {
    const data = await this.gql(queries.pr, { owner: r.owner, repo: r.repo, number: r.number })
    const p = data.repository?.pullRequest
    if (!p) throw new GitHubError(`No encontré ${prKey(r)}`)
    const sameCode = prev?.headSha === p.headRefOid && prev?.baseSha === p.baseRefOid
    const [threads, viewed, files, mergeBaseSha] = await Promise.all([
      this.threads(p.id),
      this.pages(queries.viewed, p.id, 'files'),
      sameCode ? prev!.files : this.files(r),
      sameCode ? prev!.mergeBaseSha : this.compare(r, p.baseRefOid, p.headRefOid).then(c => c.mergeBase),
    ])
    const viewedPaths = new Set(viewed.filter(f => f.viewerViewedState === 'VIEWED').map(f => f.path))
    const rollup = p.commits.nodes[0]?.commit.statusCheckRollup
    return {
      ...listItem(p, r),
      id: p.id, url: p.url, body: p.body, viewer: data.viewer.login,
      baseRef: p.baseRefName, headOwner: p.headRepositoryOwner?.login ?? null,
      baseSha: p.baseRefOid, mergeBaseSha,
      lastReviewedSha: p.viewerLatestReview && p.viewerLatestReview.state !== 'PENDING' ? p.viewerLatestReview.commit?.oid ?? null : null,
      hasRemotePendingReview: p.pending.nodes.some((n: any) => n.viewerDidAuthor),
      files: files.map(f => ({ ...f, viewed: viewedPaths.has(f.path) })),
      commits: p.history.nodes.map(({ commit: c }: any) => ({
        sha: c.oid, parent: c.parents.nodes[0]?.oid ?? null, message: c.messageHeadline, author: c.author?.name ?? '', date: c.committedDate,
      })),
      timeline: [
        ...p.comments.nodes.map((c: any) => ({ id: c.id, kind: 'comment', author: c.author?.login ?? 'ghost', body: c.body, createdAt: c.createdAt })),
        ...p.reviews.nodes.filter((v: any) => v.state !== 'PENDING' && (v.body || v.state !== 'COMMENTED'))
          .map((v: any) => ({ id: v.id, kind: 'review', author: v.author?.login ?? 'ghost', body: v.body, createdAt: v.createdAt, state: v.state })),
      ].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      checkRuns: (rollup?.contexts.nodes ?? []).map((c: any): Check => c.__typename === 'CheckRun'
        ? { name: c.name, status: c.conclusion ?? c.status, url: c.detailsUrl } : { name: c.context, status: c.state, url: c.targetUrl }),
      threads, aliases: prev?.aliases ?? {}, syncedAt: new Date().toISOString(),
    }
  }

  submitReview = async (prId: string, commitOID: string, event: ReviewEvent, body: string, threads: ReviewThreadInput[]): Promise<string> =>
    (await this.gql(queries.addReview, { input: { pullRequestId: prId, commitOID, event, body: body || undefined, threads } })).addPullRequestReview.pullRequestReview.id
  reply = async (threadId: string, body: string): Promise<string> =>
    (await this.gql(queries.addReply, { input: { pullRequestReviewThreadId: threadId, body } })).addPullRequestReviewThreadReply.comment.id
  setResolved = (threadId: string, resolved: boolean) => this.gql(resolved ? queries.resolve : queries.unresolve, { id: threadId })
  addComment = async (prId: string, body: string): Promise<string> =>
    (await this.gql(queries.addComment, { input: { subjectId: prId, body } })).addComment.commentEdge.node.id
  setViewed = (prId: string, path: string, viewed: boolean) => this.gql(viewed ? queries.markViewed : queries.unmarkViewed, { id: prId, path })
}

const listItem = (n: any, r: RepoRef): PrListItem => ({
  ...(r.host ? { host: r.host } : {}), owner: r.owner, repo: r.repo, number: n.number, title: n.title, headRef: n.headRefName, headSha: n.headRefOid, author: n.author?.login ?? 'ghost', isDraft: n.isDraft, state: n.state,
  updatedAt: n.updatedAt, additions: n.additions, deletions: n.deletions, changedFiles: n.changedFiles,
  reviewDecision: n.reviewDecision, comments: n.totalCommentsCount ?? 0, checks: n.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
})
const changedFile = (f: any): ChangedFile => ({
  path: f.filename, oldPath: f.previous_filename ?? f.filename, status: f.status, additions: f.additions, deletions: f.deletions,
  patch: f.patch ?? null, viewed: false,
})
