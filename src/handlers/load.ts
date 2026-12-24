// Worker handlers that load a review: mr.load resolves the workspace, its remote and request (or the
// branch comparison), fetches, builds the model with the workspace's TypeScript (or reuses the cached
// one) and answers with its key; mr.chunk hands the model JSON over in slices under 1 MiB.
import type { OrcaWorkerApi } from 'orca/worker'
import type { LoadError, LoadInput, LoadOutput } from '../protocol.ts'
import type { Run } from '../core/exec.ts'
import {
  cacheKey,
  chunkCount,
  chunkOf,
  findRemote,
  findTypescript,
  INSTALL_HINT,
  makeModel,
  ModelCache,
  resolveRepo,
  resolveTarget,
  type RemoteOptions
} from '../core/load.ts'
import { WORDS } from '../core/provider.ts'
import type { LoadContext } from './flow.ts'
import type { WorkspaceRef } from './context.ts'

/** What the load handlers need from the worker. */
export type LoadServices = {
  cache: ModelCache
  /** What each loaded model key came from, for the Flow graph. */
  contexts: Map<string, LoadContext>
  runner: () => Promise<Run>
  remoteOpts: () => Promise<RemoteOptions>
  resolveWorkspace: (orca: OrcaWorkerApi, workspaceId?: string | null) => Promise<WorkspaceRef>
  asError: (error: unknown) => LoadError
  deps: { fetch?: boolean; globalTsRoot?: string | null }
  /** Called after each load with the workspace and the source it loaded. */
  onLoaded: (workspaceId: string, mode: string, requestNumber: number | null) => void
}

/** Registers mr.load and mr.chunk. */
export function registerLoadHandlers(orca: OrcaWorkerApi, services: LoadServices): void {
  const { cache, contexts, runner, remoteOpts, resolveWorkspace, asError, deps } = services
  const inflight = new Map<string, Promise<string>>()
  orca.panels.handle('mr.load', async (input: LoadInput, context): Promise<LoadOutput> => {
    const startedAt = Date.now()
    const progress = (stage: string, detail?: string) => {
      try {
        orca.panels.post(
          'mr.progress',
          detail ? { stage, detail } : { stage },
          context?.panel?.id ? { panel: context.panel.id } : undefined
        )
      } catch {
        // progress is best effort
      }
    }
    let workspace: WorkspaceRef | null = null
    try {
      const run = await runner()
      progress('Finding the workspace')
      workspace = await resolveWorkspace(orca, input?.workspaceId)
      const repo = resolveRepo(workspace.path, run)
      const remoteOptions = await remoteOpts()
      const remote = findRemote(repo.root, run, remoteOptions)
      const words = WORDS[remote?.provider ?? 'gitlab']
      let baseRef = input?.baseRef ?? null
      if (!baseRef) {
        try {
          const value = await orca.settings.get('baseRef')
          baseRef = typeof value === 'string' && value.trim() ? value.trim() : null
        } catch {
          // default base
        }
      }
      progress(
        input?.mode === 'branch' || !remote?.provider
          ? 'Comparing with the default branch'
          : `Asking ${words.host} for the ${words.request}`,
        remote ? `${remote.host}/${remote.projectPath}` : undefined
      )
      let fetchTimeoutSec = 60
      try {
        const value = await orca.settings.get('fetchTimeoutSec')
        if (typeof value === 'number' && value > 0) fetchTimeoutSec = Math.min(600, value)
      } catch {
        // default
      }
      // fetch-only: the MR's branches (or the base) into remote-tracking refs, then check the SHAs
      const target = resolveTarget({ mode: input?.mode ?? 'auto', mr: input?.mr ?? null, baseRef }, repo, remote, run, {
        ...remoteOptions,
        fetch: deps.fetch !== false,
        timeoutMs: fetchTimeoutSec * 1000,
        onStage: (stage, detail) => progress(stage, detail)
      })
      // The workspace's TypeScript, else the main checkout's, another worktree's or the global one;
      // none: a files-only model. Looked up fresh on every load (an install is picked up at once).
      const tsInfo = findTypescript(repo.root, run, deps.globalTsRoot)
      if (!tsInfo)
        target.notes.push(
          `Files only: no TypeScript compiler found for ${repo.root} (not in the workspace, the main checkout, other worktrees or the global npm root). ${INSTALL_HINT}`
        )
      const layoutSettings: { layout?: string | null; layoutRules?: string | null; showBarrels?: boolean } = {}
      try {
        const all = await orca.settings.get()
        if (typeof all.layout === 'string') layoutSettings.layout = all.layout
        if (typeof all.layoutRules === 'string') layoutSettings.layoutRules = all.layoutRules
        if (all.showBarrels === true) layoutSettings.showBarrels = true
      } catch {
        // built-in layouts
      }
      const key = cacheKey(remote, repo.root, target, tsInfo?.version ?? null, layoutSettings)
      if (input?.force) cache.delete(key)
      let json = cache.get(key)
      const cached = !!json
      if (!json) {
        let job = inflight.get(key)
        if (!job) {
          progress(
            'Analysing the diff',
            `${target.base.slice(0, 8)}...${target.head.slice(0, 8)}${tsInfo ? ` with TypeScript ${tsInfo.version} (${tsInfo.source})` : ', files only'}`
          )
          // Let the progress post leave before the synchronous build.
          await new Promise((resolve) => setTimeout(resolve, 0))
          job = (async () => {
            const model = makeModel(repo.root, target, tsInfo?.ts ?? null, run, layoutSettings, remote?.projectPath ?? null)
            const text = JSON.stringify(model)
            cache.set(key, text)
            return text
          })()
          inflight.set(key, job)
        }
        try {
          json = await job
        } finally {
          inflight.delete(key)
        }
      }
      orca.log(`mr.load ${key} ${cached ? 'cached' : 'built'} in ${Date.now() - startedAt} ms (${json.length} chars)`)
      contexts.set(key, { root: repo.root, target, ts: tsInfo, project: remote ? `${remote.host}/${remote.projectPath}` : repo.root })
      while (contexts.size > 16) contexts.delete(contexts.keys().next().value as string)
      if (workspace.id) services.onLoaded(workspace.id, target.mode, target.mr?.iid ?? null)
      return {
        ok: true,
        key,
        chunks: chunkCount(json),
        size: json.length,
        cached,
        ms: Date.now() - startedAt,
        workspace: workspace,
        repo: { root: repo.root, branch: repo.branch, head: repo.headSha },
        remote: remote ? { host: remote.host, projectPath: remote.projectPath, provider: remote.provider ?? null } : null,
        target: {
          mode: target.mode,
          base: target.base,
          head: target.head,
          mr: target.mr?.iid ?? null,
          ...(target.baseRef ? { baseRef: target.baseRef } : {})
        },
        typescript: tsInfo ? { version: tsInfo.version, path: tsInfo.path, source: tsInfo.source, from: tsInfo.from } : null,
        notes: target.notes,
        fetch: target.fetch ?? null,
        checkout: target.checkout ?? null,
        alternatives: target.alternatives
      }
    } catch (error) {
      orca.log(`mr.load failed: ${(error as Error).message}`)
      return { ok: false, error: asError(error), workspace: workspace }
    }
  })

  orca.panels.handle('mr.chunk', async ({ key, index }) => {
    const json = cache.get(key)
    if (!json) return { error: { code: 'expired', message: 'The model is no longer cached. Refresh the panel.' } }
    if (!Number.isInteger(index) || index < 0 || index >= chunkCount(json))
      return { error: { code: 'bad_index', message: `No chunk ${index}.` } }
    return { data: chunkOf(json, index) }
  })
}
