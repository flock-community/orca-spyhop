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
  const code = /\b401\b|\b403\b/.test(msg) ? 'gitlab_denied' : /\b404\b/.test(msg) ? 'gitlab_not_found' : /\b400\b|\b422\b/.test(msg) ? 'gitlab_rejected' : 'glab_failed'
  return new ReviewError(code, `${what}: ${detail}`, code === 'gitlab_denied' ? 'Check `glab auth status`: the login needs the api scope to write comments.' : undefined)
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
  if (!r?.base_sha || !r.head_sha || !r.start_sha) throw new ReviewError('no_diff_refs', `MR !${iid} has no diff refs yet. Try again shortly.`)
  return { base_sha: r.base_sha, start_sha: r.start_sha, head_sha: r.head_sha }
}

// ---------- positions ----------

/** Where a diff line is, in GitLab's terms. `oldPos` / `newPos` are the parser's counters (also
 *  set for the side a line is not on), which GitLab's line codes use. */
export type LineRef = { type: 'new' | 'old' | 'context'; oldLine: number | null; newLine: number | null; oldPos: number; newPos: number; text: string }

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
    const point = (r: LineRef) => ({ line_code: lineCode(paths.new_path, r), type: r.type === 'context' ? null : r.type, old_line: r.type === 'new' ? null : r.oldLine, new_line: r.type === 'old' ? null : r.newLine })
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
  const side = r.type === 'old' ? { rev: now.base_sha, file: paths.old_path, line: r.oldLine } : { rev: now.head_sha, file: paths.new_path, line: r.newLine }
  if (side.line == null) return false
  const text = show(side.rev, side.file)
  if (text == null) return false
  return text.split('\n')[side.line - 1] === r.text
}

export const sameRefs = (a: DiffRefs, b: { base: string; head: string; start?: string }) => a.head_sha === b.head && a.base_sha === b.base && (!b.start || a.start_sha === b.start)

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
  const d = g.send('PUT', `${mrPath(projectPath, iid)}/discussions/${discussionId}`, { resolved }) as { id: string; notes?: RawNote[] } | null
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
  const start = range?.start ? range.start.new_line ?? range.start.old_line : null
  const side = p.new_line == null && p.old_line != null ? ' (old)' : ''
  return `${file}:${start && start !== end ? `${start}-` : ''}${end ?? '?'}${side}`
}
