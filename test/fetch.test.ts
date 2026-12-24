// Fetch before load (fetch only), the checkout behind the MR head, "Update checkout" (ff-only),
// and the open-in-editor check. A mocked git runner for the command line and failures; a local bare
// repository as "origin" (a folder, no network) to see what really changes.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { makeRun, ReviewError } from '../src/core/exec.ts'
import * as F from '../src/core/fetch.ts'
import { gitlabRemote, resolveRepo, resolveTarget } from '../src/core/load.ts'

test('fetch command: remote-tracking refspecs only, no tags, no FETCH_HEAD, a timeout; failures are reported, not thrown', () => {
  const calls: { args: string[]; opts?: { timeoutMs?: number } }[] = []
  const ok = (_c: string, args: string[], _cwd: string, opts?: { timeoutMs?: number }) => (calls.push({ args, opts }), '')
  const r = F.fetchRefs(ok, '/r', 'origin', { branches: ['feat/x', 'master', 'feat/x'] }, 5000)
  assert.equal(r.ok, true)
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
  assert.deepEqual(calls[0].opts, { timeoutMs: 5000 })
  assert.ok(
    calls[0].args.every((a) => !a.startsWith('refs/heads/') && !/:refs\/heads\//.test(a)),
    'never writes a local branch'
  )
  // a fork MR: the target branch plus GitLab's merge-request ref
  calls.length = 0
  F.fetchForMr(ok, '/r', 'origin', { iid: 7, source_branch: 'x', target_branch: 'master', source_project_id: 9, target_project_id: 1 }, [])
  assert.deepEqual(calls[0].args.slice(6), [
    '+refs/heads/master:refs/remotes/origin/master',
    '+refs/merge-requests/7/head:refs/remotes/origin/merge-requests/7'
  ])
  // unsafe names are not passed on
  calls.length = 0
  assert.equal(F.fetchRefs(ok, '/r', 'origin', { branches: ['--upload-pack=x', 'a..b', 'ok'] }).refs.length, 1)
  assert.equal(F.fetchRefs(ok, '/r', '-o', { branches: ['ok'] }).skipped, true)
  // offline / auth / timeout: ok false with a short reason
  const fail = () => {
    throw Object.assign(new Error('git fetch failed'), {
      stderr: 'ssh: Could not resolve hostname gitlab.example.invalid\nfatal: Could not read from remote repository.'
    })
  }
  const bad = F.fetchRefs(fail, '/r', 'origin', { branches: ['master'] })
  assert.deepEqual([bad.ok, bad.error], [false, 'ssh: Could not resolve hostname gitlab.example.invalid'])
  const slow = () => {
    throw Object.assign(new Error('git fetch --no-tags timed out after 5 s'), { timeout: true })
  }
  assert.match(F.fetchRefs(slow, '/r', 'origin', { branches: ['master'] }).error!, /timed out/)
  // branch mode fetches only an <remote>/<branch> base
  calls.length = 0
  assert.equal(F.fetchBaseRef(ok, '/r', ['origin'], 'origin/main').ok, true)
  assert.deepEqual(calls[0].args.slice(6), ['+refs/heads/main:refs/remotes/origin/main'])
  assert.equal(F.fetchBaseRef(ok, '/r', ['origin'], 'v1.2').skipped, true)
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
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim()
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-fetch-'))
  const origin = path.join(dir, 'origin.git')
  const dev = path.join(dir, 'dev')
  const clone = path.join(dir, 'clone')
  sh(dir, 'init', '-q', '--bare', '-b', 'master', origin)
  sh(dir, 'clone', '-q', origin, dev)
  fs.writeFileSync(path.join(dev, 'a.ts'), 'export const a = 1;\n')
  sh(dev, 'add', '-A')
  sh(dev, 'commit', '-qm', 'base')
  sh(dev, 'push', '-q', 'origin', 'master')
  sh(dev, 'checkout', '-qb', 'feat/x')
  fs.writeFileSync(path.join(dev, 'a.ts'), 'export const a = 2;\n')
  sh(dev, 'commit', '-qam', 'one')
  sh(dev, 'push', '-q', '-u', 'origin', 'feat/x')
  // the reviewer's clone: on feat/x, tracking origin/feat/x, at "one"
  sh(dir, 'clone', '-q', '-b', 'feat/x', origin, clone)
  // the author pushes two more commits; master moves too
  fs.writeFileSync(path.join(dev, 'a.ts'), 'export const a = 3;\n')
  sh(dev, 'commit', '-qam', 'two')
  fs.writeFileSync(path.join(dev, 'b.ts'), 'export const b = 1;\n')
  sh(dev, 'add', '-A')
  sh(dev, 'commit', '-qm', 'three')
  sh(dev, 'push', '-q', 'origin', 'feat/x')
  const head = sh(dev, 'rev-parse', 'HEAD')
  const base = sh(dev, 'rev-parse', 'master')
  return { dir, origin, clone, dev, head, base, done: () => fs.rmSync(dir, { recursive: true, force: true }) }
}
const state = (cwd: string) => ({
  head: sh(cwd, 'rev-parse', 'HEAD'),
  branch: sh(cwd, 'branch', '--show-current'),
  status: sh(cwd, 'status', '--porcelain'),
  heads: sh(cwd, 'for-each-ref', 'refs/heads', 'refs/tags'),
  fetchHead: fs.existsSync(path.join(cwd, '.git', 'FETCH_HEAD'))
})

test('fetch ok: only remote-tracking refs move; behind / clean checkout can fast-forward; dirty cannot', () => {
  const x = setup()
  try {
    const run = makeRun()
    const before = state(x.clone)
    assert.equal(F.hasCommit(run, x.clone, x.head), false, 'the clone lacks the new MR head')
    const r = F.fetchForMr(run, x.clone, 'origin', { iid: 7, source_branch: 'feat/x', target_branch: 'master' }, [x.head, x.base])
    assert.equal(r.ok, true, r.error)
    assert.equal(F.hasCommit(run, x.clone, x.head), true)
    assert.equal(sh(x.clone, 'rev-parse', 'refs/remotes/origin/feat/x'), x.head)
    assert.deepEqual(state(x.clone), before, 'working tree, branch, local branches and tags unchanged; no FETCH_HEAD')
    // behind by 2, clean, tracking origin/feat/x: can update
    const c = F.checkoutState(run, x.clone, 'feat/x', x.head, 'origin/feat/x')!
    assert.deepEqual([c.behind, c.ahead, c.clean, c.upstream, c.canUpdate, c.why], [2, 0, true, 'origin/feat/x', true, null])
    // dirty: not offered, and updateCheckout refuses
    fs.writeFileSync(path.join(x.clone, 'a.ts'), 'export const a = 99;\n')
    const d = F.checkoutState(run, x.clone, 'feat/x', x.head, 'origin/feat/x')!
    assert.deepEqual([d.canUpdate, d.why], [false, 'the checkout has uncommitted changes'])
    assert.equal(F.updateCheckout(run, x.clone, 'feat/x', x.head, 'origin/feat/x').ok, false)
    assert.equal(fs.readFileSync(path.join(x.clone, 'a.ts'), 'utf8'), 'export const a = 99;\n', 'local edit kept')
    // open-in-editor check: the working file differs from the MR head version
    assert.equal(F.differsFromRev(run, x.clone, x.head, 'a.ts'), true)
    sh(x.clone, 'checkout', '--', 'a.ts')
    // a branch that tracks something else is not updated
    assert.match(F.checkoutState(run, x.clone, 'feat/x', x.head, 'origin/other')!.why!, /tracks origin\/feat\/x, not origin\/other/)
    // clean again: the fast-forward
    const u = F.updateCheckout(run, x.clone, 'feat/x', x.head, 'origin/feat/x')
    assert.deepEqual([u.ok, u.message], [true, `Fast-forwarded feat/x by 2 commits to ${x.head.slice(0, 8)}.`])
    assert.equal(sh(x.clone, 'rev-parse', 'HEAD'), x.head)
    assert.equal(F.differsFromRev(run, x.clone, x.head, 'a.ts'), false)
    assert.equal(F.updateCheckout(run, x.clone, 'feat/x', x.head, 'origin/feat/x').message, 'The checkout is already at the MR head.')
    // a local commit the MR does not have: no fast-forward
    fs.writeFileSync(path.join(x.clone, 'c.ts'), 'export const c = 1;\n')
    sh(x.clone, 'add', '-A')
    sh(x.clone, 'commit', '-qm', 'local')
    const ahead = F.checkoutState(run, x.clone, 'feat/x', x.head, 'origin/feat/x')!
    assert.deepEqual([ahead.behind, ahead.ahead, ahead.canUpdate], [0, 1, false])
  } finally {
    x.done()
  }
})

test('resolveTarget fetches first: a new MR head loads; offline falls back with a note, or explains the missing commits', () => {
  const x = setup()
  try {
    const real = makeRun()
    const mr = (iid = 7) => ({
      iid,
      title: 'T',
      web_url: 'u',
      source_branch: 'feat/x',
      target_branch: 'master',
      state: 'opened',
      project_id: 1,
      source_project_id: 1,
      target_project_id: 1,
      sha: x.head,
      diff_refs: { base_sha: x.base, head_sha: x.head, start_sha: x.base }
    })
    // the clone's origin is a folder; gitlabRemote needs a host, so point a "gitlab" remote at the same folder for the lookup
    sh(x.clone, 'remote', 'set-url', 'origin', `file://${x.origin}`)
    const glab = (args: string[]) => {
      const ep = args[args.length - 1]
      if (ep.includes('merge_requests?state=opened')) return JSON.stringify([{ iid: 7, title: 'T', target_branch: 'master' }])
      if (ep.includes('merge_requests/7')) return JSON.stringify(mr())
      throw new Error('404')
    }
    const remote = { name: 'origin', url: `file://${x.origin}`, host: 'gitlab.example.invalid', projectPath: 'g/p' }
    const stages: string[] = []
    const run = (cmd: string, args: string[], cwd: string, o?: { timeoutMs?: number }) =>
      cmd === 'glab' ? glab(args) : real(cmd, args, cwd, o)
    const repo = resolveRepo(x.clone, run)
    const t = resolveTarget({ mode: 'auto' }, repo, remote, run, { fetch: true, timeoutMs: 20000, onStage: (s) => stages.push(s) })
    assert.equal(t.mode, 'mr')
    assert.equal(t.head, x.head)
    assert.equal(t.fetch?.ok, true)
    assert.deepEqual(stages, ['Fetching the MR branches'])
    assert.deepEqual([t.checkout?.behind, t.checkout?.canUpdate], [2, true], 'the checkout is behind the MR head')
    // offline: the commits are there now, so the load goes on with a note
    sh(x.clone, 'remote', 'set-url', 'origin', path.join(x.dir, 'gone.git'))
    const off = resolveTarget({ mode: 'auto' }, resolveRepo(x.clone, run), remote, run, { fetch: true, timeoutMs: 20000 })
    assert.equal(off.fetch?.ok, false)
    assert.ok(
      off.notes.some((n) => /Could not fetch from origin .*showing what this clone already has/.test(n)),
      off.notes.join(' | ')
    )
    // offline and a head this clone never saw: missing_commits names the fetch failure
    const ghost = 'f'.repeat(40)
    const run2 = (cmd: string, args: string[], cwd: string, o?: { timeoutMs?: number }) =>
      cmd === 'glab'
        ? JSON.stringify({ ...mr(), diff_refs: { base_sha: x.base, head_sha: ghost, start_sha: x.base } })
        : real(cmd, args, cwd, o)
    try {
      resolveTarget({ mode: 'mr', mr: 7 }, resolveRepo(x.clone, run2), remote, run2, { fetch: true, timeoutMs: 20000 })
      assert.fail('expected missing_commits')
    } catch (e) {
      assert.equal((e as ReviewError).code, 'missing_commits')
      assert.match((e as Error).message, /fetching failed/)
    }
    // without fetch (tests, tools): the old behaviour
    assert.equal(resolveTarget({ mode: 'auto' }, resolveRepo(x.clone, run), remote, run).fetch, undefined)
    // branch mode fetches the base ref
    sh(x.clone, 'remote', 'set-url', 'origin', `file://${x.origin}`)
    const b = resolveTarget(
      { mode: 'branch', baseRef: 'origin/master' },
      resolveRepo(x.clone, run),
      gitlabRemote(x.clone, run) ?? remote,
      run,
      { fetch: true }
    )
    assert.equal(b.mode, 'branch')
    assert.deepEqual([b.fetch?.ok, b.fetch?.what], [true, 'origin/master'])
  } finally {
    x.done()
  }
})

test('panel notes: behind with or without update, ahead, fetch line', async () => {
  const V = await import('../src/view/logic.js')
  assert.match(
    V.checkoutNoteHtml({ behind: 3, ahead: 0, canUpdate: true, why: null }),
    /behind the MR head \(3 commits\).*id="updateCheckout"/
  )
  assert.match(
    V.checkoutNoteHtml({ behind: 1, ahead: 0, canUpdate: false, why: 'the checkout has uncommitted changes' }),
    /\(1 commit\)\. <span class="hint">Cannot update here: the checkout has uncommitted changes/
  )
  assert.match(V.checkoutNoteHtml({ behind: 0, ahead: 2, canUpdate: false, why: 'up to date' }), /2 local commits/)
  assert.equal(V.checkoutNoteHtml(null), '')
  assert.match(V.fetchText({ ok: true, ms: 1234, what: 'feat/x, master', refs: [] }), /fetched feat\/x, master in 1\.2 s/)
  assert.match(V.fetchText({ ok: false, ms: 1, what: 'x', error: 'offline', refs: [] }), /fetch failed/)
  assert.equal(V.fetchText({ ok: true, skipped: true, ms: 0, refs: [], what: '' }), '')
})
