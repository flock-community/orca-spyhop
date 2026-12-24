// GitLab review flow through glab (the owner's login; the plugin holds no token): MR discussions,
// the person's draft notes, positions for diff lines, bulk publish and resolving threads.
// Writes only ever go to these endpoints of one MR, and only when the panel asks for them:
//   POST/PUT/DELETE  …/merge_requests/:iid/draft_notes[/:id]   (drafts: only the author sees them)
//   POST             …/merge_requests/:iid/draft_notes/bulk_publish
//   PUT              …/merge_requests/:iid/discussions/:id       (resolve / unresolve)
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ReviewError, type Run } from './exec.ts'
import type { DiffLine, ModelFile } from './types.ts'
import type { NewDraft, OpenRequest, Provider, RequestInfo } from './provider.ts'

export type DiffRefs = { base_sha: string; start_sha: string; head_sha: string }
export type GlabApi = {
  get(endpoint: string, opts?: { paginate?: boolean }): unknown
  send(method: 'POST' | 'PUT' | 'DELETE', endpoint: string, body?: unknown): unknown
}

const WRITE_ENDPOINT = /^projects\/[^/]+\/merge_requests\/\d+\/(draft_notes(\/\d+|\/bulk_publish)?|discussions\/[0-9a-f]+)$/

/** glab api for one GitLab host. A body goes through a private temp file (`--input`), never argv. */
export function makeGlab(run: Run, cwd: string, host: string): GlabApi {
  return {
    get(endpoint, opts) {
      const out = run('glab', ['api', '--hostname', host, ...(opts?.paginate ? ['--paginate'] : []), endpoint], cwd)
      return out.trim() ? JSON.parse(out) : null
    },
    send(method, endpoint, body) {
      if (!WRITE_ENDPOINT.test(endpoint)) throw new ReviewError('bad_endpoint', `Refusing to ${method} ${endpoint}.`)
      let dir: string | null = null
      try {
        const args = ['api', '--hostname', host, '-X', method]
        if (body !== undefined) {
          dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-body-'))
          const file = path.join(dir, 'body.json')
          fs.writeFileSync(file, JSON.stringify(body), { mode: 0o600 })
          args.push('--input', file)
        }
        args.push(endpoint)
        const out = run('glab', args, cwd)
        return out.trim() ? JSON.parse(out) : null
      } finally {
        if (dir) fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  }
}

const enc = (p: string) => encodeURIComponent(p)
export const mrPath = (projectPath: string, iid: number) => `projects/${enc(projectPath)}/merge_requests/${iid}`

/** Turns a glab failure into a readable error (GitLab's message, without the stack). */
export function glabError(e: unknown, what: string): ReviewError {
  if (e instanceof ReviewError) return e
  const msg = String((e as Error)?.message ?? e)
  const m = /\{"message":\s*(".*?"|\{.*?\}|\[.*?\])/.exec(msg)
  const detail = m ? m[1].replace(/^"|"$/g, '') : msg.split('\n').slice(0, 2).join(' ')
  const code = /\b401\b|\b403\b/.test(msg)
    ? 'gitlab_denied'
    : /\b404\b/.test(msg)
      ? 'gitlab_not_found'
      : /\b400\b|\b422\b/.test(msg)
        ? 'gitlab_rejected'
        : 'glab_failed'
  return new ReviewError(
    code,
    `${what}: ${detail}`,
    code === 'gitlab_denied' ? 'Check `glab auth status`: the login needs the api scope to write comments.' : undefined
  )
}

// ---------- read ----------

export type Note = {
  id: number
  author: string | null
  authorName: string | null
  body: string
  createdAt: string
  system: boolean
  resolvable: boolean
  resolved: boolean
}
export type Position = {
  base_sha?: string
  start_sha?: string
  head_sha?: string
  position_type?: string
  old_path?: string | null
  new_path?: string | null
  old_line?: number | null
  new_line?: number | null
  line_range?: unknown
}
export type Discussion = {
  id: string
  resolvable: boolean
  resolved: boolean
  position: Position | null
  notes: Note[]
  /** false: shown, but there is nothing to reply to (GitHub conversation comments). */
  canReply?: boolean
  /** Set by hosts that say so themselves (GitHub); else the panel compares head SHAs. */
  outdated?: boolean
}
export type Draft = {
  id: number
  note: string
  position: Position | null
  replyTo: string | null
  resolveDiscussion: boolean
}

type RawNote = {
  id: number
  body: string
  author?: { username?: string; name?: string }
  created_at: string
  system?: boolean
  resolvable?: boolean
  resolved?: boolean
  position?: Position | null
}

export function listDiscussions(g: GlabApi, projectPath: string, iid: number): Discussion[] {
  const raw = g.get(`${mrPath(projectPath, iid)}/discussions?per_page=100`, { paginate: true })
  const list = Array.isArray(raw) ? (raw as { id: string; notes?: RawNote[] }[]) : []
  const out: Discussion[] = []
  for (const d of list) {
    const notes = (d.notes ?? []).filter((n) => !n.system)
    if (!notes.length) continue
    const resolvable = notes.some((n) => n.resolvable)
    out.push({
      id: d.id,
      resolvable,
      resolved: resolvable && notes.filter((n) => n.resolvable).every((n) => n.resolved),
      position: notes[0].position ?? null,
      notes: notes.map((n) => ({
        id: n.id,
        author: n.author?.username ?? null,
        authorName: n.author?.name ?? null,
        body: n.body,
        createdAt: n.created_at,
        system: !!n.system,
        resolvable: !!n.resolvable,
        resolved: !!n.resolved
      }))
    })
  }
  return out
}

type RawDraft = { id: number; note: string; position?: Position | null; discussion_id?: string | null; resolve_discussion?: boolean }
const toDraft = (d: RawDraft): Draft => ({
  id: d.id,
  note: d.note,
  position: d.position && (d.position.new_path || d.position.old_path) ? d.position : null,
  replyTo: d.discussion_id ?? null,
  resolveDiscussion: !!d.resolve_discussion
})

export function listDrafts(g: GlabApi, projectPath: string, iid: number): Draft[] {
  const raw = g.get(`${mrPath(projectPath, iid)}/draft_notes?per_page=100`, { paginate: true })
  return Array.isArray(raw) ? (raw as RawDraft[]).map(toDraft) : []
}

export function currentRefs(g: GlabApi, projectPath: string, iid: number): DiffRefs {
  const mr = g.get(mrPath(projectPath, iid)) as { diff_refs?: DiffRefs | null } | null
  const r = mr?.diff_refs
  if (!r?.base_sha || !r.head_sha || !r.start_sha)
    throw new ReviewError('no_diff_refs', `MR !${iid} has no diff refs yet. Try again shortly.`)
  return { base_sha: r.base_sha, start_sha: r.start_sha, head_sha: r.head_sha }
}

// ---------- positions ----------

/** Where a diff line is, in GitLab's terms. `oldPos` / `newPos` are the parser's counters (also
 *  set for the side a line is not on), which GitLab's line codes use. */
export type LineRef = {
  type: 'new' | 'old' | 'context'
  oldLine: number | null
  newLine: number | null
  oldPos: number
  newPos: number
  text: string
}

/** Every line of a hunk with GitLab's counters (Gitlab::Diff::Parser): '+' keeps old, '-' keeps new. */
export function hunkLineRefs(h: { header: string; lines: DiffLine[] }): (LineRef | null)[] {
  const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(h.header)
  let o = m ? Number(m[1]) : 0
  let n = m ? Number(m[2]) : 0
  return h.lines.map((l) => {
    if (l[0] === '\\') return null
    if (l[0] === '+') return { type: 'new', oldLine: null, newLine: l[2] ?? n, oldPos: o, newPos: n++, text: l[3] }
    if (l[0] === '-') return { type: 'old', oldLine: l[1] ?? o, newLine: null, oldPos: o++, newPos: n, text: l[3] }
    return { type: 'context', oldLine: l[1] ?? o, newLine: l[2] ?? n, oldPos: o++, newPos: n++, text: l[3] }
  })
}

export function lineAt(f: Pick<ModelFile, 'hunks'>, at: { h: number; i: number }): LineRef {
  const hunk = f.hunks?.[at.h]
  const ref = hunk ? hunkLineRefs(hunk)[at.i] : null
  if (!ref) throw new ReviewError('bad_line', 'That line is not in the diff.')
  return ref
}

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex')
export const lineCode = (file: string, r: LineRef) => `${sha1(file)}_${r.oldPos}_${r.newPos}`

export type PathPair = { old_path: string; new_path: string }
export const pathsOf = (f: Pick<ModelFile, 'path' | 'oldPath'>): PathPair => ({ old_path: f.oldPath ?? f.path, new_path: f.path })

/** A text position for one line or a range (GitLab anchors the note on the range's last line). */
export function textPosition(refs: DiffRefs, paths: PathPair, start: LineRef, end: LineRef = start): Position {
  const pos: Position & Record<string, unknown> = { ...refs, position_type: 'text', ...paths }
  if (end.type !== 'old') pos.new_line = end.newLine
  if (end.type !== 'new') pos.old_line = end.oldLine
  if (start !== end) {
    const point = (r: LineRef) => ({
      line_code: lineCode(paths.new_path, r),
      type: r.type === 'context' ? null : r.type,
      old_line: r.type === 'new' ? null : r.oldLine,
      new_line: r.type === 'old' ? null : r.newLine
    })
    pos.line_range = { start: point(start), end: point(end) }
  }
  return pos
}

export const filePosition = (refs: DiffRefs, paths: PathPair): Position => ({ ...refs, position_type: 'file', ...paths })

/**
 * The MR head moved since the panel's model was built. A line keeps its place only when the same
 * text is still at the same line number on its side in the new refs; else the person must reload.
 */
export function lineStillThere(show: (rev: string, file: string) => string | null, now: DiffRefs, paths: PathPair, r: LineRef): boolean {
  const side =
    r.type === 'old'
      ? { rev: now.base_sha, file: paths.old_path, line: r.oldLine }
      : { rev: now.head_sha, file: paths.new_path, line: r.newLine }
  if (side.line == null) return false
  const text = show(side.rev, side.file)
  if (text == null) return false
  return text.split('\n')[side.line - 1] === r.text
}

export const sameRefs = (a: DiffRefs, b: { base: string; head: string; start?: string }) =>
  a.head_sha === b.head && a.base_sha === b.base && (!b.start || a.start_sha === b.start)

// ---------- write ----------

export type DraftBody = { note: string; position?: Position; in_reply_to_discussion_id?: string; resolve_discussion?: boolean }

export function createDraft(g: GlabApi, projectPath: string, iid: number, body: DraftBody): Draft {
  return toDraft(g.send('POST', `${mrPath(projectPath, iid)}/draft_notes`, body) as RawDraft)
}
export function updateDraft(g: GlabApi, projectPath: string, iid: number, id: number, body: { note: string; position?: Position }): Draft {
  return toDraft(g.send('PUT', `${mrPath(projectPath, iid)}/draft_notes/${id}`, body) as RawDraft)
}
export function deleteDraft(g: GlabApi, projectPath: string, iid: number, id: number): void {
  g.send('DELETE', `${mrPath(projectPath, iid)}/draft_notes/${id}`)
}
export function publishDrafts(g: GlabApi, projectPath: string, iid: number): void {
  g.send('POST', `${mrPath(projectPath, iid)}/draft_notes/bulk_publish`)
}
export function setResolved(g: GlabApi, projectPath: string, iid: number, discussionId: string, resolved: boolean): Discussion | null {
  if (!/^[0-9a-f]+$/.test(discussionId)) throw new ReviewError('bad_discussion', 'Not a discussion id.')
  const d = g.send('PUT', `${mrPath(projectPath, iid)}/discussions/${discussionId}`, { resolved }) as {
    id: string
    notes?: RawNote[]
  } | null
  return d?.id ? { id: d.id, resolvable: true, resolved, position: d.notes?.[0]?.position ?? null, notes: [] } : null
}

/** A one-line description of where a draft or thread sits, for the confirmation list. */
export function whereText(p: Position | null, replyTo?: string | null): string {
  if (replyTo) return 'reply to a thread'
  if (!p) return 'general comment'
  const file = p.new_path ?? p.old_path ?? '?'
  if (p.position_type === 'file') return `${file} (whole file)`
  const range = p.line_range as { start?: { new_line?: number | null; old_line?: number | null } } | undefined
  const end = p.new_line ?? p.old_line
  const start = range?.start ? (range.start.new_line ?? range.start.old_line) : null
  const side = p.new_line == null && p.old_line != null ? ' (old)' : ''
  return `${file}:${start && start !== end ? `${start}-` : ''}${end ?? '?'}${side}`
}

// ---------- the provider ----------

type RawMr = {
  iid: number
  title: string
  description?: string | null
  web_url: string
  source_branch: string
  target_branch: string
  state: string
  draft?: boolean
  work_in_progress?: boolean
  author?: { username?: string }
  project_id?: number
  diff_refs?: { base_sha: string; head_sha: string; start_sha: string } | null
  source_project_id?: number
  target_project_id?: number
}
type RawListMr = { iid: number; title: string; source_branch: string; target_branch: string }

export const isFork = (mr: { source_project_id?: number; target_project_id?: number; project_id?: number }) =>
  mr.source_project_id != null && mr.source_project_id !== (mr.target_project_id ?? mr.project_id)

/** GitLab through glab: every call is for `projectPath` on `host`. */
export function gitlabProvider(run: Run, cwd: string, host: string, projectPath: string): Provider {
  const g = makeGlab(run, cwd, host)
  const getRaw = (iid: number): RawMr => {
    try {
      return g.get(mrPath(projectPath, iid)) as RawMr
    } catch (e) {
      const msg = String((e as Error).message)
      if (/404/.test(msg)) throw new ReviewError('mr_not_found', `MR !${iid} was not found in ${projectPath} on ${host}.`)
      throw new ReviewError('glab_failed', `glab could not read MR !${iid}: ${msg}`, 'Check `glab auth status` for this GitLab host.')
    }
  }
  return {
    kind: 'gitlab',
    events: ['COMMENT'],
    openForBranch(branch) {
      const list = g.get(`projects/${enc(projectPath)}/merge_requests?state=opened&source_branch=${enc(branch)}&per_page=20`)
      return Array.isArray(list) ? (list as RawListMr[]).map((m) => ({ iid: m.iid, title: m.title, target: m.target_branch })) : []
    },
    getRequest(iid) {
      const mr = getRaw(iid)
      const r = mr.diff_refs
      if (!r?.base_sha || !r.head_sha)
        throw new ReviewError('no_diff_refs', `MR !${mr.iid} has no diff refs yet (GitLab is still preparing it). Try again shortly.`)
      return {
        number: mr.iid,
        title: mr.title,
        description: mr.description ?? '',
        author: mr.author?.username ?? null,
        url: mr.web_url,
        state: mr.state,
        draft: !!(mr.draft ?? mr.work_in_progress),
        source: mr.source_branch,
        target: mr.target_branch,
        projectId: mr.project_id ?? null,
        fork: isFork(mr),
        refs: { base_sha: r.base_sha, start_sha: r.start_sha, head_sha: r.head_sha }
      } satisfies RequestInfo
    },
    finishRefs: (info) => ({ base_sha: info.refs.base_sha!, start_sha: info.refs.start_sha, head_sha: info.refs.head_sha }),
    currentRefs: (iid) => currentRefs(g, projectPath, iid),
    listOpen(maxPages = 3) {
      const map = new Map<string, OpenRequest>()
      for (let page = 1; page <= maxPages; page++) {
        const rows = g.get(`projects/${enc(projectPath)}/merge_requests?state=opened&per_page=100&page=${page}`) as RawListMr[]
        if (!Array.isArray(rows)) break
        for (const r of rows) {
          const prev = map.get(r.source_branch)
          if (!prev || r.iid > prev.iid) map.set(r.source_branch, { iid: r.iid, title: r.title, target: r.target_branch })
        }
        if (rows.length < 100) break
      }
      return map
    },
    fetchPlan: (info, remote) => ({
      branches: info.fork ? [info.target] : [info.source, info.target],
      requestRef: { src: `refs/merge-requests/${info.number}/head`, dst: `refs/remotes/${remote}/merge-requests/${info.number}` }
    }),
    listThreads: (iid) => listDiscussions(g, projectPath, iid),
    listDrafts: (iid) => listDrafts(g, projectPath, iid),
    createDraft(iid, d: NewDraft) {
      if (d.kind === 'general') return { draft: createDraft(g, projectPath, iid, { note: d.note }), warning: null }
      if (d.kind === 'reply')
        return {
          draft: createDraft(g, projectPath, iid, {
            note: d.note,
            in_reply_to_discussion_id: d.threadId,
            ...(d.resolve ? { resolve_discussion: true } : {})
          }),
          warning: null
        }
      if (d.kind === 'file') {
        try {
          return { draft: createDraft(g, projectPath, iid, { note: d.note, position: filePosition(d.refs, d.paths) }), warning: null }
        } catch (e) {
          const err = glabError(e, 'GitLab refused a file comment')
          if (err.code !== 'gitlab_rejected') throw err
          // older GitLab without file-level positions: a general comment naming the file
          const draft = createDraft(g, projectPath, iid, { note: `**\`${d.paths.new_path}\`**\n\n${d.note}` })
          return {
            draft,
            warning: `This GitLab does not take whole-file comments (${err.message}); saved as a general comment that names the file.`
          }
        }
      }
      try {
        return {
          draft: createDraft(g, projectPath, iid, { note: d.note, position: textPosition(d.refs, d.paths, d.start, d.end) }),
          warning: null
        }
      } catch (e) {
        throw glabError(e, 'GitLab refused the draft comment')
      }
    },
    updateDraft: (iid, id, note) => updateDraft(g, projectPath, iid, id, { note }),
    deleteDraft: (iid, id) => deleteDraft(g, projectPath, iid, id),
    submit(iid, event) {
      if (event !== 'COMMENT')
        throw new ReviewError('bad_event', 'GitLab reviews are published as comments; approve the MR on GitLab itself.')
      publishDrafts(g, projectPath, iid)
      return { warnings: [] }
    },
    setResolved(iid, id, resolved) {
      setResolved(g, projectPath, iid, id, resolved)
    },
    validThreadId: (id) => /^[0-9a-f]+$/.test(id),
    error: glabError
  }
}
