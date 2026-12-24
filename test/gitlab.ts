// A mocked GitLab behind a fake `glab api` (never the network): MR, discussions, draft notes,
// bulk publish and resolve, with every call recorded with its method, endpoint and JSON body.
import fs from 'node:fs'

export type Call = { method: string; endpoint: string; body: any; paginate: boolean }

export function mockGitlab(
  real: (cmd: string, args: string[], cwd: string) => string,
  mr: Record<string, unknown>,
  opts: { discussions?: unknown[]; drafts?: any[]; rejectFilePositions?: boolean } = {}
) {
  const state = {
    mr,
    discussions: opts.discussions ?? [],
    drafts: opts.drafts ?? ([] as any[]),
    nextId: 500,
    published: 0,
    resolved: [] as [string, boolean][]
  }
  const calls: Call[] = []
  const run = (cmd: string, args: string[], cwd: string) => {
    if (cmd === 'git' && args[0] === 'fetch') return '' // no network in tests
    if (cmd !== 'glab') return real(cmd, args, cwd)
    const endpoint = args[args.length - 1]
    const xi = args.indexOf('-X')
    const method = xi >= 0 ? args[xi + 1] : 'GET'
    const ii = args.indexOf('--input')
    const body = ii >= 0 ? JSON.parse(fs.readFileSync(args[ii + 1], 'utf8')) : null
    calls.push({ method, endpoint, body, paginate: args.includes('--paginate') })
    const base = /^projects\/[^/]+\/merge_requests\/(\d+)/.exec(endpoint)
    if (!base) throw new Error(`glab: 404 Not Found (${endpoint})`)
    const rest = endpoint.slice(base[0].length)
    if (method === 'GET' && (rest === '' || rest.startsWith('?'))) return JSON.stringify(state.mr)
    if (method === 'GET' && rest.startsWith('/discussions')) return JSON.stringify(state.discussions)
    if (method === 'GET' && rest.startsWith('/draft_notes')) return JSON.stringify(state.drafts)
    if (method === 'POST' && rest === '/draft_notes') {
      if (opts.rejectFilePositions && body.position?.position_type === 'file')
        throw new Error('glab api failed: 400 Bad Request {"message":"position is invalid"}')
      const d = {
        id: state.nextId++,
        note: body.note,
        position: body.position ?? null,
        discussion_id: body.in_reply_to_discussion_id ?? null,
        resolve_discussion: !!body.resolve_discussion
      }
      state.drafts.push(d)
      return JSON.stringify(d)
    }
    const dm = /^\/draft_notes\/(\d+)$/.exec(rest)
    if (dm && method === 'PUT') {
      const d = state.drafts.find((x) => x.id === Number(dm[1]))
      if (!d) throw new Error('glab api failed: 404 Not Found')
      d.note = body.note
      return JSON.stringify(d)
    }
    if (dm && method === 'DELETE') {
      state.drafts = state.drafts.filter((x) => x.id !== Number(dm[1]))
      return ''
    }
    if (method === 'POST' && rest === '/draft_notes/bulk_publish') {
      state.published += state.drafts.length
      state.drafts = []
      return ''
    }
    const rm = /^\/discussions\/([0-9a-f]+)$/.exec(rest)
    if (rm && method === 'PUT') {
      state.resolved.push([rm[1], body.resolved])
      return JSON.stringify({ id: rm[1], notes: [] })
    }
    throw new Error(`glab: 404 Not Found (${method} ${endpoint})`)
  }
  return { run, calls, state, writes: () => calls.filter((c) => c.method !== 'GET') }
}
