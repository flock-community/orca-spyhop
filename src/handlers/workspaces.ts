// The workspace picker's handler: the Orca workspaces that are Git work trees on this machine, with
// their branch's open merge or pull request (one glab / gh list per project, cached two minutes).
import type { OrcaWorkerApi } from 'orca/worker'
import type { Run } from '../core/exec.ts'
import type { RemoteOptions } from '../core/load.ts'
import { gitWorkspaces, mrFor, openMrsByProject, type GitWorkspace, type OpenMr, type WorkspaceRow } from '../core/workspaces.ts'

/** Registers mr.workspaces. */
export function registerWorkspaceHandlers(
  orca: OrcaWorkerApi,
  services: { runner: () => Promise<Run>; remoteOpts: () => Promise<RemoteOptions> }
): void {
  const { runner, remoteOpts } = services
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
}
