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
export function gitWorkspaces(rows: WorkspaceRow[], run: Run, opts: RemoteOptions = {}): GitWorkspace[] {
  const out: GitWorkspace[] = []
  for (const w of rows) {
    if (w.hostId && w.hostId !== 'local') continue
    if (!w.path || !fs.existsSync(w.path)) continue
    let lines: string[]
    try {
      // one spawn: top level, then the branch ("HEAD" when detached); fails without a commit
      lines = run('git', ['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD'], w.path).trim().split('\n')
    } catch {
      continue
    }
    const [root, ref] = lines
    if (!root) continue
    let remote: Remote | null = null
    try {
      remote = findRemote(root, run, opts)
    } catch {
      remote = null
    }
    out.push({
      id: w.id,
      name: w.name,
      project: w.project || (remote ? remote.projectPath.split('/').pop()! : root.split('/').pop()!),
      path: w.path,
      root,
      branch: ref && ref !== 'HEAD' ? ref : null,
      lastActivityAt: w.status?.lastActivityAt ?? null,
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
  for (const w of list) if (w.remote?.provider && w.branch) seen.set(`${w.remote.host}/${w.remote.projectPath}`, w)
  for (const [key, w] of seen) {
    try {
      const r = w.remote!
      const p = providerFor(
        { name: r.name ?? 'origin', url: '', host: r.host, projectPath: r.projectPath, provider: r.provider, headOwners: r.headOwners },
        run,
        w.root
      )
      if (p) byKey.set(key, p.listOpen(maxPages))
    } catch {
      failed.push(key)
    }
  }
  return { byKey, failed }
}

export function mrFor(w: GitWorkspace, byKey: Map<string, Map<string, OpenMr>>): OpenMr | null {
  if (!w.remote || !w.branch) return null
  return byKey.get(`${w.remote.host}/${w.remote.projectPath}`)?.get(w.branch) ?? null
}
