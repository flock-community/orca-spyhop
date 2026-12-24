// Fetch before load (fetch only), the checkout behind the MR head, "Update checkout" (ff-only),
// and the open-in-editor check. A mocked git runner for the command line and failures; a local bare
// repository as "origin" (a folder, no network) to see what really changes.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { makeRun, ReviewError } from '../src/core/exec.ts'
import * as fetchModule from '../src/core/fetch.ts'
import { gitlabRemote, resolveRepo, resolveTarget } from '../src/core/load.ts'

test('fetch command: remote-tracking refspecs only, no tags, no FETCH_HEAD, a timeout; failures are reported, not thrown', () => {
  const calls: { args: string[]; options?: { timeoutMs?: number } }[] = []
  const ok = (_command: string, args: string[], _cwd: string, options?: { timeoutMs?: number }) => (calls.push({ args, options }), '')
  const result = fetchModule.fetchRefs(ok, '/r', 'origin', { branches: ['feat/x', 'master', 'feat/x'] }, 5000)
  assert.equal(result.ok, true)
  assert.deepEqual(calls[0].args, [
    'fetch',
    '--no-tags',
    '--no-write-fetch-head',
    '--no-recurse-submodules',
    '--quiet',
    'origin',
    '+refs/heads/feat/x:refs/remotes/origin/feat/x',
    '+refs/heads/master:refs/remotes/origin/master'
  ])
  assert.deepEqual(calls[0].options, { timeoutMs: 5000 })
  assert.ok(
    calls[0].args.every((arg) => !arg.startsWith('refs/heads/') && !/:refs\/heads\//.test(arg)),
    'never writes a local branch'
  )
  // a fork MR: the target branch plus GitLab's merge-request ref
  calls.length = 0
  fetchModule.fetchForMr(
    ok,
    '/r',
    'origin',
    { iid: 7, source_branch: 'x', target_branch: 'master', source_project_id: 9, target_project_id: 1 },
    []
  )
  assert.deepEqual(calls[0].args.slice(6), [
    '+refs/heads/master:refs/remotes/origin/master',
    '+refs/merge-requests/7/head:refs/remotes/origin/merge-requests/7'
  ])
  // unsafe names are not passed on
  calls.length = 0
  assert.equal(fetchModule.fetchRefs(ok, '/r', 'origin', { branches: ['--upload-pack=x', 'a..b', 'ok'] }).refs.length, 1)
  assert.equal(fetchModule.fetchRefs(ok, '/r', '-o', { branches: ['ok'] }).skipped, true)
  // offline / auth / timeout: ok false with a short reason
  const fail = () => {
    throw Object.assign(new Error('git fetch failed'), {
      stderr: 'ssh: Could not resolve hostname gitlab.example.invalid\nfatal: Could not read from remote repository.'
    })
  }
  const bad = fetchModule.fetchRefs(fail, '/r', 'origin', { branches: ['master'] })
  assert.deepEqual([bad.ok, bad.error], [false, 'ssh: Could not resolve hostname gitlab.example.invalid'])
  const slow = () => {
    throw Object.assign(new Error('git fetch --no-tags timed out after 5 s'), { timeout: true })
  }
  assert.match(fetchModule.fetchRefs(slow, '/r', 'origin', { branches: ['master'] }).error!, /timed out/)
  // branch mode fetches only an <remote>/<branch> base
  calls.length = 0
  assert.equal(fetchModule.fetchBaseRef(ok, '/r', ['origin'], 'origin/main').ok, true)
  assert.deepEqual(calls[0].args.slice(6), ['+refs/heads/main:refs/remotes/origin/main'])
  assert.equal(fetchModule.fetchBaseRef(ok, '/r', ['origin'], 'v1.2').skipped, true)
})

// ---------- a real origin (bare repo in a temp folder) and a clone that falls behind ----------
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1'
}
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim()
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-fetch-'))
  const origin = path.join(dir, 'origin.git')
  const dev = path.join(dir, 'dev')
  const clone = path.join(dir, 'clone')
  git(dir, 'init', '-q', '--bare', '-b', 'master', origin)
  git(dir, 'clone', '-q', origin, dev)
  fs.writeFileSync(path.join(dev, 'a.ts'), 'export const a = 1;\n')
  git(dev, 'add', '-A')
  git(dev, 'commit', '-qm', 'base')
  git(dev, 'push', '-q', 'origin', 'master')
  git(dev, 'checkout', '-qb', 'feat/x')
  fs.writeFileSync(path.join(dev, 'a.ts'), 'export const a = 2;\n')
  git(dev, 'commit', '-qam', 'one')
  git(dev, 'push', '-q', '-u', 'origin', 'feat/x')
  // the reviewer's clone: on feat/x, tracking origin/feat/x, at "one"
  git(dir, 'clone', '-q', '-b', 'feat/x', origin, clone)
  // the author pushes two more commits; master moves too
  fs.writeFileSync(path.join(dev, 'a.ts'), 'export const a = 3;\n')
  git(dev, 'commit', '-qam', 'two')
  fs.writeFileSync(path.join(dev, 'b.ts'), 'export const b = 1;\n')
  git(dev, 'add', '-A')
  git(dev, 'commit', '-qm', 'three')
  git(dev, 'push', '-q', 'origin', 'feat/x')
  const head = git(dev, 'rev-parse', 'HEAD')
  const base = git(dev, 'rev-parse', 'master')
  return { dir, origin, clone, dev, head, base, done: () => fs.rmSync(dir, { recursive: true, force: true }) }
}
const state = (cwd: string) => ({
  head: git(cwd, 'rev-parse', 'HEAD'),
  branch: git(cwd, 'branch', '--show-current'),
  status: git(cwd, 'status', '--porcelain'),
  heads: git(cwd, 'for-each-ref', 'refs/heads', 'refs/tags'),
  fetchHead: fs.existsSync(path.join(cwd, '.git', 'FETCH_HEAD'))
})

test('fetch ok: only remote-tracking refs move; behind / clean checkout can fast-forward; dirty cannot', () => {
  const setupRepos = setup()
  try {
    const run = makeRun()
    const before = state(setupRepos.clone)
    assert.equal(fetchModule.hasCommit(run, setupRepos.clone, setupRepos.head), false, 'the clone lacks the new MR head')
    const result = fetchModule.fetchForMr(run, setupRepos.clone, 'origin', { iid: 7, source_branch: 'feat/x', target_branch: 'master' }, [
      setupRepos.head,
      setupRepos.base
    ])
    assert.equal(result.ok, true, result.error)
    assert.equal(fetchModule.hasCommit(run, setupRepos.clone, setupRepos.head), true)
    assert.equal(git(setupRepos.clone, 'rev-parse', 'refs/remotes/origin/feat/x'), setupRepos.head)
    assert.deepEqual(state(setupRepos.clone), before, 'working tree, branch, local branches and tags unchanged; no FETCH_HEAD')
    // behind by 2, clean, tracking origin/feat/x: can update
    const clean = fetchModule.checkoutState(run, setupRepos.clone, 'feat/x', setupRepos.head, 'origin/feat/x')!
    assert.deepEqual(
      [clean.behind, clean.ahead, clean.clean, clean.upstream, clean.canUpdate, clean.why],
      [2, 0, true, 'origin/feat/x', true, null]
    )
    // dirty: not offered, and updateCheckout refuses
    fs.writeFileSync(path.join(setupRepos.clone, 'a.ts'), 'export const a = 99;\n')
    const dirty = fetchModule.checkoutState(run, setupRepos.clone, 'feat/x', setupRepos.head, 'origin/feat/x')!
    assert.deepEqual([dirty.canUpdate, dirty.why], [false, 'the checkout has uncommitted changes'])
    assert.equal(fetchModule.updateCheckout(run, setupRepos.clone, 'feat/x', setupRepos.head, 'origin/feat/x').ok, false)
    assert.equal(fs.readFileSync(path.join(setupRepos.clone, 'a.ts'), 'utf8'), 'export const a = 99;\n', 'local edit kept')
    // open-in-editor check: the working file differs from the MR head version
    assert.equal(fetchModule.differsFromRev(run, setupRepos.clone, setupRepos.head, 'a.ts'), true)
    git(setupRepos.clone, 'checkout', '--', 'a.ts')
    // a branch that tracks something else is not updated
    assert.match(
      fetchModule.checkoutState(run, setupRepos.clone, 'feat/x', setupRepos.head, 'origin/other')!.why!,
      /tracks origin\/feat\/x, not origin\/other/
    )
    // clean again: the fast-forward
    const updated = fetchModule.updateCheckout(run, setupRepos.clone, 'feat/x', setupRepos.head, 'origin/feat/x')
    assert.deepEqual([updated.ok, updated.message], [true, `Fast-forwarded feat/x by 2 commits to ${setupRepos.head.slice(0, 8)}.`])
    assert.equal(git(setupRepos.clone, 'rev-parse', 'HEAD'), setupRepos.head)
    assert.equal(fetchModule.differsFromRev(run, setupRepos.clone, setupRepos.head, 'a.ts'), false)
    assert.equal(
      fetchModule.updateCheckout(run, setupRepos.clone, 'feat/x', setupRepos.head, 'origin/feat/x').message,
      'The checkout is already at the MR head.'
    )
    // a local commit the MR does not have: no fast-forward
    fs.writeFileSync(path.join(setupRepos.clone, 'c.ts'), 'export const c = 1;\n')
    git(setupRepos.clone, 'add', '-A')
    git(setupRepos.clone, 'commit', '-qm', 'local')
    const ahead = fetchModule.checkoutState(run, setupRepos.clone, 'feat/x', setupRepos.head, 'origin/feat/x')!
    assert.deepEqual([ahead.behind, ahead.ahead, ahead.canUpdate], [0, 1, false])
  } finally {
    setupRepos.done()
  }
})

test('resolveTarget fetches first: a new MR head loads; offline falls back with a note, or explains the missing commits', () => {
  const setupRepos = setup()
  try {
    const real = makeRun()
    const mergeRequest = (iid = 7) => ({
      iid,
      title: 'T',
      web_url: 'u',
      source_branch: 'feat/x',
      target_branch: 'master',
      state: 'opened',
      project_id: 1,
      source_project_id: 1,
      target_project_id: 1,
      sha: setupRepos.head,
      diff_refs: { base_sha: setupRepos.base, head_sha: setupRepos.head, start_sha: setupRepos.base }
    })
    // the clone's origin is a folder; gitlabRemote needs a host, so point a "gitlab" remote at the same folder for the lookup
    git(setupRepos.clone, 'remote', 'set-url', 'origin', `file://${setupRepos.origin}`)
    const glab = (args: string[]) => {
      const endpoint = args[args.length - 1]
      if (endpoint.includes('merge_requests?state=opened')) return JSON.stringify([{ iid: 7, title: 'T', target_branch: 'master' }])
      if (endpoint.includes('merge_requests/7')) return JSON.stringify(mergeRequest())
      throw new Error('404')
    }
    const remote = { name: 'origin', url: `file://${setupRepos.origin}`, host: 'gitlab.example.invalid', projectPath: 'g/p' }
    const stages: string[] = []
    const run = (cmd: string, args: string[], cwd: string, options?: { timeoutMs?: number }) =>
      cmd === 'glab' ? glab(args) : real(cmd, args, cwd, options)
    const repo = resolveRepo(setupRepos.clone, run)
    const target = resolveTarget({ mode: 'auto' }, repo, remote, run, {
      fetch: true,
      timeoutMs: 20000,
      onStage: (stage) => stages.push(stage)
    })
    assert.equal(target.mode, 'mr')
    assert.equal(target.head, setupRepos.head)
    assert.equal(target.fetch?.ok, true)
    assert.deepEqual(stages, ['Fetching the MR branches'])
    assert.deepEqual([target.checkout?.behind, target.checkout?.canUpdate], [2, true], 'the checkout is behind the MR head')
    // offline: the commits are there now, so the load goes on with a note
    git(setupRepos.clone, 'remote', 'set-url', 'origin', path.join(setupRepos.dir, 'gone.git'))
    const off = resolveTarget({ mode: 'auto' }, resolveRepo(setupRepos.clone, run), remote, run, { fetch: true, timeoutMs: 20000 })
    assert.equal(off.fetch?.ok, false)
    assert.ok(
      off.notes.some((note) => /Could not fetch from origin .*showing what this clone already has/.test(note)),
      off.notes.join(' | ')
    )
    // offline and a head this clone never saw: missing_commits names the fetch failure
    const ghost = 'f'.repeat(40)
    const run2 = (cmd: string, args: string[], cwd: string, options?: { timeoutMs?: number }) =>
      cmd === 'glab'
        ? JSON.stringify({ ...mergeRequest(), diff_refs: { base_sha: setupRepos.base, head_sha: ghost, start_sha: setupRepos.base } })
        : real(cmd, args, cwd, options)
    try {
      resolveTarget({ mode: 'mr', mr: 7 }, resolveRepo(setupRepos.clone, run2), remote, run2, { fetch: true, timeoutMs: 20000 })
      assert.fail('expected missing_commits')
    } catch (error) {
      assert.equal((error as ReviewError).code, 'missing_commits')
      assert.match((error as Error).message, /fetching failed/)
    }
    // without fetch (tests, tools): the old behaviour
    assert.equal(resolveTarget({ mode: 'auto' }, resolveRepo(setupRepos.clone, run), remote, run).fetch, undefined)
    // branch mode fetches the base ref
    git(setupRepos.clone, 'remote', 'set-url', 'origin', `file://${setupRepos.origin}`)
    const target2 = resolveTarget(
      { mode: 'branch', baseRef: 'origin/master' },
      resolveRepo(setupRepos.clone, run),
      gitlabRemote(setupRepos.clone, run) ?? remote,
      run,
      { fetch: true }
    )
    assert.equal(target2.mode, 'branch')
    assert.deepEqual([target2.fetch?.ok, target2.fetch?.what], [true, 'origin/master'])
  } finally {
    setupRepos.done()
  }
})

test('panel notes: behind with or without update, ahead, fetch line', async () => {
  const viewLogic = await import('../src/view/logic.js')
  assert.match(
    viewLogic.checkoutNoteHtml({ behind: 3, ahead: 0, canUpdate: true, why: null }),
    /behind the MR head \(3 commits\).*id="updateCheckout"/
  )
  assert.match(
    viewLogic.checkoutNoteHtml({ behind: 1, ahead: 0, canUpdate: false, why: 'the checkout has uncommitted changes' }),
    /\(1 commit\)\. <span class="hint">Cannot update here: the checkout has uncommitted changes/
  )
  assert.match(viewLogic.checkoutNoteHtml({ behind: 0, ahead: 2, canUpdate: false, why: 'up to date' }), /2 local commits/)
  assert.equal(viewLogic.checkoutNoteHtml(null), '')
  assert.match(viewLogic.fetchText({ ok: true, ms: 1234, what: 'feat/x, master', refs: [] }), /fetched feat\/x, master in 1\.2 s/)
  assert.match(viewLogic.fetchText({ ok: false, ms: 1, what: 'x', error: 'offline', refs: [] }), /fetch failed/)
  assert.equal(viewLogic.fetchText({ ok: true, skipped: true, ms: 0, refs: [], what: '' }), '')
})
