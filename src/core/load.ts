// From a workspace folder to a review model: repo, branch, GitLab MR (glab api, GET only), diff refs,
// the workspace's own TypeScript, then the model. Read-only on Git and GitLab.
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findBinary, ReviewError, type Run } from './exec.ts'
import { buildModel, MODEL_VERSION } from './model.ts'
import { checkoutState, fetchBaseRef, fetchForMr, type CheckoutState, type FetchResult } from './fetch.ts'
import { chooseLayout, type LayoutSettings } from './layout.ts'
import { tagRulesFrom } from './tags.ts'
import type { MrInfo, ReviewModel } from './types.ts'

export type RepoInfo = { root: string; branch: string | null; headSha: string }
export type Remote = { name: string; url: string; host: string; projectPath: string }
export type Target = {
  mode: 'mr' | 'branch'
  base: string
  head: string
  start: string
  mr: MrInfo | null
  /** Human-readable notes about how the target was picked (fallbacks). */
  notes: string[]
  /** Other open MRs for the same branch, when there is more than one. */
  alternatives: { iid: number; title: string; target: string }[]
  /** Branch mode: the ref compared against. */
  baseRef?: string
  /** What fetching before the load did (absent: not asked to fetch). */
  fetch?: FetchResult & { what: string }
  /** MR mode, workspace on the MR's branch: how far the checkout is from the MR head. */
  checkout?: CheckoutState | null
}
/** Fetch first (the default for the worker); tests and tools pass `{ fetch: false }`. */
export type TargetOptions = { fetch?: boolean; timeoutMs?: number; onStage?: (stage: string, detail?: string) => void }
export type LoadRequest = {
  /** `auto`: the open MR for the branch, else branch vs the default branch. */
  mode?: 'auto' | 'mr' | 'branch'
  mr?: number | null
  /** Branch mode: compare against this ref (default origin/master, then origin/main). */
  baseRef?: string | null
}

const git = (run: Run, cwd: string, ...args: string[]) => run('git', args, cwd)
const tryGit = (run: Run, cwd: string, ...args: string[]) => {
  try {
    return git(run, cwd, ...args)
  } catch {
    return null
  }
}

export function resolveRepo(dir: string, run: Run): RepoInfo {
  if (!dir || !fs.existsSync(dir)) throw new ReviewError('no_folder', `The workspace folder ${dir || '(none)'} does not exist on this machine.`)
  const root = tryGit(run, dir, 'rev-parse', '--show-toplevel')?.trim()
  if (!root) throw new ReviewError('not_git', `${dir} is not inside a Git repository.`)
  const branch = tryGit(run, root, 'symbolic-ref', '--quiet', '--short', 'HEAD')?.trim() || null
  const headSha = git(run, root, 'rev-parse', 'HEAD').trim()
  return { root, branch, headSha }
}

/** Parses git@host:group/proj.git, ssh://git@host:22/group/proj.git and https://host/group/proj(.git). */
export function parseRemoteUrl(url: string): { host: string; projectPath: string } | null {
  const u = url.trim()
  if (!u.includes('://')) {
    // scp-like: [user@]host:group/project(.git)
    const scp = /^(?:[^@\s]+@)?([^:\s/]+):(.+?)(?:\.git)?\/?$/.exec(u)
    return scp ? { host: scp[1], projectPath: scp[2].replace(/^\/+/, '') } : null
  }
  let m: RegExpExecArray | null
  m = /^(?:ssh|https?|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/.exec(u)
  if (m) return { host: m[1], projectPath: m[2] }
  return null
}

export function gitlabRemote(root: string, run: Run): Remote | null {
  const names = (tryGit(run, root, 'remote') ?? '').split('\n').map((s) => s.trim()).filter(Boolean)
  const ordered = [...names.filter((n) => n === 'origin'), ...names.filter((n) => n !== 'origin')]
  for (const name of ordered) {
    const url = tryGit(run, root, 'remote', 'get-url', name)?.trim()
    const parsed = url ? parseRemoteUrl(url) : null
    if (parsed && url) return { name, url, ...parsed }
  }
  return null
}

function glabJson(run: Run, cwd: string, host: string, endpoint: string): unknown {
  const out = run('glab', ['api', '--hostname', host, endpoint], cwd)
  return JSON.parse(out)
}

type RawMr = {
  iid: number
  title: string
  web_url: string
  source_branch: string
  target_branch: string
  state: string
  draft?: boolean
  work_in_progress?: boolean
  author?: { username?: string }
  project_id?: number
  diff_refs?: { base_sha: string; head_sha: string; start_sha: string } | null
  source_project_id?: number
  target_project_id?: number
  sha?: string
}

const toInfo = (mr: RawMr, remote: Remote): MrInfo => ({
  iid: mr.iid,
  title: mr.title,
  url: mr.web_url,
  source: mr.source_branch,
  target: mr.target_branch,
  state: mr.state,
  draft: !!(mr.draft ?? mr.work_in_progress),
  author: mr.author?.username ?? null,
  projectId: mr.project_id ?? null,
  projectPath: remote.projectPath
})

const enc = (p: string) => encodeURIComponent(p)

export function getMr(run: Run, root: string, remote: Remote, iid: number): RawMr {
  try {
    return glabJson(run, root, remote.host, `projects/${enc(remote.projectPath)}/merge_requests/${iid}`) as RawMr
  } catch (e) {
    const msg = String((e as Error).message)
    if (/404/.test(msg)) throw new ReviewError('mr_not_found', `MR !${iid} was not found in ${remote.projectPath} on ${remote.host}.`)
    throw new ReviewError('glab_failed', `glab could not read MR !${iid}: ${msg}`, 'Check `glab auth status` for this GitLab host.')
  }
}

export function openMrsForBranch(run: Run, root: string, remote: Remote, branch: string): RawMr[] {
  const q = `projects/${enc(remote.projectPath)}/merge_requests?state=opened&source_branch=${enc(branch)}&per_page=20`
  const list = glabJson(run, root, remote.host, q)
  return Array.isArray(list) ? (list as RawMr[]) : []
}

function hasCommit(run: Run, root: string, sha: string) {
  return tryGit(run, root, 'cat-file', '-e', `${sha}^{commit}`) !== null
}

function defaultBaseRef(run: Run, root: string, remote: Remote | null): string {
  const r = remote?.name ?? 'origin'
  const head = tryGit(run, root, 'symbolic-ref', '--quiet', '--short', `refs/remotes/${r}/HEAD`)?.trim()
  for (const c of [`${r}/master`, head, `${r}/main`, 'master', 'main']) {
    if (c && tryGit(run, root, 'rev-parse', '--verify', '--quiet', `${c}^{commit}`)) return c
  }
  throw new ReviewError('no_base', `Could not find ${r}/master or ${r}/main to compare the branch with.`)
}

export function resolveTarget(req: LoadRequest, repo: RepoInfo, remote: Remote | null, run: Run, opts: TargetOptions = {}): Target {
  const notes: string[] = []
  let fetched: Target['fetch']
  let alternatives: Target['alternatives'] = []
  const mode = req.mode ?? 'auto'
  let raw: RawMr | null = null
  if (mode === 'mr') {
    if (!req.mr || !Number.isInteger(req.mr) || req.mr <= 0) throw new ReviewError('bad_mr', 'Type an MR number, such as 42.')
    if (!remote) throw new ReviewError('no_remote', 'This repository has no GitLab remote to look the MR up in.')
    raw = getMr(run, repo.root, remote, req.mr)
  } else if (mode === 'auto') {
    if (!remote) notes.push('No GitLab remote: comparing the branch with the default branch.')
    else if (!repo.branch) notes.push('Detached HEAD: comparing it with the default branch.')
    else {
      try {
        const open = openMrsForBranch(run, repo.root, remote, repo.branch)
        if (open.length) {
          // Prefer the newest; list the rest so the panel can offer them.
          open.sort((a, b) => b.iid - a.iid)
          raw = getMr(run, repo.root, remote, open[0].iid)
          alternatives = open.slice(1).map((m) => ({ iid: m.iid, title: m.title, target: m.target_branch }))
        } else notes.push(`No open MR for branch ${repo.branch}: comparing it with the default branch.`)
      } catch (e) {
        notes.push(`Could not ask GitLab for the branch's MR (${(e as Error).message.split('\n')[0]}): comparing with the default branch.`)
      }
    }
  }
  if (raw) {
    const refs = raw.diff_refs
    if (!refs?.base_sha || !refs.head_sha) throw new ReviewError('no_diff_refs', `MR !${raw.iid} has no diff refs yet (GitLab is still preparing it). Try again shortly.`)
    const shas = [...new Set([refs.base_sha, refs.start_sha, refs.head_sha].filter(Boolean))]
    if (opts.fetch && remote) {
      opts.onStage?.('Fetching the MR branches', `${remote.name}: ${raw.source_branch} → ${raw.target_branch}`)
      const r = fetchForMr(run, repo.root, remote.name, raw, shas, opts.timeoutMs)
      fetched = { ...r, what: `${raw.source_branch}, ${raw.target_branch}` }
      if (!r.ok) notes.push(`Could not fetch from ${remote.name} (${r.error}); showing what this clone already has.`)
    }
    const missing = shas.filter((s) => !hasCommit(run, repo.root, s))
    if (missing.length) {
      throw new ReviewError(
        'missing_commits',
        `MR !${raw.iid} points at commit${missing.length > 1 ? 's' : ''} ${missing.map((s) => s.slice(0, 10)).join(', ')} that this clone does not have${fetched && !fetched.ok ? `, and fetching failed: ${fetched.error}` : fetched ? ' even after fetching' : ''}.`,
        fetched && !fetched.ok ? 'Check the network and `git fetch` access for this remote, then refresh.' : `Try \`git fetch ${remote?.name ?? 'origin'}\` in ${repo.root}, then refresh.`
      )
    }
    if (repo.branch && raw.source_branch !== repo.branch && mode === 'mr') notes.push(`The workspace is on ${repo.branch}; MR !${raw.iid} is ${raw.source_branch}. Files open from the workspace's checkout.`)
    let checkout: CheckoutState | null = null
    if (repo.branch && repo.branch === raw.source_branch && repo.headSha !== refs.head_sha) {
      const fork = raw.source_project_id != null && raw.source_project_id !== (raw.target_project_id ?? raw.project_id)
      checkout = checkoutState(run, repo.root, repo.branch, refs.head_sha, remote && !fork ? `${remote.name}/${raw.source_branch}` : null)
      if (!checkout) notes.push(`The workspace HEAD (${repo.headSha.slice(0, 8)}) differs from the MR head (${refs.head_sha.slice(0, 8)}).`)
    }
    return { mode: 'mr', base: refs.base_sha, head: refs.head_sha, start: refs.start_sha, mr: remote ? toInfo(raw, remote) : null, notes, alternatives, ...(fetched ? { fetch: fetched } : {}), ...(checkout ? { checkout } : {}) }
  }
  if (opts.fetch && remote) {
    // the default base needs origin/master or origin/main to exist; fetch the likely one first
    const want = req.baseRef?.trim() || `${remote.name}/${tryGit(run, repo.root, 'symbolic-ref', '--quiet', '--short', `refs/remotes/${remote.name}/HEAD`)?.trim().split('/').slice(1).join('/') || 'master'}`
    opts.onStage?.('Fetching the base branch', want)
    const r = fetchBaseRef(run, repo.root, [remote.name], want, opts.timeoutMs)
    if (!r.skipped) {
      fetched = { ...r, what: want }
      if (!r.ok) notes.push(`Could not fetch ${want} (${r.error}); comparing with what this clone already has.`)
    }
  }
  const baseRef = req.baseRef?.trim() || defaultBaseRef(run, repo.root, remote)
  const baseSha = tryGit(run, repo.root, 'rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`)?.trim()
  if (!baseSha) throw new ReviewError('no_base', `${baseRef} is not a commit in this repository.`)
  const mb = tryGit(run, repo.root, 'merge-base', baseSha, repo.headSha)?.trim()
  if (!mb) throw new ReviewError('no_base', `HEAD and ${baseRef} have no common ancestor.`)
  notes.push(`Branch ${repo.branch ?? '(detached)'} vs ${baseRef} (merge-base ${mb.slice(0, 8)}). Uncommitted changes are not included.`)
  return { mode: 'branch', base: mb, head: repo.headSha, start: baseSha, mr: null, notes, alternatives, baseRef, ...(fetched ? { fetch: fetched } : {}) }
}

/** The TypeScript compiler from the workspace's own node_modules (searched upward from the repo root). */
export function loadTypescript(root: string): { ts: unknown; version: string; path: string } {
  const found = tryTypescriptAt(root, true)
  if (!found) throw new ReviewError('typescript_missing', `No TypeScript compiler in ${root}/node_modules.`, INSTALL_HINT)
  return found
}

export const INSTALL_HINT =
  'Install the workspace dependencies (for example `npm ci` in the workspace) so node_modules/typescript exists, then refresh.'

export type TsSource = { ts: unknown; version: string; path: string; source: 'workspace' | 'main checkout' | 'worktree' | 'global'; from: string }

/**
 * Loads `typescript` from one node_modules folder using only fresh fs checks: the realpath of
 * node_modules/typescript/package.json (pnpm symlinks included), its "main", then a require of that
 * absolute file. Nothing about a miss is cached, so a later install is found by the same worker.
 */
export function typescriptIn(nodeModules: string): { ts: unknown; version: string; path: string } | null {
  try {
    const pkgLink = path.join(nodeModules, 'typescript', 'package.json')
    if (!fs.existsSync(pkgLink)) return null
    const pkgFile = fs.realpathSync(pkgLink)
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) as { main?: string; version?: string }
    let main = path.resolve(path.dirname(pkgFile), pkg.main || 'lib/typescript.js')
    if (!fs.existsSync(main) && fs.existsSync(`${main}.js`)) main = `${main}.js`
    if (!fs.existsSync(main)) return null
    const ts = createRequire(pkgFile)(main) as { version?: string; createSourceFile?: unknown }
    if (typeof ts.createSourceFile !== 'function') return null
    return { ts, version: ts.version ?? pkg.version ?? '?', path: main }
  } catch {
    return null
  }
}

/** `dir/node_modules`, or with `walkUp` the nearest parent's, as Node would look. */
function tryTypescriptAt(dir: string, walkUp: boolean): { ts: unknown; version: string; path: string } | null {
  let d = path.resolve(dir)
  for (;;) {
    const hit = typescriptIn(path.join(d, 'node_modules'))
    if (hit || !walkUp) return hit
    const up = path.dirname(d)
    if (up === d) return null
    d = up
  }
}

/**
 * A TypeScript compiler for this repo, in order: the workspace's node_modules, the repo's main
 * checkout, its other worktrees, then the global npm root. null when there is none (files-only).
 */
export function findTypescript(root: string, run: Run, globalRoot?: string | null): TsSource | null {
  const own = tryTypescriptAt(root, true)
  if (own) return { ...own, source: 'workspace', from: root }
  const common = tryGit(run, root, 'rev-parse', '--path-format=absolute', '--git-common-dir')?.trim()
  const main = common && path.basename(common) === '.git' ? path.dirname(common) : null
  if (main && main !== root) {
    const hit = tryTypescriptAt(main, false)
    if (hit) return { ...hit, source: 'main checkout', from: main }
  }
  const trees = (tryGit(run, root, 'worktree', 'list', '--porcelain') ?? '')
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length).trim())
    .filter((p) => p && p !== root && p !== main)
  for (const t of trees) {
    const hit = tryTypescriptAt(t, false)
    if (hit) return { ...hit, source: 'worktree', from: t }
  }
  const g = globalRoot === undefined ? npmGlobalRoot(run, root) : globalRoot
  if (g) {
    const hit = typescriptIn(g)
    if (hit) return { ...hit, source: 'global', from: g }
  }
  return null
}

let globalRootMemo: string | null = null
/** `npm root -g`; a found folder is remembered, a miss is asked again next time. */
function npmGlobalRoot(run: Run, cwd: string): string | null {
  if (globalRootMemo) return globalRootMemo
  const npm = findBinary('npm')
  if (!npm) return null
  try {
    globalRootMemo = run(npm, ['root', '-g'], cwd).trim().split('\n').pop()?.trim() || null
  } catch {
    globalRootMemo = null
  }
  return globalRootMemo
}

// ---------- cache: per project + base + head SHA, in memory and on disk ----------

export function cacheKey(remote: Remote | null, root: string, t: Target, tsVersion: string | null = null, layoutSettings: LayoutSettings & { showBarrels?: boolean } = {}) {
  const project = remote ? `${remote.host}/${remote.projectPath}` : root
  const barrels = layoutSettings.showBarrels ? '|barrels' : ''
  const lay = layoutSettings.layout || layoutSettings.layoutRules ? `|L${createHash('sha256').update(JSON.stringify([layoutSettings.layout ?? '', layoutSettings.layoutRules ?? ''])).digest('hex').slice(0, 10)}` : ''
  return `${project}|${t.mode}|${t.base}|${t.head}|v${MODEL_VERSION}|${tsVersion ? `ts${tsVersion}` : 'files'}${lay}${barrels}`
}

export function defaultCacheDir() {
  const base =
    process.env.XDG_CACHE_HOME ||
    (process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Caches') : path.join(os.homedir(), '.cache'))
  return path.join(base, 'orca-spyhop')
}

export class ModelCache {
  private mem = new Map<string, string>()
  private dir: string | null
  private max: number
  constructor(dir: string | null, max = 8) {
    this.dir = dir
    this.max = max
  }
  private file(key: string) {
    return this.dir ? path.join(this.dir, `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`) : null
  }
  get(key: string): string | null {
    const hit = this.mem.get(key)
    if (hit) {
      this.mem.delete(key)
      this.mem.set(key, hit)
      return hit
    }
    const f = this.file(key)
    if (f && fs.existsSync(f)) {
      try {
        const text = fs.readFileSync(f, 'utf8')
        this.remember(key, text)
        return text
      } catch {
        return null
      }
    }
    return null
  }
  set(key: string, json: string) {
    this.remember(key, json)
    const f = this.file(key)
    if (!f) return
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.writeFileSync(f, json)
    } catch {
      // a read-only cache folder only costs a rebuild
    }
  }
  delete(key: string) {
    this.mem.delete(key)
    const f = this.file(key)
    if (f) fs.rmSync(f, { force: true })
  }
  private remember(key: string, json: string) {
    this.mem.delete(key)
    this.mem.set(key, json)
    while (this.mem.size > this.max) this.mem.delete(this.mem.keys().next().value as string)
  }
}

export function makeModel(root: string, t: Target, ts: unknown | null, run: Run, layoutSettings: LayoutSettings & { showBarrels?: boolean } = {}, projectPath: string | null = null): ReviewModel {
  const paths = run('git', ['diff', '--name-only', '-M', `${t.base}...${t.head}`], root).split('\n').filter(Boolean)
  const layout = chooseLayout(paths, projectPath ?? t.mr?.projectPath ?? null, layoutSettings)
  const tags = tagRulesFrom(layoutSettings.layoutRules)
  layout.warnings.push(...tags.warnings)
  return buildModel({ tagRules: tags.rules, ts, base: t.base, head: t.head, startSha: t.start, mode: t.mode, mr: t.mr, layout, showBarrels: !!layoutSettings.showBarrels, git: (args) => run('git', args, root) })
}

/** Characters per chunk: a request answer may be 1 MiB, and non-ASCII text can take 3 bytes a char. */
export const CHUNK_CHARS = 300_000
export const chunkCount = (json: string) => Math.max(1, Math.ceil(json.length / CHUNK_CHARS))
export const chunkOf = (json: string, i: number) => json.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS)
