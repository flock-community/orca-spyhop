// Worker handlers for the review flow (draft comments, threads, publish) on GitLab or GitHub, the AI risk analysis
// and opening files. Registered by worker.ts's activate().
import fs from 'node:fs'
import nodePath from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { LoadError } from './protocol.ts'
import { ReviewError, type Run } from './core/exec.ts'
import { defaultCacheDir, findRemote, providerFor, resolveRepo, type ModelCache, type Remote, type RemoteOptions } from './core/load.ts'
import * as GL from './core/gitlab.ts'
import { refText, WORDS, type Provider, type SubmitEvent } from './core/provider.ts'
import { summaryStore } from './core/github.ts'
import {
  analyse,
  makeClaudeRunner,
  planChunks,
  RiskCache,
  riskKey,
  riskSettingsFrom,
  type ClaudeRunner,
  type RiskResult
} from './core/risk.ts'
import { defaultCliRun, findOrcaCli, openInOrca, type CliRun } from './core/open.ts'
import { differsFromRev, updateCheckout } from './core/fetch.ts'
import type { ModelFile, ReviewModel } from './core/types.ts'

type WorkspaceRef = { id: string | null; name: string; path: string; branch: string | null }
type Ctx = {
  runner: () => Promise<Run>
  /** Which hosts are GitLab or GitHub (settings). */
  remoteOpts?: () => Promise<RemoteOptions>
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

  /** The request's project through the workspace's remote, and the provider (glab or gh) for its host. */
  async function hostFor(input: MrRef) {
    if (!Number.isInteger(input?.mr) || input.mr <= 0)
      throw new ReviewError('no_mr', 'Comments need a merge request or pull request (not the branch comparison).')
    const run = await c.runner()
    const ws = await c.resolveWorkspace(orca, input.workspaceId)
    const repo = resolveRepo(ws.path, run)
    const opts = (await c.remoteOpts?.()) ?? {}
    const remote = findRemote(repo.root, run, opts)
    if (!remote) throw new ReviewError('no_remote', 'This repository has no GitLab or GitHub remote.')
    const p: Provider | null = providerFor(remote, run, repo.root, opts)
    if (!p)
      throw new ReviewError(
        'no_provider',
        `${remote.host} is not a GitLab or GitHub host.`,
        'If it is one, map it in Settings → Spyhop → Code hosts.'
      )
    if (p.kind === 'github' && !summariesLoaded) {
      summariesLoaded = true
      try {
        summaryStore.load(await orca.storage.get('githubSummaries'))
      } catch {
        // nothing saved
      }
    }
    return { run, ws, repo, remote, p, words: WORDS[p.kind], label: refText(p.kind, input.mr), iid: input.mr }
  }
  /** GitHub review summaries are Spyhop's until submit: kept in the plugin's own storage. */
  let summariesLoaded = false
  async function saveSummaries(p: Provider) {
    if (p.kind !== 'github') return
    try {
      await orca.storage.set('githubSummaries', summaryStore.all())
    } catch {
      // kept in memory
    }
  }

  function modelFor(key: string): ReviewModel {
    const json = key ? c.cache.get(key) : null
    if (!json) throw new ReviewError('expired', 'The model is no longer cached. Refresh the panel.')
    return JSON.parse(json) as ReviewModel
  }
  const fileOf = (m: ReviewModel, id: string): ModelFile => {
    const f = m.files.find((x) => x.id === id)
    if (!f) throw new ReviewError('bad_file', 'That file is not in this review.')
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
      const x = await hostFor(input)
      let discussions: GL.Discussion[]
      try {
        discussions = x.p.listThreads(x.iid)
      } catch (e) {
        throw x.p.error(e, `Could not read the ${x.words.short} threads`)
      }
      let drafts: GL.Draft[] = []
      let draftsError: string | null = null
      try {
        drafts = x.p.listDrafts(x.iid, discussions)
      } catch (e) {
        draftsError = x.p.error(e, 'Could not read your draft comments').message
      }
      return { drafts, discussions, draftsError, refs: x.p.currentRefs(x.iid), provider: x.p.kind, events: x.p.events }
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
      const x = await hostFor(input)
      const max = x.p.kind === 'github' ? 65_536 : 100_000
      if (note.length > max)
        throw new ReviewError('too_long', `The comment is longer than ${x.words.host} allows (${max.toLocaleString('en')} characters).`)
      const what = `${x.words.host} refused the draft comment`
      if (input.draftId != null) {
        if (!Number.isInteger(input.draftId)) throw new ReviewError('bad_draft', 'Not a draft id.')
        try {
          return { draft: x.p.updateDraft(x.iid, input.draftId, note), warning: null }
        } catch (e) {
          throw x.p.error(e, 'Could not save the draft')
        } finally {
          await saveSummaries(x.p)
        }
      }
      if (input.kind === 'general' || input.kind === 'reply') {
        if (input.kind === 'reply' && (!input.discussionId || !x.p.validThreadId(input.discussionId)))
          throw new ReviewError('bad_discussion', 'Not a discussion id.')
        try {
          return input.kind === 'general'
            ? x.p.createDraft(x.iid, { kind: 'general', note })
            : x.p.createDraft(x.iid, { kind: 'reply', note, threadId: input.discussionId!, resolve: !!input.resolve })
        } catch (e) {
          throw x.p.error(e, what)
        } finally {
          await saveSummaries(x.p)
        }
      }
      const m = modelFor(input.key)
      const f = fileOf(m, String(input.fileId))
      const paths = GL.pathsOf(f)
      // positions need the request's current diff refs: read them now, not from when the panel loaded
      const now = x.p.currentRefs(x.iid)
      const moved = !GL.sameRefs(now, m.refs)
      const show = (rev: string, file: string) => {
        try {
          return x.run('git', ['show', `${rev}:${file}`], x.repo.root)
        } catch {
          return null
        }
      }
      const changed = `The ${x.words.short} changed since the panel loaded (head ${m.refs.head.slice(0, 8)} → ${now.head_sha.slice(0, 8)})`
      const join = (a: string | null, b: string | null) => [a, b].filter(Boolean).join(' ') || null
      if (input.kind === 'file') {
        const warning = moved ? `${changed}; the comment is on the file in the new version.` : null
        try {
          const r = x.p.createDraft(x.iid, { kind: 'file', note, refs: now, paths })
          return { draft: r.draft, warning: join(warning, r.warning) }
        } catch (e) {
          throw x.p.error(e, what)
        } finally {
          await saveSummaries(x.p)
        }
      }
      if (!input.start) throw new ReviewError('bad_line', 'Pick a line first.')
      const a = GL.lineAt(f, input.start)
      const b = input.end && (input.end.h !== input.start.h || input.end.i !== input.start.i) ? GL.lineAt(f, input.end) : a
      if (input.end && input.end.h !== input.start.h) throw new ReviewError('bad_range', 'A comment range must stay inside one hunk.')
      let warning: string | null = null
      if (moved) {
        const gone = [a, b].filter((r) => !GL.lineStillThere(show, now, paths, r))
        if (gone.length) {
          const r = gone[0]
          throw new ReviewError(
            'head_moved',
            `${changed} and ${paths.new_path} line ${r.type === 'old' ? `${r.oldLine} (old)` : r.newLine} is no longer the same there.`,
            'Refresh the panel (⟳; fetch first if the commits are missing) and comment on the new version. Your text is kept in the box.'
          )
        }
        warning = `${changed}; the line is unchanged, so the comment is placed on the new version.`
      }
      try {
        const r = x.p.createDraft(x.iid, { kind: 'line', note, refs: now, paths, start: a, end: b })
        return { draft: r.draft, warning: join(warning, r.warning) }
      } catch (e) {
        throw x.p.error(e, what)
      }
    }) as never
  )

  orca.panels.handle(
    'mr.draft.delete',
    wrap(async (input: MrRef & { id: number }) => {
      if (!Number.isInteger(input.id)) throw new ReviewError('bad_draft', 'Not a draft id.')
      const x = await hostFor(input)
      try {
        x.p.deleteDraft(x.iid, input.id)
      } catch (e) {
        throw x.p.error(e, 'Could not delete the draft')
      } finally {
        await saveSummaries(x.p)
      }
      return {}
    }) as never
  )

  /** What "Submit review" would publish, read fresh from the host, with outdated-position warnings. */
  async function preview(input: MrRef & { key?: string }) {
    const x = await hostFor(input)
    let drafts: GL.Draft[]
    let refs: GL.DiffRefs
    try {
      drafts = x.p.listDrafts(x.iid)
      refs = x.p.currentRefs(x.iid)
    } catch (e) {
      throw x.p.error(e, 'Could not read your drafts')
    }
    let model: ReviewModel | null = null
    try {
      model = input.key ? modelFor(input.key) : null
    } catch {
      model = null
    }
    const warnings: string[] = []
    if (model && !GL.sameRefs(refs, model.refs))
      warnings.push(
        `The ${x.words.short} changed since the panel loaded (head ${model.refs.head.slice(0, 8)} → ${refs.head_sha.slice(0, 8)}). Refresh to see the new diff.`
      )
    const items = drafts.map((d) => {
      const outdated = !!d.position?.head_sha && d.position.head_sha !== refs.head_sha
      return {
        id: d.id,
        where: d.id < 0 && x.p.kind === 'github' ? 'review summary (general comment)' : GL.whereText(d.position, d.replyTo),
        note: d.note,
        outdated,
        resolve: d.resolveDiscussion
      }
    })
    const old = items.filter((i) => i.outdated).length
    if (old)
      warnings.push(
        `${old} draft${old > 1 ? 's were' : ' was'} written on an older version of the ${x.words.short}; ${x.words.host} will show ${old > 1 ? 'them' : 'it'} on that version (outdated).`
      )
    return { x, items, refs, warnings }
  }
  orca.panels.handle(
    'mr.review.preview',
    wrap(async (input: MrRef & { key?: string }) => {
      const p = await preview(input)
      return { items: p.items, warnings: p.warnings, head: p.refs.head_sha, provider: p.x.p.kind, events: p.x.p.events }
    }) as never
  )
  orca.panels.handle(
    'mr.review.publish',
    wrap(async (input: MrRef & { key?: string; ids: number[]; event?: SubmitEvent }) => {
      const p = await preview(input)
      const event: SubmitEvent = input.event ?? 'COMMENT'
      if (!p.x.p.events.includes(event))
        throw new ReviewError('bad_event', `${p.x.words.host} reviews here can only be submitted as ${p.x.p.events.join(', ')}.`)
      const want = [...(input.ids ?? [])].sort((a, b) => a - b).join(',')
      const have = p.items
        .map((i) => i.id)
        .sort((a, b) => a - b)
        .join(',')
      // an approval may go without comments; anything else needs exactly the confirmed drafts
      if (!(event === 'APPROVE' && !want && !have) && (!want || want !== have))
        throw new ReviewError(
          'conflict',
          'Your drafts changed since the confirmation was shown. Nothing was published; check the list and submit again.'
        )
      let warnings: string[]
      try {
        warnings = p.x.p.submit(p.x.iid, event).warnings
      } catch (e) {
        throw p.x.p.error(e, `${p.x.words.host} did not publish the review`)
      } finally {
        await saveSummaries(p.x.p)
      }
      orca.log(`published ${p.items.length} drafts on ${p.x.label}${event !== 'COMMENT' ? ` (${event})` : ''}`)
      return { published: p.items.length, warnings }
    }) as never
  )
  orca.panels.handle(
    'mr.discussion.resolve',
    wrap(async (input: MrRef & { discussionId: string; resolved: boolean }) => {
      const x = await hostFor(input)
      const id = String(input.discussionId)
      if (!x.p.validThreadId(id)) throw new ReviewError('bad_discussion', 'Not a discussion id.')
      try {
        x.p.setResolved(x.iid, id, !!input.resolved)
      } catch (e) {
        throw x.p.error(e, `Could not ${input.resolved ? 'resolve' : 'reopen'} the thread`)
      }
      return {}
    }) as never
  )

  // ---------- request head: timer check and fast-forward ----------
  orca.panels.handle(
    'mr.headCheck',
    wrap(async (input: MrRef) => {
      const x = await hostFor(input)
      const r = x.p.currentRefs(x.iid)
      return { head: r.head_sha, base: r.base_sha }
    }) as never
  )
  orca.panels.handle(
    'mr.updateCheckout',
    wrap(async (input: MrRef) => {
      const x = await hostFor(input)
      const info = x.p.getRequest(x.iid)
      const head = info.refs.head_sha
      if (!head || !info.source) throw new ReviewError('no_diff_refs', `${x.words.host} did not give the ${x.words.short} head.`)
      if (x.repo.branch !== info.source)
        return {
          updated: false,
          message: `Not updated: the workspace is on ${x.repo.branch ?? 'a detached HEAD'}, not the ${x.words.short} branch ${info.source}.`
        }
      const res = updateCheckout(x.run, x.repo.root, x.repo.branch, head, info.fork ? null : `${x.remote.name}/${info.source}`)
      orca.log(`mr.updateCheckout: ${res.message}`)
      return { updated: res.ok, message: res.message }
    }) as never
  )

  // ---------- risk analysis ----------
  const jobs = new Map<
    string,
    { abort: AbortController; progress: { stage: string; done: number; total: number }; promise: Promise<void> }
  >()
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
        result:
          riskCache.get(rkey) ??
          [2, 1].map((v) => riskCache.get(riskKey(m.mr?.projectPath ?? input.key.split('|')[0], m, s, v))).find(Boolean) ??
          null,
        running: job ? job.progress : null,
        error: lastError.get(rkey) ?? null,
        plan: {
          files: plan.chunks.reduce((n, ch) => n + ch.length, 0),
          chunks: plan.chunks.length,
          chars: plan.chars,
          skipped: plan.skipped
        },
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
          const x = await hostFor({ workspaceId: input.workspaceId, mr: m.mr.iid })
          const req = x.p.getRequest(x.iid)
          mrText = { title: req.title || mrText.title, description: req.description ?? '' }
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
          post({
            state: err.code === 'cancelled' ? 'cancelled' : 'failed',
            error: err,
            done: job.progress.done,
            total: job.progress.total,
            stage: err.message
          })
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
      return JSON.parse(fs.readFileSync(nodePath.join(c.pluginRoot, 'orca-plugin.json'), 'utf8')) as {
        contributes?: { customEditors?: { extensions?: string[] }[]; commands?: { id: string }[] }
      }
    } catch {
      return {}
    }
  }
  const hasTabEditor = () => (manifest().contributes?.customEditors ?? []).some((e) => e.extensions?.includes('.spyhop'))
  /** Last source shown per workspace, for the palette command. */
  const lastSource = new Map<string, { mode: string; mr: number | null }>()
  c.onLoaded?.((wsId, mode, mr) => lastSource.set(wsId, { mode, mr }))
  async function openTab(input: { workspaceId?: string | null; mode?: string; mr?: number | null; baseRef?: string | null }) {
    if (!hasTabEditor())
      throw new ReviewError(
        'no_tab_editor',
        'This build has no editor tab yet (it needs the .spyhop custom editor, which the owner approves).'
      )
    const ws = await c.resolveWorkspace(orca, input?.workspaceId)
    if (!ws.id) throw new ReviewError('no_workspace', 'No workspace id to point the tab at.')
    const run = await c.runner()
    const repo = resolveRepo(ws.path, run)
    const mode = ['auto', 'mr', 'branch'].includes(String(input?.mode)) ? String(input?.mode) : 'auto'
    const mr = Number.isInteger(input?.mr) && (input!.mr as number) > 0 ? (input!.mr as number) : null
    const remote = findRemote(repo.root, run, (await c.remoteOpts?.()) ?? {})
    const slug = (x: string) =>
      x
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'review'
    const name = `${slug(remote?.projectPath.split('/').pop() ?? nodePath.basename(repo.root))}-${mr ? `${remote?.provider === 'github' ? 'pr' : 'mr'}${mr}` : `branch-${slug(repo.branch ?? 'head')}`}.spyhop`
    // inside the workspace (Orca opens files of a workspace), in a folder that ignores itself
    const dir = nodePath.join(ws.path, '.spyhop')
    fs.mkdirSync(dir, { recursive: true })
    const ignore = nodePath.join(dir, '.gitignore')
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '# Spyhop editor-tab pointers (Orca plugin Spyhop); ignored by Git\n*\n')
    const file = nodePath.join(dir, name)
    const pointer = {
      kind: 'spyhop',
      version: 1,
      workspaceId: ws.id,
      mode: mr && mode === 'auto' ? 'mr' : mode,
      mr,
      baseRef: input?.baseRef ?? null,
      workspace: ws.name
    }
    fs.writeFileSync(file, JSON.stringify(pointer, null, 2) + '\n')
    const all = await settings()
    const cli =
      c.deps.orcaCli !== undefined && c.deps.orcaCli !== null
        ? c.deps.orcaCli.exe
        : findOrcaCli(typeof all.orcaCliPath === 'string' && all.orcaCliPath.trim() ? all.orcaCliPath.trim() : null)
    const res = await openInOrca({
      workspaceId: ws.id,
      workspacePath: ws.path,
      absolutePath: file,
      cliPath: cli,
      cliRun: c.deps.orcaCli?.run ?? defaultCliRun,
      host: (method, params) => orca.host.call(method as never, params as never) as Promise<unknown>,
      mode: all.openWith === 'plugin-api' ? 'plugin-api' : 'auto'
    })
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
      const r = await openTab({ workspaceId: ws?.id ?? id, mode: last?.mode ?? 'auto', mr: last?.mr ?? null }).catch((e) => ({
        opened: false,
        message: (e as Error).message,
        path: ''
      }))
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
      const cli =
        c.deps.orcaCli !== undefined && c.deps.orcaCli !== null
          ? c.deps.orcaCli.exe
          : findOrcaCli(typeof all.orcaCliPath === 'string' && all.orcaCliPath.trim() ? all.orcaCliPath.trim() : null)
      const res = await openInOrca({
        workspaceId: ws.id ?? workspaceId ?? '',
        workspacePath: ws.path,
        absolutePath: nodePath.join(root, rel),
        line: line ?? null,
        cliPath: cli,
        cliRun: c.deps.orcaCli?.run ?? defaultCliRun,
        host: (method, params) => orca.host.call(method as never, params as never) as Promise<unknown>,
        mode: all.openWith === 'plugin-api' ? 'plugin-api' : 'auto'
      })
      // the checkout's file may not be the MR head's version (checkout behind, local edits, other branch)
      if (res.opened && head && /^[0-9a-f]{7,40}$/.test(head)) {
        const diff = differsFromRev(run, root, head, rel)
        if (diff)
          Object.assign(res, {
            differs: true,
            message: `${res.message} Note: the file in your checkout differs from the head version (${head.slice(0, 8)}), so lines may not match the diff.`
          })
      }
      orca.log(
        `mr.openFile ${rel}${line ? `:${line}` : ''}: ${res.opened ? `opened via ${res.via}` : `failed (${res.code}): ${res.message}`}`
      )
      return res
    } catch (e) {
      const err = e as { code?: string; message?: string }
      return { opened: false, code: err.code ?? 'failed', message: String(err.message ?? e) }
    }
  })
}

export type { Remote }
