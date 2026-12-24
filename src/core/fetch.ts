// Keeping the clone current, fetch-only: before a load the MR / PR's source and target branches (or the
// branch-mode base) are fetched into remote-tracking refs. Never the working tree, the checked-out
// branch, tags or other local refs; no FETCH_HEAD. The one write to the checkout, "Update checkout"
// (git merge --ff-only), is a separate, explicit action with its own checks.
import type { Run } from './exec.ts'
import type { FetchPlan } from './provider.ts'

export type FetchResult = { ok: boolean; ms: number; refs: string[]; error?: string; skipped?: boolean }
export const DEFAULT_FETCH_TIMEOUT_MS = 60_000

const git = (run: Run, root: string, args: string[], timeoutMs?: number) => run('git', args, root, timeoutMs ? { timeoutMs } : undefined)
const tryGit = (run: Run, root: string, ...args: string[]) => {
  try {
    return git(run, root, args).trim()
  } catch {
    return null
  }
}
/** Whether the clone has the commit (no fetch). */
export const hasCommit = (run: Run, root: string, sha: string) => tryGit(run, root, 'cat-file', '-e', `${sha}^{commit}`) !== null

/** A safe branch name for a refspec (no option injection, no refspec syntax). */
const isSafeRefName = (ref: string) => /^[\w./-]+$/.test(ref) && !ref.startsWith('-') && !ref.includes('..') && !ref.endsWith('.lock')
const shortError = (error: unknown) => {
  const err = error as { stderr?: string; message?: string; timeout?: boolean }
  const text = String(err.stderr || err.message || error)
  const line =
    text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .find((line) => /fatal|error|denied|could not|timed out|unable/i.test(line)) ?? text.split('\n')[0]
  return line.replace(/^fatal:\s*/, '').slice(0, 200)
}

/**
 * Fetches into remote-tracking refs only: `+refs/heads/<b>:refs/remotes/<remote>/<b>` per branch,
 * and for a fork MR `+refs/merge-requests/<iid>/head:refs/remotes/<remote>/merge-requests/<iid>`
 * (`extra`: the host's own ref for the request, such as GitHub's `refs/pull/<n>/head`).
 */
export function fetchRefs(
  run: Run,
  root: string,
  remote: string,
  spec: { branches?: string[]; mrIid?: number | null; extra?: { src: string; dst: string } | null },
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS
): FetchResult {
  const startedAt = Date.now()
  const refspecs: string[] = []
  for (const branch of new Set(spec.branches ?? []))
    if (branch && isSafeRefName(branch)) refspecs.push(`+refs/heads/${branch}:refs/remotes/${remote}/${branch}`)
  if (spec.mrIid && Number.isInteger(spec.mrIid))
    refspecs.push(`+refs/merge-requests/${spec.mrIid}/head:refs/remotes/${remote}/merge-requests/${spec.mrIid}`)
  const extra = spec.extra
  if (
    extra &&
    /^refs\/(merge-requests|pull)\/\d+\/head$/.test(extra.src) &&
    extra.dst.startsWith(`refs/remotes/${remote}/`) &&
    isSafeRefName(extra.dst)
  )
    refspecs.push(`+${extra.src}:${extra.dst}`)
  if (!refspecs.length || !isSafeRefName(remote)) return { ok: true, ms: 0, refs: [], skipped: true }
  try {
    git(run, root, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--quiet', remote, ...refspecs], timeoutMs)
    return { ok: true, ms: Date.now() - startedAt, refs: refspecs.map((refspec) => refspec.split(':')[1]) }
  } catch (error) {
    return { ok: false, ms: Date.now() - startedAt, refs: [], error: shortError(error) }
  }
}

/**
 * The request's branches (target repository), or with a fork the host's own ref for it (GitLab
 * `refs/merge-requests/<iid>/head`, GitHub `refs/pull/<n>/head`); that ref is also the fallback
 * when a SHA is still missing (source branch deleted, force-pushed away).
 */
export function fetchForRequest(
  run: Run,
  root: string,
  remote: string,
  plan: FetchPlan,
  fork: boolean,
  shas: string[],
  timeoutMs?: number
): FetchResult {
  const fetched = fetchRefs(
    run,
    root,
    remote,
    fork ? { branches: plan.branches, extra: plan.requestRef } : { branches: plan.branches },
    timeoutMs
  )
  if (fetched.ok && !fork && shas.some((sha) => !hasCommit(run, root, sha))) {
    const refetched = fetchRefs(run, root, remote, { extra: plan.requestRef }, timeoutMs)
    return {
      ok: refetched.ok,
      ms: fetched.ms + refetched.ms,
      refs: [...fetched.refs, ...refetched.refs],
      ...(refetched.error ? { error: refetched.error } : {})
    }
  }
  return fetched
}

/** GitLab's MR: its branches (target project) or its merge-request ref (fork or deleted source branch). */
export function fetchForMr(
  run: Run,
  root: string,
  remote: string,
  mergeRequest: {
    iid: number
    source_branch: string
    target_branch: string
    source_project_id?: number
    target_project_id?: number
    project_id?: number
  },
  shas: string[],
  timeoutMs?: number
): FetchResult {
  const fork =
    mergeRequest.source_project_id != null && mergeRequest.source_project_id !== (mergeRequest.target_project_id ?? mergeRequest.project_id)
  const plan = {
    branches: fork ? [mergeRequest.target_branch] : [mergeRequest.source_branch, mergeRequest.target_branch],
    requestRef: { src: `refs/merge-requests/${mergeRequest.iid}/head`, dst: `refs/remotes/${remote}/merge-requests/${mergeRequest.iid}` }
  }
  return fetchForRequest(run, root, remote, plan, fork, shas, timeoutMs)
}

/** Branch mode: `origin/master` → fetch master from origin. Other refs are left alone. */
export function fetchBaseRef(run: Run, root: string, remotes: string[], baseRef: string, timeoutMs?: number): FetchResult {
  const slash = baseRef.indexOf('/')
  const remote = slash > 0 ? baseRef.slice(0, slash) : null
  if (!remote || !remotes.includes(remote)) return { ok: true, ms: 0, refs: [], skipped: true }
  return fetchRefs(run, root, remote, { branches: [baseRef.slice(slash + 1)] }, timeoutMs)
}

// ---------- the checkout compared with the MR head ----------
export type CheckoutState = {
  /** Commits of the MR head that the checkout lacks / local commits the MR lacks. */
  behind: number
  ahead: number
  clean: boolean
  upstream: string | null
  canUpdate: boolean
  /** Why "Update checkout" is not offered, in plain words. */
  why: string | null
}

/**
 * How the workspace's branch relates to the request's head: commits behind / ahead, a clean tree, the upstream, and whether a
 * fast-forward is possible.
 */
export function checkoutState(
  run: Run,
  root: string,
  branch: string | null,
  head: string,
  remoteBranch: string | null
): CheckoutState | null {
  if (!branch) return null
  const behind = Number(tryGit(run, root, 'rev-list', '--count', `HEAD..${head}`) ?? 'NaN')
  const ahead = Number(tryGit(run, root, 'rev-list', '--count', `${head}..HEAD`) ?? 'NaN')
  if (!Number.isFinite(behind) || !Number.isFinite(ahead)) return null
  // tracked files only: untracked files do not block a fast-forward unless they collide (git refuses then)
  const clean = (tryGit(run, root, 'status', '--porcelain', '--untracked-files=no') ?? 'x') === ''
  const upstream = tryGit(run, root, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}')
  let why: string | null = null
  if (!behind) why = 'up to date'
  else if (!remoteBranch) why = 'the head is not on a branch of this remote (from a fork)'
  else if (upstream !== remoteBranch) why = `the branch ${branch} tracks ${upstream ?? 'nothing'}, not ${remoteBranch}`
  else if (ahead) why = `the checkout has ${ahead} commit${ahead > 1 ? 's' : ''} the MR does not (no fast-forward possible)`
  else if (!clean) why = 'the checkout has uncommitted changes'
  return { behind, ahead, clean, upstream, canUpdate: !why, why }
}

/** "Update checkout": a fast-forward to the MR head, only when every check still holds. */
export function updateCheckout(
  run: Run,
  root: string,
  branch: string | null,
  head: string,
  remoteBranch: string | null
): { ok: boolean; message: string } {
  const state = checkoutState(run, root, branch, head, remoteBranch)
  if (!state) return { ok: false, message: 'The checkout is not on a branch.' }
  if (!state.canUpdate)
    return { ok: false, message: state.behind ? `Not updated: ${state.why}.` : 'The checkout is already at the MR head.' }
  try {
    git(run, root, ['merge', '--ff-only', '--no-edit', head])
    return { ok: true, message: `Fast-forwarded ${branch} by ${state.behind} commit${state.behind > 1 ? 's' : ''} to ${head.slice(0, 8)}.` }
  } catch (error) {
    return { ok: false, message: `git merge --ff-only failed: ${shortError(error)}` }
  }
}

/** The file in the working tree differs from its version at `rev` (or is missing there). */
export function differsFromRev(run: Run, root: string, rev: string, relativePath: string): boolean | null {
  const atRev = tryGit(run, root, 'rev-parse', `${rev}:${relativePath}`)
  const worktreeHash = tryGit(run, root, 'hash-object', '--', relativePath)
  if (!atRev && !worktreeHash) return null
  return atRev !== worktreeHash
}
