// Which Orca workspaces the panel can review: local folders that are Git work trees with a commit,
// grouped by project, with the open GitLab MR of their branch when glab can tell (GET only).
import fs from 'node:fs'
import type { Run } from './exec.ts'
import { gitlabRemote, type Remote } from './load.ts'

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
  remote: { host: string; projectPath: string } | null
}

const NOT_GITLAB = /(^|\.)(github\.com|bitbucket\.org)$/i

export type OpenMr = { iid: number; title: string; target: string }

/** Local rows whose folder is inside a Git work tree with at least one commit. Bot homes and other
 *  plain folders drop out. */
export function gitWorkspaces(rows: WorkspaceRow[], run: Run): GitWorkspace[] {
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
      remote = gitlabRemote(root, run)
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
      remote: remote ? { host: remote.host, projectPath: remote.projectPath } : null
    })
  }
  return out
}

type RawListMr = { iid: number; title: string; source_branch: string; target_branch: string }

/** Open MRs by source branch, one paged `glab api` list per GitLab project. Failures leave a project out. */
export function openMrsByProject(list: GitWorkspace[], run: Run, maxPages = 3): { byKey: Map<string, Map<string, OpenMr>>; failed: string[] } {
  const byKey = new Map<string, Map<string, OpenMr>>()
  const failed: string[] = []
  const seen = new Map<string, GitWorkspace>()
  // glab only speaks GitLab: skip GitHub and Bitbucket remotes rather than report them as failures
  for (const w of list) if (w.remote && w.branch && !NOT_GITLAB.test(w.remote.host)) seen.set(`${w.remote.host}/${w.remote.projectPath}`, w)
  for (const [key, w] of seen) {
    const map = new Map<string, OpenMr>()
    try {
      for (let page = 1; page <= maxPages; page++) {
        const endpoint = `projects/${encodeURIComponent(w.remote!.projectPath)}/merge_requests?state=opened&per_page=100&page=${page}`
        const rows = JSON.parse(run('glab', ['api', '--hostname', w.remote!.host, endpoint], w.root)) as RawListMr[]
        if (!Array.isArray(rows)) break
        for (const r of rows) {
          const prev = map.get(r.source_branch)
          if (!prev || r.iid > prev.iid) map.set(r.source_branch, { iid: r.iid, title: r.title, target: r.target_branch })
        }
        if (rows.length < 100) break
      }
      byKey.set(key, map)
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
