// From a workspace folder to a review model: repo, branch, the GitLab MR or GitHub PR (glab / gh api,
// GET only), diff refs, the workspace's own TypeScript, then the model. Read-only on Git and the host.
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findBinary, ReviewError, type Run } from './exec.ts'
import { buildModel, MODEL_VERSION } from './model.ts'
import { checkoutState, fetchBaseRef, fetchForRequest, type CheckoutState, type FetchResult } from './fetch.ts'
import { gitlabProvider } from './gitlab.ts'
import { githubProvider } from './github.ts'
import { apiHost, detectProvider, WORDS, type HostMap, type Provider, type ProviderKind, type RequestInfo } from './provider.ts'
import { chooseLayout, type LayoutSettings } from './layout.ts'
import { tagRulesFrom } from './tags.ts'
import type { MrInfo, ReviewModel } from './types.ts'

export type RepoInfo = { root: string; branch: string | null; headSha: string }
export type Remote = {
  name: string
  url: string
  host: string
  projectPath: string
  /** GitLab, GitHub, or null for other hosts; absent: detected from the host when needed. */
  provider?: ProviderKind | null
  /** GitHub: whose branches are the workspace's (the repo owner; with an upstream remote, the fork's too). */
  headOwners?: string[]
}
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

/** The Git work tree of a folder: its top level, branch and head SHA. */
export function resolveRepo(dir: string, run: Run): RepoInfo {
  if (!dir || !fs.existsSync(dir))
    throw new ReviewError('no_folder', `The workspace folder ${dir || '(none)'} does not exist on this machine.`)
  const root = tryGit(run, dir, 'rev-parse', '--show-toplevel')?.trim()
  if (!root) throw new ReviewError('not_git', `${dir} is not inside a Git repository.`)
  const branch = tryGit(run, root, 'symbolic-ref', '--quiet', '--short', 'HEAD')?.trim() || null
  const headSha = git(run, root, 'rev-parse', 'HEAD').trim()
  return { root, branch, headSha }
}

/** Parses git@host:group/proj.git, ssh://git@host:22/group/proj.git and https://host/group/proj(.git). */
export function parseRemoteUrl(url: string): { host: string; projectPath: string } | null {
  const trimmed = url.trim()
  if (!trimmed.includes('://')) {
    // scp-like: [user@]host:group/project(.git)
    const scpLike = /^(?:[^@\s]+@)?([^:\s/]+):(.+?)(?:\.git)?\/?$/.exec(trimmed)
    return scpLike ? { host: scpLike[1], projectPath: scpLike[2].replace(/^\/+/, '') } : null
  }
  const match = /^(?:ssh|https?|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/.exec(trimmed)
  if (match) return { host: match[1], projectPath: match[2] }
  return null
}

export type RemoteOptions = { hosts?: HostMap; ghHosts?: Set<string> | (() => Set<string>) }

/**
 * The remote reviews are looked up in, with its provider (GitLab or GitHub, from its host): origin
 * first. On GitHub, an `upstream` remote on the same host wins (the usual fork set-up: origin is your
 * fork, upstream the repository the PR goes to) and origin's owner counts as a head owner.
 */
export function findRemote(root: string, run: Run, options: RemoteOptions = {}): Remote | null {
  const names = (tryGit(run, root, 'remote') ?? '')
    .split('\n')
    .map((name) => name.trim())
    .filter(Boolean)
  const ordered = [...names.filter((name) => name === 'origin'), ...names.filter((name) => name !== 'origin')]
  const found: Remote[] = []
  for (const name of ordered) {
    const url = tryGit(run, root, 'remote', 'get-url', name)?.trim()
    const parsed = url ? parseRemoteUrl(url) : null
    if (parsed && url) found.push({ name, url, ...parsed, provider: detectProvider(parsed.host, options.hosts, options.ghHosts) })
  }
  const first = found[0]
  if (!first) return null
  const upstream = found.find((remote) => remote.name === 'upstream')
  if (
    first.provider === 'github' &&
    upstream &&
    upstream !== first &&
    upstream.provider === 'github' &&
    apiHost('github', upstream.host) === apiHost('github', first.host)
  ) {
    return { ...upstream, headOwners: [...new Set([first.projectPath.split('/')[0], upstream.projectPath.split('/')[0]])] }
  }
  return first
}

/** The provider for a remote; null for hosts that are neither GitLab nor GitHub. */
export function providerFor(remote: Remote, run: Run, root: string, options: RemoteOptions = {}): Provider | null {
  const kind = remote.provider !== undefined ? remote.provider : detectProvider(remote.host, options.hosts, options.ghHosts)
  if (kind === 'github') return githubProvider(run, root, apiHost('github', remote.host), remote.projectPath, remote.headOwners)
  if (kind === 'gitlab') return gitlabProvider(run, root, remote.host, remote.projectPath)
  return null
}
/** GitLab, GitHub or neither for a remote (its detected provider, else the host mapping). */
export const providerKind = (remote: Remote | null, options: RemoteOptions = {}): ProviderKind | null =>
  remote ? (remote.provider !== undefined ? remote.provider : detectProvider(remote.host, options.hosts, options.ghHosts)) : null

const toInfo = (request: RequestInfo, remote: Remote, provider: ProviderKind): MrInfo => ({
  iid: request.number,
  title: request.title,
  url: request.url,
  source: request.source,
  target: request.target,
  state: request.state,
  draft: request.draft,
  author: request.author,
  projectId: request.projectId,
  projectPath: remote.projectPath,
  provider
})

function hasCommit(run: Run, root: string, sha: string) {
  return tryGit(run, root, 'cat-file', '-e', `${sha}^{commit}`) !== null
}

function defaultBaseRef(run: Run, root: string, remote: Remote | null): string {
  const remoteName = remote?.name ?? 'origin'
  const head = tryGit(run, root, 'symbolic-ref', '--quiet', '--short', `refs/remotes/${remoteName}/HEAD`)?.trim()
  for (const candidate of [`${remoteName}/master`, head, `${remoteName}/main`, 'master', 'main']) {
    if (candidate && tryGit(run, root, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`)) return candidate
  }
  throw new ReviewError('no_base', `Could not find ${remoteName}/master or ${remoteName}/main to compare the branch with.`)
}

/**
 * What to review: the branch's open request, a typed request number or the branch against its base, fetched first (fetch only) and
 * checked against the clone's commits.
 */
export function resolveTarget(
  request: LoadRequest,
  repo: RepoInfo,
  remote: Remote | null,
  run: Run,
  options: TargetOptions & RemoteOptions = {}
): Target {
  const notes: string[] = []
  let fetched: Target['fetch']
  let alternatives: Target['alternatives'] = []
  const mode = request.mode ?? 'auto'
  const kind = providerKind(remote, options)
  const provider = remote && kind ? providerFor({ ...remote, provider: kind }, run, repo.root, options) : null
  const words = WORDS[kind ?? 'gitlab']
  let info: RequestInfo | null = null
  if (mode === 'mr') {
    if (!request.mr || !Number.isInteger(request.mr) || request.mr <= 0)
      throw new ReviewError('bad_mr', `Type a${kind === 'github' ? ' PR' : 'n MR'} number, such as 42.`)
    if (!remote) throw new ReviewError('no_remote', 'This repository has no GitLab or GitHub remote to look the request up in.')
    if (!provider)
      throw new ReviewError(
        'no_provider',
        `${remote.host} is not a GitLab or GitHub host.`,
        'If it is one, map it in Settings → Spyhop → Code hosts (for example git.example.com=github).'
      )
    info = provider.getRequest(request.mr)
  } else if (mode === 'auto') {
    if (!remote) notes.push('No GitLab or GitHub remote: comparing the branch with the default branch.')
    else if (!provider)
      notes.push(
        `${remote.host} is neither GitLab nor GitHub (map it in Settings → Spyhop → Code hosts if it is): comparing the branch with the default branch.`
      )
    else if (!repo.branch) notes.push('Detached HEAD: comparing it with the default branch.')
    else {
      try {
        const open = provider.openForBranch(repo.branch)
        if (open.length) {
          // Prefer the newest; list the rest so the panel can offer them.
          open.sort((left, right) => right.iid - left.iid)
          info = provider.getRequest(open[0].iid)
          alternatives = open.slice(1)
        } else notes.push(`No open ${words.short} for branch ${repo.branch}: comparing it with the default branch.`)
      } catch (error) {
        if ((error as ReviewError).code === 'no_diff_refs') throw error
        notes.push(
          `Could not ask ${words.host} for the branch's ${words.short} (${(error as Error).message.split('\n')[0]}): comparing with the default branch.`
        )
      }
    }
  }
  if (info && provider && remote) {
    const label = `${words.short} ${words.sign}${info.number}`
    const shas = [...new Set([info.refs.base_sha, info.refs.start_sha, info.refs.head_sha].filter((sha): sha is string => !!sha))]
    if (options.fetch) {
      options.onStage?.(`Fetching the ${words.short} branches`, `${remote.name}: ${info.source} → ${info.target}`)
      const fetchResult = fetchForRequest(
        run,
        repo.root,
        remote.name,
        provider.fetchPlan(info, remote.name),
        info.fork,
        shas,
        options.timeoutMs
      )
      fetched = { ...fetchResult, what: `${info.source}, ${info.target}` }
      if (!fetchResult.ok) notes.push(`Could not fetch from ${remote.name} (${fetchResult.error}); showing what this clone already has.`)
    }
    const missing = shas.filter((sha) => !hasCommit(run, repo.root, sha))
    if (missing.length) {
      throw new ReviewError(
        'missing_commits',
        `${label} points at commit${missing.length > 1 ? 's' : ''} ${missing.map((sha) => sha.slice(0, 10)).join(', ')} that this clone does not have${fetched && !fetched.ok ? `, and fetching failed: ${fetched.error}` : fetched ? ' even after fetching' : ''}.`,
        fetched && !fetched.ok
          ? 'Check the network and `git fetch` access for this remote, then refresh.'
          : `Try \`git fetch ${remote.name}\` in ${repo.root}, then refresh.`
      )
    }
    const refs = provider.finishRefs(info)
    if (repo.branch && info.source !== repo.branch && mode === 'mr')
      notes.push(`The workspace is on ${repo.branch}; ${label} is ${info.source}. Files open from the workspace's checkout.`)
    let checkout: CheckoutState | null = null
    if (repo.branch && repo.branch === info.source && repo.headSha !== refs.head_sha) {
      checkout = checkoutState(run, repo.root, repo.branch, refs.head_sha, !info.fork ? `${remote.name}/${info.source}` : null)
      if (!checkout)
        notes.push(`The workspace HEAD (${repo.headSha.slice(0, 8)}) differs from the ${words.short} head (${refs.head_sha.slice(0, 8)}).`)
    }
    return {
      mode: 'mr',
      base: refs.base_sha,
      head: refs.head_sha,
      start: refs.start_sha,
      mr: toInfo(info, remote, provider.kind),
      notes,
      alternatives,
      ...(fetched ? { fetch: fetched } : {}),
      ...(checkout ? { checkout } : {})
    }
  }
  if (options.fetch && remote) {
    // the default base needs origin/master or origin/main to exist; fetch the likely one first
    const wanted =
      request.baseRef?.trim() ||
      `${remote.name}/${tryGit(run, repo.root, 'symbolic-ref', '--quiet', '--short', `refs/remotes/${remote.name}/HEAD`)?.trim().split('/').slice(1).join('/') || 'master'}`
    options.onStage?.('Fetching the base branch', wanted)
    const fetchResult = fetchBaseRef(run, repo.root, [remote.name], wanted, options.timeoutMs)
    if (!fetchResult.skipped) {
      fetched = { ...fetchResult, what: wanted }
      if (!fetchResult.ok) notes.push(`Could not fetch ${wanted} (${fetchResult.error}); comparing with what this clone already has.`)
    }
  }
  const baseRef = request.baseRef?.trim() || defaultBaseRef(run, repo.root, remote)
  const baseSha = tryGit(run, repo.root, 'rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`)?.trim()
  if (!baseSha) throw new ReviewError('no_base', `${baseRef} is not a commit in this repository.`)
  const mergeBase = tryGit(run, repo.root, 'merge-base', baseSha, repo.headSha)?.trim()
  if (!mergeBase) throw new ReviewError('no_base', `HEAD and ${baseRef} have no common ancestor.`)
  notes.push(
    `Branch ${repo.branch ?? '(detached)'} vs ${baseRef} (merge-base ${mergeBase.slice(0, 8)}). Uncommitted changes are not included.`
  )
  return {
    mode: 'branch',
    base: mergeBase,
    head: repo.headSha,
    start: baseSha,
    mr: null,
    notes,
    alternatives,
    baseRef,
    ...(fetched ? { fetch: fetched } : {})
  }
}

/** The TypeScript compiler from the workspace's own node_modules (searched upward from the repo root). */
export function loadTypescript(root: string): { ts: unknown; version: string; path: string } {
  const found = tryTypescriptAt(root, true)
  if (!found) throw new ReviewError('typescript_missing', `No TypeScript compiler in ${root}/node_modules.`, INSTALL_HINT)
  return found
}

export const INSTALL_HINT =
  'Install the workspace dependencies (for example `npm ci` in the workspace) so node_modules/typescript exists, then refresh.'

export type TsSource = {
  ts: unknown
  version: string
  path: string
  source: 'workspace' | 'main checkout' | 'worktree' | 'global'
  from: string
}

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
    const packageJson = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) as { main?: string; version?: string }
    let main = path.resolve(path.dirname(pkgFile), packageJson.main || 'lib/typescript.js')
    if (!fs.existsSync(main) && fs.existsSync(`${main}.js`)) main = `${main}.js`
    if (!fs.existsSync(main)) return null
    const ts = createRequire(pkgFile)(main) as { version?: string; createSourceFile?: unknown }
    if (typeof ts.createSourceFile !== 'function') return null
    return { ts, version: ts.version ?? packageJson.version ?? '?', path: main }
  } catch {
    return null
  }
}

/** `dir/node_modules`, or with `walkUp` the nearest parent's, as Node would look. */
function tryTypescriptAt(dir: string, walkUp: boolean): { ts: unknown; version: string; path: string } | null {
  let current = path.resolve(dir)
  for (;;) {
    const hit = typescriptIn(path.join(current, 'node_modules'))
    if (hit || !walkUp) return hit
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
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
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim())
    .filter((treePath) => treePath && treePath !== root && treePath !== main)
  for (const treePath of trees) {
    const hit = tryTypescriptAt(treePath, false)
    if (hit) return { ...hit, source: 'worktree', from: treePath }
  }
  const globalModules = globalRoot === undefined ? npmGlobalRoot(run, root) : globalRoot
  if (globalModules) {
    const hit = typescriptIn(globalModules)
    if (hit) return { ...hit, source: 'global', from: globalModules }
  }
  return null
}

let globalRootMemo: string | null = null
/** `npm root -g`; a found folder is remembered, a miss is asked again next time. */
function npmGlobalRoot(run: Run, cwd: string): string | null {
  if (globalRootMemo) return globalRootMemo
  const npmPath = findBinary('npm')
  if (!npmPath) return null
  try {
    globalRootMemo = run(npmPath, ['root', '-g'], cwd).trim().split('\n').pop()?.trim() || null
  } catch {
    globalRootMemo = null
  }
  return globalRootMemo
}

// ---------- cache: per project + base + head SHA, in memory and on disk ----------

/** The model cache key: project, mode, base and head SHA, model version, compiler version and the layout settings. */
export function cacheKey(
  remote: Remote | null,
  root: string,
  target: Target,
  tsVersion: string | null = null,
  layoutSettings: LayoutSettings & { showBarrels?: boolean } = {}
) {
  const project = remote ? `${remote.host}/${remote.projectPath}` : root
  const barrels = layoutSettings.showBarrels ? '|barrels' : ''
  const layoutPart =
    layoutSettings.layout || layoutSettings.layoutRules
      ? `|L${createHash('sha256')
          .update(JSON.stringify([layoutSettings.layout ?? '', layoutSettings.layoutRules ?? '']))
          .digest('hex')
          .slice(0, 10)}`
      : ''
  return `${project}|${target.mode}|${target.base}|${target.head}|v${MODEL_VERSION}|${tsVersion ? `ts${tsVersion}` : 'files'}${layoutPart}${barrels}`
}

/** The plugin's cache folder (XDG_CACHE_HOME, ~/Library/Caches or ~/.cache, then orca-spyhop). */
export function defaultCacheDir() {
  const base =
    process.env.XDG_CACHE_HOME ||
    (process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Caches') : path.join(os.homedir(), '.cache'))
  return path.join(base, 'orca-spyhop')
}

/** Model JSON by key: the last few in memory, all on disk (a read-only folder only costs rebuilds). */
export class ModelCache {
  private memory = new Map<string, string>()
  private dir: string | null
  private maxEntries: number
  constructor(dir: string | null, max = 8) {
    this.dir = dir
    this.maxEntries = max
  }
  private file(key: string) {
    return this.dir ? path.join(this.dir, `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`) : null
  }
  get(key: string): string | null {
    const hit = this.memory.get(key)
    if (hit) {
      this.memory.delete(key)
      this.memory.set(key, hit)
      return hit
    }
    const filePath = this.file(key)
    if (filePath && fs.existsSync(filePath)) {
      try {
        const text = fs.readFileSync(filePath, 'utf8')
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
    const filePath = this.file(key)
    if (!filePath) return
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, json)
    } catch {
      // a read-only cache folder only costs a rebuild
    }
  }
  delete(key: string) {
    this.memory.delete(key)
    const filePath = this.file(key)
    if (filePath) fs.rmSync(filePath, { force: true })
  }
  private remember(key: string, json: string) {
    this.memory.delete(key)
    this.memory.set(key, json)
    while (this.memory.size > this.maxEntries) this.memory.delete(this.memory.keys().next().value as string)
  }
}

/** Builds the model of a target with the chosen layout and change-kind rules. */
export function makeModel(
  root: string,
  target: Target,
  ts: unknown | null,
  run: Run,
  layoutSettings: LayoutSettings & { showBarrels?: boolean } = {},
  projectPath: string | null = null
): ReviewModel {
  const paths = run('git', ['diff', '--name-only', '-M', `${target.base}...${target.head}`], root)
    .split('\n')
    .filter(Boolean)
  const layout = chooseLayout(paths, projectPath ?? target.mr?.projectPath ?? null, layoutSettings)
  const tags = tagRulesFrom(layoutSettings.layoutRules)
  layout.warnings.push(...tags.warnings)
  return buildModel({
    tagRules: tags.rules,
    ts,
    base: target.base,
    head: target.head,
    startSha: target.start,
    mode: target.mode,
    mr: target.mr,
    layout,
    showBarrels: !!layoutSettings.showBarrels,
    git: (args) => run('git', args, root)
  })
}

/** Characters per chunk: a request answer may be 1 MiB, and non-ASCII text can take 3 bytes a char. */
export const CHUNK_CHARS = 300_000
/** How many chunks the panel reads for a model JSON. */
export const chunkCount = (json: string) => Math.max(1, Math.ceil(json.length / CHUNK_CHARS))
/** The i-th chunk of a model JSON. */
export const chunkOf = (json: string, i: number) => json.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS)
