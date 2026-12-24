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

export function mockGithub(real: (cmd: string, args: string[], cwd: string) => string, pull: any, options: Opts = {}) {
  const viewer = options.viewer ?? 'me'
  const state = {
    pr: pull,
    pulls: [pull] as any[],
    reviews: (options.reviews ?? []) as any[],
    comments: [] as any[],
    threads: (options.threads ?? []) as any[],
    issueComments: options.issueComments ?? [],
    nextId: 5000,
    resolved: [] as [string, boolean][],
    submitted: [] as { id: number; event: string; body: string | null; comments: number }[]
  }
  const calls: GhCall[] = []
  const fetches: string[][] = []
  const pending = () => state.reviews.find((review) => review.state === 'PENDING' && review.user.login === viewer)
  const answer = (value: unknown) => (value === undefined ? '' : JSON.stringify(value))
  const page = <T>(rows: T[], endpoint: string) => {
    const page = Number(/[?&]page=(\d+)/.exec(endpoint)?.[1] ?? 1)
    return rows.slice((page - 1) * 100, page * 100)
  }

  function graphql(operation: string, query: string, vars: any) {
    const input = vars.input ?? {}
    if (query.includes('reviewThreads(')) {
      if (options.legacyThreads && query.includes('subjectType'))
        return { errors: [{ message: "Field 'subjectType' doesn't exist on type 'PullRequestReviewThread'" }] }
      // as on github.com: the viewer's pending comments are in the threads (state PENDING, with their
      // review): new ones as threads of their own, replies inside the thread they answer
      const pendingNode = (comment: any) => ({
        id: comment.node_id,
        databaseId: comment.id,
        body: comment.body,
        createdAt: '',
        state: 'PENDING',
        pullRequestReview: { databaseId: comment.review_id },
        author: { login: viewer }
      })
      const strip = (thread: any) => (options.legacyThreads ? (({ subjectType: _subjectType, ...rest }: any) => rest)(thread) : thread)
      const old = state.threads.map((thread) =>
        strip({
          ...thread,
          comments: {
            nodes: [
              ...thread.comments.nodes,
              ...state.comments
                .filter(
                  (comment) =>
                    comment.in_reply_to_id && thread.comments.nodes.some((node: any) => node.databaseId === comment.in_reply_to_id)
                )
                .map(pendingNode)
            ]
          }
        })
      )
      const mine = state.comments
        .filter((comment) => !comment.in_reply_to_id)
        .map((comment) =>
          strip({
            id: `PRRT_pending${comment.id}`,
            isResolved: false,
            isOutdated: false,
            path: comment.path,
            line: comment.subject_type === 'file' ? 1 : comment.line,
            startLine: comment.start_line,
            originalLine: comment.line,
            originalStartLine: comment.start_line,
            diffSide: comment.side ?? 'RIGHT',
            startDiffSide: comment.start_side,
            subjectType: comment.subject_type === 'file' ? 'FILE' : 'LINE',
            comments: { nodes: [pendingNode(comment)] }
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
      if (options.noFileComments && input.subjectType)
        return { errors: [{ message: "InputObject 'AddPullRequestReviewThreadInput' doesn't accept argument 'subjectType'" }] }
      const id = state.nextId++
      const comment = {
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
      state.comments.push(comment)
      return {
        data: {
          addPullRequestReviewThread: { thread: { id: `PRRT_new${id}`, comments: { nodes: [{ id: comment.node_id, databaseId: id }] } } }
        }
      }
    }
    if (query.includes('addPullRequestReviewThreadReply(')) {
      const thread = state.threads.find((candidate) => candidate.id === input.pullRequestReviewThreadId)
      if (!review || input.pullRequestReviewId !== review.node_id || !thread)
        return { errors: [{ message: 'Could not resolve to a node with the global id' }] }
      const id = state.nextId++
      state.comments.push({
        id,
        node_id: `PRRC_${id}`,
        body: input.body,
        path: thread.path,
        line: thread.line,
        side: thread.diffSide,
        subject_type: 'line',
        commit_id: review.commit_id,
        review_id: review.id,
        in_reply_to_id: thread.comments.nodes[0].databaseId
      })
      return { data: { addPullRequestReviewThreadReply: { comment: { id: `PRRC_${id}`, databaseId: id } } } }
    }
    if (query.includes('updatePullRequestReviewComment(')) {
      const comment = state.comments.find((candidate) => candidate.node_id === input.pullRequestReviewCommentId)
      if (!comment) return { errors: [{ message: 'Could not resolve to a node' }] }
      comment.body = input.body
      return {
        data: {
          updatePullRequestReviewComment: { pullRequestReviewComment: { id: comment.node_id, databaseId: comment.id, body: comment.body } }
        }
      }
    }
    if (query.includes('deletePullRequestReviewComment(')) {
      const before = state.comments.length
      state.comments = state.comments.filter((comment) => comment.node_id !== input.id)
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
    return { errors: [{ message: `mock: unknown operation ${operation}` }] }
  }

  function rest(method: string, endpoint: string, body: any): unknown {
    if (endpoint === 'user') return { login: viewer }
    const match = /^repos\/([^/]+)\/([^/]+)\/(.*)$/.exec(endpoint)
    if (!match) throw ghErr(404, 'Not Found')
    const rest = match[3]
    if (method === 'GET' && rest.startsWith('pulls?')) {
      const head = /[?&]head=([^&]+)/.exec(rest)
      const want = head ? decodeURIComponent(head[1]) : null
      return page(
        state.pulls.filter((openPull) => openPull.state === 'open' && (!want || openPull.head.label === want)),
        rest
      )
    }
    if (method === 'GET' && rest.startsWith('compare/')) {
      const range = rest.slice('compare/'.length).split('?')[0]
      if (!options.compare?.[range]) throw ghErr(404, 'Not Found')
      return { merge_base_commit: { sha: options.compare[range] } }
    }
    if (method === 'GET' && rest.startsWith(`issues/${pull.number}/comments`)) return page(state.issueComments, rest)
    const pullMatch = /^pulls\/(\d+)(.*)$/.exec(rest)
    if (!pullMatch || Number(pullMatch[1]) !== state.pr.number) throw ghErr(404, 'Not Found')
    const sub = pullMatch[2].split('?')[0]
    if (method === 'GET' && sub === '') return state.pr
    if (method === 'GET' && sub === '/reviews')
      return page(
        state.reviews.filter((review) => review.state !== 'PENDING' || review.user.login === viewer),
        pullMatch[2]
      )
    if (method === 'POST' && sub === '/reviews') {
      if (pending()) throw ghErr(422, 'User can only have one pending review per pull request')
      if (body.event) throw new Error('mock: the plugin must not create a review with an event')
      const id = state.nextId++
      const review = {
        id,
        node_id: `PRR_${id}`,
        state: 'PENDING',
        body: body.body ?? '',
        commit_id: body.commit_id,
        user: { login: viewer }
      }
      state.reviews.push(review)
      return review
    }
    const reviewMatch = /^\/reviews\/(\d+)(\/comments|\/events)?$/.exec(sub)
    const existingReview = reviewMatch ? state.reviews.find((candidate) => candidate.id === Number(reviewMatch[1])) : null
    if (!reviewMatch || !existingReview) throw ghErr(404, 'Not Found')
    // as on github.com: the legacy comment shape, without line / side / start_line / subject_type
    if (method === 'GET' && reviewMatch[2] === '/comments')
      return page(
        state.comments
          .filter((comment) => comment.review_id === existingReview.id)
          .map((comment) => ({
            id: comment.id,
            node_id: comment.node_id,
            body: comment.body,
            path: comment.path,
            position: 6,
            original_position: 6,
            commit_id: comment.commit_id,
            pull_request_review_id: comment.review_id
          })),
        pullMatch[2]
      )
    if (method === 'PUT' && !reviewMatch[2]) {
      // as on github.com: a review without a body cannot get one before it is submitted
      if (!existingReview.body) throw ghErr(422, 'Could not edit a review with a missing body.')
      existingReview.body = body.body
      return existingReview
    }
    if (method === 'DELETE' && !reviewMatch[2]) {
      if (existingReview.state !== 'PENDING') throw ghErr(422, 'Can not delete a non-pending review')
      state.reviews = state.reviews.filter((review) => review !== existingReview)
      return existingReview
    }
    if (method === 'POST' && reviewMatch[2] === '/events') {
      const mine = state.comments.filter((comment) => comment.review_id === existingReview.id)
      if (body.event === 'REQUEST_CHANGES' && !(body.body ?? existingReview.body)) throw ghErr(422, 'Body is required for REQUEST_CHANGES')
      existingReview.state = { COMMENT: 'COMMENTED', APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED' }[body.event as string]
      if (body.body) existingReview.body = body.body
      existingReview.submitted_at = '2026-12-24T12:00:00Z'
      state.submitted.push({ id: existingReview.id, event: body.event, body: body.body ?? null, comments: mine.length })
      state.comments = state.comments.filter((comment) => comment.review_id !== existingReview.id)
      // what was pending is now on the PR: new threads, and replies in their threads
      for (const comment of mine) {
        const node = {
          id: comment.node_id,
          databaseId: comment.id,
          body: comment.body,
          createdAt: existingReview.submitted_at,
          state: 'SUBMITTED',
          author: { login: viewer }
        }
        const thread = comment.in_reply_to_id
          ? state.threads.find((candidate) =>
              candidate.comments.nodes.some((replyNode: any) => replyNode.databaseId === comment.in_reply_to_id)
            )
          : null
        if (thread) thread.comments.nodes.push(node)
        else
          state.threads.push({
            id: `PRRT_sub${comment.id}`,
            isResolved: false,
            isOutdated: false,
            path: comment.path,
            line: comment.line,
            startLine: comment.start_line,
            diffSide: comment.side ?? 'RIGHT',
            startDiffSide: comment.start_side,
            subjectType: comment.subject_type === 'file' ? 'FILE' : 'LINE',
            comments: { nodes: [node] }
          })
      }
      return existingReview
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
    const inputIndex = args.indexOf('--input')
    const body = inputIndex >= 0 ? JSON.parse(fs.readFileSync(args[inputIndex + 1], 'utf8')) : undefined
    if (args[1] === 'graphql') {
      const operation = /^(query|mutation)\([^)]*\)\{(\w+)/.exec(body.query)?.[2] ?? '?'
      calls.push({ kind: 'graphql', method: 'POST', endpoint: 'graphql', host, body, op: operation, vars: body.variables })
      const answer = graphql(operation, body.query, body.variables)
      return JSON.stringify(answer)
    }
    const methodIndex = args.indexOf('-X')
    const method = methodIndex >= 0 ? args[methodIndex + 1] : 'GET'
    const endpoint = args[args.length - 1]
    calls.push({ kind: 'rest', method, endpoint, host, body: body ?? null })
    return answer(rest(method, endpoint, body))
  }
  const ops = (name: string) => calls.filter((call) => call.kind === 'graphql' && call.op === name)
  return {
    run,
    calls,
    fetches,
    state,
    ops,
    writes: () =>
      calls.filter(
        (call) => (call.kind === 'rest' && call.method !== 'GET') || (call.kind === 'graphql' && /^mutation/.test(call.body.query))
      )
  }
}
