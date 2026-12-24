// Worker handlers for the AI risk analysis: only on request, a local `claude -p` per chunk of the
// diff, progress as mr.risk.progress posts, the result cached per head SHA, model and settings.
import type { OrcaWorkerApi } from 'orca/worker'
import type { LoadError } from '../protocol.ts'
import { defaultCacheDir } from '../core/load.ts'
import { analyse, makeClaudeRunner, planChunks, RiskCache, riskKey, riskSettingsFrom, type RiskResult } from '../core/risk.ts'
import type { HandlerContext, HandlerKit } from './context.ts'

/** Registers mr.risk.get, mr.risk.run and mr.risk.cancel. */
export function registerRiskHandlers(orca: OrcaWorkerApi, context: HandlerContext, kit: HandlerKit) {
  const { settings, hostFor, modelFor, wrap } = kit
  const riskCache = new RiskCache(context.deps.cacheDir === undefined ? defaultCacheDir() : context.deps.cacheDir)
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
    return { model, settings: riskSettings, riskCacheKey: riskKey(project, model, riskSettings) }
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
            model,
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
}
