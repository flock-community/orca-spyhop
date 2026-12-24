// Which Orca workspaces the panel can review: local folders that are Git work trees with a commit,
// grouped by project, with the open GitLab MR or GitHub PR of their branch when glab / gh can tell (GET only).
import fs from 'node:fs'
import type { Run } from './exec.ts'
import { findRemote, providerFor, type Remote, type RemoteOptions } from './load.ts'
import type { ProviderKind } from './provider.ts'

export type WorkspaceRow = {
  id: string
  name: string
  project?: string | null
  path: string
  branch: string | null
  hostId: string | null
  status?: { lastActivityAt: number | null } | null
}

export type GitWorkspace = {
  id: string
  name: string
  project: string
  path: string
  root: string
  branch: string | null
  lastActivityAt: number | null
  remote: { host: string; projectPath: string; provider: ProviderKind | null; name?: string; headOwners?: string[] } | null
}

export type OpenMr = { iid: number; title: string; target: string }

/** Local rows whose folder is inside a Git work tree with at least one commit. Bot homes and other
 *  plain folders drop out. */
export function gitWorkspaces(rows: WorkspaceRow[], run: Run, options: RemoteOptions = {}): GitWorkspace[] {
  const out: GitWorkspace[] = []
  for (const row of rows) {
    if (row.hostId && row.hostId !== 'local') continue
    if (!row.path || !fs.existsSync(row.path)) continue
    let lines: string[]
    try {
      // one spawn: top level, then the branch ("HEAD" when detached); fails without a commit
      lines = run('git', ['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD'], row.path).trim().split('\n')
    } catch {
      continue
    }
    const [root, ref] = lines
    if (!root) continue
    let remote: Remote | null
    try {
      remote = findRemote(root, run, options)
    } catch {
      remote = null
    }
    out.push({
      id: row.id,
      name: row.name,
      project: row.project || (remote ? remote.projectPath.split('/').pop()! : root.split('/').pop()!),
      path: row.path,
      root,
      branch: ref && ref !== 'HEAD' ? ref : null,
      lastActivityAt: row.status?.lastActivityAt ?? null,
      remote: remote
        ? {
            host: remote.host,
            projectPath: remote.projectPath,
            provider: remote.provider ?? null,
            name: remote.name,
            ...(remote.headOwners ? { headOwners: remote.headOwners } : {})
          }
        : null
    })
  }
  return out
}

/** Open requests by source branch, one paged list per GitLab or GitHub project (glab / gh, GET only).
 *  Other hosts are skipped, not reported; a failed lookup leaves its project out. */
export function openMrsByProject(
  list: GitWorkspace[],
  run: Run,
  maxPages = 3
): { byKey: Map<string, Map<string, OpenMr>>; failed: string[] } {
  const byKey = new Map<string, Map<string, OpenMr>>()
  const failed: string[] = []
  const seen = new Map<string, GitWorkspace>()
  for (const workspace of list)
    if (workspace.remote?.provider && workspace.branch) seen.set(`${workspace.remote.host}/${workspace.remote.projectPath}`, workspace)
  for (const [key, workspace] of seen) {
    try {
      const remote = workspace.remote!
      const provider = providerFor(
        {
          name: remote.name ?? 'origin',
          url: '',
          host: remote.host,
          projectPath: remote.projectPath,
          provider: remote.provider,
          headOwners: remote.headOwners
        },
        run,
        workspace.root
      )
      if (provider) byKey.set(key, provider.listOpen(maxPages))
    } catch {
      failed.push(key)
    }
  }
  return { byKey, failed }
}

/** The open request of a workspace's branch, if the list has one. */
export function mrFor(workspace: GitWorkspace, byKey: Map<string, Map<string, OpenMr>>): OpenMr | null {
  if (!workspace.remote || !workspace.branch) return null
  return byKey.get(`${workspace.remote.host}/${workspace.remote.projectPath}`)?.get(workspace.branch) ?? null
}
