// What the request handlers share: the worker's services (HandlerContext) and the helpers built on
// them (HandlerKit): settings, the review target of a request, the cached model, the ok / error wrapper.
import type { OrcaWorkerApi } from 'orca/worker'
import type { LoadError } from '../protocol.ts'
import { ReviewError, type Run } from '../core/exec.ts'
import { findRemote, providerFor, resolveRepo, type ModelCache, type RemoteOptions } from '../core/load.ts'
import { refText, WORDS, type Provider } from '../core/provider.ts'
import { summaryStore } from '../core/github.ts'
import type { ClaudeRunner } from '../core/risk.ts'
import type { CliRun } from '../core/open.ts'
import type { ModelFile, ReviewModel } from '../core/types.ts'

export type WorkspaceRef = { id: string | null; name: string; path: string; branch: string | null }

/** The worker's services the handlers use (set up by worker.ts's activate()). */
export type HandlerContext = {
  runner: () => Promise<Run>
  /** Which hosts are GitLab or GitHub (settings). */
  remoteOpts?: () => Promise<RemoteOptions>
  cache: ModelCache
  deps: { claude?: ClaudeRunner | null; orcaCli?: { exe: string | null; run: CliRun } | null; cacheDir: string | null | undefined }
  resolveWorkspace: (orca: OrcaWorkerApi, id?: string | null) => Promise<WorkspaceRef>
  asError: (error: unknown) => LoadError
  /** The plugin folder (its manifest says which surfaces this build has). */
  pluginRoot: string
  /** Tells the handlers which source each workspace last loaded. */
  onLoaded?: (listener: (workspaceId: string, mode: string, requestNumber: number | null) => void) => void
}

/** A request on a merge request or pull request: `mr` is the GitLab iid or the GitHub PR number. */
export type MrRef = { workspaceId?: string | null; mr: number }

export type HandlerKit = ReturnType<typeof createHandlerKit>

/** Helpers shared by the review, risk and editor handlers. */
export function createHandlerKit(orca: OrcaWorkerApi, context: HandlerContext) {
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
  return { settings, hostFor, saveSummaries, modelFor, fileOf, wrap }
}
