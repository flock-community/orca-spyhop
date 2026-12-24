// The plugin's worker: runs on this machine, reads the focused workspace's Git repo, finds its GitLab
// MR (`glab api`) or GitHub PR (`gh api`), GET only, builds the review model with the workspace's own
// TypeScript and hands it to the panel in chunks. Loading never writes to Git or the code host; the
// review handlers (extras.ts) write only the person's own drafts, when the panel asks.
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol.ts'
import fs from 'node:fs'
import nodePath from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { PANEL_ID as POPOUT_PANEL, Popout, type Handler } from './core/popout.ts'

/** The default browser: `open` (macOS), `xdg-open` (Linux), `start` (Windows). */
export function openInBrowser(url: string) {
  if (!/^https?:\/\//.test(url)) throw new Error('not a web link')
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '""', url]]
        : ['xdg-open', [url]]
  execFile(command as string, args as string[], { timeout: 15000 }, () => {})
}
import type { LoadError, LoadInput, LoadOutput } from './protocol.ts'
import { findBinary, makeRun, ReviewError, type Run } from './core/exec.ts'
import {
  cacheKey,
  chunkCount,
  chunkOf,
  defaultCacheDir,
  findRemote,
  findTypescript,
  INSTALL_HINT,
  makeModel,
  ModelCache,
  resolveRepo,
  resolveTarget,
  type RemoteOptions
} from './core/load.ts'
import { hostMapFrom, WORDS } from './core/provider.ts'
import { registerExtras } from './extras.ts'
import { registerFlow, type LoadContext } from './flowhandlers.ts'
import { gitWorkspaces, mrFor, openMrsByProject, type GitWorkspace, type OpenMr, type WorkspaceRow } from './core/workspaces.ts'

export type WorkspaceRef = { id: string | null; name: string; path: string; branch: string | null }

/** Test seams: a fake runner or cache folder. */
export const deps: {
  run: Run | null
  cacheDir: string | null | undefined
  globalTsRoot?: string | null
  claude?: import('./core/risk.ts').ClaudeRunner | null
  /** false: never fetch (tests); default: fetch before every load. */
  fetch?: boolean
  /** Test seams for the pop-out: the browser opener, idle time, the plugin folder. */
  openUrl?: ((url: string) => void) | null
  popoutIdleMs?: number
  pluginRoot?: string
  orcaCli?: { exe: string | null; run: import('./core/open.ts').CliRun } | null
  /** Hosts gh is logged in to (tests); default: read gh's hosts.yml. */
  ghHosts?: Set<string>
  /** false: build the Flow graph in this thread (tests); default: a worker thread. */
  flowThreads?: boolean
} = { run: null, cacheDir: undefined }

const asError = (error: unknown): LoadError => {
  if (error instanceof ReviewError) return { code: error.code, message: error.message, ...(error.hint ? { hint: error.hint } : {}) }
  return { code: 'failed', message: String((error as Error)?.message ?? error) }
}

/** The focused (or named) workspace's folder. `workspace.list` ids look like `<repo>::<path>`. */
export async function resolveWorkspace(orca: OrcaWorkerApi, workspaceId?: string | null): Promise<WorkspaceRef> {
  let id = workspaceId ?? null
  let name = ''
  let branch: string | null = null
  if (!id) {
    const focused = await orca.host.call('workspace.readContext', {})
    if (!focused) throw new ReviewError('no_workspace', 'No workspace is focused in Orca. Open one to review its merge request.')
    id = focused.workspaceId ?? null
    name = focused.displayName
    branch = focused.branch || null
  }
  let list: { id: string; name: string; path: string; branch: string | null; hostId: string | null }[] = []
  try {
    list = (await orca.host.call('workspace.list', {})).workspaces
  } catch {
    // fall back to the id below
  }
  const hit =
    list.find((workspace) => workspace.id === id) ??
    (id ? list.find((workspace) => id!.endsWith(`::${workspace.path}`) || workspace.id.endsWith(`::${id}`)) : undefined) ??
    (!id && name ? list.find((workspace) => workspace.name === name && (!branch || workspace.branch === branch)) : undefined)
  if (hit) {
    if (hit.hostId && hit.hostId !== 'local') {
      throw new ReviewError(
        'remote_workspace',
        `${hit.name} lives on ${hit.hostId}. The review panel only reads workspaces on this machine.`
      )
    }
    return { id: hit.id, name: hit.name, path: hit.path, branch: hit.branch }
  }
  const separator = id?.indexOf('::') ?? -1
  if (id && separator >= 0) return { id, name: name || id.slice(separator + 2), path: id.slice(separator + 2), branch }
  throw new ReviewError('no_workspace', `Could not find the folder of workspace ${name || id || '(unknown)'}.`)
}

/** The running pop-out server, stopped by deactivate(). */
let activePopout: Popout | null = null
let stopFlow: (() => void) | null = null
export async function deactivate() {
  stopFlow?.()
  stopFlow = null
  await activePopout?.stop()
  activePopout = null
}

export default function activate(hostOrca: OrcaWorkerApi): void {
  // Every handler is also kept here, so the popped-out window (core/popout.ts) can run the same
  // ones; posts go to the panels and to that window ({ panel: 'popout' }: only the window).
  const handlers = new Map<string, Handler>()
  const loadedListeners: ((workspaceId: string, mode: string, requestNumber: number | null) => void)[] = []
  const panels = {
    handle: (name: string, handler: Handler) => {
      handlers.set(name, handler)
      return hostOrca.panels.handle(name as never, handler as never)
    },
    post: (event: string, payload: unknown, options?: { panel?: string }) => {
      if (options?.panel !== POPOUT_PANEL) hostOrca.panels.post(event as never, payload as never, options)
      if (!options?.panel || options.panel === POPOUT_PANEL) activePopout?.broadcast(event, payload)
    }
  }
  const orca = {
    api: hostOrca.api,
    commands: hostOrca.commands,
    events: hostOrca.events,
    hooks: hostOrca.hooks,
    host: hostOrca.host,
    panels,
    storage: hostOrca.storage,
    settings: hostOrca.settings,
    secrets: hostOrca.secrets,
    grantedCapabilities: hostOrca.grantedCapabilities,
    log: (message: string) => hostOrca.log(message)
  } as unknown as OrcaWorkerApi
  const cache = new ModelCache(deps.cacheDir === undefined ? defaultCacheDir() : deps.cacheDir)
  const inflight = new Map<string, Promise<string>>()
  /** What each loaded model key came from, for the Flow graph. */
  const contexts = new Map<string, LoadContext>()

  async function runner(): Promise<Run> {
    if (deps.run) return deps.run
    let all: Record<string, unknown> = {}
    try {
      all = ((await orca.settings.get()) ?? {}) as Record<string, unknown>
    } catch {
      // settings unavailable: use PATH
    }
    const pathOf = (key: string) => (typeof all[key] === 'string' && (all[key] as string).trim() ? (all[key] as string).trim() : null)
    return makeRun({ git: findBinary('git'), glab: findBinary('glab', pathOf('glabPath')), gh: findBinary('gh', pathOf('ghPath')) })
  }
  /** Which host is GitLab or GitHub: the providerHosts setting, and the hosts gh is logged in to. */
  async function remoteOpts(): Promise<RemoteOptions> {
    let setting: unknown = ''
    try {
      setting = await orca.settings.get('providerHosts')
    } catch {
      // none mapped
    }
    return { hosts: hostMapFrom(setting).map, ...(deps.ghHosts ? { ghHosts: deps.ghHosts } : {}) }
  }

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
      if (workspace.id) for (const listener of loadedListeners) listener(workspace.id, target.mode, target.mr?.iid ?? null)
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

  // ---------- workspace picker ----------
  let gitCache: { at: number; list: GitWorkspace[] } | null = null
  let openRequestCache: { at: number; byKey: Map<string, Map<string, OpenMr>>; failed: string[] } | null = null
  async function listRows(): Promise<WorkspaceRow[]> {
    try {
      return (await orca.host.call('workspace.list', { includeStatus: true })).workspaces as WorkspaceRow[]
    } catch {
      return (await orca.host.call('workspace.list', {})).workspaces as WorkspaceRow[]
    }
  }

  orca.panels.handle('mr.workspaces', async (input) => {
    const run = await runner()
    const rows = await listRows()
    const now = Date.now()
    if (input?.refresh || !gitCache || now - gitCache.at > 15_000)
      gitCache = { at: now, list: gitWorkspaces(rows, run, await remoteOpts()) }
    // keep activity fresh even when the git check is cached
    const activity = new Map(rows.map((row) => [row.id, row.status?.lastActivityAt ?? null]))
    const list = gitCache.list
      .filter((workspace) => activity.has(workspace.id))
      .map((workspace) => ({ ...workspace, lastActivityAt: activity.get(workspace.id) ?? workspace.lastActivityAt }))
    if (input?.withMrs && (input?.refresh || !openRequestCache || now - openRequestCache.at > 120_000))
      openRequestCache = { at: now, ...openMrsByProject(list, run) }
    let focusedId: string | null = null
    try {
      const focused = await orca.host.call('workspace.readContext', {})
      const id = focused?.workspaceId ?? null
      focusedId = id
        ? (list.find((workspace) => workspace.id === id || id.endsWith(`::${workspace.path}`) || workspace.id.endsWith(`::${id}`))?.id ??
          null)
        : null
    } catch {
      focusedId = null
    }
    return {
      workspaces: list.map((workspace) => ({
        id: workspace.id,
        name: workspace.name,
        project: workspace.project,
        path: workspace.path,
        branch: workspace.branch,
        lastActivityAt: workspace.lastActivityAt,
        provider: workspace.remote?.provider ?? null,
        mr: openRequestCache ? mrFor(workspace, openRequestCache.byKey) : null
      })),
      focusedId,
      mrsKnown: !!openRequestCache,
      mrFailed: openRequestCache?.failed ?? []
    }
  })

  orca.panels.handle('mr.chunk', async ({ key, index }) => {
    const json = cache.get(key)
    if (!json) return { error: { code: 'expired', message: 'The model is no longer cached. Refresh the panel.' } }
    if (!Number.isInteger(index) || index < 0 || index >= chunkCount(json))
      return { error: { code: 'bad_index', message: `No chunk ${index}.` } }
    return { data: chunkOf(json, index) }
  })

  const pluginRoot = deps.pluginRoot ?? nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '..')
  registerExtras(orca, {
    runner,
    remoteOpts,
    cache,
    deps,
    resolveWorkspace,
    asError,
    pluginRoot,
    onLoaded: (listener) => loadedListeners.push(listener)
  })
  const flow = registerFlow(orca, {
    cache,
    cacheDir: deps.cacheDir === undefined ? defaultCacheDir() : deps.cacheDir,
    contexts,
    runner,
    asError,
    threads: () => deps.flowThreads !== false
  })
  stopFlow = flow.stopAll

  // ---------- pop out: the same view in a browser window, served on 127.0.0.1 ----------
  orca.panels.handle('mr.popout.open', (async (input: {
    workspaceId?: string | null
    mode?: string
    mr?: number | null
    theme?: { mode?: string; tokens?: Record<string, string> }
  }) => {
    try {
      if (!activePopout)
        activePopout = new Popout({
          root: pluginRoot,
          handlers,
          storage: hostOrca.storage as never,
          settings: hostOrca.settings as never,
          openExternal: (url) => (deps.openUrl ?? openInBrowser)(url),
          log: (message) => hostOrca.log(message),
          idleMs: deps.popoutIdleMs
        })
      const tokens: Record<string, string> = {}
      for (const [key, value] of Object.entries(input?.theme?.tokens ?? {}))
        if (/^--orca-[a-z0-9-]+$/.test(key) && typeof value === 'string' && value.length < 200) tokens[key] = value
      const { url } = await activePopout.open({
        surface: 'popout',
        workspaceId: typeof input?.workspaceId === 'string' ? input.workspaceId : null,
        mode: ['auto', 'mr', 'branch'].includes(String(input?.mode)) ? String(input?.mode) : 'auto',
        mr: Number.isInteger(input?.mr) ? (input!.mr as number) : null,
        theme: { mode: input?.theme?.mode === 'dark' ? 'dark' : 'light', tokens }
      })
      let opened = false
      try {
        ;(deps.openUrl ?? openInBrowser)(url)
        opened = true
      } catch (error) {
        orca.log(`pop out: could not start the browser: ${(error as Error).message}`)
      }
      return { ok: true, url, opened }
    } catch (error) {
      return { ok: false, error: asError(error) }
    }
  }) as never)
  orca.panels.handle('mr.popout.stop', async () => {
    await activePopout?.stop()
    activePopout = null
    return { ok: true }
  })
  /** What this build offers (the editor tab needs its custom editor in the manifest). */
  orca.panels.handle('mr.surfaces', async () => {
    let editorTab = false
    let flowDocs: string | null = null
    try {
      const manifest = JSON.parse(fs.readFileSync(nodePath.join(pluginRoot, 'orca-plugin.json'), 'utf8'))
      if (typeof manifest?.repository === 'string' && /^https:\/\//.test(manifest.repository))
        flowDocs = `${manifest.repository}#flow-alpha`
      editorTab =
        Array.isArray(manifest?.contributes?.customEditors) &&
        manifest.contributes.customEditors.some((customEditor: { extensions?: string[] }) => customEditor.extensions?.includes('.spyhop'))
    } catch {
      editorTab = false
    }
    const flowSettings = await flow.settings()
    return {
      popout: true,
      editorTab,
      popoutRunning: !!activePopout?.running,
      flow: flowSettings.enabled,
      flowCollapseAbove: flowSettings.collapseAbove,
      flowDocs
    }
  })
}
