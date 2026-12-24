// The code host behind a workspace's Git remote: GitLab (merge requests, through glab) or GitHub
// (pull requests, through gh). Both use the person's own CLI login; the plugin holds no token.
// One small interface covers what the worker needs: find and read the request, list open ones for
// the picker, threads, draft comments, submit and resolve. core/gitlab.ts and core/github.ts
// implement it; positions, drafts and threads come back in one shape (GitLab's, which the panel
// already reads), so the panel only needs the provider for its words (MR !7 or PR #7).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DiffRefs, Discussion, Draft, LineRef, PathPair } from './gitlab.ts'

export type ProviderKind = 'gitlab' | 'github'

/** Extra hosts mapped to a provider (the providerHosts setting), lower-case host → kind. */
export type HostMap = Map<string, ProviderKind>

/** Parses the providerHosts setting: `host=github` / `host: gitlab` lines (or commas), or a JSON object. */
export function hostMapFrom(setting: unknown): { map: HostMap; warnings: string[] } {
  const map: HostMap = new Map()
  const warnings: string[] = []
  const text = typeof setting === 'string' ? setting.trim() : ''
  if (!text) return { map, warnings }
  let pairs: [string, string][] = []
  if (text.startsWith('{')) {
    try {
      pairs = Object.entries(JSON.parse(text) as Record<string, string>).map(([host, kind]) => [host, String(kind)])
    } catch {
      warnings.push('Code hosts: the setting is not valid JSON.')
    }
  } else {
    pairs = text
      .split(/[\n,;]+/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => {
        const match = /^([^\s=:]+)\s*[=:]\s*(\S+)$/.exec(line)
        if (!match) warnings.push(`Code hosts: "${line}" is not host=github or host=gitlab.`)
        return match ? ([match[1], match[2]] as [string, string]) : (['', ''] as [string, string])
      })
      .filter(([host]) => host)
  }
  for (const [host, kind] of pairs) {
    const lowerKind = kind.toLowerCase()
    if (lowerKind !== 'github' && lowerKind !== 'gitlab') {
      warnings.push(`Code hosts: ${host}=${kind}: use github or gitlab.`)
      continue
    }
    map.set(host.toLowerCase(), lowerKind)
  }
  return { map, warnings }
}

/** Hosts the gh CLI is logged in to (top-level keys of gh's hosts.yml), read fresh; none when absent. */
export function ghLoggedInHosts(file = ghHostsFile()): Set<string> {
  const out = new Set<string>()
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const match = /^([A-Za-z0-9.-]+):\s*$/.exec(line)
      if (match) out.add(match[1].toLowerCase())
    }
  } catch {
    // gh not set up
  }
  return out
}
/** Where gh keeps its logins (hosts.yml). */
export function ghHostsFile() {
  const dir =
    process.env.GH_CONFIG_DIR ||
    (process.env.XDG_CONFIG_HOME ? path.join(process.env.XDG_CONFIG_HOME, 'gh') : path.join(os.homedir(), '.config', 'gh'))
  return path.join(dir, 'hosts.yml')
}

/** Hosts that are neither GitLab nor GitHub: no lookup, the branch comparison only. */
const OTHER = /(^|\.)(bitbucket\.org|dev\.azure\.com|visualstudio\.com|codeberg\.org|sourceforge\.net|gitea\.com)$/i

/**
 * GitLab or GitHub for a remote host. In order: the providerHosts setting, github.com (and its
 * ssh.github.com, *.ghe.com), gitlab.com, known other hosts (none), a host gh is logged in to
 * (GitHub Enterprise Server), a host name with "github" or "gitlab" in it, else GitLab (self-managed
 * GitLab on its own domain was the only case before GitHub support, so it stays the default).
 */
export function detectProvider(
  host: string,
  hosts: HostMap = new Map(),
  ghHosts: Set<string> | (() => Set<string>) = () => ghLoggedInHosts()
): ProviderKind | null {
  const lowerHost = host.toLowerCase()
  const mapped = hosts.get(lowerHost)
  if (mapped) return mapped
  if (lowerHost === 'github.com' || lowerHost === 'ssh.github.com' || lowerHost.endsWith('.ghe.com')) return 'github'
  if (lowerHost === 'gitlab.com') return 'gitlab'
  if (OTHER.test(lowerHost)) return null
  const loggedIn = typeof ghHosts === 'function' ? ghHosts() : ghHosts
  if (loggedIn.has(lowerHost)) return 'github'
  if (/(^|[.-])github([.-]|$)/.test(lowerHost)) return 'github'
  return 'gitlab'
}

/** The API host for a Git host: GitHub's SSH-over-443 host speaks for github.com. */
export const apiHost = (kind: ProviderKind, host: string) =>
  kind === 'github' && host.toLowerCase() === 'ssh.github.com' ? 'github.com' : host

/** The words the panel and the messages use. */
export const WORDS = {
  gitlab: { host: 'GitLab', cli: 'glab', request: 'merge request', short: 'MR', sign: '!', drafts: 'draft notes' },
  github: { host: 'GitHub', cli: 'gh', request: 'pull request', short: 'PR', sign: '#', drafts: 'a pending review' }
} as const
/** A request's reference as people write it: !42 on GitLab, #42 on GitHub. */
export const refText = (kind: ProviderKind | null | undefined, requestNumber: number) =>
  `${WORDS[kind ?? 'gitlab'].short} ${WORDS[kind ?? 'gitlab'].sign}${requestNumber}`

// ---------- the interface ----------

/** One merge request / pull request, in provider-neutral terms. */
export type RequestInfo = {
  number: number
  title: string
  description: string
  author: string | null
  url: string
  state: string
  draft: boolean
  /** Source (head) and target (base) branch names. */
  source: string
  target: string
  projectId: number | null
  /** The head lives in another repository (a fork). */
  fork: boolean
  /** Diff refs: `base_sha` is null until `finishRefs` (GitHub: the merge-base, computed after fetching). */
  refs: { base_sha: string | null; start_sha: string; head_sha: string }
}

export type OpenRequest = { iid: number; title: string; target: string }

/** What `fetchForRequest` fetches: branches of the remote, and the host's own ref for the request. */
export type FetchPlan = { branches: string[]; requestRef: { src: string; dst: string } }

export type NewDraft =
  | { kind: 'general'; note: string }
  | { kind: 'reply'; note: string; threadId: string; resolve: boolean }
  | { kind: 'file'; note: string; refs: DiffRefs; paths: PathPair }
  | { kind: 'line'; note: string; refs: DiffRefs; paths: PathPair; start: LineRef; end: LineRef }

export type SubmitEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'

export interface Provider {
  kind: ProviderKind
  /** The open requests whose source branch is `branch` (newest first is not guaranteed). */
  openForBranch(branch: string): OpenRequest[]
  getRequest(requestNumber: number): RequestInfo
  /** Fills in what `getRequest` could not know before fetching (GitHub: the merge-base). */
  finishRefs(info: RequestInfo): DiffRefs
  /** The request's diff refs right now (head check, comment positions). */
  currentRefs(requestNumber: number): DiffRefs
  /** Open requests by source branch, for the picker badges. */
  listOpen(maxPages?: number): Map<string, OpenRequest>
  fetchPlan(info: RequestInfo, remoteName: string): FetchPlan
  listThreads(requestNumber: number): Discussion[]
  listDrafts(requestNumber: number, threads?: Discussion[]): Draft[]
  createDraft(requestNumber: number, draft: NewDraft): { draft: Draft; warning: string | null }
  updateDraft(requestNumber: number, id: number, note: string): Draft
  deleteDraft(requestNumber: number, id: number): void
  /** Publishes every draft (GitLab: bulk publish; GitHub: submits the pending review with `event`). */
  submit(requestNumber: number, event: SubmitEvent): { warnings: string[] }
  setResolved(requestNumber: number, threadId: string, resolved: boolean): void
  validThreadId(id: string): boolean
  /** Which submit events this host offers. */
  events: SubmitEvent[]
  /** A readable error from a CLI failure. */
  error(cause: unknown, what: string): Error
}
