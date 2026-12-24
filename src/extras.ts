// Worker handlers for the review flow (draft comments, discussions, publish), the AI risk analysis
// and opening files. Registered by worker.ts's activate().
import fs from 'node:fs'
import nodePath from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { LoadError } from './protocol.ts'
import { ReviewError, type Run } from './core/exec.ts'
import { defaultCacheDir, gitlabRemote, resolveRepo, type ModelCache, type Remote } from './core/load.ts'
import * as GL from './core/gitlab.ts'
import { analyse, makeClaudeRunner, planChunks, RiskCache, riskKey, riskSettingsFrom, type ClaudeRunner, type RiskResult } from './core/risk.ts'
import { defaultCliRun, findOrcaCli, openInOrca, type CliRun } from './core/open.ts'
import { differsFromRev, updateCheckout } from './core/fetch.ts'
import type { ModelFile, ReviewModel } from './core/types.ts'

type WorkspaceRef = { id: string | null; name: string; path: string; branch: string | null }
type Ctx = {
  runner: () => Promise<Run>
  cache: ModelCache
  deps: { claude?: ClaudeRunner | null; orcaCli?: { exe: string | null; run: CliRun } | null; cacheDir: string | null | undefined }
  resolveWorkspace: (orca: OrcaWorkerApi, id?: string | null) => Promise<WorkspaceRef>
  asError: (e: unknown) => LoadError
  /** The plugin folder (its manifest says which surfaces this build has). */
  pluginRoot: string
  /** Tells extras which source each workspace last loaded. */
  onLoaded?: (fn: (workspaceId: string, mode: string, mr: number | null) => void) => void
}

type MrRef = { workspaceId?: string | null; mr: number }

export function registerExtras(orca: OrcaWorkerApi, c: Ctx) {
  const riskCache = new RiskCache(c.deps.cacheDir === undefined ? defaultCacheDir() : c.deps.cacheDir)

  async function settings(): Promise<Record<string, unknown>> {
    try {
      return (await orca.settings.get()) as Record<string, unknown>
    } catch {
      return {}
    }
  }

  /** The MR's GitLab project through the workspace's remote, and glab for its host. */
  async function gitlabFor(input: MrRef) {
    if (!Number.isInteger(input?.mr) || input.mr <= 0) throw new ReviewError('no_mr', 'Comments need a GitLab MR (not the branch comparison).')
    const run = await c.runner()
    const ws = await c.resolveWorkspace(orca, input.workspaceId)
    const repo = resolveRepo(ws.path, run)
    const remote = gitlabRemote(repo.root, run)
    if (!remote) throw new ReviewError('no_remote', 'This repository has no GitLab remote.')
    return { run, ws, repo, remote, g: GL.makeGlab(run, repo.root, remote.host), project: remote.projectPath, iid: input.mr }
  }

  function modelFor(key: string): ReviewModel {
    const json = key ? c.cache.get(key) : null
    if (!json) throw new ReviewError('expired', 'The model is no longer cached. Refresh the panel.')
    return JSON.parse(json) as ReviewModel
  }
  const fileOf = (m: ReviewModel, id: string): ModelFile => {
    const f = m.files.find((x) => x.id === id)
    if (!f) throw new ReviewError('bad_file', 'That file is not in this MR.')
    return f
  }
  const wrap =
    <I, O>(fn: (input: I) => Promise<O>) =>
    async (input: I) => {
      try {
        return { ok: true as const, ...(await fn(input)) }
      } catch (e) {
        orca.log(`request failed: ${(e as Error).message}`)
        return { ok: false as const, error: c.asError(e) }
      }
    }

  // ---------- review: read ----------
  orca.panels.handle(
    'mr.review.state',
    wrap(async (input: MrRef) => {
      const x = await gitlabFor(input)
      let drafts: GL.Draft[] = []
      let draftsError: string | null = null
      try {
        drafts = GL.listDrafts(x.g, x.project, x.iid)
      } catch (e) {
        draftsError = GL.glabError(e, 'Could not read your draft comments').message
      }
      let discussions: GL.Discussion[]
      try {
        discussions = GL.listDiscussions(x.g, x.project, x.iid)
      } catch (e) {
        throw GL.glabError(e, 'Could not read the MR discussions')
      }
      return { drafts, discussions, draftsError, refs: GL.currentRefs(x.g, x.project, x.iid) }
    }) as never
  )

  // ---------- review: drafts ----------
  type SaveInput = MrRef & {
    key: string
    kind: 'line' | 'file' | 'general' | 'reply'
    fileId?: string
    start?: { h: number; i: number }
    end?: { h: number; i: number }
    discussionId?: string
    resolve?: boolean
    note: string
    draftId?: number
  }
  orca.panels.handle(
    'mr.draft.save',
    wrap(async (input: SaveInput) => {
      const note = String(input.note ?? '').trim()
      if (!note) throw new ReviewError('empty', 'Write a comment first.')
      if (note.length > 100_000) throw new ReviewError('too_long', 'The comment is longer than GitLab allows.')
      const x = await gitlabFor(input)
      if (input.draftId) {
        if (!Number.isInteger(input.draftId)) throw new ReviewError('bad_draft', 'Not a draft id.')
        return { draft: GL.updateDraft(x.g, x.project, x.iid, input.draftId, { note }), warning: null }
      }
      if (input.kind === 'general') return { draft: GL.createDraft(x.g, x.project, x.iid, { note }), warning: null }
      if (input.kind === 'reply') {
        if (!input.discussionId || !/^[0-9a-f]+$/.test(input.discussionId)) throw new ReviewError('bad_discussion', 'Not a discussion id.')
        return { draft: GL.createDraft(x.g, x.project, x.iid, { note, in_reply_to_discussion_id: input.discussionId, ...(input.resolve ? { resolve_discussion: true } : {}) }), warning: null }
      }
      const m = modelFor(input.key)
      const f = fileOf(m, String(input.fileId))
      const paths = GL.pathsOf(f)
      // positions need the MR's current diff_refs: fetch them now, not from when the panel loaded
      const now = GL.currentRefs(x.g, x.project, x.iid)
      const moved = !GL.sameRefs(now, m.refs)
      const show = (rev: string, file: string) => {
        try {
          return x.run('git', ['show', `${rev}:${file}`], x.repo.root)
        } catch {
          return null
        }
      }
      let warning: string | null = null
      if (input.kind === 'file') {
        if (moved) warning = `The MR changed since the panel loaded (head ${m.refs.head.slice(0, 8)} → ${now.head_sha.slice(0, 8)}); the comment is on the file in the new version.`
        try {
          return { draft: GL.createDraft(x.g, x.project, x.iid, { note, position: GL.filePosition(now, paths) }), warning }
        } catch (e) {
          const err = GL.glabError(e, 'GitLab refused a file comment')
          if (err.code !== 'gitlab_rejected') throw err
          // older GitLab without file-level positions: a general comment naming the file
          const draft = GL.createDraft(x.g, x.project, x.iid, { note: `**\`${f.path}\`**\n\n${note}` })
          return { draft, warning: `This GitLab does not take whole-file comments (${err.message}); saved as a general comment that names the file.` }
        }
      }
      if (!input.start) throw new ReviewError('bad_line', 'Pick a line first.')
      const a = GL.lineAt(f, input.start)
      const b = input.end && (input.end.h !== input.start.h || input.end.i !== input.start.i) ? GL.lineAt(f, input.end) : a
      if (input.end && input.end.h !== input.start.h) throw new ReviewError('bad_range', 'A comment range must stay inside one hunk.')
      if (moved) {
        const gone = [a, b].filter((r) => !GL.lineStillThere(show, now, paths, r))
        if (gone.length) {
          const r = gone[0]
          throw new ReviewError(
            'head_moved',
            `The MR changed since the panel loaded (head ${m.refs.head.slice(0, 8)} → ${now.head_sha.slice(0, 8)}) and ${paths.new_path} line ${r.type === 'old' ? `${r.oldLine} (old)` : r.newLine} is no longer the same there.`,
            'Refresh the panel (⟳; fetch first if the commits are missing) and comment on the new version. Your text is kept in the box.'
          )
        }
        warning = `The MR changed since the panel loaded (head ${m.refs.head.slice(0, 8)} → ${now.head_sha.slice(0, 8)}); the line is unchanged, so the comment is placed on the new version.`
      }
      const position = GL.textPosition(now, paths, a, b)
      try {
        return { draft: GL.createDraft(x.g, x.project, x.iid, { note, position }), warning }
      } catch (e) {
        throw GL.glabError(e, 'GitLab refused the draft comment')
      }
    }) as never
  )

  orca.panels.handle(
    'mr.draft.delete',
    wrap(async (input: MrRef & { id: number }) => {
      if (!Number.isInteger(input.id)) throw new ReviewError('bad_draft', 'Not a draft id.')
      const x = await gitlabFor(input)
      try {
        GL.deleteDraft(x.g, x.project, x.iid, input.id)
      } catch (e) {
        throw GL.glabError(e, 'Could not delete the draft')
      }
      return {}
    }) as never
  )

  /** What "Submit review" would publish, read fresh from GitLab, with outdated-position warnings. */
  async function preview(input: MrRef & { key?: string }) {
    const x = await gitlabFor(input)
    const drafts = GL.listDrafts(x.g, x.project, x.iid)
    const refs = GL.currentRefs(x.g, x.project, x.iid)
    let model: ReviewModel | null = null
    try {
      model = input.key ? modelFor(input.key) : null
    } catch {
      model = null
    }
    const warnings: string[] = []
    if (model && !GL.sameRefs(refs, model.refs)) warnings.push(`The MR changed since the panel loaded (head ${model.refs.head.slice(0, 8)} → ${refs.head_sha.slice(0, 8)}). Refresh to see the new diff.`)
    const items = drafts.map((d) => {
      const outdated = !!d.position?.head_sha && d.position.head_sha !== refs.head_sha
      return { id: d.id, where: GL.whereText(d.position, d.replyTo), note: d.note, outdated, resolve: d.resolveDiscussion }
    })
    const old = items.filter((i) => i.outdated).length
    if (old) warnings.push(`${old} draft${old > 1 ? 's were' : ' was'} written on an older version of the MR; GitLab will show ${old > 1 ? 'them' : 'it'} on that version (outdated).`)
    return { x, items, refs, warnings }
  }
  orca.panels.handle(
    'mr.review.preview',
    wrap(async (input: MrRef & { key?: string }) => {
      const p = await preview(input)
      return { items: p.items, warnings: p.warnings, head: p.refs.head_sha }
    }) as never
  )
  orca.panels.handle(
    'mr.review.publish',
    wrap(async (input: MrRef & { key?: string; ids: number[] }) => {
      const p = await preview(input)
      const want = [...(input.ids ?? [])].sort((a, b) => a - b).join(',')
      const have = p.items.map((i) => i.id).sort((a, b) => a - b).join(',')
      if (!want || want !== have) throw new ReviewError('conflict', 'Your drafts changed since the confirmation was shown. Nothing was published; check the list and submit again.')
      try {
        GL.publishDrafts(p.x.g, p.x.project, p.x.iid)
      } catch (e) {
        throw GL.glabError(e, 'GitLab did not publish the review')
      }
      orca.log(`published ${p.items.length} draft notes on !${p.x.iid}`)
      return { published: p.items.length }
    }) as never
  )
  orca.panels.handle(
    'mr.discussion.resolve',
    wrap(async (input: MrRef & { discussionId: string; resolved: boolean }) => {
      const x = await gitlabFor(input)
      try {
        GL.setResolved(x.g, x.project, x.iid, String(input.discussionId), !!input.resolved)
      } catch (e) {
        throw GL.glabError(e, `Could not ${input.resolved ? 'resolve' : 'reopen'} the thread`)
      }
      return {}
    }) as never
  )

  // ---------- MR head: timer check and fast-forward ----------
  orca.panels.handle(
    'mr.headCheck',
    wrap(async (input: MrRef) => {
      const x = await gitlabFor(input)
      const r = GL.currentRefs(x.g, x.project, x.iid)
      return { head: r.head_sha, base: r.base_sha }
    }) as never
  )
  orca.panels.handle(
    'mr.updateCheckout',
    wrap(async (input: MrRef) => {
      const x = await gitlabFor(input)
      const raw = x.g.get(GL.mrPath(x.project, x.iid)) as { source_branch?: string; diff_refs?: { head_sha?: string }; source_project_id?: number; target_project_id?: number; project_id?: number }
      const head = raw?.diff_refs?.head_sha
      if (!head || !raw.source_branch) throw new ReviewError('no_diff_refs', 'GitLab did not give the MR head.')
      if (x.repo.branch !== raw.source_branch) return { updated: false, message: `Not updated: the workspace is on ${x.repo.branch ?? 'a detached HEAD'}, not the MR branch ${raw.source_branch}.` }
      const fork = raw.source_project_id != null && raw.source_project_id !== (raw.target_project_id ?? raw.project_id)
      const res = updateCheckout(x.run, x.repo.root, x.repo.branch, head, fork ? null : `${x.remote.name}/${raw.source_branch}`)
      orca.log(`mr.updateCheckout: ${res.message}`)
      return { updated: res.ok, message: res.message }
    }) as never
  )

  // ---------- risk analysis ----------
  const jobs = new Map<string, { abort: AbortController; progress: { stage: string; done: number; total: number }; promise: Promise<void> }>()
  const lastError = new Map<string, LoadError>()

  async function riskContext(input: { key: string; workspaceId?: string | null }) {
    const m = modelFor(input.key)
    const s = riskSettingsFrom(await settings())
    const project = m.mr?.projectPath ?? input.key.split('|')[0]
    return { m, s, rkey: riskKey(project, m, s) }
  }
  orca.panels.handle(
    'mr.risk.get',
    wrap(async (input: { key: string; workspaceId?: string | null }) => {
      const { m, s, rkey } = await riskContext(input)
      const plan = planChunks(m, s)
      const job = jobs.get(rkey)
      return {
        // the current format, else an older result for the same head and model (the panel converts it)
        result: riskCache.get(rkey) ?? [2, 1].map((v) => riskCache.get(riskKey(m.mr?.projectPath ?? input.key.split('|')[0], m, s, v))).find(Boolean) ?? null,
        running: job ? job.progress : null,
        error: lastError.get(rkey) ?? null,
        plan: { files: plan.chunks.reduce((n, ch) => n + ch.length, 0), chunks: plan.chunks.length, chars: plan.chars, skipped: plan.skipped },
        model: s.model,
        effort: s.effort
      }
    }) as never
  )
  orca.panels.handle(
    'mr.risk.run',
    wrap(async (input: { key: string; workspaceId?: string | null; mr?: number | null; force?: boolean }) => {
      const { m, s, rkey } = await riskContext(input)
      if (jobs.has(rkey)) return { started: false, running: true }
      if (!input.force && riskCache.get(rkey)) return { started: false, cached: true }
      lastError.delete(rkey)
      // the MR's title and description (the model only has the title)
      let mrText = { title: m.mr?.title ?? `Branch compared with ${m.refs.base.slice(0, 8)}`, description: '' }
      if (m.mr) {
        try {
          const x = await gitlabFor({ workspaceId: input.workspaceId, mr: m.mr.iid })
          const raw = x.g.get(GL.mrPath(x.project, x.iid)) as { title?: string; description?: string | null }
          mrText = { title: raw?.title ?? mrText.title, description: raw?.description ?? '' }
        } catch {
          // the title alone
        }
      }
      const abort = new AbortController()
      const job = { abort, progress: { stage: 'Starting', done: 0, total: 0 }, promise: Promise.resolve() }
      const post = (payload: Record<string, unknown>) => {
        try {
          orca.panels.post('mr.risk.progress', { key: input.key, ...payload } as never)
        } catch {
          // best effort
        }
      }
      job.promise = (async () => {
        try {
          const result: RiskResult = await analyse({
            model: m,
            mr: mrText,
            settings: s,
            runner: c.deps.claude ?? makeClaudeRunner(s.claudePath),
            signal: abort.signal,
            key: rkey,
            onProgress: (p) => {
              job.progress = p
              post({ ...p, state: 'running' })
            }
          })
          riskCache.set(result)
          orca.log(`risk analysis ${rkey}: ${result.files.length} files in ${result.ms} ms`)
          post({ state: 'done', done: result.chunks, total: result.chunks, stage: 'Done' })
        } catch (e) {
          const err = c.asError(e)
          lastError.set(rkey, err)
          orca.log(`risk analysis failed: ${err.message}`)
          post({ state: err.code === 'cancelled' ? 'cancelled' : 'failed', error: err, done: job.progress.done, total: job.progress.total, stage: err.message })
        } finally {
          jobs.delete(rkey)
        }
      })()
      jobs.set(rkey, job)
      return { started: true }
    }) as never
  )
  orca.panels.handle(
    'mr.risk.cancel',
    wrap(async (input: { key: string }) => {
      const { rkey } = await riskContext(input)
      const job = jobs.get(rkey)
      job?.abort.abort()
      if (job) await job.promise
      return { cancelled: !!job }
    }) as never
  )

  // ---------- editor tab: a .spyhop pointer inside the workspace, opened by this plugin's editor ----------
  const manifest = () => {
    try {
      return JSON.parse(fs.readFileSync(nodePath.join(c.pluginRoot, 'orca-plugin.json'), 'utf8')) as { contributes?: { customEditors?: { extensions?: string[] }[]; commands?: { id: string }[] } }
    } catch {
      return {}
    }
  }
  const hasTabEditor = () => (manifest().contributes?.customEditors ?? []).some((e) => e.extensions?.includes('.spyhop'))
  /** Last source shown per workspace, for the palette command. */
  const lastSource = new Map<string, { mode: string; mr: number | null }>()
  c.onLoaded?.((wsId, mode, mr) => lastSource.set(wsId, { mode, mr }))
  async function openTab(input: { workspaceId?: string | null; mode?: string; mr?: number | null; baseRef?: string | null }) {
    if (!hasTabEditor()) throw new ReviewError('no_tab_editor', 'This build has no editor tab yet (it needs the .spyhop custom editor, which the owner approves).')
    const ws = await c.resolveWorkspace(orca, input?.workspaceId)
    if (!ws.id) throw new ReviewError('no_workspace', 'No workspace id to point the tab at.')
    const run = await c.runner()
    const repo = resolveRepo(ws.path, run)
    const mode = ['auto', 'mr', 'branch'].includes(String(input?.mode)) ? String(input?.mode) : 'auto'
    const mr = Number.isInteger(input?.mr) && (input!.mr as number) > 0 ? (input!.mr as number) : null
    const remote = gitlabRemote(repo.root, run)
    const slug = (x: string) => x.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'review'
    const name = `${slug(remote?.projectPath.split('/').pop() ?? nodePath.basename(repo.root))}-${mr ? `mr${mr}` : `branch-${slug(repo.branch ?? 'head')}`}.spyhop`
    // inside the workspace (Orca opens files of a workspace), in a folder that ignores itself
    const dir = nodePath.join(ws.path, '.spyhop')
    fs.mkdirSync(dir, { recursive: true })
    const ignore = nodePath.join(dir, '.gitignore')
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '# Spyhop editor-tab pointers (Orca plugin Spyhop); ignored by Git\n*\n')
    const file = nodePath.join(dir, name)
    const pointer = { kind: 'spyhop', version: 1, workspaceId: ws.id, mode: mr && mode === 'auto' ? 'mr' : mode, mr, baseRef: input?.baseRef ?? null, workspace: ws.name }
    fs.writeFileSync(file, JSON.stringify(pointer, null, 2) + '\n')
    const all = await settings()
    const cli = c.deps.orcaCli !== undefined && c.deps.orcaCli !== null ? c.deps.orcaCli.exe : findOrcaCli(typeof all.orcaCliPath === 'string' && all.orcaCliPath.trim() ? all.orcaCliPath.trim() : null)
    const res = await openInOrca({ workspaceId: ws.id, wsPath: ws.path, abs: file, cli, cliRun: c.deps.orcaCli?.run ?? defaultCliRun, host: (method, params) => orca.host.call(method as never, params as never) as Promise<unknown>, mode: all.openWith === 'plugin-api' ? 'plugin-api' : 'auto' })
    orca.log(`mr.openTab ${file}: ${res.opened ? `opened via ${res.via}` : res.message}`)
    return { opened: res.opened, path: file, pointer, message: res.message ?? null }
  }
  orca.panels.handle('mr.openTab', wrap(openTab) as never)
  if ((manifest().contributes?.commands ?? []).some((x) => x.id === 'spyhop.openTab')) {
    orca.commands?.register('spyhop.openTab', async () => {
      const ctx = await orca.host.call('workspace.readContext', {}).catch(() => null)
      const id = ctx?.workspaceId ?? null
      const ws = id ? await c.resolveWorkspace(orca, id).catch(() => null) : null
      const last = ws?.id ? lastSource.get(ws.id) : undefined
      const r = await openTab({ workspaceId: ws?.id ?? id, mode: last?.mode ?? 'auto', mr: last?.mr ?? null }).catch((e) => ({ opened: false, message: (e as Error).message, path: '' }))
      return r.opened ? `Opened the Spyhop tab (${nodePath.basename(r.path)}).` : `Could not open the Spyhop tab: ${r.message}`
    })
  }

  // ---------- open in editor ----------
  orca.panels.handle('mr.openFile', async ({ workspaceId, path: rel, line, head }) => {
    try {
      const ws = await c.resolveWorkspace(orca, workspaceId)
      const run = await c.runner()
      const root = resolveRepo(ws.path, run).root
      const all = await settings()
      const cli = c.deps.orcaCli !== undefined && c.deps.orcaCli !== null ? c.deps.orcaCli.exe : findOrcaCli(typeof all.orcaCliPath === 'string' && all.orcaCliPath.trim() ? all.orcaCliPath.trim() : null)
      const res = await openInOrca({
        workspaceId: ws.id ?? workspaceId ?? '',
        wsPath: ws.path,
        abs: nodePath.join(root, rel),
        line: line ?? null,
        cli,
        cliRun: c.deps.orcaCli?.run ?? defaultCliRun,
        host: (method, params) => orca.host.call(method as never, params as never) as Promise<unknown>,
        mode: all.openWith === 'plugin-api' ? 'plugin-api' : 'auto'
      })
      // the checkout's file may not be the MR head's version (checkout behind, local edits, other branch)
      if (res.opened && head && /^[0-9a-f]{7,40}$/.test(head)) {
        const diff = differsFromRev(run, root, head, rel)
        if (diff) Object.assign(res, { differs: true, message: `${res.message} Note: the file in your checkout differs from the MR head version (${head.slice(0, 8)}), so lines may not match the diff.` })
      }
      orca.log(`mr.openFile ${rel}${line ? `:${line}` : ''}: ${res.opened ? `opened via ${res.via}` : `failed (${res.code}): ${res.message}`}`)
      return res
    } catch (e) {
      const err = e as { code?: string; message?: string }
      return { opened: false, code: err.code ?? 'failed', message: String(err.message ?? e) }
    }
  })
}

export type { Remote }
