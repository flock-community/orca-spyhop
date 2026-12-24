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
  graphql(operation: GqlName, variables: Record<string, unknown>): any
}

const REPO = '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+'
const WRITES: Record<'POST' | 'PUT' | 'DELETE', RegExp> = {
  POST: new RegExp(`^repos/${REPO}/pulls/\\d+/reviews(/\\d+/events)?$`),
  PUT: new RegExp(`^repos/${REPO}/pulls/\\d+/reviews/\\d+$`),
  DELETE: new RegExp(`^repos/${REPO}/pulls/\\d+/reviews/\\d+$`)
}

function withBody<T>(body: unknown, useFile: (file: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-body-'))
  try {
    const file = path.join(dir, 'body.json')
    fs.writeFileSync(file, JSON.stringify(body), { mode: 0o600 })
    return useFile(file)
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
    graphql(operation, variables) {
      const query = GQL[operation]
      if (!query) throw new ReviewError('bad_endpoint', `Refusing GraphQL ${String(operation)}.`)
      const answer = withBody({ query, variables }, (file) =>
        parse(run('gh', ['api', 'graphql', '--hostname', host, '--input', file], cwd))
      ) as { data?: unknown; errors?: { message?: string }[] } | null
      if (answer?.errors?.length) throw new Error(`GraphQL: ${answer.errors.map((error) => error.message ?? '?').join('; ')}`)
      return answer?.data ?? null
    }
  }
}

/** Turns a gh failure into a readable error (GitHub's message, without the stack). */
export function ghError(cause: unknown, what: string): ReviewError {
  if (cause instanceof ReviewError) return cause
  const message = String((cause as Error)?.message ?? cause)
  const json = /"message":\s*"((?:[^"\\]|\\.)*)"/.exec(message)
  const graphqlLine = /GraphQL: ([^\n]+)/.exec(message)
  const ghLine = /gh: ([^\n]+)/.exec(message)
  const detail = (graphqlLine?.[1] ?? json?.[1] ?? ghLine?.[1] ?? message.split('\n').slice(0, 2).join(' ')).trim()
  const code = /HTTP 40[13]\b|\b40[13]\b.*(Unauthorized|Forbidden)|Bad credentials|Resource not accessible/i.test(message)
    ? 'github_denied'
    : /HTTP 404\b|Not Found|Could not resolve to/i.test(message)
      ? 'github_not_found'
      : /HTTP 4(00|22)\b|GraphQL:|Validation Failed|Unprocessable/i.test(message)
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
export const sideOf = (lineRef: LineRef) =>
  lineRef.type === 'old' ? { side: 'LEFT' as const, line: lineRef.oldLine! } : { side: 'RIGHT' as const, line: lineRef.newLine! }

function sidePoint(side: string | null | undefined, line: number | null | undefined): Pick<Position, 'old_line' | 'new_line'> {
  return side === 'LEFT' ? { old_line: line ?? null, new_line: null } : { new_line: line ?? null, old_line: null }
}

/** A GitHub review comment's place in GitLab's terms (what the panel reads). The path is the new path. */
export function commentPosition(comment: RawComment): Position | null {
  if (!comment.path) return null
  const head_sha = comment.commit_id ?? comment.original_commit_id ?? undefined
  if (comment.subject_type === 'file') return { position_type: 'file', old_path: comment.path, new_path: comment.path, head_sha }
  const line = comment.line ?? comment.original_line ?? null
  const position: Position = { position_type: 'text', old_path: comment.path, new_path: comment.path, head_sha }
  if (comment.side === 'LEFT') position.old_line = line
  else position.new_line = line
  const start = comment.start_line ?? comment.original_start_line ?? null
  if (start != null && (start !== line || (comment.start_side ?? comment.side) !== comment.side))
    position.line_range = { start: sidePoint(comment.start_side ?? comment.side, start) }
  return position
}

function threadPosition(thread: RawThread): Position {
  if (thread.subjectType === 'FILE') return { position_type: 'file', old_path: thread.path, new_path: thread.path }
  const position: Position = { position_type: 'text', old_path: thread.path, new_path: thread.path }
  // outdated: its line is of an older version, so it is listed on the file, not on a line of this diff
  if (thread.isOutdated || thread.line == null) return position
  if (thread.diffSide === 'LEFT') position.old_line = thread.line
  else position.new_line = thread.line
  if (thread.startLine != null && (thread.startLine !== thread.line || (thread.startDiffSide ?? thread.diffSide) !== thread.diffSide))
    position.line_range = { start: sidePoint(thread.startDiffSide ?? thread.diffSide, thread.startLine) }
  return position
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
 *  saves it in the plugin's own storage (handlers/context.ts), so it outlives a restart. */
const summaries = new Map<string, string>()
export const summaryStore = {
  all: (): Record<string, string> => Object.fromEntries(summaries),
  load(saved: unknown) {
    if (!saved || typeof saved !== 'object') return
    for (const [key, value] of Object.entries(saved as Record<string, unknown>))
      if (typeof value === 'string' && value.trim() && !summaries.has(key)) summaries.set(key, value)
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
  const rawClient = makeGh(run, cwd, host)
  // one provider serves one panel request: reviews and threads are read once, and again after any write
  const reviewsSeen = new Map<number, RawReview[]>()
  const threadsSeen = new Map<number, RawThread[]>()
  const forget = () => (reviewsSeen.clear(), threadsSeen.clear())
  const client: GhApi = {
    get: rawClient.get,
    send: (method, endpoint, body) => (forget(), rawClient.send(method, endpoint, body)),
    graphql: (operation, variables) => (operation.startsWith('threads') ? null : forget(), rawClient.graphql(operation, variables))
  }
  const [owner, name] = projectPath.split('/')
  if (!owner || !name || projectPath.split('/').length !== 2)
    throw new ReviewError('bad_remote', `${projectPath} is not an owner/repository path on ${host}.`)
  const repo = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  const pullPath = (prNumber: number) => `${repo}/pulls/${prNumber}`
  const prKey = (prNumber: number) => `${host}/${projectPath}#${prNumber}`
  const intents = (prNumber: number) => {
    const key = prKey(prNumber)
    if (!resolveAfter.has(key)) resolveAfter.set(key, new Map())
    return resolveAfter.get(key)!
  }
  const paged = <T>(endpoint: string, max = 10): T[] => {
    const out: T[] = []
    for (let page = 1; page <= max; page++) {
      const rows = client.get(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`) as T[]
      if (!Array.isArray(rows)) break
      out.push(...rows)
      if (rows.length < 100) break
    }
    return out
  }
  const getPull = (prNumber: number): RawPull => {
    try {
      return client.get(pullPath(prNumber)) as RawPull
    } catch (error) {
      const err = ghError(error, `gh could not read PR #${prNumber}`)
      if (err.code === 'github_not_found')
        throw new ReviewError(
          'mr_not_found',
          `PR #${prNumber} was not found in ${projectPath} on ${host}.`,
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
        viewerByHost.set(host, (client.get('user') as { login?: string } | null)?.login ?? null)
      } catch {
        viewerByHost.set(host, null)
      }
    }
    return viewerByHost.get(host) ?? null
  }
  /** The person's pending review on the PR: GitHub allows one per person and PR, so it is reused. */
  const pending = (prNumber: number): RawReview | null => {
    const viewerLogin = viewer()
    return (
      reviews(prNumber).find(
        (review) => review.state === 'PENDING' && (!viewerLogin || !review.user?.login || review.user.login === viewerLogin)
      ) ?? null
    )
  }
  const reviews = (prNumber: number): RawReview[] => {
    if (!reviewsSeen.has(prNumber)) reviewsSeen.set(prNumber, paged<RawReview>(`${pullPath(prNumber)}/reviews`))
    return reviewsSeen.get(prNumber)!
  }
  const threadsRaw = (prNumber: number): RawThread[] => {
    const hit = threadsSeen.get(prNumber)
    if (hit) return hit
    const out: RawThread[] = []
    let operation: GqlName = 'threads'
    let after: string | null = null
    for (let page = 0; page < 20; page++) {
      let data: any
      try {
        data = client.graphql(operation, { owner, name, number: prNumber, after })
      } catch (error) {
        if (operation === 'threads' && /subjectType/.test(String((error as Error).message))) {
          operation = 'threadsLegacy'
          page--
          continue
        }
        throw error
      }
      const reviewThreads = data?.repository?.pullRequest?.reviewThreads
      out.push(...((reviewThreads?.nodes ?? []) as RawThread[]))
      if (!reviewThreads?.pageInfo?.hasNextPage) break
      after = reviewThreads.pageInfo.endCursor
    }
    threadsSeen.set(prNumber, out)
    return out
  }
  /** The person's pending comments (of review `r`), each with its thread. */
  const pendingComments = (prNumber: number, review: RawReview): PendingItem[] => {
    const out: PendingItem[] = []
    for (const thread of threadsRaw(prNumber))
      thread.comments.nodes.forEach((comment, i) => {
        if (
          comment.state === 'PENDING' &&
          (comment.pullRequestReview?.databaseId == null || comment.pullRequestReview.databaseId === review.id)
        )
          out.push({ id: comment.databaseId, nodeId: comment.id, body: comment.body, thread: thread, first: i === 0 })
      })
    return out
  }
  /** The summary: Spyhop's own until submit, else one set on GitHub (only possible when a review is started with a body). */
  const summaryOf = (prNumber: number, review: RawReview | null) =>
    summaries.get(prKey(prNumber)) ?? (review?.body?.trim() ? review.body : '')
  /** The merge-base of the PR's base and head: what GitHub's "Files changed" compares. */
  const mergeBase = (base: string, head: string): string => {
    const key = `${base}...${head}`
    const hit = mergeBases.get(key)
    if (hit) return hit
    if (![base, head].every((sha) => /^[0-9a-f]{7,64}$/.test(sha)))
      throw new ReviewError('no_diff_refs', 'GitHub gave no valid base and head commits for the PR.')
    let mergeBaseSha: string | null = null
    try {
      mergeBaseSha = run('git', ['merge-base', base, head], cwd).trim() || null
    } catch {
      mergeBaseSha = null
    }
    if (!mergeBaseSha) {
      // commits not in this clone (yet): ask GitHub
      try {
        mergeBaseSha =
          (client.get(`${repo}/compare/${base}...${head}?per_page=1`) as { merge_base_commit?: { sha?: string } } | null)?.merge_base_commit
            ?.sha ?? null
      } catch (error) {
        throw ghError(error, `Could not find the merge-base of PR base ${base.slice(0, 8)} and head ${head.slice(0, 8)}`)
      }
    }
    if (!mergeBaseSha) throw new ReviewError('no_diff_refs', `GitHub gave no merge-base for ${base.slice(0, 8)}...${head.slice(0, 8)}.`)
    mergeBases.set(key, mergeBaseSha)
    return mergeBaseSha
  }
  const refsOf = (pull: RawPull): DiffRefs => {
    const mergeBaseSha = mergeBase(pull.base.sha, pull.head.sha)
    return { base_sha: mergeBaseSha, start_sha: mergeBaseSha, head_sha: pull.head.sha }
  }
  const info = (pull: RawPull): RequestInfo => ({
    number: pull.number,
    title: pull.title,
    description: pull.body ?? '',
    author: pull.user?.login ?? null,
    url: pull.html_url,
    state: pull.merged || pull.merged_at ? 'merged' : pull.state,
    draft: !!pull.draft,
    source: pull.head.ref,
    target: pull.base.ref,
    projectId: pull.base.repo?.id ?? null,
    fork: !pull.head.repo?.full_name || pull.head.repo.full_name.toLowerCase() !== (pull.base.repo?.full_name ?? projectPath).toLowerCase(),
    refs: { base_sha: null, start_sha: pull.base.sha, head_sha: pull.head.sha }
  })
  const ownsHead = (pull: RawPull) => {
    const headOwner = pull.head.repo?.owner?.login ?? pull.head.label?.split(':')[0] ?? owner
    return headOwners.some((owner) => owner.toLowerCase() === headOwner.toLowerCase())
  }
  /** Starts the pending review on `commit` (no `event`: it stays pending), unless there is one. */
  const ensureReview = (prNumber: number, commit: string, body?: string): { review: RawReview; created: boolean } => {
    const existing = pending(prNumber)
    if (existing) return { review: existing, created: false }
    const review = client.send('POST', `${pullPath(prNumber)}/reviews`, { commit_id: commit, ...(body ? { body } : {}) }) as RawReview
    if (!review?.node_id) throw new ReviewError('github_rejected', 'GitHub did not start a pending review.')
    return { review, created: true }
  }
  const toDraft = (prNumber: number, item: PendingItem, review: RawReview): Draft => {
    const thread = item.thread
    if (!item.first)
      return { id: item.id, note: item.body, position: null, replyTo: thread.id, resolveDiscussion: intents(prNumber).has(item.id) }
    // a pending thread: its own place (line, or the original line when it is already outdated)
    const position = commentPosition({
      id: item.id,
      node_id: item.nodeId,
      body: item.body,
      path: thread.path,
      line: thread.line ?? thread.originalLine ?? null,
      side: thread.diffSide,
      start_line: thread.startLine ?? thread.originalStartLine ?? null,
      start_side: thread.startDiffSide,
      subject_type: thread.subjectType === 'FILE' ? 'file' : 'line',
      commit_id: review.commit_id ?? null
    })
    return { id: item.id, note: item.body, position, replyTo: null, resolveDiscussion: false }
  }
  const summaryDraft = (text: string): Draft => ({ id: SUMMARY_ID, note: text, position: null, replyTo: null, resolveDiscussion: false })
  function listThreads(prNumber: number): Discussion[] {
    const out: Discussion[] = []
    for (const thread of threadsRaw(prNumber)) {
      // the person's own pending comments are drafts, not thread notes
      const comments = thread.comments.nodes.filter((comment) => comment.state !== 'PENDING')
      if (!comments.length) continue
      out.push({
        id: thread.id,
        resolvable: true,
        resolved: thread.isResolved,
        outdated: thread.isOutdated,
        position: threadPosition(thread),
        notes: comments.map((comment) =>
          note(
            comment.databaseId,
            comment.author?.login ?? null,
            comment.author?.name || null,
            comment.body,
            comment.createdAt,
            true,
            thread.isResolved
          )
        )
      })
    }
    // the conversation and submitted review summaries: shown, not threads (nothing to reply to or resolve)
    for (const comment of paged<RawIssueComment>(`${repo}/issues/${prNumber}/comments`))
      out.push({
        id: `issue:${comment.id}`,
        resolvable: false,
        resolved: false,
        canReply: false,
        position: null,
        notes: [note(comment.id, comment.user?.login ?? null, null, comment.body, comment.created_at, false, false)]
      })
    const verbs: Record<string, string> = { APPROVED: 'Approved', CHANGES_REQUESTED: 'Requested changes' }
    for (const review of reviews(prNumber)) {
      if (review.state === 'PENDING' || (!review.body?.trim() && !verbs[review.state])) continue
      const body = `${verbs[review.state] ? `**${verbs[review.state]}**${review.body?.trim() ? '\n\n' : ''}` : ''}${review.body ?? ''}`
      out.push({
        id: `review:${review.id}`,
        resolvable: false,
        resolved: false,
        canReply: false,
        position: null,
        notes: [note(review.id, review.user?.login ?? null, null, body, review.submitted_at ?? '', false, false)]
      })
    }
    return out
  }
  const findComment = (prNumber: number, id: number) => {
    const review = pending(prNumber)
    const item = review ? pendingComments(prNumber, review).find((candidate) => candidate.id === id) : undefined
    if (!review || !item)
      throw new ReviewError(
        'bad_draft',
        'That is not one of your pending comments on this PR (submitted or deleted elsewhere?). Reload the review.'
      )
    return { r: review, c: item }
  }
  /** After a comment is gone: an empty pending review (no comments, no summary) is discarded too. */
  const dropIfEmpty = (prNumber: number) => {
    const review = pending(prNumber)
    if (review && !review.body?.trim() && !pendingComments(prNumber, review).length)
      client.send('DELETE', `${pullPath(prNumber)}/reviews/${review.id}`)
  }

  return {
    kind: 'github',
    events: ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'],
    openForBranch(branch) {
      const seen = new Map<number, OpenRequest>()
      for (const headOwner of headOwners) {
        const list = client.get(`${repo}/pulls?head=${encodeURIComponent(`${headOwner}:${branch}`)}&state=open&per_page=20`) as RawPull[]
        for (const pull of Array.isArray(list) ? list : [])
          seen.set(pull.number, { iid: pull.number, title: pull.title, target: pull.base.ref })
      }
      return [...seen.values()]
    },
    getRequest: (prNumber) => info(getPull(prNumber)),
    finishRefs(i) {
      const mergeBaseSha = mergeBase(i.refs.start_sha, i.refs.head_sha)
      return { base_sha: mergeBaseSha, start_sha: mergeBaseSha, head_sha: i.refs.head_sha }
    },
    currentRefs: (prNumber) => refsOf(getPull(prNumber)),
    listOpen(maxPages = 3) {
      const map = new Map<string, OpenRequest>()
      for (const pull of paged<RawPull>(`${repo}/pulls?state=open`, maxPages)) {
        if (!ownsHead(pull)) continue
        const previous = map.get(pull.head.ref)
        if (!previous || pull.number > previous.iid) map.set(pull.head.ref, { iid: pull.number, title: pull.title, target: pull.base.ref })
      }
      return map
    },
    fetchPlan: (i, remote) => ({
      branches: i.fork ? [i.target] : [i.source, i.target],
      requestRef: { src: `refs/pull/${i.number}/head`, dst: `refs/remotes/${remote}/pull/${i.number}` }
    }),
    listThreads,
    listDrafts(prNumber) {
      const review = pending(prNumber)
      const summary = summaryOf(prNumber, review)
      return [
        ...(summary.trim() ? [summaryDraft(summary)] : []),
        ...(review ? pendingComments(prNumber, review).map((item) => toDraft(prNumber, item, review)) : [])
      ]
    },
    createDraft(prNumber, draft: NewDraft) {
      if (draft.kind === 'general') {
        const existing = summaryOf(prNumber, pending(prNumber))
        const text = existing.trim() ? `${existing}\n\n${draft.note}` : draft.note
        summaries.set(prKey(prNumber), text)
        return {
          draft: summaryDraft(text),
          warning: existing.trim()
            ? 'GitHub keeps one summary per review: your comment was added to the end of it.'
            : 'GitHub takes the review summary only with the submit: Spyhop keeps it on this machine until you submit the review.'
        }
      }
      if (draft.kind === 'reply') {
        const { review } = ensureReview(prNumber, getPull(prNumber).head.sha)
        const data = client.graphql('addReply', {
          input: { pullRequestReviewId: review.node_id, pullRequestReviewThreadId: draft.threadId, body: draft.note }
        })
        const id = data?.addPullRequestReviewThreadReply?.comment?.databaseId as number | undefined
        if (!id) throw new ReviewError('github_rejected', 'GitHub did not add the reply to your pending review.')
        if (draft.resolve) intents(prNumber).set(id, draft.threadId)
        return {
          draft: { id, note: draft.note, position: null, replyTo: draft.threadId, resolveDiscussion: draft.resolve },
          warning: draft.resolve
            ? 'GitHub has no "resolve when published" on a pending reply: Spyhop resolves the thread right after you submit the review from this panel (only while Orca stays open).'
            : null
        }
      }
      const { review, created } = ensureReview(prNumber, draft.refs.head_sha)
      let warning: string | null = null
      // the pending review stays on the commit it was started on: comments go there
      if (!created && review.commit_id && review.commit_id !== draft.refs.head_sha && draft.kind === 'line') {
        const show = (rev: string, file: string) => {
          try {
            return run('git', ['show', `${rev}:${file}`], cwd)
          } catch {
            return null
          }
        }
        const at = { ...draft.refs, head_sha: review.commit_id }
        if (![draft.start, draft.end].every((lineRef) => lineStillThere(show, at, draft.paths, lineRef)))
          throw new ReviewError(
            'head_moved',
            `Your pending review on GitHub was started on commit ${review.commit_id.slice(0, 8)}, and this line is not the same there (GitHub adds every comment of a pending review to the commit it started on).`,
            'Submit or discard your pending review on GitHub, then comment again. Your text is kept in the box.'
          )
        warning = `Your pending review was started on an older commit (${review.commit_id.slice(0, 8)}); the line is the same there, so the comment is placed on that commit.`
      }
      const input: Record<string, unknown> = { pullRequestReviewId: review.node_id, path: draft.paths.new_path, body: draft.note }
      let position: Position
      if (draft.kind === 'file') {
        input.subjectType = 'FILE'
        position = {
          position_type: 'file',
          old_path: draft.paths.new_path,
          new_path: draft.paths.new_path,
          head_sha: review.commit_id ?? draft.refs.head_sha
        }
      } else {
        const end = sideOf(draft.end)
        Object.assign(input, { line: end.line, side: end.side })
        if (draft.start !== draft.end) {
          const start = sideOf(draft.start)
          Object.assign(input, { startLine: start.line, startSide: start.side })
        }
        position = commentPosition({
          id: 0,
          node_id: '',
          body: '',
          path: draft.paths.new_path,
          line: end.line,
          side: end.side,
          start_line: draft.start !== draft.end ? sideOf(draft.start).line : null,
          start_side: draft.start !== draft.end ? sideOf(draft.start).side : null,
          commit_id: review.commit_id ?? draft.refs.head_sha
        })!
      }
      let data: any
      try {
        data = client.graphql('addThread', { input })
      } catch (error) {
        const err = ghError(error, 'GitHub refused the comment')
        if (draft.kind !== 'file' || err.code !== 'github_rejected') throw err
        // GitHub Enterprise without file-level comments: into the review summary, naming the file
        const existing = summaryOf(prNumber, pending(prNumber) ?? review)
        const text = `**\`${draft.paths.new_path}\`**\n\n${draft.note}`
        const body = existing.trim() ? `${existing}\n\n${text}` : text
        summaries.set(prKey(prNumber), body)
        dropIfEmpty(prNumber)
        return {
          draft: summaryDraft(body),
          warning: `This GitHub does not take whole-file comments (${err.message}); added to your review summary, naming the file.`
        }
      }
      const comment = data?.addPullRequestReviewThread?.thread?.comments?.nodes?.[0]
      if (!comment?.databaseId) throw new ReviewError('github_rejected', 'GitHub did not add the comment to your pending review.')
      return { draft: { id: comment.databaseId, note: draft.note, position, replyTo: null, resolveDiscussion: false }, warning }
    },
    updateDraft(prNumber, id, text) {
      if (id === SUMMARY_ID) {
        summaries.set(prKey(prNumber), text)
        return summaryDraft(text)
      }
      const { r: review, c: item } = findComment(prNumber, id)
      client.graphql('updateComment', { input: { pullRequestReviewCommentId: item.nodeId, body: text } })
      return toDraft(prNumber, { ...item, body: text }, review)
    },
    deleteDraft(prNumber, id) {
      if (id === SUMMARY_ID) {
        summaries.delete(prKey(prNumber))
        const review = pending(prNumber)
        if (!review) return
        // a summary set on GitHub (a review started with a body) can be emptied; without one there is nothing there
        if (!pendingComments(prNumber, review).length) client.send('DELETE', `${pullPath(prNumber)}/reviews/${review.id}`)
        else if (review.body?.trim()) client.send('PUT', `${pullPath(prNumber)}/reviews/${review.id}`, { body: '' })
        return
      }
      const { c: item } = findComment(prNumber, id)
      client.graphql('deleteComment', { input: { id: item.nodeId } })
      intents(prNumber).delete(id)
      dropIfEmpty(prNumber)
    },
    submit(prNumber, event: SubmitEvent) {
      if (!['COMMENT', 'APPROVE', 'REQUEST_CHANGES'].includes(event)) throw new ReviewError('bad_event', `Not a review event: ${event}.`)
      let review = pending(prNumber)
      const body = summaryOf(prNumber, review)
      if (!review && !body.trim() && event !== 'APPROVE')
        throw new ReviewError('conflict', 'You have no pending review on this PR (submitted elsewhere?). Nothing was submitted.')
      if (event === 'REQUEST_CHANGES' && !body.trim())
        throw new ReviewError(
          'needs_summary',
          'GitHub needs a general comment (the review summary) to request changes. Write one, then submit again.'
        )
      const comments = review ? pendingComments(prNumber, review) : []
      // only a summary (or a bare approval): start the review now, then submit it
      if (!review) review = client.send('POST', `${pullPath(prNumber)}/reviews`, { commit_id: getPull(prNumber).head.sha }) as RawReview
      client.send('POST', `${pullPath(prNumber)}/reviews/${review.id}/events`, { event, ...(body.trim() ? { body } : {}) })
      summaries.delete(prKey(prNumber))
      const warnings: string[] = []
      const resolveIntents = intents(prNumber)
      for (const item of comments) {
        const thread = resolveIntents.get(item.id)
        if (!thread) continue
        try {
          client.graphql('resolve', { input: { threadId: thread } })
        } catch (error) {
          warnings.push(ghError(error, 'Submitted, but a thread could not be resolved').message)
        }
      }
      resolveIntents.clear()
      return { warnings }
    },
    setResolved(_prNumber, threadId, resolved) {
      client.graphql(resolved ? 'resolve' : 'unresolve', { input: { threadId } })
    },
    validThreadId: (id) => /^[A-Za-z0-9_=+/-]{4,200}$/.test(id),
    error: ghError
  }
}
