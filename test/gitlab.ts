// A mocked GitLab behind a fake `glab api` (never the network): MR, discussions, draft notes,
// bulk publish and resolve, with every call recorded with its method, endpoint and JSON body.
import fs from 'node:fs'

export type Call = { method: string; endpoint: string; body: any; paginate: boolean }

export function mockGitlab(
  real: (cmd: string, args: string[], cwd: string) => string,
  mergeRequest: Record<string, unknown>,
  options: { discussions?: unknown[]; drafts?: any[]; rejectFilePositions?: boolean } = {}
) {
  const state = {
    mr: mergeRequest,
    discussions: options.discussions ?? [],
    drafts: options.drafts ?? ([] as any[]),
    nextId: 500,
    published: 0,
    resolved: [] as [string, boolean][]
  }
  const calls: Call[] = []
  const run = (cmd: string, args: string[], cwd: string) => {
    if (cmd === 'git' && args[0] === 'fetch') return '' // no network in tests
    if (cmd !== 'glab') return real(cmd, args, cwd)
    const endpoint = args[args.length - 1]
    const methodIndex = args.indexOf('-X')
    const method = methodIndex >= 0 ? args[methodIndex + 1] : 'GET'
    const inputIndex = args.indexOf('--input')
    const body = inputIndex >= 0 ? JSON.parse(fs.readFileSync(args[inputIndex + 1], 'utf8')) : null
    calls.push({ method, endpoint, body, paginate: args.includes('--paginate') })
    const base = /^projects\/[^/]+\/merge_requests\/(\d+)/.exec(endpoint)
    if (!base) throw new Error(`glab: 404 Not Found (${endpoint})`)
    const rest = endpoint.slice(base[0].length)
    if (method === 'GET' && (rest === '' || rest.startsWith('?'))) return JSON.stringify(state.mr)
    if (method === 'GET' && rest.startsWith('/discussions')) return JSON.stringify(state.discussions)
    if (method === 'GET' && rest.startsWith('/draft_notes')) return JSON.stringify(state.drafts)
    if (method === 'POST' && rest === '/draft_notes') {
      if (options.rejectFilePositions && body.position?.position_type === 'file')
        throw new Error('glab api failed: 400 Bad Request {"message":"position is invalid"}')
      const draft = {
        id: state.nextId++,
        note: body.note,
        position: body.position ?? null,
        discussion_id: body.in_reply_to_discussion_id ?? null,
        resolve_discussion: !!body.resolve_discussion
      }
      state.drafts.push(draft)
      return JSON.stringify(draft)
    }
    const match = /^\/draft_notes\/(\d+)$/.exec(rest)
    if (match && method === 'PUT') {
      const draft = state.drafts.find((candidate) => candidate.id === Number(match[1]))
      if (!draft) throw new Error('glab api failed: 404 Not Found')
      draft.note = body.note
      return JSON.stringify(draft)
    }
    if (match && method === 'DELETE') {
      state.drafts = state.drafts.filter((draft) => draft.id !== Number(match[1]))
      return ''
    }
    if (method === 'POST' && rest === '/draft_notes/bulk_publish') {
      state.published += state.drafts.length
      state.drafts = []
      return ''
    }
    const discussionMatch = /^\/discussions\/([0-9a-f]+)$/.exec(rest)
    if (discussionMatch && method === 'PUT') {
      state.resolved.push([discussionMatch[1], body.resolved])
      return JSON.stringify({ id: discussionMatch[1], notes: [] })
    }
    throw new Error(`glab: 404 Not Found (${method} ${endpoint})`)
  }
  return { run, calls, state, writes: () => calls.filter((call) => call.method !== 'GET') }
}
