// Worker handlers for the Flow tab (alpha): build the call graph of a loaded review in a worker
// thread, report progress, cancel, cache it per head SHA and scope, and hand it over in chunks.
// Read-only: the checkout and `git cat-file` / `git show` at the review's SHAs.
import nodePath from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { LoadError } from './protocol.ts'
import { findBinary, ReviewError, type Run } from './core/exec.ts'
import { chunkCount, chunkOf, ModelCache, type Target, type TsSource } from './core/load.ts'
import {
  finishGraph,
  flowRawKey,
  flowScope,
  headOverlay,
  startFlowJob,
  type FlowScope,
  type JobHandle,
  type RawGraph
} from './core/flow.ts'
import type { ReviewModel } from './core/types.ts'

/** What mr.load knew about a model key: where the repo is and which compiler it used. */
export type LoadContext = { root: string; target: Target; ts: TsSource | null; project: string }

export const FLOW_DEFAULTS = { timeoutSec: 180, maxFiles: 6000, collapseAbove: 250 }

type Job = { handle: JobHandle; stage: string; detail: string; started: number; keys: Set<string> }

export function registerFlow(
  orca: OrcaWorkerApi,
  c: {
    cache: ModelCache
    cacheDir: string | null
    contexts: Map<string, LoadContext>
    runner: () => Promise<Run>
    asError: (e: unknown) => LoadError
    /** Test seam: false runs the build in this thread. */
    threads?: () => boolean
  }
) {
  const rawCache = new ModelCache(c.cacheDir ? nodePath.join(c.cacheDir, 'flow') : null, 4)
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
    const num = (k: string, d: number, lo: number, hi: number) =>
      typeof all[k] === 'number' && Number.isFinite(all[k]) ? Math.min(hi, Math.max(lo, all[k] as number)) : d
    return {
      enabled: all.flowEnabled !== false,
      scope: typeof all.flowScope === 'string' ? all.flowScope : '',
      layoutRules: typeof all.layoutRules === 'string' ? all.layoutRules : '',
      timeoutSec: num('flowTimeoutSec', FLOW_DEFAULTS.timeoutSec, 10, 1800),
      maxFiles: num('flowMaxFiles', FLOW_DEFAULTS.maxFiles, 50, 100000),
      collapseAbove: num('flowCollapseAbove', FLOW_DEFAULTS.collapseAbove, 20, 100000)
    }
  }
  function modelFor(key: string): ReviewModel {
    const json = key ? c.cache.get(key) : null
    if (!json) throw new ReviewError('expired', 'The review is no longer cached. Refresh the panel.')
    return JSON.parse(json) as ReviewModel
  }
  async function plan(key: string) {
    const ctx = c.contexts.get(key)
    if (!ctx) throw new ReviewError('reload', 'Refresh the review first: the worker restarted since it was loaded.')
    if (!ctx.ts)
      throw new ReviewError(
        'typescript_missing',
        'Flow needs a TypeScript compiler (none found for this workspace).',
        'Install the workspace dependencies (for example `npm ci`), then refresh.'
      )
    const s = await settings()
    const model = modelFor(key)
    const scope: FlowScope = flowScope(ctx.root, model, s.scope)
    const rawKey = flowRawKey(ctx.project, ctx.target.head, ctx.ts.version, scope)
    const fkey = `${rawKey}|${createKeyPart(key, s.layoutRules)}`
    return { ctx, s, model, scope, rawKey, fkey }
  }
  const createKeyPart = (key: string, rules: string) => {
    let h = 0
    for (const ch of key + '\u0000' + rules) h = (Math.imul(h, 31) + ch.charCodeAt(0)) | 0
    return `m${(h >>> 0).toString(36)}`
  }
  const post = (key: string, payload: Record<string, unknown>) => {
    try {
      orca.panels.post('flow.progress' as never, { key, ...payload } as never)
    } catch {
      // best effort
    }
  }
  /** The finished graph for the panel, made from the cached raw graph. */
  async function finish(p: Awaited<ReturnType<typeof plan>>) {
    let json = finished.get(p.fkey)
    if (json) return json
    const rawText = rawCache.get(p.rawKey)
    if (!rawText) return null
    const raw = JSON.parse(rawText) as RawGraph & { built?: { ms: number; ranIn: string; at: string } }
    const run = await c.runner()
    const g = finishGraph(raw, {
      root: p.ctx.root,
      model: p.model,
      layoutRules: p.s.layoutRules,
      ts: p.ctx.ts?.ts,
      git: (args) => run('git', args, p.ctx.root),
      scope: p.scope
    })
    json = JSON.stringify({
      ...g,
      meta: { ...g.meta, built: raw.built ?? null, collapseAbove: p.s.collapseAbove, head: p.ctx.target.head }
    })
    finished.set(p.fkey, json)
    return json
  }
  const answer = (json: string, p: Awaited<ReturnType<typeof plan>>, cached: boolean) => ({
    state: 'done',
    fkey: p.fkey,
    chunks: chunkCount(json),
    size: json.length,
    cached,
    scope: p.scope.why
  })

  orca.panels.handle(
    'flow.get' as never,
    (async (input: { key: string }) => {
      try {
        const s = await settings()
        if (!s.enabled) return { ok: true, enabled: false, state: 'off' }
        const p = await plan(input?.key)
        const job = jobs.get(p.rawKey)
        if (job)
          return {
            ok: true,
            enabled: true,
            state: 'running',
            stage: job.stage,
            detail: job.detail,
            ms: Date.now() - job.started,
            scope: p.scope.why
          }
        const json = await finish(p)
        if (json) return { ok: true, enabled: true, ...answer(json, p, true) }
        const err = lastError.get(p.rawKey)
        return {
          ok: true,
          enabled: true,
          state: err ? (err.code === 'cancelled' ? 'cancelled' : 'failed') : 'none',
          error: err ?? null,
          scope: p.scope.why
        }
      } catch (e) {
        return { ok: false, error: c.asError(e) }
      }
    }) as never
  )

  orca.panels.handle(
    'flow.build' as never,
    (async (input: { key: string; force?: boolean }) => {
      try {
        const p = await plan(input?.key)
        const running = jobs.get(p.rawKey)
        if (running) {
          running.keys.add(input.key)
          return { ok: true, started: false, running: true }
        }
        if (input?.force) {
          rawCache.delete(p.rawKey)
          finished.delete(p.fkey)
        } else if (rawCache.get(p.rawKey)) return { ok: true, started: false, cached: true }
        lastError.delete(p.rawKey)
        const run = await c.runner()
        const t0 = Date.now()
        const overlay = headOverlay(run, p.ctx.root, p.ctx.target.head)
        const handle = startFlowJob(
          {
            tsPath: p.ctx.ts!.path,
            root: p.ctx.root,
            head: p.ctx.target.head,
            git: findBinary('git'),
            projectRoots: p.scope.projectRoots,
            include: p.scope.include,
            exclude: p.scope.exclude,
            tests: true,
            overlay,
            deadline: t0 + p.s.timeoutSec * 1000,
            maxFiles: p.s.maxFiles
          },
          (stage, detail) => {
            const j = jobs.get(p.rawKey)
            if (!j) return
            j.stage = stage
            j.detail = detail ?? ''
            for (const k of j.keys) post(k, { state: 'running', stage, detail: detail ?? '', ms: Date.now() - t0 })
          },
          { threads: c.threads ? c.threads() : true, ts: p.ctx.ts!.ts }
        )
        const job: Job = { handle, stage: 'Starting', detail: '', started: t0, keys: new Set([input.key]) }
        jobs.set(p.rawKey, job)
        handle.promise.then(
          async ({ graph, ranIn }) => {
            const ms = Date.now() - t0
            rawCache.set(
              p.rawKey,
              JSON.stringify({
                ...graph,
                built: {
                  ms,
                  ranIn,
                  at: new Date().toISOString(),
                  overlay: overlay.changed.length + overlay.added.length + overlay.gone.length
                }
              })
            )
            jobs.delete(p.rawKey)
            orca.log(`flow ${p.rawKey} built in ${ms} ms (${ranIn}, ${graph.nodes.length} nodes, ${graph.edges.length} edges)`)
            for (const k of job.keys) post(k, { state: 'done', ms })
          },
          (e: { code?: string; message?: string }) => {
            jobs.delete(p.rawKey)
            const code = e?.code ?? 'failed'
            const err: LoadError =
              code === 'timeout'
                ? {
                    code,
                    message: `Building the Flow graph took longer than ${p.s.timeoutSec} s and was stopped.`,
                    hint: 'Narrow Settings → Spyhop → Flow scope (folders or globs), or raise Flow time limit.'
                  }
                : code === 'cancelled'
                  ? { code, message: 'Cancelled.' }
                  : { code, message: e?.message ?? String(e) }
            lastError.set(p.rawKey, err)
            orca.log(`flow ${p.rawKey} ${code}: ${err.message}`)
            for (const k of job.keys) post(k, { state: code === 'cancelled' ? 'cancelled' : 'failed', error: err })
          }
        )
        return { ok: true, started: true }
      } catch (e) {
        return { ok: false, error: c.asError(e) }
      }
    }) as never
  )

  orca.panels.handle(
    'flow.cancel' as never,
    (async (input: { key: string }) => {
      try {
        const p = await plan(input?.key)
        const job = jobs.get(p.rawKey)
        if (!job) return { ok: true, cancelled: false }
        job.handle.cancel()
        return { ok: true, cancelled: true }
      } catch (e) {
        return { ok: false, error: c.asError(e) }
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
