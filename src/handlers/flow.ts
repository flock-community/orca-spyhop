// Worker handlers for the Flow tab (alpha): build the call graph of a loaded review in a worker
// thread, report progress, cancel, cache it per head SHA and scope, and hand it over in chunks.
// Read-only: the checkout and `git cat-file` / `git show` at the review's SHAs.
import nodePath from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { LoadError } from '../protocol.ts'
import { findBinary, ReviewError, type Run } from '../core/exec.ts'
import { chunkCount, chunkOf, ModelCache, type Target, type TsSource } from '../core/load.ts'
import {
  finishGraph,
  flowRawKey,
  flowScope,
  headOverlay,
  startFlowJob,
  type FlowScope,
  type JobHandle,
  type RawGraph
} from '../core/flow.ts'
import type { ReviewModel } from '../core/types.ts'

/** What mr.load knew about a model key: where the repo is and which compiler it used. */
export type LoadContext = { root: string; target: Target; ts: TsSource | null; project: string }

export const FLOW_DEFAULTS = { timeoutSec: 180, maxFiles: 6000, collapseAbove: 250 }

type Job = { handle: JobHandle; stage: string; detail: string; started: number; keys: Set<string> }

/** Registers flow.get, flow.build, flow.cancel and flow.chunk; returns the Flow settings reader and a stop for running builds. */
export function registerFlow(
  orca: OrcaWorkerApi,
  context: {
    cache: ModelCache
    cacheDir: string | null
    contexts: Map<string, LoadContext>
    runner: () => Promise<Run>
    asError: (error: unknown) => LoadError
    /** Test seam: false runs the build in this thread. */
    threads?: () => boolean
  }
) {
  const rawCache = new ModelCache(context.cacheDir ? nodePath.join(context.cacheDir, 'flow') : null, 4)
  const finished = new ModelCache(null, 6)
  const jobs = new Map<string, Job>()
  const lastError = new Map<string, LoadError>()

  async function settings() {
    let all: Record<string, unknown> = {}
    try {
      all = ((await orca.settings.get()) ?? {}) as Record<string, unknown>
    } catch {
      // defaults
    }
    const numberSetting = (key: string, fallback: number, min: number, max: number) =>
      typeof all[key] === 'number' && Number.isFinite(all[key]) ? Math.min(max, Math.max(min, all[key] as number)) : fallback
    return {
      enabled: all.flowEnabled !== false,
      scope: typeof all.flowScope === 'string' ? all.flowScope : '',
      layoutRules: typeof all.layoutRules === 'string' ? all.layoutRules : '',
      timeoutSec: numberSetting('flowTimeoutSec', FLOW_DEFAULTS.timeoutSec, 10, 1800),
      maxFiles: numberSetting('flowMaxFiles', FLOW_DEFAULTS.maxFiles, 50, 100000),
      collapseAbove: numberSetting('flowCollapseAbove', FLOW_DEFAULTS.collapseAbove, 20, 100000)
    }
  }
  function modelFor(key: string): ReviewModel {
    const json = key ? context.cache.get(key) : null
    if (!json) throw new ReviewError('expired', 'The review is no longer cached. Refresh the panel.')
    return JSON.parse(json) as ReviewModel
  }
  async function plan(key: string) {
    const loaded = context.contexts.get(key)
    if (!loaded) throw new ReviewError('reload', 'Refresh the review first: the worker restarted since it was loaded.')
    if (!loaded.ts)
      throw new ReviewError(
        'typescript_missing',
        'Flow needs a TypeScript compiler (none found for this workspace).',
        'Install the workspace dependencies (for example `npm ci`), then refresh.'
      )
    const flowSettings = await settings()
    const model = modelFor(key)
    const scope: FlowScope = flowScope(loaded.root, model, flowSettings.scope)
    const rawKey = flowRawKey(loaded.project, loaded.target.head, loaded.ts.version, scope)
    const flowKey = `${rawKey}|${createKeyPart(key, flowSettings.layoutRules)}`
    return { loaded, settings: flowSettings, model, scope, rawKey, flowKey }
  }
  const createKeyPart = (key: string, rules: string) => {
    let hash = 0
    for (const char of key + '\u0000' + rules) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) | 0
    return `m${(hash >>> 0).toString(36)}`
  }
  const post = (key: string, payload: Record<string, unknown>) => {
    try {
      orca.panels.post('flow.progress' as never, { key, ...payload } as never)
    } catch {
      // best effort
    }
  }
  /** The finished graph for the panel, made from the cached raw graph. */
  async function finish(flowPlan: Awaited<ReturnType<typeof plan>>) {
    let json = finished.get(flowPlan.flowKey)
    if (json) return json
    const rawText = rawCache.get(flowPlan.rawKey)
    if (!rawText) return null
    const raw = JSON.parse(rawText) as RawGraph & { built?: { ms: number; ranIn: string; at: string } }
    const run = await context.runner()
    const graph = finishGraph(raw, {
      root: flowPlan.loaded.root,
      model: flowPlan.model,
      layoutRules: flowPlan.settings.layoutRules,
      ts: flowPlan.loaded.ts?.ts,
      git: (args) => run('git', args, flowPlan.loaded.root),
      scope: flowPlan.scope
    })
    json = JSON.stringify({
      ...graph,
      meta: { ...graph.meta, built: raw.built ?? null, collapseAbove: flowPlan.settings.collapseAbove, head: flowPlan.loaded.target.head }
    })
    finished.set(flowPlan.flowKey, json)
    return json
  }
  const answer = (json: string, flowPlan: Awaited<ReturnType<typeof plan>>, cached: boolean) => ({
    state: 'done',
    fkey: flowPlan.flowKey,
    chunks: chunkCount(json),
    size: json.length,
    cached,
    scope: flowPlan.scope.why
  })

  orca.panels.handle(
    'flow.get' as never,
    (async (input: { key: string }) => {
      try {
        const flowSettings = await settings()
        if (!flowSettings.enabled) return { ok: true, enabled: false, state: 'off' }
        const flowPlan = await plan(input?.key)
        const job = jobs.get(flowPlan.rawKey)
        if (job)
          return {
            ok: true,
            enabled: true,
            state: 'running',
            stage: job.stage,
            detail: job.detail,
            ms: Date.now() - job.started,
            scope: flowPlan.scope.why
          }
        const json = await finish(flowPlan)
        if (json) return { ok: true, enabled: true, ...answer(json, flowPlan, true) }
        const err = lastError.get(flowPlan.rawKey)
        return {
          ok: true,
          enabled: true,
          state: err ? (err.code === 'cancelled' ? 'cancelled' : 'failed') : 'none',
          error: err ?? null,
          scope: flowPlan.scope.why
        }
      } catch (error) {
        return { ok: false, error: context.asError(error) }
      }
    }) as never
  )

  orca.panels.handle(
    'flow.build' as never,
    (async (input: { key: string; force?: boolean }) => {
      try {
        const flowPlan = await plan(input?.key)
        const running = jobs.get(flowPlan.rawKey)
        if (running) {
          running.keys.add(input.key)
          return { ok: true, started: false, running: true }
        }
        if (input?.force) {
          rawCache.delete(flowPlan.rawKey)
          finished.delete(flowPlan.flowKey)
        } else if (rawCache.get(flowPlan.rawKey)) return { ok: true, started: false, cached: true }
        lastError.delete(flowPlan.rawKey)
        const run = await context.runner()
        const startedAt = Date.now()
        const overlay = headOverlay(run, flowPlan.loaded.root, flowPlan.loaded.target.head)
        const handle = startFlowJob(
          {
            tsPath: flowPlan.loaded.ts!.path,
            root: flowPlan.loaded.root,
            head: flowPlan.loaded.target.head,
            git: findBinary('git'),
            projectRoots: flowPlan.scope.projectRoots,
            include: flowPlan.scope.include,
            exclude: flowPlan.scope.exclude,
            tests: true,
            overlay,
            deadline: startedAt + flowPlan.settings.timeoutSec * 1000,
            maxFiles: flowPlan.settings.maxFiles
          },
          (stage, detail) => {
            const j = jobs.get(flowPlan.rawKey)
            if (!j) return
            j.stage = stage
            j.detail = detail ?? ''
            for (const key of j.keys) post(key, { state: 'running', stage, detail: detail ?? '', ms: Date.now() - startedAt })
          },
          { threads: context.threads ? context.threads() : true, ts: flowPlan.loaded.ts!.ts }
        )
        const job: Job = { handle, stage: 'Starting', detail: '', started: startedAt, keys: new Set([input.key]) }
        jobs.set(flowPlan.rawKey, job)
        handle.promise.then(
          async ({ graph, ranIn }) => {
            const elapsedMs = Date.now() - startedAt
            rawCache.set(
              flowPlan.rawKey,
              JSON.stringify({
                ...graph,
                built: {
                  ms: elapsedMs,
                  ranIn,
                  at: new Date().toISOString(),
                  overlay: overlay.changed.length + overlay.added.length + overlay.gone.length
                }
              })
            )
            jobs.delete(flowPlan.rawKey)
            orca.log(
              `flow ${flowPlan.rawKey} built in ${elapsedMs} ms (${ranIn}, ${graph.nodes.length} nodes, ${graph.edges.length} edges)`
            )
            for (const key of job.keys) post(key, { state: 'done', ms: elapsedMs })
          },
          (failure: { code?: string; message?: string }) => {
            jobs.delete(flowPlan.rawKey)
            const code = failure?.code ?? 'failed'
            const err: LoadError =
              code === 'timeout'
                ? {
                    code,
                    message: `Building the Flow graph took longer than ${flowPlan.settings.timeoutSec} s and was stopped.`,
                    hint: 'Narrow Settings → Spyhop → Flow scope (folders or globs), or raise Flow time limit.'
                  }
                : code === 'cancelled'
                  ? { code, message: 'Cancelled.' }
                  : { code, message: failure?.message ?? String(failure) }
            lastError.set(flowPlan.rawKey, err)
            orca.log(`flow ${flowPlan.rawKey} ${code}: ${err.message}`)
            for (const key of job.keys) post(key, { state: code === 'cancelled' ? 'cancelled' : 'failed', error: err })
          }
        )
        return { ok: true, started: true }
      } catch (error) {
        return { ok: false, error: context.asError(error) }
      }
    }) as never
  )

  orca.panels.handle(
    'flow.cancel' as never,
    (async (input: { key: string }) => {
      try {
        const flowPlan = await plan(input?.key)
        const job = jobs.get(flowPlan.rawKey)
        if (!job) return { ok: true, cancelled: false }
        job.handle.cancel()
        return { ok: true, cancelled: true }
      } catch (error) {
        return { ok: false, error: context.asError(error) }
      }
    }) as never
  )

  orca.panels.handle(
    'flow.chunk' as never,
    (async ({ fkey, index }: { fkey: string; index: number }) => {
      const json = finished.get(fkey)
      if (!json) return { error: { code: 'expired', message: 'The Flow graph is no longer cached. Open the Flow tab again.' } }
      if (!Number.isInteger(index) || index < 0 || index >= chunkCount(json))
        return { error: { code: 'bad_index', message: `No chunk ${index}.` } }
      return { data: chunkOf(json, index) }
    }) as never
  )

  return {
    settings,
    stopAll: () => {
      for (const j of jobs.values()) j.handle.cancel()
    }
  }
}
