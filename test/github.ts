// A mocked GitHub behind a fake `gh api` (never the network): the PR, open PRs, review threads
// (GraphQL), conversation comments, the person's pending review with its comments, submit and
// resolve, with every call recorded (method, endpoint, JSON body or GraphQL operation and variables).
import fs from 'node:fs'

export type GhCall = { kind: 'rest' | 'graphql'; method: string; endpoint: string; host: string; body: any; op?: string; vars?: any }

type Opts = {
  viewer?: string
  threads?: any[]
  issueComments?: any[]
  reviews?: any[]
  /** GitHub Enterprise without file-level comments / without subjectType on threads. */
  noFileComments?: boolean
  legacyThreads?: boolean
  compare?: Record<string, string>
}

const ghErr = (status: number, message: string) =>
  Object.assign(new Error(`gh api failed: gh: ${message} (HTTP ${status})\n{"message":"${message}"}`), {
    stderr: `gh: ${message} (HTTP ${status})`
  })

export function mockGithub(real: (cmd: string, args: string[], cwd: string) => string, pr: any, opts: Opts = {}) {
  const viewer = opts.viewer ?? 'me'
  const state = {
    pr,
    pulls: [pr] as any[],
    reviews: (opts.reviews ?? []) as any[],
    comments: [] as any[],
    threads: (opts.threads ?? []) as any[],
    issueComments: opts.issueComments ?? [],
    nextId: 5000,
    resolved: [] as [string, boolean][],
    submitted: [] as { id: number; event: string; body: string | null; comments: number }[]
  }
  const calls: GhCall[] = []
  const fetches: string[][] = []
  const pending = () => state.reviews.find((r) => r.state === 'PENDING' && r.user.login === viewer)
  const answer = (x: unknown) => (x === undefined ? '' : JSON.stringify(x))
  const page = <T>(rows: T[], endpoint: string) => {
    const p = Number(/[?&]page=(\d+)/.exec(endpoint)?.[1] ?? 1)
    return rows.slice((p - 1) * 100, p * 100)
  }

  function graphql(op: string, query: string, vars: any) {
    const input = vars.input ?? {}
    if (query.includes('reviewThreads(')) {
      if (opts.legacyThreads && query.includes('subjectType'))
        return { errors: [{ message: "Field 'subjectType' doesn't exist on type 'PullRequestReviewThread'" }] }
      // as on github.com: the viewer's pending comments are in the threads (state PENDING, with their
      // review): new ones as threads of their own, replies inside the thread they answer
      const pend = (c: any) => ({
        id: c.node_id,
        databaseId: c.id,
        body: c.body,
        createdAt: '',
        state: 'PENDING',
        pullRequestReview: { databaseId: c.review_id },
        author: { login: viewer }
      })
      const strip = (t: any) => (opts.legacyThreads ? (({ subjectType, ...x }: any) => x)(t) : t)
      const old = state.threads.map((t) =>
        strip({
          ...t,
          comments: {
            nodes: [
              ...t.comments.nodes,
              ...state.comments
                .filter((c) => c.in_reply_to_id && t.comments.nodes.some((y: any) => y.databaseId === c.in_reply_to_id))
                .map(pend)
            ]
          }
        })
      )
      const mine = state.comments
        .filter((c) => !c.in_reply_to_id)
        .map((c) =>
          strip({
            id: `PRRT_pending${c.id}`,
            isResolved: false,
            isOutdated: false,
            path: c.path,
            line: c.subject_type === 'file' ? 1 : c.line,
            startLine: c.start_line,
            originalLine: c.line,
            originalStartLine: c.start_line,
            diffSide: c.side ?? 'RIGHT',
            startDiffSide: c.start_side,
            subjectType: c.subject_type === 'file' ? 'FILE' : 'LINE',
            comments: { nodes: [pend(c)] }
          })
        )
      return {
        data: {
          repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [...old, ...mine] } } }
        }
      }
    }
    const review = pending()
    if (query.includes('addPullRequestReviewThread(')) {
      if (!review || input.pullRequestReviewId !== review.node_id)
        return { errors: [{ message: 'Could not resolve to a node with the global id' }] }
      if (opts.noFileComments && input.subjectType)
        return { errors: [{ message: "InputObject 'AddPullRequestReviewThreadInput' doesn't accept argument 'subjectType'" }] }
      const id = state.nextId++
      const c = {
        id,
        node_id: `PRRC_${id}`,
        body: input.body,
        path: input.path,
        line: input.line ?? null,
        side: input.side ?? null,
        start_line: input.startLine ?? null,
        start_side: input.startSide ?? null,
        subject_type: input.subjectType === 'FILE' ? 'file' : 'line',
        commit_id: review.commit_id,
        review_id: review.id,
        in_reply_to_id: null
      }
      state.comments.push(c)
      return {
        data: { addPullRequestReviewThread: { thread: { id: `PRRT_new${id}`, comments: { nodes: [{ id: c.node_id, databaseId: id }] } } } }
      }
    }
    if (query.includes('addPullRequestReviewThreadReply(')) {
      const t = state.threads.find((x) => x.id === input.pullRequestReviewThreadId)
      if (!review || input.pullRequestReviewId !== review.node_id || !t)
        return { errors: [{ message: 'Could not resolve to a node with the global id' }] }
      const id = state.nextId++
      state.comments.push({
        id,
        node_id: `PRRC_${id}`,
        body: input.body,
        path: t.path,
        line: t.line,
        side: t.diffSide,
        subject_type: 'line',
        commit_id: review.commit_id,
        review_id: review.id,
        in_reply_to_id: t.comments.nodes[0].databaseId
      })
      return { data: { addPullRequestReviewThreadReply: { comment: { id: `PRRC_${id}`, databaseId: id } } } }
    }
    if (query.includes('updatePullRequestReviewComment(')) {
      const c = state.comments.find((x) => x.node_id === input.pullRequestReviewCommentId)
      if (!c) return { errors: [{ message: 'Could not resolve to a node' }] }
      c.body = input.body
      return { data: { updatePullRequestReviewComment: { pullRequestReviewComment: { id: c.node_id, databaseId: c.id, body: c.body } } } }
    }
    if (query.includes('deletePullRequestReviewComment(')) {
      const before = state.comments.length
      state.comments = state.comments.filter((x) => x.node_id !== input.id)
      if (state.comments.length === before) return { errors: [{ message: 'Could not resolve to a node' }] }
      return { data: { deletePullRequestReviewComment: { clientMutationId: null } } }
    }
    if (query.includes('unresolveReviewThread(') || query.includes('resolveReviewThread(')) {
      const resolved = !query.includes('unresolveReviewThread(')
      state.resolved.push([input.threadId, resolved])
      return {
        data: { [resolved ? 'resolveReviewThread' : 'unresolveReviewThread']: { thread: { id: input.threadId, isResolved: resolved } } }
      }
    }
    return { errors: [{ message: `mock: unknown operation ${op}` }] }
  }

  function rest(method: string, endpoint: string, body: any): unknown {
    if (endpoint === 'user') return { login: viewer }
    const m = /^repos\/([^/]+)\/([^/]+)\/(.*)$/.exec(endpoint)
    if (!m) throw ghErr(404, 'Not Found')
    const rest = m[3]
    if (method === 'GET' && rest.startsWith('pulls?')) {
      const head = /[?&]head=([^&]+)/.exec(rest)
      const want = head ? decodeURIComponent(head[1]) : null
      return page(
        state.pulls.filter((p) => p.state === 'open' && (!want || p.head.label === want)),
        rest
      )
    }
    if (method === 'GET' && rest.startsWith('compare/')) {
      const k = rest.slice('compare/'.length).split('?')[0]
      if (!opts.compare?.[k]) throw ghErr(404, 'Not Found')
      return { merge_base_commit: { sha: opts.compare[k] } }
    }
    if (method === 'GET' && rest.startsWith(`issues/${pr.number}/comments`)) return page(state.issueComments, rest)
    const pm = /^pulls\/(\d+)(.*)$/.exec(rest)
    if (!pm || Number(pm[1]) !== state.pr.number) throw ghErr(404, 'Not Found')
    const sub = pm[2].split('?')[0]
    if (method === 'GET' && sub === '') return state.pr
    if (method === 'GET' && sub === '/reviews')
      return page(
        state.reviews.filter((r) => r.state !== 'PENDING' || r.user.login === viewer),
        pm[2]
      )
    if (method === 'POST' && sub === '/reviews') {
      if (pending()) throw ghErr(422, 'User can only have one pending review per pull request')
      if (body.event) throw new Error('mock: the plugin must not create a review with an event')
      const id = state.nextId++
      const r = { id, node_id: `PRR_${id}`, state: 'PENDING', body: body.body ?? '', commit_id: body.commit_id, user: { login: viewer } }
      state.reviews.push(r)
      return r
    }
    const rm = /^\/reviews\/(\d+)(\/comments|\/events)?$/.exec(sub)
    const r = rm ? state.reviews.find((x) => x.id === Number(rm[1])) : null
    if (!rm || !r) throw ghErr(404, 'Not Found')
    // as on github.com: the legacy comment shape, without line / side / start_line / subject_type
    if (method === 'GET' && rm[2] === '/comments')
      return page(
        state.comments
          .filter((c) => c.review_id === r.id)
          .map((c) => ({
            id: c.id,
            node_id: c.node_id,
            body: c.body,
            path: c.path,
            position: 6,
            original_position: 6,
            commit_id: c.commit_id,
            pull_request_review_id: c.review_id
          })),
        pm[2]
      )
    if (method === 'PUT' && !rm[2]) {
      // as on github.com: a review without a body cannot get one before it is submitted
      if (!r.body) throw ghErr(422, 'Could not edit a review with a missing body.')
      r.body = body.body
      return r
    }
    if (method === 'DELETE' && !rm[2]) {
      if (r.state !== 'PENDING') throw ghErr(422, 'Can not delete a non-pending review')
      state.reviews = state.reviews.filter((x) => x !== r)
      return r
    }
    if (method === 'POST' && rm[2] === '/events') {
      const mine = state.comments.filter((c) => c.review_id === r.id)
      if (body.event === 'REQUEST_CHANGES' && !(body.body ?? r.body)) throw ghErr(422, 'Body is required for REQUEST_CHANGES')
      r.state = { COMMENT: 'COMMENTED', APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED' }[body.event as string]
      if (body.body) r.body = body.body
      r.submitted_at = '2026-12-24T12:00:00Z'
      state.submitted.push({ id: r.id, event: body.event, body: body.body ?? null, comments: mine.length })
      state.comments = state.comments.filter((c) => c.review_id !== r.id)
      // what was pending is now on the PR: new threads, and replies in their threads
      for (const c of mine) {
        const n = {
          id: c.node_id,
          databaseId: c.id,
          body: c.body,
          createdAt: r.submitted_at,
          state: 'SUBMITTED',
          author: { login: viewer }
        }
        const t = c.in_reply_to_id ? state.threads.find((x) => x.comments.nodes.some((y: any) => y.databaseId === c.in_reply_to_id)) : null
        if (t) t.comments.nodes.push(n)
        else
          state.threads.push({
            id: `PRRT_sub${c.id}`,
            isResolved: false,
            isOutdated: false,
            path: c.path,
            line: c.line,
            startLine: c.start_line,
            diffSide: c.side ?? 'RIGHT',
            startDiffSide: c.start_side,
            subjectType: c.subject_type === 'file' ? 'FILE' : 'LINE',
            comments: { nodes: [n] }
          })
      }
      return r
    }
    throw ghErr(404, 'Not Found')
  }

  const run = (cmd: string, args: string[], cwd: string) => {
    if (cmd === 'git' && args[0] === 'fetch') {
      fetches.push(args)
      return ''
    }
    if (cmd !== 'gh') return real(cmd, args, cwd)
    const host = args[args.indexOf('--hostname') + 1]
    const ii = args.indexOf('--input')
    const body = ii >= 0 ? JSON.parse(fs.readFileSync(args[ii + 1], 'utf8')) : undefined
    if (args[1] === 'graphql') {
      const op = /^(query|mutation)\([^)]*\)\{(\w+)/.exec(body.query)?.[2] ?? '?'
      calls.push({ kind: 'graphql', method: 'POST', endpoint: 'graphql', host, body, op, vars: body.variables })
      const res = graphql(op, body.query, body.variables)
      return JSON.stringify(res)
    }
    const xi = args.indexOf('-X')
    const method = xi >= 0 ? args[xi + 1] : 'GET'
    const endpoint = args[args.length - 1]
    calls.push({ kind: 'rest', method, endpoint, host, body: body ?? null })
    return answer(rest(method, endpoint, body))
  }
  const ops = (name: string) => calls.filter((c) => c.kind === 'graphql' && c.op === name)
  return {
    run,
    calls,
    fetches,
    state,
    ops,
    writes: () => calls.filter((c) => (c.kind === 'rest' && c.method !== 'GET') || (c.kind === 'graphql' && /^mutation/.test(c.body.query)))
  }
}
