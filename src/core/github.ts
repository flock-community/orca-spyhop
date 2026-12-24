// GitHub pull requests through the gh CLI (the owner's own login; the plugin holds no token), for
// github.com and GitHub Enterprise. Reads: the PR, open PRs, review threads (GraphQL), conversation
// comments and the person's pending review. Writes only ever go to the person's pending review of
// one PR and to its threads, and only when the panel asks for them:
//   POST    repos/:o/:r/pulls/:n/reviews               start the pending review (no `event`: pending)
//   PUT     repos/:o/:r/pulls/:n/reviews/:id           empty a summary set elsewhere (when you delete it)
//   DELETE  repos/:o/:r/pulls/:n/reviews/:id           discard it once it is empty
//   POST    repos/:o/:r/pulls/:n/reviews/:id/events    submit it (COMMENT, APPROVE or REQUEST_CHANGES)
// Checked live on github.com: a pending review started without a body cannot get one before it is
// submitted ("Could not edit a review with a missing body", REST and GraphQL alike), so the general
// comment (the summary) is kept by Spyhop and sent with the submit, as github.com's own "Finish your
// review" does. The REST list of a review's comments has no line / side / subject_type: the pending
// comments are read from the GraphQL review threads, where they are the person's PENDING comments.
//   GraphQL addPullRequestReviewThread / addPullRequestReviewThreadReply (into that pending review),
//           updatePullRequestReviewComment / deletePullRequestReviewComment (its own pending comments),
//           resolveReviewThread / unresolveReviewThread
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ReviewError, type Run } from './exec.ts'
import { lineStillThere, type DiffRefs, type Discussion, type Draft, type LineRef, type Note, type Position } from './gitlab.ts'
import type { NewDraft, OpenRequest, Provider, RequestInfo, SubmitEvent } from './provider.ts'

// ---------- gh api ----------

const GQL = {
  threads: `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:50,after:$after){pageInfo{hasNextPage endCursor}nodes{id isResolved isOutdated path line startLine originalLine originalStartLine diffSide startDiffSide subjectType comments(first:100){nodes{id databaseId body createdAt state pullRequestReview{databaseId} author{login ... on User{name}}}}}}}}}`,
  // GitHub Enterprise Server before file-level comments has no subjectType
  threadsLegacy: `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:50,after:$after){pageInfo{hasNextPage endCursor}nodes{id isResolved isOutdated path line startLine originalLine originalStartLine diffSide startDiffSide comments(first:100){nodes{id databaseId body createdAt state pullRequestReview{databaseId} author{login ... on User{name}}}}}}}}}`,
  addThread: `mutation($input:AddPullRequestReviewThreadInput!){addPullRequestReviewThread(input:$input){thread{id comments(last:1){nodes{id databaseId}}}}}`,
  addReply: `mutation($input:AddPullRequestReviewThreadReplyInput!){addPullRequestReviewThreadReply(input:$input){comment{id databaseId}}}`,
  updateComment: `mutation($input:UpdatePullRequestReviewCommentInput!){updatePullRequestReviewComment(input:$input){pullRequestReviewComment{id databaseId body}}}`,
  deleteComment: `mutation($input:DeletePullRequestReviewCommentInput!){deletePullRequestReviewComment(input:$input){clientMutationId}}`,
  resolve: `mutation($input:ResolveReviewThreadInput!){resolveReviewThread(input:$input){thread{id isResolved}}}`,
  unresolve: `mutation($input:UnresolveReviewThreadInput!){unresolveReviewThread(input:$input){thread{id isResolved}}}`
} as const
export type GqlName = keyof typeof GQL

export type GhApi = {
  get(endpoint: string): unknown
  send(method: 'POST' | 'PUT' | 'DELETE', endpoint: string, body?: unknown): unknown
  /** One of the fixed operations above; returns `data`, throws on GraphQL errors. */
  graphql(op: GqlName, variables: Record<string, unknown>): any
}

const REPO = '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+'
const WRITES: Record<'POST' | 'PUT' | 'DELETE', RegExp> = {
  POST: new RegExp(`^repos/${REPO}/pulls/\\d+/reviews(/\\d+/events)?$`),
  PUT: new RegExp(`^repos/${REPO}/pulls/\\d+/reviews/\\d+$`),
  DELETE: new RegExp(`^repos/${REPO}/pulls/\\d+/reviews/\\d+$`)
}

function withBody<T>(body: unknown, fn: (file: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-body-'))
  try {
    const file = path.join(dir, 'body.json')
    fs.writeFileSync(file, JSON.stringify(body), { mode: 0o600 })
    return fn(file)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
const parse = (out: string) => (out.trim() ? JSON.parse(out) : null)

/** gh api for one GitHub host. A body goes through a private temp file (`--input`), never argv. */
export function makeGh(run: Run, cwd: string, host: string): GhApi {
  return {
    get(endpoint) {
      if (!endpoint.startsWith('repos/') && endpoint !== 'user') throw new ReviewError('bad_endpoint', `Refusing to read ${endpoint}.`)
      return parse(run('gh', ['api', '--hostname', host, endpoint], cwd))
    },
    send(method, endpoint, body) {
      if (!WRITES[method]?.test(endpoint)) throw new ReviewError('bad_endpoint', `Refusing to ${method} ${endpoint}.`)
      const args = ['api', '--hostname', host, '-X', method]
      if (body === undefined) return parse(run('gh', [...args, endpoint], cwd))
      return withBody(body, (file) => parse(run('gh', [...args, '--input', file, endpoint], cwd)))
    },
    graphql(op, variables) {
      const query = GQL[op]
      if (!query) throw new ReviewError('bad_endpoint', `Refusing GraphQL ${String(op)}.`)
      const res = withBody({ query, variables }, (file) =>
        parse(run('gh', ['api', 'graphql', '--hostname', host, '--input', file], cwd))
      ) as { data?: unknown; errors?: { message?: string }[] } | null
      if (res?.errors?.length) throw new Error(`GraphQL: ${res.errors.map((e) => e.message ?? '?').join('; ')}`)
      return res?.data ?? null
    }
  }
}

/** Turns a gh failure into a readable error (GitHub's message, without the stack). */
export function ghError(e: unknown, what: string): ReviewError {
  if (e instanceof ReviewError) return e
  const msg = String((e as Error)?.message ?? e)
  const json = /"message":\s*"((?:[^"\\]|\\.)*)"/.exec(msg)
  const gql = /GraphQL: ([^\n]+)/.exec(msg)
  const gh = /gh: ([^\n]+)/.exec(msg)
  const detail = (gql?.[1] ?? json?.[1] ?? gh?.[1] ?? msg.split('\n').slice(0, 2).join(' ')).trim()
  const code = /HTTP 40[13]\b|\b40[13]\b.*(Unauthorized|Forbidden)|Bad credentials|Resource not accessible/i.test(msg)
    ? 'github_denied'
    : /HTTP 404\b|Not Found|Could not resolve to/i.test(msg)
      ? 'github_not_found'
      : /HTTP 4(00|22)\b|GraphQL:|Validation Failed|Unprocessable/i.test(msg)
        ? 'github_rejected'
        : 'gh_failed'
  return new ReviewError(
    code,
    `${what}: ${detail}`,
    code === 'github_denied' ? 'Check `gh auth status` for this host: the login needs the repo scope to write review comments.' : undefined
  )
}

// ---------- shapes ----------

type RawPull = {
  number: number
  title: string
  body?: string | null
  html_url: string
  state: string
  merged?: boolean
  merged_at?: string | null
  draft?: boolean
  user?: { login?: string } | null
  head: { ref: string; sha: string; label?: string; repo?: { full_name?: string; owner?: { login?: string } } | null }
  base: { ref: string; sha: string; repo?: { id?: number; full_name?: string } | null }
}
type RawReview = {
  id: number
  node_id: string
  state: string
  body?: string | null
  commit_id?: string | null
  user?: { login?: string } | null
  submitted_at?: string | null
}
type RawComment = {
  id: number
  node_id: string
  body: string
  path?: string | null
  line?: number | null
  original_line?: number | null
  start_line?: number | null
  original_start_line?: number | null
  side?: 'LEFT' | 'RIGHT' | null
  start_side?: 'LEFT' | 'RIGHT' | null
  subject_type?: 'line' | 'file' | null
  commit_id?: string | null
  original_commit_id?: string | null
  in_reply_to_id?: number | null
}
type RawThread = {
  id: string
  isResolved: boolean
  isOutdated: boolean
  path: string
  line: number | null
  startLine: number | null
  originalLine?: number | null
  diffSide: 'LEFT' | 'RIGHT'
  startDiffSide: 'LEFT' | 'RIGHT' | null
  subjectType?: 'LINE' | 'FILE'
  originalStartLine?: number | null
  comments: {
    nodes: {
      id: string
      databaseId: number
      body: string
      createdAt: string
      state?: string
      pullRequestReview?: { databaseId?: number } | null
      author?: { login?: string; name?: string } | null
    }[]
  }
}
/** One of the person's pending comments, found in its thread. `first`: it starts the thread. */
type PendingItem = { id: number; nodeId: string; body: string; thread: RawThread; first: boolean }
type RawIssueComment = { id: number; body: string; created_at: string; user?: { login?: string } | null }

/** The id the general comment (the pending review's summary) has among the drafts. */
export const SUMMARY_ID = -1

/** A side and line for GitHub: removed lines are on the LEFT, added and context lines on the RIGHT. */
export const sideOf = (r: LineRef) =>
  r.type === 'old' ? { side: 'LEFT' as const, line: r.oldLine! } : { side: 'RIGHT' as const, line: r.newLine! }

function sidePoint(side: string | null | undefined, line: number | null | undefined): Pick<Position, 'old_line' | 'new_line'> {
  return side === 'LEFT' ? { old_line: line ?? null, new_line: null } : { new_line: line ?? null, old_line: null }
}

/** A GitHub review comment's place in GitLab's terms (what the panel reads). The path is the new path. */
export function commentPosition(c: RawComment): Position | null {
  if (!c.path) return null
  const head_sha = c.commit_id ?? c.original_commit_id ?? undefined
  if (c.subject_type === 'file') return { position_type: 'file', old_path: c.path, new_path: c.path, head_sha }
  const line = c.line ?? c.original_line ?? null
  const pos: Position = { position_type: 'text', old_path: c.path, new_path: c.path, head_sha }
  if (c.side === 'LEFT') pos.old_line = line
  else pos.new_line = line
  const start = c.start_line ?? c.original_start_line ?? null
  if (start != null && (start !== line || (c.start_side ?? c.side) !== c.side))
    pos.line_range = { start: sidePoint(c.start_side ?? c.side, start) }
  return pos
}

function threadPosition(t: RawThread): Position {
  if (t.subjectType === 'FILE') return { position_type: 'file', old_path: t.path, new_path: t.path }
  const pos: Position = { position_type: 'text', old_path: t.path, new_path: t.path }
  // outdated: its line is of an older version, so it is listed on the file, not on a line of this diff
  if (t.isOutdated || t.line == null) return pos
  if (t.diffSide === 'LEFT') pos.old_line = t.line
  else pos.new_line = t.line
  if (t.startLine != null && (t.startLine !== t.line || (t.startDiffSide ?? t.diffSide) !== t.diffSide))
    pos.line_range = { start: sidePoint(t.startDiffSide ?? t.diffSide, t.startLine) }
  return pos
}

const note = (
  id: number,
  author: string | null,
  authorName: string | null,
  body: string,
  createdAt: string,
  resolvable: boolean,
  resolved: boolean
): Note => ({ id, author, authorName, body, createdAt, system: false, resolvable, resolved })

// "resolve the thread when published" for replies: GitHub has no such flag on a pending comment, so
// the worker keeps it (in memory) and resolves those threads right after the review is submitted.
const resolveAfter = new Map<string, Map<number, string>>()
const viewerByHost = new Map<string, string | null>()
const mergeBases = new Map<string, string>()
/** The general comment per PR (`host/owner/repo#n`), kept until the review is submitted. The worker
 *  saves it in the plugin's own storage (extras.ts), so it outlives a restart. */
const summaries = new Map<string, string>()
export const summaryStore = {
  all: (): Record<string, string> => Object.fromEntries(summaries),
  load(saved: unknown) {
    if (!saved || typeof saved !== 'object') return
    for (const [k, v] of Object.entries(saved as Record<string, unknown>))
      if (typeof v === 'string' && v.trim() && !summaries.has(k)) summaries.set(k, v)
  }
}

/** Clears the in-memory state (tests). */
export function resetGithubState() {
  resolveAfter.clear()
  viewerByHost.clear()
  mergeBases.clear()
  summaries.clear()
}

// ---------- the provider ----------

/**
 * GitHub through gh for `projectPath` (owner/repo) on `host`. `headOwners`: whose branches count as
 * the workspace's (the repo owner; with an `upstream` remote, also the fork's owner).
 */
export function githubProvider(
  run: Run,
  cwd: string,
  host: string,
  projectPath: string,
  headOwners: string[] = [projectPath.split('/')[0]]
): Provider {
  const api = makeGh(run, cwd, host)
  // one provider serves one panel request: reviews and threads are read once, and again after any write
  const reviewsSeen = new Map<number, RawReview[]>()
  const threadsSeen = new Map<number, RawThread[]>()
  const forget = () => (reviewsSeen.clear(), threadsSeen.clear())
  const g: GhApi = {
    get: api.get,
    send: (m, e, b) => (forget(), api.send(m, e, b)),
    graphql: (op, v) => (op.startsWith('threads') ? null : forget(), api.graphql(op, v))
  }
  const [owner, name] = projectPath.split('/')
  if (!owner || !name || projectPath.split('/').length !== 2)
    throw new ReviewError('bad_remote', `${projectPath} is not an owner/repository path on ${host}.`)
  const repo = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  const pr = (n: number) => `${repo}/pulls/${n}`
  const prKey = (n: number) => `${host}/${projectPath}#${n}`
  const intents = (n: number) => {
    const k = prKey(n)
    if (!resolveAfter.has(k)) resolveAfter.set(k, new Map())
    return resolveAfter.get(k)!
  }
  const paged = <T>(endpoint: string, max = 10): T[] => {
    const out: T[] = []
    for (let page = 1; page <= max; page++) {
      const rows = g.get(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`) as T[]
      if (!Array.isArray(rows)) break
      out.push(...rows)
      if (rows.length < 100) break
    }
    return out
  }
  const getPull = (n: number): RawPull => {
    try {
      return g.get(pr(n)) as RawPull
    } catch (e) {
      const err = ghError(e, `gh could not read PR #${n}`)
      if (err.code === 'github_not_found')
        throw new ReviewError(
          'mr_not_found',
          `PR #${n} was not found in ${projectPath} on ${host}.`,
          'Check `gh auth status` for this host when the repository is private.'
        )
      throw new ReviewError(
        err.code === 'github_denied' ? err.code : 'gh_failed',
        err.message,
        err.hint ?? 'Check `gh auth status` for this GitHub host.'
      )
    }
  }
  const viewer = (): string | null => {
    if (!viewerByHost.has(host)) {
      try {
        viewerByHost.set(host, (g.get('user') as { login?: string } | null)?.login ?? null)
      } catch {
        viewerByHost.set(host, null)
      }
    }
    return viewerByHost.get(host) ?? null
  }
  /** The person's pending review on the PR: GitHub allows one per person and PR, so it is reused. */
  const pending = (n: number): RawReview | null => {
    const me = viewer()
    return reviews(n).find((r) => r.state === 'PENDING' && (!me || !r.user?.login || r.user.login === me)) ?? null
  }
  const reviews = (n: number): RawReview[] => {
    if (!reviewsSeen.has(n)) reviewsSeen.set(n, paged<RawReview>(`${pr(n)}/reviews`))
    return reviewsSeen.get(n)!
  }
  const threadsRaw = (n: number): RawThread[] => {
    const hit = threadsSeen.get(n)
    if (hit) return hit
    const out: RawThread[] = []
    let op: GqlName = 'threads'
    let after: string | null = null
    for (let page = 0; page < 20; page++) {
      let data: any
      try {
        data = g.graphql(op, { owner, name, number: n, after })
      } catch (e) {
        if (op === 'threads' && /subjectType/.test(String((e as Error).message))) {
          op = 'threadsLegacy'
          page--
          continue
        }
        throw e
      }
      const rt = data?.repository?.pullRequest?.reviewThreads
      out.push(...((rt?.nodes ?? []) as RawThread[]))
      if (!rt?.pageInfo?.hasNextPage) break
      after = rt.pageInfo.endCursor
    }
    threadsSeen.set(n, out)
    return out
  }
  /** The person's pending comments (of review `r`), each with its thread. */
  const pendingComments = (n: number, r: RawReview): PendingItem[] => {
    const out: PendingItem[] = []
    for (const t of threadsRaw(n))
      t.comments.nodes.forEach((c, i) => {
        if (c.state === 'PENDING' && (c.pullRequestReview?.databaseId == null || c.pullRequestReview.databaseId === r.id))
          out.push({ id: c.databaseId, nodeId: c.id, body: c.body, thread: t, first: i === 0 })
      })
    return out
  }
  /** The summary: Spyhop's own until submit, else one set on GitHub (only possible when a review is started with a body). */
  const summaryOf = (n: number, r: RawReview | null) => summaries.get(prKey(n)) ?? (r?.body?.trim() ? r.body : '')
  /** The merge-base of the PR's base and head: what GitHub's "Files changed" compares. */
  const mergeBase = (base: string, head: string): string => {
    const k = `${base}...${head}`
    const hit = mergeBases.get(k)
    if (hit) return hit
    if (![base, head].every((x) => /^[0-9a-f]{7,64}$/.test(x)))
      throw new ReviewError('no_diff_refs', 'GitHub gave no valid base and head commits for the PR.')
    let mb: string | null = null
    try {
      mb = run('git', ['merge-base', base, head], cwd).trim() || null
    } catch {
      mb = null
    }
    if (!mb) {
      // commits not in this clone (yet): ask GitHub
      try {
        mb =
          (g.get(`${repo}/compare/${base}...${head}?per_page=1`) as { merge_base_commit?: { sha?: string } } | null)?.merge_base_commit
            ?.sha ?? null
      } catch (e) {
        throw ghError(e, `Could not find the merge-base of PR base ${base.slice(0, 8)} and head ${head.slice(0, 8)}`)
      }
    }
    if (!mb) throw new ReviewError('no_diff_refs', `GitHub gave no merge-base for ${base.slice(0, 8)}...${head.slice(0, 8)}.`)
    mergeBases.set(k, mb)
    return mb
  }
  const refsOf = (p: RawPull): DiffRefs => {
    const mb = mergeBase(p.base.sha, p.head.sha)
    return { base_sha: mb, start_sha: mb, head_sha: p.head.sha }
  }
  const info = (p: RawPull): RequestInfo => ({
    number: p.number,
    title: p.title,
    description: p.body ?? '',
    author: p.user?.login ?? null,
    url: p.html_url,
    state: p.merged || p.merged_at ? 'merged' : p.state,
    draft: !!p.draft,
    source: p.head.ref,
    target: p.base.ref,
    projectId: p.base.repo?.id ?? null,
    fork: !p.head.repo?.full_name || p.head.repo.full_name.toLowerCase() !== (p.base.repo?.full_name ?? projectPath).toLowerCase(),
    refs: { base_sha: null, start_sha: p.base.sha, head_sha: p.head.sha }
  })
  const ownsHead = (p: RawPull) => {
    const o = p.head.repo?.owner?.login ?? p.head.label?.split(':')[0] ?? owner
    return headOwners.some((h) => h.toLowerCase() === o.toLowerCase())
  }
  /** Starts the pending review on `commit` (no `event`: it stays pending), unless there is one. */
  const ensureReview = (n: number, commit: string, body?: string): { review: RawReview; created: boolean } => {
    const have = pending(n)
    if (have) return { review: have, created: false }
    const review = g.send('POST', `${pr(n)}/reviews`, { commit_id: commit, ...(body ? { body } : {}) }) as RawReview
    if (!review?.node_id) throw new ReviewError('github_rejected', 'GitHub did not start a pending review.')
    return { review, created: true }
  }
  const toDraft = (n: number, c: PendingItem, r: RawReview): Draft => {
    const t = c.thread
    if (!c.first) return { id: c.id, note: c.body, position: null, replyTo: t.id, resolveDiscussion: intents(n).has(c.id) }
    // a pending thread: its own place (line, or the original line when it is already outdated)
    const position = commentPosition({
      id: c.id,
      node_id: c.nodeId,
      body: c.body,
      path: t.path,
      line: t.line ?? t.originalLine ?? null,
      side: t.diffSide,
      start_line: t.startLine ?? t.originalStartLine ?? null,
      start_side: t.startDiffSide,
      subject_type: t.subjectType === 'FILE' ? 'file' : 'line',
      commit_id: r.commit_id ?? null
    })
    return { id: c.id, note: c.body, position, replyTo: null, resolveDiscussion: false }
  }
  const summaryDraft = (text: string): Draft => ({ id: SUMMARY_ID, note: text, position: null, replyTo: null, resolveDiscussion: false })
  function listThreads(n: number): Discussion[] {
    const out: Discussion[] = []
    for (const t of threadsRaw(n)) {
      // the person's own pending comments are drafts, not thread notes
      const cs = t.comments.nodes.filter((c) => c.state !== 'PENDING')
      if (!cs.length) continue
      out.push({
        id: t.id,
        resolvable: true,
        resolved: t.isResolved,
        outdated: t.isOutdated,
        position: threadPosition(t),
        notes: cs.map((c) => note(c.databaseId, c.author?.login ?? null, c.author?.name || null, c.body, c.createdAt, true, t.isResolved))
      })
    }
    // the conversation and submitted review summaries: shown, not threads (nothing to reply to or resolve)
    for (const c of paged<RawIssueComment>(`${repo}/issues/${n}/comments`))
      out.push({
        id: `issue:${c.id}`,
        resolvable: false,
        resolved: false,
        canReply: false,
        position: null,
        notes: [note(c.id, c.user?.login ?? null, null, c.body, c.created_at, false, false)]
      })
    const said: Record<string, string> = { APPROVED: 'Approved', CHANGES_REQUESTED: 'Requested changes' }
    for (const r of reviews(n)) {
      if (r.state === 'PENDING' || (!r.body?.trim() && !said[r.state])) continue
      const body = `${said[r.state] ? `**${said[r.state]}**${r.body?.trim() ? '\n\n' : ''}` : ''}${r.body ?? ''}`
      out.push({
        id: `review:${r.id}`,
        resolvable: false,
        resolved: false,
        canReply: false,
        position: null,
        notes: [note(r.id, r.user?.login ?? null, null, body, r.submitted_at ?? '', false, false)]
      })
    }
    return out
  }
  const findComment = (n: number, id: number) => {
    const r = pending(n)
    const c = r ? pendingComments(n, r).find((x) => x.id === id) : undefined
    if (!r || !c)
      throw new ReviewError(
        'bad_draft',
        'That is not one of your pending comments on this PR (submitted or deleted elsewhere?). Reload the review.'
      )
    return { r, c }
  }
  /** After a comment is gone: an empty pending review (no comments, no summary) is discarded too. */
  const dropIfEmpty = (n: number) => {
    const r = pending(n)
    if (r && !r.body?.trim() && !pendingComments(n, r).length) g.send('DELETE', `${pr(n)}/reviews/${r.id}`)
  }

  return {
    kind: 'github',
    events: ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'],
    openForBranch(branch) {
      const seen = new Map<number, OpenRequest>()
      for (const o of headOwners) {
        const list = g.get(`${repo}/pulls?head=${encodeURIComponent(`${o}:${branch}`)}&state=open&per_page=20`) as RawPull[]
        for (const p of Array.isArray(list) ? list : []) seen.set(p.number, { iid: p.number, title: p.title, target: p.base.ref })
      }
      return [...seen.values()]
    },
    getRequest: (n) => info(getPull(n)),
    finishRefs(i) {
      const mb = mergeBase(i.refs.start_sha, i.refs.head_sha)
      return { base_sha: mb, start_sha: mb, head_sha: i.refs.head_sha }
    },
    currentRefs: (n) => refsOf(getPull(n)),
    listOpen(maxPages = 3) {
      const map = new Map<string, OpenRequest>()
      for (const p of paged<RawPull>(`${repo}/pulls?state=open`, maxPages)) {
        if (!ownsHead(p)) continue
        const prev = map.get(p.head.ref)
        if (!prev || p.number > prev.iid) map.set(p.head.ref, { iid: p.number, title: p.title, target: p.base.ref })
      }
      return map
    },
    fetchPlan: (i, remote) => ({
      branches: i.fork ? [i.target] : [i.source, i.target],
      requestRef: { src: `refs/pull/${i.number}/head`, dst: `refs/remotes/${remote}/pull/${i.number}` }
    }),
    listThreads,
    listDrafts(n) {
      const r = pending(n)
      const summary = summaryOf(n, r)
      return [...(summary.trim() ? [summaryDraft(summary)] : []), ...(r ? pendingComments(n, r).map((c) => toDraft(n, c, r)) : [])]
    },
    createDraft(n, d: NewDraft) {
      if (d.kind === 'general') {
        const have = summaryOf(n, pending(n))
        const text = have.trim() ? `${have}\n\n${d.note}` : d.note
        summaries.set(prKey(n), text)
        return {
          draft: summaryDraft(text),
          warning: have.trim()
            ? 'GitHub keeps one summary per review: your comment was added to the end of it.'
            : 'GitHub takes the review summary only with the submit: Spyhop keeps it on this machine until you submit the review.'
        }
      }
      if (d.kind === 'reply') {
        const { review } = ensureReview(n, getPull(n).head.sha)
        const data = g.graphql('addReply', {
          input: { pullRequestReviewId: review.node_id, pullRequestReviewThreadId: d.threadId, body: d.note }
        })
        const id = data?.addPullRequestReviewThreadReply?.comment?.databaseId as number | undefined
        if (!id) throw new ReviewError('github_rejected', 'GitHub did not add the reply to your pending review.')
        if (d.resolve) intents(n).set(id, d.threadId)
        return {
          draft: { id, note: d.note, position: null, replyTo: d.threadId, resolveDiscussion: d.resolve },
          warning: d.resolve
            ? 'GitHub has no "resolve when published" on a pending reply: Spyhop resolves the thread right after you submit the review from this panel (only while Orca stays open).'
            : null
        }
      }
      const { review, created } = ensureReview(n, d.refs.head_sha)
      let warning: string | null = null
      // the pending review stays on the commit it was started on: comments go there
      if (!created && review.commit_id && review.commit_id !== d.refs.head_sha && d.kind === 'line') {
        const show = (rev: string, file: string) => {
          try {
            return run('git', ['show', `${rev}:${file}`], cwd)
          } catch {
            return null
          }
        }
        const at = { ...d.refs, head_sha: review.commit_id }
        if (![d.start, d.end].every((r) => lineStillThere(show, at, d.paths, r)))
          throw new ReviewError(
            'head_moved',
            `Your pending review on GitHub was started on commit ${review.commit_id.slice(0, 8)}, and this line is not the same there (GitHub adds every comment of a pending review to the commit it started on).`,
            'Submit or discard your pending review on GitHub, then comment again. Your text is kept in the box.'
          )
        warning = `Your pending review was started on an older commit (${review.commit_id.slice(0, 8)}); the line is the same there, so the comment is placed on that commit.`
      }
      const input: Record<string, unknown> = { pullRequestReviewId: review.node_id, path: d.paths.new_path, body: d.note }
      let position: Position
      if (d.kind === 'file') {
        input.subjectType = 'FILE'
        position = {
          position_type: 'file',
          old_path: d.paths.new_path,
          new_path: d.paths.new_path,
          head_sha: review.commit_id ?? d.refs.head_sha
        }
      } else {
        const end = sideOf(d.end)
        Object.assign(input, { line: end.line, side: end.side })
        if (d.start !== d.end) {
          const start = sideOf(d.start)
          Object.assign(input, { startLine: start.line, startSide: start.side })
        }
        position = commentPosition({
          id: 0,
          node_id: '',
          body: '',
          path: d.paths.new_path,
          line: end.line,
          side: end.side,
          start_line: d.start !== d.end ? sideOf(d.start).line : null,
          start_side: d.start !== d.end ? sideOf(d.start).side : null,
          commit_id: review.commit_id ?? d.refs.head_sha
        })!
      }
      let data: any
      try {
        data = g.graphql('addThread', { input })
      } catch (e) {
        const err = ghError(e, 'GitHub refused the comment')
        if (d.kind !== 'file' || err.code !== 'github_rejected') throw err
        // GitHub Enterprise without file-level comments: into the review summary, naming the file
        const have = summaryOf(n, pending(n) ?? review)
        const text = `**\`${d.paths.new_path}\`**\n\n${d.note}`
        const body = have.trim() ? `${have}\n\n${text}` : text
        summaries.set(prKey(n), body)
        dropIfEmpty(n)
        return {
          draft: summaryDraft(body),
          warning: `This GitHub does not take whole-file comments (${err.message}); added to your review summary, naming the file.`
        }
      }
      const c = data?.addPullRequestReviewThread?.thread?.comments?.nodes?.[0]
      if (!c?.databaseId) throw new ReviewError('github_rejected', 'GitHub did not add the comment to your pending review.')
      return { draft: { id: c.databaseId, note: d.note, position, replyTo: null, resolveDiscussion: false }, warning }
    },
    updateDraft(n, id, text) {
      if (id === SUMMARY_ID) {
        summaries.set(prKey(n), text)
        return summaryDraft(text)
      }
      const { r, c } = findComment(n, id)
      g.graphql('updateComment', { input: { pullRequestReviewCommentId: c.nodeId, body: text } })
      return toDraft(n, { ...c, body: text }, r)
    },
    deleteDraft(n, id) {
      if (id === SUMMARY_ID) {
        summaries.delete(prKey(n))
        const r = pending(n)
        if (!r) return
        // a summary set on GitHub (a review started with a body) can be emptied; without one there is nothing there
        if (!pendingComments(n, r).length) g.send('DELETE', `${pr(n)}/reviews/${r.id}`)
        else if (r.body?.trim()) g.send('PUT', `${pr(n)}/reviews/${r.id}`, { body: '' })
        return
      }
      const { c } = findComment(n, id)
      g.graphql('deleteComment', { input: { id: c.nodeId } })
      intents(n).delete(id)
      dropIfEmpty(n)
    },
    submit(n, event: SubmitEvent) {
      if (!['COMMENT', 'APPROVE', 'REQUEST_CHANGES'].includes(event)) throw new ReviewError('bad_event', `Not a review event: ${event}.`)
      let r = pending(n)
      const body = summaryOf(n, r)
      if (!r && !body.trim() && event !== 'APPROVE')
        throw new ReviewError('conflict', 'You have no pending review on this PR (submitted elsewhere?). Nothing was submitted.')
      if (event === 'REQUEST_CHANGES' && !body.trim())
        throw new ReviewError(
          'needs_summary',
          'GitHub needs a general comment (the review summary) to request changes. Write one, then submit again.'
        )
      const comments = r ? pendingComments(n, r) : []
      // only a summary (or a bare approval): start the review now, then submit it
      if (!r) r = g.send('POST', `${pr(n)}/reviews`, { commit_id: getPull(n).head.sha }) as RawReview
      g.send('POST', `${pr(n)}/reviews/${r.id}/events`, { event, ...(body.trim() ? { body } : {}) })
      summaries.delete(prKey(n))
      const warnings: string[] = []
      const want = intents(n)
      for (const c of comments) {
        const thread = want.get(c.id)
        if (!thread) continue
        try {
          g.graphql('resolve', { input: { threadId: thread } })
        } catch (e) {
          warnings.push(ghError(e, 'Submitted, but a thread could not be resolved').message)
        }
      }
      want.clear()
      return { warnings }
    },
    setResolved(_n, threadId, resolved) {
      g.graphql(resolved ? 'resolve' : 'unresolve', { input: { threadId } })
    },
    validThreadId: (id) => /^[A-Za-z0-9_=+/-]{4,200}$/.test(id),
    error: ghError
  }
}
