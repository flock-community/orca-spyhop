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
  get(endpoint: string, options?: { paginate?: boolean }): unknown
  send(method: 'POST' | 'PUT' | 'DELETE', endpoint: string, body?: unknown): unknown
}

const WRITE_ENDPOINT = /^projects\/[^/]+\/merge_requests\/\d+\/(draft_notes(\/\d+|\/bulk_publish)?|discussions\/[0-9a-f]+)$/

/** glab api for one GitLab host. A body goes through a private temp file (`--input`), never argv. */
export function makeGlab(run: Run, cwd: string, host: string): GlabApi {
  return {
    get(endpoint, options) {
      const out = run('glab', ['api', '--hostname', host, ...(options?.paginate ? ['--paginate'] : []), endpoint], cwd)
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

const encodePath = (projectPath: string) => encodeURIComponent(projectPath)
/** The API path of a merge request: `projects/<encoded path>/merge_requests/<iid>`. */
export const mergeRequestPath = (projectPath: string, iid: number) => `projects/${encodePath(projectPath)}/merge_requests/${iid}`

/** Turns a glab failure into a readable error (GitLab's message, without the stack). */
export function glabError(cause: unknown, what: string): ReviewError {
  if (cause instanceof ReviewError) return cause
  const message = String((cause as Error)?.message ?? cause)
  const match = /\{"message":\s*(".*?"|\{.*?\}|\[.*?\])/.exec(message)
  const detail = match ? match[1].replace(/^"|"$/g, '') : message.split('\n').slice(0, 2).join(' ')
  const code = /\b401\b|\b403\b/.test(message)
    ? 'gitlab_denied'
    : /\b404\b/.test(message)
      ? 'gitlab_not_found'
      : /\b400\b|\b422\b/.test(message)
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

/** The MR's discussions with their notes, system notes left out. */
export function listDiscussions(glab: GlabApi, projectPath: string, iid: number): Discussion[] {
  const raw = glab.get(`${mergeRequestPath(projectPath, iid)}/discussions?per_page=100`, { paginate: true })
  const list = Array.isArray(raw) ? (raw as { id: string; notes?: RawNote[] }[]) : []
  const out: Discussion[] = []
  for (const discussion of list) {
    const notes = (discussion.notes ?? []).filter((note) => !note.system)
    if (!notes.length) continue
    const resolvable = notes.some((note) => note.resolvable)
    out.push({
      id: discussion.id,
      resolvable,
      resolved: resolvable && notes.filter((note) => note.resolvable).every((note) => note.resolved),
      position: notes[0].position ?? null,
      notes: notes.map((note) => ({
        id: note.id,
        author: note.author?.username ?? null,
        authorName: note.author?.name ?? null,
        body: note.body,
        createdAt: note.created_at,
        system: !!note.system,
        resolvable: !!note.resolvable,
        resolved: !!note.resolved
      }))
    })
  }
  return out
}

type RawDraft = { id: number; note: string; position?: Position | null; discussion_id?: string | null; resolve_discussion?: boolean }
const toDraft = (draft: RawDraft): Draft => ({
  id: draft.id,
  note: draft.note,
  position: draft.position && (draft.position.new_path || draft.position.old_path) ? draft.position : null,
  replyTo: draft.discussion_id ?? null,
  resolveDiscussion: !!draft.resolve_discussion
})

/** The person's draft notes on the MR. */
export function listDrafts(glab: GlabApi, projectPath: string, iid: number): Draft[] {
  const raw = glab.get(`${mergeRequestPath(projectPath, iid)}/draft_notes?per_page=100`, { paginate: true })
  return Array.isArray(raw) ? (raw as RawDraft[]).map(toDraft) : []
}

/** The MR's current diff_refs (base, start and head SHA); throws when GitLab has none. */
export function currentRefs(glab: GlabApi, projectPath: string, iid: number): DiffRefs {
  const mergeRequest = glab.get(mergeRequestPath(projectPath, iid)) as { diff_refs?: DiffRefs | null } | null
  const diffRefs = mergeRequest?.diff_refs
  if (!diffRefs?.base_sha || !diffRefs.head_sha || !diffRefs.start_sha)
    throw new ReviewError('no_diff_refs', `MR !${iid} has no diff refs yet. Try again shortly.`)
  return { base_sha: diffRefs.base_sha, start_sha: diffRefs.start_sha, head_sha: diffRefs.head_sha }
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
export function hunkLineRefs(hunk: { header: string; lines: DiffLine[] }): (LineRef | null)[] {
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(hunk.header)
  let oldLine = match ? Number(match[1]) : 0
  let newLine = match ? Number(match[2]) : 0
  return hunk.lines.map((line) => {
    if (line[0] === '\\') return null
    if (line[0] === '+')
      return { type: 'new', oldLine: null, newLine: line[2] ?? newLine, oldPos: oldLine, newPos: newLine++, text: line[3] }
    if (line[0] === '-')
      return { type: 'old', oldLine: line[1] ?? oldLine, newLine: null, oldPos: oldLine++, newPos: newLine, text: line[3] }
    return {
      type: 'context',
      oldLine: line[1] ?? oldLine,
      newLine: line[2] ?? newLine,
      oldPos: oldLine++,
      newPos: newLine++,
      text: line[3]
    }
  })
}

/** The line reference of a `{ h, i }` (hunk, line index) position in a model file's hunks. */
export function lineAt(file: Pick<ModelFile, 'hunks'>, at: { h: number; i: number }): LineRef {
  const hunk = file.hunks?.[at.h]
  const ref = hunk ? hunkLineRefs(hunk)[at.i] : null
  if (!ref) throw new ReviewError('bad_line', 'That line is not in the diff.')
  return ref
}

const sha1 = (text: string) => createHash('sha1').update(text).digest('hex')
/** GitLab's line_code of a line: the file path's SHA-1 with the old and new line numbers. */
export const lineCode = (file: string, lineRef: LineRef) => `${sha1(file)}_${lineRef.oldPos}_${lineRef.newPos}`

export type PathPair = { old_path: string; new_path: string }
/** The old / new path pair of a model file, as GitLab positions name them. */
export const pathsOf = (file: Pick<ModelFile, 'path' | 'oldPath'>): PathPair => ({
  old_path: file.oldPath ?? file.path,
  new_path: file.path
})

/** A text position for one line or a range (GitLab anchors the note on the range's last line). */
export function textPosition(refs: DiffRefs, paths: PathPair, start: LineRef, end: LineRef = start): Position {
  const position: Position & Record<string, unknown> = { ...refs, position_type: 'text', ...paths }
  if (end.type !== 'old') position.new_line = end.newLine
  if (end.type !== 'new') position.old_line = end.oldLine
  if (start !== end) {
    const point = (lineRef: LineRef) => ({
      line_code: lineCode(paths.new_path, lineRef),
      type: lineRef.type === 'context' ? null : lineRef.type,
      old_line: lineRef.type === 'new' ? null : lineRef.oldLine,
      new_line: lineRef.type === 'old' ? null : lineRef.newLine
    })
    position.line_range = { start: point(start), end: point(end) }
  }
  return position
}

/** A position on a whole file (no line). */
export const filePosition = (refs: DiffRefs, paths: PathPair): Position => ({ ...refs, position_type: 'file', ...paths })

/**
 * The MR head moved since the panel's model was built. A line keeps its place only when the same
 * text is still at the same line number on its side in the new refs; else the person must reload.
 */
export function lineStillThere(
  show: (rev: string, file: string) => string | null,
  now: DiffRefs,
  paths: PathPair,
  lineRef: LineRef
): boolean {
  const side =
    lineRef.type === 'old'
      ? { rev: now.base_sha, file: paths.old_path, line: lineRef.oldLine }
      : { rev: now.head_sha, file: paths.new_path, line: lineRef.newLine }
  if (side.line == null) return false
  const text = show(side.rev, side.file)
  if (text == null) return false
  return text.split('\n')[side.line - 1] === lineRef.text
}

/** Whether the MR's refs are the ones the model was built from. */
export const sameRefs = (refs: DiffRefs, other: { base: string; head: string; start?: string }) =>
  refs.head_sha === other.head && refs.base_sha === other.base && (!other.start || refs.start_sha === other.start)

// ---------- write ----------

export type DraftBody = { note: string; position?: Position; in_reply_to_discussion_id?: string; resolve_discussion?: boolean }

/** Creates a draft note (a line, file, general or reply draft). */
export function createDraft(glab: GlabApi, projectPath: string, iid: number, body: DraftBody): Draft {
  return toDraft(glab.send('POST', `${mergeRequestPath(projectPath, iid)}/draft_notes`, body) as RawDraft)
}
/** Changes a draft note's text (and position). */
export function updateDraft(
  glab: GlabApi,
  projectPath: string,
  iid: number,
  id: number,
  body: { note: string; position?: Position }
): Draft {
  return toDraft(glab.send('PUT', `${mergeRequestPath(projectPath, iid)}/draft_notes/${id}`, body) as RawDraft)
}
/** Deletes a draft note. */
export function deleteDraft(glab: GlabApi, projectPath: string, iid: number, id: number): void {
  glab.send('DELETE', `${mergeRequestPath(projectPath, iid)}/draft_notes/${id}`)
}
/** Publishes all the person's draft notes on the MR. */
export function publishDrafts(glab: GlabApi, projectPath: string, iid: number): void {
  glab.send('POST', `${mergeRequestPath(projectPath, iid)}/draft_notes/bulk_publish`)
}
/** Resolves or reopens a discussion; returns it as GitLab answers. */
export function setResolved(glab: GlabApi, projectPath: string, iid: number, discussionId: string, resolved: boolean): Discussion | null {
  if (!/^[0-9a-f]+$/.test(discussionId)) throw new ReviewError('bad_discussion', 'Not a discussion id.')
  const discussion = glab.send('PUT', `${mergeRequestPath(projectPath, iid)}/discussions/${discussionId}`, { resolved }) as {
    id: string
    notes?: RawNote[]
  } | null
  return discussion?.id
    ? { id: discussion.id, resolvable: true, resolved, position: discussion.notes?.[0]?.position ?? null, notes: [] }
    : null
}

/** A one-line description of where a draft or thread sits, for the confirmation list. */
export function whereText(position: Position | null, replyTo?: string | null): string {
  if (replyTo) return 'reply to a thread'
  if (!position) return 'general comment'
  const file = position.new_path ?? position.old_path ?? '?'
  if (position.position_type === 'file') return `${file} (whole file)`
  const range = position.line_range as { start?: { new_line?: number | null; old_line?: number | null } } | undefined
  const end = position.new_line ?? position.old_line
  const start = range?.start ? (range.start.new_line ?? range.start.old_line) : null
  const side = position.new_line == null && position.old_line != null ? ' (old)' : ''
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

/** Whether the MR comes from a fork (source and target projects differ). */
export const isFork = (mergeRequest: { source_project_id?: number; target_project_id?: number; project_id?: number }) =>
  mergeRequest.source_project_id != null && mergeRequest.source_project_id !== (mergeRequest.target_project_id ?? mergeRequest.project_id)

/** GitLab through glab: every call is for `projectPath` on `host`. */
export function gitlabProvider(run: Run, cwd: string, host: string, projectPath: string): Provider {
  const glab = makeGlab(run, cwd, host)
  const getRaw = (iid: number): RawMr => {
    try {
      return glab.get(mergeRequestPath(projectPath, iid)) as RawMr
    } catch (error) {
      const message = String((error as Error).message)
      if (/404/.test(message)) throw new ReviewError('mr_not_found', `MR !${iid} was not found in ${projectPath} on ${host}.`)
      throw new ReviewError('glab_failed', `glab could not read MR !${iid}: ${message}`, 'Check `glab auth status` for this GitLab host.')
    }
  }
  return {
    kind: 'gitlab',
    events: ['COMMENT'],
    openForBranch(branch) {
      const list = glab.get(
        `projects/${encodePath(projectPath)}/merge_requests?state=opened&source_branch=${encodePath(branch)}&per_page=20`
      )
      return Array.isArray(list)
        ? (list as RawListMr[]).map((mergeRequest) => ({
            iid: mergeRequest.iid,
            title: mergeRequest.title,
            target: mergeRequest.target_branch
          }))
        : []
    },
    getRequest(iid) {
      const raw = getRaw(iid)
      const diffRefs = raw.diff_refs
      if (!diffRefs?.base_sha || !diffRefs.head_sha)
        throw new ReviewError('no_diff_refs', `MR !${raw.iid} has no diff refs yet (GitLab is still preparing it). Try again shortly.`)
      return {
        number: raw.iid,
        title: raw.title,
        description: raw.description ?? '',
        author: raw.author?.username ?? null,
        url: raw.web_url,
        state: raw.state,
        draft: !!(raw.draft ?? raw.work_in_progress),
        source: raw.source_branch,
        target: raw.target_branch,
        projectId: raw.project_id ?? null,
        fork: isFork(raw),
        refs: { base_sha: diffRefs.base_sha, start_sha: diffRefs.start_sha, head_sha: diffRefs.head_sha }
      } satisfies RequestInfo
    },
    finishRefs: (info) => ({ base_sha: info.refs.base_sha!, start_sha: info.refs.start_sha, head_sha: info.refs.head_sha }),
    currentRefs: (iid) => currentRefs(glab, projectPath, iid),
    listOpen(maxPages = 3) {
      const map = new Map<string, OpenRequest>()
      for (let page = 1; page <= maxPages; page++) {
        const rows = glab.get(`projects/${encodePath(projectPath)}/merge_requests?state=opened&per_page=100&page=${page}`) as RawListMr[]
        if (!Array.isArray(rows)) break
        for (const row of rows) {
          const previous = map.get(row.source_branch)
          if (!previous || row.iid > previous.iid) map.set(row.source_branch, { iid: row.iid, title: row.title, target: row.target_branch })
        }
        if (rows.length < 100) break
      }
      return map
    },
    fetchPlan: (info, remote) => ({
      branches: info.fork ? [info.target] : [info.source, info.target],
      requestRef: { src: `refs/merge-requests/${info.number}/head`, dst: `refs/remotes/${remote}/merge-requests/${info.number}` }
    }),
    listThreads: (iid) => listDiscussions(glab, projectPath, iid),
    listDrafts: (iid) => listDrafts(glab, projectPath, iid),
    createDraft(iid, newDraft: NewDraft) {
      if (newDraft.kind === 'general') return { draft: createDraft(glab, projectPath, iid, { note: newDraft.note }), warning: null }
      if (newDraft.kind === 'reply')
        return {
          draft: createDraft(glab, projectPath, iid, {
            note: newDraft.note,
            in_reply_to_discussion_id: newDraft.threadId,
            ...(newDraft.resolve ? { resolve_discussion: true } : {})
          }),
          warning: null
        }
      if (newDraft.kind === 'file') {
        try {
          return {
            draft: createDraft(glab, projectPath, iid, { note: newDraft.note, position: filePosition(newDraft.refs, newDraft.paths) }),
            warning: null
          }
        } catch (error) {
          const err = glabError(error, 'GitLab refused a file comment')
          if (err.code !== 'gitlab_rejected') throw err
          // older GitLab without file-level positions: a general comment naming the file
          const draft = createDraft(glab, projectPath, iid, { note: `**\`${newDraft.paths.new_path}\`**\n\n${newDraft.note}` })
          return {
            draft,
            warning: `This GitLab does not take whole-file comments (${err.message}); saved as a general comment that names the file.`
          }
        }
      }
      try {
        return {
          draft: createDraft(glab, projectPath, iid, {
            note: newDraft.note,
            position: textPosition(newDraft.refs, newDraft.paths, newDraft.start, newDraft.end)
          }),
          warning: null
        }
      } catch (error) {
        throw glabError(error, 'GitLab refused the draft comment')
      }
    },
    updateDraft: (iid, id, note) => updateDraft(glab, projectPath, iid, id, { note }),
    deleteDraft: (iid, id) => deleteDraft(glab, projectPath, iid, id),
    submit(iid, event) {
      if (event !== 'COMMENT')
        throw new ReviewError('bad_event', 'GitLab reviews are published as comments; approve the MR on GitLab itself.')
      publishDrafts(glab, projectPath, iid)
      return { warnings: [] }
    },
    setResolved(iid, id, resolved) {
      setResolved(glab, projectPath, iid, id, resolved)
    },
    validThreadId: (id) => /^[0-9a-f]+$/.test(id),
    error: glabError
  }
}
