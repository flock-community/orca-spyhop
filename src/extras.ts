// Worker handlers for the review flow (draft comments, threads, publish) on GitLab or GitHub, the AI risk analysis
// and opening files. Registered by worker.ts's activate().
import fs from 'node:fs'
import nodePath from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { LoadError } from './protocol.ts'
import { ReviewError, type Run } from './core/exec.ts'
import { defaultCacheDir, findRemote, providerFor, resolveRepo, type ModelCache, type Remote, type RemoteOptions } from './core/load.ts'
import * as gitlab from './core/gitlab.ts'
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
type ExtrasContext = {
  runner: () => Promise<Run>
  /** Which hosts are GitLab or GitHub (settings). */
  remoteOpts?: () => Promise<RemoteOptions>
  cache: ModelCache
  deps: { claude?: ClaudeRunner | null; orcaCli?: { exe: string | null; run: CliRun } | null; cacheDir: string | null | undefined }
  resolveWorkspace: (orca: OrcaWorkerApi, id?: string | null) => Promise<WorkspaceRef>
  asError: (error: unknown) => LoadError
  /** The plugin folder (its manifest says which surfaces this build has). */
  pluginRoot: string
  /** Tells extras which source each workspace last loaded. */
  onLoaded?: (listener: (workspaceId: string, mode: string, requestNumber: number | null) => void) => void
}

type MrRef = { workspaceId?: string | null; mr: number }

export function registerExtras(orca: OrcaWorkerApi, context: ExtrasContext) {
  const riskCache = new RiskCache(context.deps.cacheDir === undefined ? defaultCacheDir() : context.deps.cacheDir)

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
    const run = await context.runner()
    const workspace = await context.resolveWorkspace(orca, input.workspaceId)
    const repo = resolveRepo(workspace.path, run)
    const remoteOptions = (await context.remoteOpts?.()) ?? {}
    const remote = findRemote(repo.root, run, remoteOptions)
    if (!remote) throw new ReviewError('no_remote', 'This repository has no GitLab or GitHub remote.')
    const provider: Provider | null = providerFor(remote, run, repo.root, remoteOptions)
    if (!provider)
      throw new ReviewError(
        'no_provider',
        `${remote.host} is not a GitLab or GitHub host.`,
        'If it is one, map it in Settings → Spyhop → Code hosts.'
      )
    if (provider.kind === 'github' && !summariesLoaded) {
      summariesLoaded = true
      try {
        summaryStore.load(await orca.storage.get('githubSummaries'))
      } catch {
        // nothing saved
      }
    }
    return {
      run,
      workspace: workspace,
      repo,
      remote,
      provider: provider,
      words: WORDS[provider.kind],
      label: refText(provider.kind, input.mr),
      iid: input.mr
    }
  }
  /** GitHub review summaries are Spyhop's until submit: kept in the plugin's own storage. */
  let summariesLoaded = false
  async function saveSummaries(provider: Provider) {
    if (provider.kind !== 'github') return
    try {
      await orca.storage.set('githubSummaries', summaryStore.all())
    } catch {
      // kept in memory
    }
  }

  function modelFor(key: string): ReviewModel {
    const json = key ? context.cache.get(key) : null
    if (!json) throw new ReviewError('expired', 'The model is no longer cached. Refresh the panel.')
    return JSON.parse(json) as ReviewModel
  }
  const fileOf = (model: ReviewModel, id: string): ModelFile => {
    const file = model.files.find((candidate) => candidate.id === id)
    if (!file) throw new ReviewError('bad_file', 'That file is not in this review.')
    return file
  }
  const wrap =
    <I, O>(handler: (input: I) => Promise<O>) =>
    async (input: I) => {
      try {
        return { ok: true as const, ...(await handler(input)) }
      } catch (error) {
        orca.log(`request failed: ${(error as Error).message}`)
        return { ok: false as const, error: context.asError(error) }
      }
    }

  // ---------- review: read ----------
  orca.panels.handle(
    'mr.review.state',
    wrap(async (input: MrRef) => {
      const target = await hostFor(input)
      let discussions: gitlab.Discussion[]
      try {
        discussions = target.provider.listThreads(target.iid)
      } catch (error) {
        throw target.provider.error(error, `Could not read the ${target.words.short} threads`)
      }
      let drafts: gitlab.Draft[] = []
      let draftsError: string | null = null
      try {
        drafts = target.provider.listDrafts(target.iid, discussions)
      } catch (error) {
        draftsError = target.provider.error(error, 'Could not read your draft comments').message
      }
      return {
        drafts,
        discussions,
        draftsError,
        refs: target.provider.currentRefs(target.iid),
        provider: target.provider.kind,
        events: target.provider.events
      }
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
      const target = await hostFor(input)
      const max = target.provider.kind === 'github' ? 65_536 : 100_000
      if (note.length > max)
        throw new ReviewError(
          'too_long',
          `The comment is longer than ${target.words.host} allows (${max.toLocaleString('en')} characters).`
        )
      const what = `${target.words.host} refused the draft comment`
      if (input.draftId != null) {
        if (!Number.isInteger(input.draftId)) throw new ReviewError('bad_draft', 'Not a draft id.')
        try {
          return { draft: target.provider.updateDraft(target.iid, input.draftId, note), warning: null }
        } catch (error) {
          throw target.provider.error(error, 'Could not save the draft')
        } finally {
          await saveSummaries(target.provider)
        }
      }
      if (input.kind === 'general' || input.kind === 'reply') {
        if (input.kind === 'reply' && (!input.discussionId || !target.provider.validThreadId(input.discussionId)))
          throw new ReviewError('bad_discussion', 'Not a discussion id.')
        try {
          return input.kind === 'general'
            ? target.provider.createDraft(target.iid, { kind: 'general', note })
            : target.provider.createDraft(target.iid, { kind: 'reply', note, threadId: input.discussionId!, resolve: !!input.resolve })
        } catch (error) {
          throw target.provider.error(error, what)
        } finally {
          await saveSummaries(target.provider)
        }
      }
      const model = modelFor(input.key)
      const modelFile = fileOf(model, String(input.fileId))
      const paths = gitlab.pathsOf(modelFile)
      // positions need the request's current diff refs: read them now, not from when the panel loaded
      const now = target.provider.currentRefs(target.iid)
      const moved = !gitlab.sameRefs(now, model.refs)
      const show = (rev: string, file: string) => {
        try {
          return target.run('git', ['show', `${rev}:${file}`], target.repo.root)
        } catch {
          return null
        }
      }
      const changed = `The ${target.words.short} changed since the panel loaded (head ${model.refs.head.slice(0, 8)} → ${now.head_sha.slice(0, 8)})`
      const join = (left: string | null, right: string | null) => [left, right].filter(Boolean).join(' ') || null
      if (input.kind === 'file') {
        const warning = moved ? `${changed}; the comment is on the file in the new version.` : null
        try {
          const created = target.provider.createDraft(target.iid, { kind: 'file', note, refs: now, paths })
          return { draft: created.draft, warning: join(warning, created.warning) }
        } catch (error) {
          throw target.provider.error(error, what)
        } finally {
          await saveSummaries(target.provider)
        }
      }
      if (!input.start) throw new ReviewError('bad_line', 'Pick a line first.')
      const startLine = gitlab.lineAt(modelFile, input.start)
      const endLine =
        input.end && (input.end.h !== input.start.h || input.end.i !== input.start.i) ? gitlab.lineAt(modelFile, input.end) : startLine
      if (input.end && input.end.h !== input.start.h) throw new ReviewError('bad_range', 'A comment range must stay inside one hunk.')
      let warning: string | null = null
      if (moved) {
        const gone = [startLine, endLine].filter((lineRef) => !gitlab.lineStillThere(show, now, paths, lineRef))
        if (gone.length) {
          const lineRef = gone[0]
          throw new ReviewError(
            'head_moved',
            `${changed} and ${paths.new_path} line ${lineRef.type === 'old' ? `${lineRef.oldLine} (old)` : lineRef.newLine} is no longer the same there.`,
            'Refresh the panel (⟳; fetch first if the commits are missing) and comment on the new version. Your text is kept in the box.'
          )
        }
        warning = `${changed}; the line is unchanged, so the comment is placed on the new version.`
      }
      try {
        const created = target.provider.createDraft(target.iid, { kind: 'line', note, refs: now, paths, start: startLine, end: endLine })
        return { draft: created.draft, warning: join(warning, created.warning) }
      } catch (error) {
        throw target.provider.error(error, what)
      }
    }) as never
  )

  orca.panels.handle(
    'mr.draft.delete',
    wrap(async (input: MrRef & { id: number }) => {
      if (!Number.isInteger(input.id)) throw new ReviewError('bad_draft', 'Not a draft id.')
      const target = await hostFor(input)
      try {
        target.provider.deleteDraft(target.iid, input.id)
      } catch (error) {
        throw target.provider.error(error, 'Could not delete the draft')
      } finally {
        await saveSummaries(target.provider)
      }
      return {}
    }) as never
  )

  /** What "Submit review" would publish, read fresh from the host, with outdated-position warnings. */
  async function preview(input: MrRef & { key?: string }) {
    const target = await hostFor(input)
    let drafts: gitlab.Draft[]
    let refs: gitlab.DiffRefs
    try {
      drafts = target.provider.listDrafts(target.iid)
      refs = target.provider.currentRefs(target.iid)
    } catch (error) {
      throw target.provider.error(error, 'Could not read your drafts')
    }
    let model: ReviewModel | null = null
    try {
      model = input.key ? modelFor(input.key) : null
    } catch {
      model = null
    }
    const warnings: string[] = []
    if (model && !gitlab.sameRefs(refs, model.refs))
      warnings.push(
        `The ${target.words.short} changed since the panel loaded (head ${model.refs.head.slice(0, 8)} → ${refs.head_sha.slice(0, 8)}). Refresh to see the new diff.`
      )
    const items = drafts.map((draft) => {
      const outdated = !!draft.position?.head_sha && draft.position.head_sha !== refs.head_sha
      return {
        id: draft.id,
        where:
          draft.id < 0 && target.provider.kind === 'github'
            ? 'review summary (general comment)'
            : gitlab.whereText(draft.position, draft.replyTo),
        note: draft.note,
        outdated,
        resolve: draft.resolveDiscussion
      }
    })
    const old = items.filter((i) => i.outdated).length
    if (old)
      warnings.push(
        `${old} draft${old > 1 ? 's were' : ' was'} written on an older version of the ${target.words.short}; ${target.words.host} will show ${old > 1 ? 'them' : 'it'} on that version (outdated).`
      )
    return { x: target, items, refs, warnings }
  }
  orca.panels.handle(
    'mr.review.preview',
    wrap(async (input: MrRef & { key?: string }) => {
      const previewed = await preview(input)
      return {
        items: previewed.items,
        warnings: previewed.warnings,
        head: previewed.refs.head_sha,
        provider: previewed.x.provider.kind,
        events: previewed.x.provider.events
      }
    }) as never
  )
  orca.panels.handle(
    'mr.review.publish',
    wrap(async (input: MrRef & { key?: string; ids: number[]; event?: SubmitEvent }) => {
      const previewed = await preview(input)
      const event: SubmitEvent = input.event ?? 'COMMENT'
      if (!previewed.x.provider.events.includes(event))
        throw new ReviewError(
          'bad_event',
          `${previewed.x.words.host} reviews here can only be submitted as ${previewed.x.provider.events.join(', ')}.`
        )
      const want = [...(input.ids ?? [])].sort((left, right) => left - right).join(',')
      const have = previewed.items
        .map((i) => i.id)
        .sort((left, right) => left - right)
        .join(',')
      // an approval may go without comments; anything else needs exactly the confirmed drafts
      if (!(event === 'APPROVE' && !want && !have) && (!want || want !== have))
        throw new ReviewError(
          'conflict',
          'Your drafts changed since the confirmation was shown. Nothing was published; check the list and submit again.'
        )
      let warnings: string[]
      try {
        warnings = previewed.x.provider.submit(previewed.x.iid, event).warnings
      } catch (error) {
        throw previewed.x.provider.error(error, `${previewed.x.words.host} did not publish the review`)
      } finally {
        await saveSummaries(previewed.x.provider)
      }
      orca.log(`published ${previewed.items.length} drafts on ${previewed.x.label}${event !== 'COMMENT' ? ` (${event})` : ''}`)
      return { published: previewed.items.length, warnings }
    }) as never
  )
  orca.panels.handle(
    'mr.discussion.resolve',
    wrap(async (input: MrRef & { discussionId: string; resolved: boolean }) => {
      const target = await hostFor(input)
      const id = String(input.discussionId)
      if (!target.provider.validThreadId(id)) throw new ReviewError('bad_discussion', 'Not a discussion id.')
      try {
        target.provider.setResolved(target.iid, id, !!input.resolved)
      } catch (error) {
        throw target.provider.error(error, `Could not ${input.resolved ? 'resolve' : 'reopen'} the thread`)
      }
      return {}
    }) as never
  )

  // ---------- request head: timer check and fast-forward ----------
  orca.panels.handle(
    'mr.headCheck',
    wrap(async (input: MrRef) => {
      const target = await hostFor(input)
      const diffRefs = target.provider.currentRefs(target.iid)
      return { head: diffRefs.head_sha, base: diffRefs.base_sha }
    }) as never
  )
  orca.panels.handle(
    'mr.updateCheckout',
    wrap(async (input: MrRef) => {
      const target = await hostFor(input)
      const info = target.provider.getRequest(target.iid)
      const head = info.refs.head_sha
      if (!head || !info.source) throw new ReviewError('no_diff_refs', `${target.words.host} did not give the ${target.words.short} head.`)
      if (target.repo.branch !== info.source)
        return {
          updated: false,
          message: `Not updated: the workspace is on ${target.repo.branch ?? 'a detached HEAD'}, not the ${target.words.short} branch ${info.source}.`
        }
      const result = updateCheckout(
        target.run,
        target.repo.root,
        target.repo.branch,
        head,
        info.fork ? null : `${target.remote.name}/${info.source}`
      )
      orca.log(`mr.updateCheckout: ${result.message}`)
      return { updated: result.ok, message: result.message }
    }) as never
  )

  // ---------- risk analysis ----------
  const jobs = new Map<
    string,
    { abort: AbortController; progress: { stage: string; done: number; total: number }; promise: Promise<void> }
  >()
  const lastError = new Map<string, LoadError>()

  async function riskContext(input: { key: string; workspaceId?: string | null }) {
    const model = modelFor(input.key)
    const riskSettings = riskSettingsFrom(await settings())
    const project = model.mr?.projectPath ?? input.key.split('|')[0]
    return { model: model, settings: riskSettings, riskCacheKey: riskKey(project, model, riskSettings) }
  }
  orca.panels.handle(
    'mr.risk.get',
    wrap(async (input: { key: string; workspaceId?: string | null }) => {
      const { model: model, settings: riskSettings, riskCacheKey: riskCacheKey } = await riskContext(input)
      const plan = planChunks(model, riskSettings)
      const job = jobs.get(riskCacheKey)
      return {
        // the current format, else an older result for the same head and model (the panel converts it)
        result:
          riskCache.get(riskCacheKey) ??
          [2, 1]
            .map((version) => riskCache.get(riskKey(model.mr?.projectPath ?? input.key.split('|')[0], model, riskSettings, version)))
            .find(Boolean) ??
          null,
        running: job ? job.progress : null,
        error: lastError.get(riskCacheKey) ?? null,
        plan: {
          files: plan.chunks.reduce((sum, chunk) => sum + chunk.length, 0),
          chunks: plan.chunks.length,
          chars: plan.chars,
          skipped: plan.skipped
        },
        model: riskSettings.model,
        effort: riskSettings.effort
      }
    }) as never
  )
  orca.panels.handle(
    'mr.risk.run',
    wrap(async (input: { key: string; workspaceId?: string | null; mr?: number | null; force?: boolean }) => {
      const { model: model, settings: riskSettings, riskCacheKey: riskCacheKey } = await riskContext(input)
      if (jobs.has(riskCacheKey)) return { started: false, running: true }
      if (!input.force && riskCache.get(riskCacheKey)) return { started: false, cached: true }
      lastError.delete(riskCacheKey)
      // the MR's title and description (the model only has the title)
      let mrText = { title: model.mr?.title ?? `Branch compared with ${model.refs.base.slice(0, 8)}`, description: '' }
      if (model.mr) {
        try {
          const target = await hostFor({ workspaceId: input.workspaceId, mr: model.mr.iid })
          const request = target.provider.getRequest(target.iid)
          mrText = { title: request.title || mrText.title, description: request.description ?? '' }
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
            model: model,
            mr: mrText,
            settings: riskSettings,
            runner: context.deps.claude ?? makeClaudeRunner(riskSettings.claudePath),
            signal: abort.signal,
            key: riskCacheKey,
            onProgress: (progress) => {
              job.progress = progress
              post({ ...progress, state: 'running' })
            }
          })
          riskCache.set(result)
          orca.log(`risk analysis ${riskCacheKey}: ${result.files.length} files in ${result.ms} ms`)
          post({ state: 'done', done: result.chunks, total: result.chunks, stage: 'Done' })
        } catch (error) {
          const err = context.asError(error)
          lastError.set(riskCacheKey, err)
          orca.log(`risk analysis failed: ${err.message}`)
          post({
            state: err.code === 'cancelled' ? 'cancelled' : 'failed',
            error: err,
            done: job.progress.done,
            total: job.progress.total,
            stage: err.message
          })
        } finally {
          jobs.delete(riskCacheKey)
        }
      })()
      jobs.set(riskCacheKey, job)
      return { started: true }
    }) as never
  )
  orca.panels.handle(
    'mr.risk.cancel',
    wrap(async (input: { key: string }) => {
      const { riskCacheKey: riskCacheKey } = await riskContext(input)
      const job = jobs.get(riskCacheKey)
      job?.abort.abort()
      if (job) await job.promise
      return { cancelled: !!job }
    }) as never
  )

  // ---------- editor tab: a .spyhop pointer inside the workspace, opened by this plugin's editor ----------
  const manifest = () => {
    try {
      return JSON.parse(fs.readFileSync(nodePath.join(context.pluginRoot, 'orca-plugin.json'), 'utf8')) as {
        contributes?: { customEditors?: { extensions?: string[] }[]; commands?: { id: string }[] }
      }
    } catch {
      return {}
    }
  }
  const hasTabEditor = () => (manifest().contributes?.customEditors ?? []).some((editor) => editor.extensions?.includes('.spyhop'))
  /** Last source shown per workspace, for the palette command. */
  const lastSource = new Map<string, { mode: string; mr: number | null }>()
  context.onLoaded?.((workspaceId, mode, requestNumber) => lastSource.set(workspaceId, { mode, mr: requestNumber }))
  async function openTab(input: { workspaceId?: string | null; mode?: string; mr?: number | null; baseRef?: string | null }) {
    if (!hasTabEditor())
      throw new ReviewError(
        'no_tab_editor',
        'This build has no editor tab yet (it needs the .spyhop custom editor, which the owner approves).'
      )
    const workspace = await context.resolveWorkspace(orca, input?.workspaceId)
    if (!workspace.id) throw new ReviewError('no_workspace', 'No workspace id to point the tab at.')
    const run = await context.runner()
    const repo = resolveRepo(workspace.path, run)
    const mode = ['auto', 'mr', 'branch'].includes(String(input?.mode)) ? String(input?.mode) : 'auto'
    const requestNumber = Number.isInteger(input?.mr) && (input!.mr as number) > 0 ? (input!.mr as number) : null
    const remote = findRemote(repo.root, run, (await context.remoteOpts?.()) ?? {})
    const slug = (text: string) =>
      text
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'review'
    const name = `${slug(remote?.projectPath.split('/').pop() ?? nodePath.basename(repo.root))}-${requestNumber ? `${remote?.provider === 'github' ? 'pr' : 'mr'}${requestNumber}` : `branch-${slug(repo.branch ?? 'head')}`}.spyhop`
    // inside the workspace (Orca opens files of a workspace), in a folder that ignores itself
    const dir = nodePath.join(workspace.path, '.spyhop')
    fs.mkdirSync(dir, { recursive: true })
    const ignore = nodePath.join(dir, '.gitignore')
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '# Spyhop editor-tab pointers (Orca plugin Spyhop); ignored by Git\n*\n')
    const file = nodePath.join(dir, name)
    const pointer = {
      kind: 'spyhop',
      version: 1,
      workspaceId: workspace.id,
      mode: requestNumber && mode === 'auto' ? 'mr' : mode,
      mr: requestNumber,
      baseRef: input?.baseRef ?? null,
      workspace: workspace.name
    }
    fs.writeFileSync(file, JSON.stringify(pointer, null, 2) + '\n')
    const all = await settings()
    const cli =
      context.deps.orcaCli !== undefined && context.deps.orcaCli !== null
        ? context.deps.orcaCli.exe
        : findOrcaCli(typeof all.orcaCliPath === 'string' && all.orcaCliPath.trim() ? all.orcaCliPath.trim() : null)
    const result = await openInOrca({
      workspaceId: workspace.id,
      workspacePath: workspace.path,
      absolutePath: file,
      cliPath: cli,
      cliRun: context.deps.orcaCli?.run ?? defaultCliRun,
      host: (method, params) => orca.host.call(method as never, params as never) as Promise<unknown>,
      mode: all.openWith === 'plugin-api' ? 'plugin-api' : 'auto'
    })
    orca.log(`mr.openTab ${file}: ${result.opened ? `opened via ${result.via}` : result.message}`)
    return { opened: result.opened, path: file, pointer, message: result.message ?? null }
  }
  orca.panels.handle('mr.openTab', wrap(openTab) as never)
  if ((manifest().contributes?.commands ?? []).some((command) => command.id === 'spyhop.openTab')) {
    orca.commands?.register('spyhop.openTab', async () => {
      const focused = await orca.host.call('workspace.readContext', {}).catch(() => null)
      const id = focused?.workspaceId ?? null
      const workspace = id ? await context.resolveWorkspace(orca, id).catch(() => null) : null
      const last = workspace?.id ? lastSource.get(workspace.id) : undefined
      const result = await openTab({ workspaceId: workspace?.id ?? id, mode: last?.mode ?? 'auto', mr: last?.mr ?? null }).catch(
        (error) => ({
          opened: false,
          message: (error as Error).message,
          path: ''
        })
      )
      return result.opened
        ? `Opened the Spyhop tab (${nodePath.basename(result.path)}).`
        : `Could not open the Spyhop tab: ${result.message}`
    })
  }

  // ---------- open in editor ----------
  orca.panels.handle('mr.openFile', async ({ workspaceId, path: rel, line, head }) => {
    try {
      const workspace = await context.resolveWorkspace(orca, workspaceId)
      const run = await context.runner()
      const root = resolveRepo(workspace.path, run).root
      const all = await settings()
      const cli =
        context.deps.orcaCli !== undefined && context.deps.orcaCli !== null
          ? context.deps.orcaCli.exe
          : findOrcaCli(typeof all.orcaCliPath === 'string' && all.orcaCliPath.trim() ? all.orcaCliPath.trim() : null)
      const result = await openInOrca({
        workspaceId: workspace.id ?? workspaceId ?? '',
        workspacePath: workspace.path,
        absolutePath: nodePath.join(root, rel),
        line: line ?? null,
        cliPath: cli,
        cliRun: context.deps.orcaCli?.run ?? defaultCliRun,
        host: (method, params) => orca.host.call(method as never, params as never) as Promise<unknown>,
        mode: all.openWith === 'plugin-api' ? 'plugin-api' : 'auto'
      })
      // the checkout's file may not be the MR head's version (checkout behind, local edits, other branch)
      if (result.opened && head && /^[0-9a-f]{7,40}$/.test(head)) {
        const diff = differsFromRev(run, root, head, rel)
        if (diff)
          Object.assign(result, {
            differs: true,
            message: `${result.message} Note: the file in your checkout differs from the head version (${head.slice(0, 8)}), so lines may not match the diff.`
          })
      }
      orca.log(
        `mr.openFile ${rel}${line ? `:${line}` : ''}: ${result.opened ? `opened via ${result.via}` : `failed (${result.code}): ${result.message}`}`
      )
      return result
    } catch (error) {
      const err = error as { code?: string; message?: string }
      return { opened: false, code: err.code ?? 'failed', message: String(err.message ?? error) }
    }
  })
}

export type { Remote }
