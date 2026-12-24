// Finding the MR, the fallbacks, the TypeScript check and the cache, with a fake glab.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { makeRun, ReviewError } from '../src/core/exec.ts'
import {
  cacheKey,
  chunkCount,
  chunkOf,
  CHUNK_CHARS,
  gitlabRemote,
  findTypescript,
  loadTypescript,
  typescriptIn,
  ModelCache,
  parseRemoteUrl,
  resolveRepo,
  resolveTarget
} from '../src/core/load.ts'
import { execFileSync } from 'node:child_process'
import { fakeGlab, findTypescriptDir, makeFixtureRepo } from './fixture.ts'

test('parses GitLab remotes', () => {
  assert.deepEqual(parseRemoteUrl('git@gitlab.com:acme/web/Storefront.git'), { host: 'gitlab.com', projectPath: 'acme/web/Storefront' })
  assert.deepEqual(parseRemoteUrl('ssh://git@gitlab.example.com:2222/a/b/c.git'), { host: 'gitlab.example.com', projectPath: 'a/b/c' })
  assert.deepEqual(parseRemoteUrl('https://gitlab.example.com/group/proj'), { host: 'gitlab.example.com', projectPath: 'group/proj' })
  assert.deepEqual(parseRemoteUrl('https://oauth2:tok@gitlab.example.com/group/proj.git/'), {
    host: 'gitlab.example.com',
    projectPath: 'group/proj'
  })
  assert.equal(parseRemoteUrl('/some/local/path'), null)
})

const mrJson = (fx: { base: string; head: string; branch: string }, iid = 7) => ({
  iid,
  title: 'Shop items',
  web_url: `https://gitlab.example.invalid/shop/web/-/merge_requests/${iid}`,
  source_branch: fx.branch,
  target_branch: 'master',
  state: 'opened',
  draft: false,
  author: { username: 'dev' },
  project_id: 101,
  sha: fx.head,
  diff_refs: { base_sha: fx.base, head_sha: fx.head, start_sha: fx.base }
})

test('auto: finds the open MR for the branch and uses its diff_refs', () => {
  const fx = makeFixtureRepo({ typescript: false })
  try {
    const g = fakeGlab(makeRun(), {
      'merge_requests?state=opened&source_branch=feat%2Fshop-items': [
        { iid: 7, title: 'Shop items', target_branch: 'master' },
        { iid: 5, title: 'Older', target_branch: 'release' }
      ],
      'merge_requests/7': mrJson(fx)
    })
    const repo = resolveRepo(fx.root, g.run)
    const remote = gitlabRemote(repo.root, g.run)
    assert.deepEqual(remote && { host: remote.host, projectPath: remote.projectPath }, {
      host: 'gitlab.example.invalid',
      projectPath: 'shop/web'
    })
    const t = resolveTarget({ mode: 'auto' }, repo, remote, g.run)
    assert.equal(t.mode, 'mr')
    assert.equal(t.mr?.iid, 7)
    assert.equal(t.base, fx.base)
    assert.equal(t.head, fx.head)
    assert.deepEqual(t.alternatives, [{ iid: 5, title: 'Older', target: 'release' }])
    // only GETs through glab api, on the remote's host, project path URL-encoded
    for (const c of g.calls) {
      assert.equal(c[0], 'api')
      assert.deepEqual(c.slice(1, 3), ['--hostname', 'gitlab.example.invalid'])
      assert.ok(!c.includes('-X') && !c.includes('--method'), 'never a write method')
    }
    assert.ok(g.calls.some((c) => c[3].startsWith('projects/shop%2Fweb/')))
  } finally {
    fx.dispose()
  }
})

test('auto: no open MR, or GitLab unreachable, falls back to branch vs origin/master', () => {
  const fx = makeFixtureRepo({ typescript: false })
  try {
    const none = fakeGlab(makeRun(), { 'merge_requests?state=opened': [] })
    const repo = resolveRepo(fx.root, none.run)
    const t = resolveTarget({ mode: 'auto' }, repo, gitlabRemote(repo.root, none.run), none.run)
    assert.equal(t.mode, 'branch')
    assert.equal(t.baseRef, 'origin/master')
    assert.equal(t.base, fx.base)
    assert.match(t.notes.join(' '), /No open MR for branch feat\/shop-items/)

    const down = fakeGlab(makeRun(), { merge_requests: new Error('glab: dial tcp: no route to host') })
    const t2 = resolveTarget({ mode: 'auto' }, repo, gitlabRemote(repo.root, down.run), down.run)
    assert.equal(t2.mode, 'branch')
    assert.match(t2.notes.join(' '), /Could not ask GitLab/)
  } finally {
    fx.dispose()
  }
})

test('mr: a typed MR number; unknown commits and bad numbers give clear errors', () => {
  const fx = makeFixtureRepo({ typescript: false })
  try {
    const missing = { ...mrJson(fx, 9), diff_refs: { base_sha: fx.base, head_sha: 'f'.repeat(40), start_sha: fx.base } }
    const g = fakeGlab(makeRun(), { 'merge_requests/7': mrJson(fx), 'merge_requests/9': missing })
    const repo = resolveRepo(fx.root, g.run)
    const remote = gitlabRemote(repo.root, g.run)
    assert.equal(resolveTarget({ mode: 'mr', mr: 7 }, repo, remote, g.run).mr?.iid, 7)
    const code = (fn: () => unknown) => {
      try {
        fn()
        return null
      } catch (e) {
        return (e as ReviewError).code
      }
    }
    assert.equal(
      code(() => resolveTarget({ mode: 'mr', mr: 9 }, repo, remote, g.run)),
      'missing_commits'
    )
    assert.equal(
      code(() => resolveTarget({ mode: 'mr', mr: 404 }, repo, remote, g.run)),
      'mr_not_found'
    )
    assert.equal(
      code(() => resolveTarget({ mode: 'mr', mr: null }, repo, remote, g.run)),
      'bad_mr'
    )
  } finally {
    fx.dispose()
  }
})

test('TypeScript must come from the workspace: a clear error when node_modules lacks it', () => {
  const fx = makeFixtureRepo({ typescript: false })
  try {
    assert.throws(
      () => loadTypescript(fx.root),
      (e: unknown) =>
        (e as ReviewError).code === 'typescript_missing' &&
        /node_modules/.test((e as ReviewError).message) &&
        /npm ci/.test((e as ReviewError).hint ?? '')
    )
  } finally {
    fx.dispose()
  }
})

test('cache: per project, base and head SHA, in memory and on disk; chunks reassemble', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-cache-'))
  try {
    const t = {
      mode: 'mr' as const,
      base: 'a'.repeat(40),
      head: 'b'.repeat(40),
      start: 'a'.repeat(40),
      mr: null,
      notes: [],
      alternatives: []
    }
    const remote = { name: 'origin', url: '', host: 'h', projectPath: 'g/p' }
    const key = cacheKey(remote, '/x', t)
    assert.notEqual(key, cacheKey(remote, '/x', { ...t, head: 'c'.repeat(40) }))
    const json = JSON.stringify({ big: 'é'.repeat(CHUNK_CHARS + 10) })
    new ModelCache(dir).set(key, json)
    const fresh = new ModelCache(dir) // a restarted worker reads it from disk
    const back = fresh.get(key)
    assert.equal(back, json)
    assert.equal(chunkCount(json), 2)
    assert.equal(chunkOf(json, 0) + chunkOf(json, 1), json)
    fresh.delete(key)
    assert.equal(new ModelCache(dir).get(key), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('TypeScript lookup order: workspace, main checkout, other worktree, global; none -> null', () => {
  const tsDir = findTypescriptDir()
  if (!tsDir) {
    console.log('SKIP: no TypeScript found; set SPYHOP_TYPESCRIPT')
    return
  }
  const fx = makeFixtureRepo({ typescript: false })
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-ts-'))
  try {
    const run = makeRun()
    const wt = path.join(extra, 'wt-a')
    const wt2 = path.join(extra, 'wt-b')
    execFileSync('git', ['-C', fx.root, 'worktree', 'add', '-q', '--detach', wt, 'HEAD'])
    execFileSync('git', ['-C', fx.root, 'worktree', 'add', '-q', '--detach', wt2, 'HEAD'])
    const link = (dir: string) => {
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
      fs.symlinkSync(tsDir, path.join(dir, 'node_modules', 'typescript'), 'dir')
    }
    const realWt = fs.realpathSync(wt)
    const realWt2 = fs.realpathSync(wt2)
    // nothing anywhere
    assert.equal(findTypescript(realWt, run, null), null)
    // a global npm root
    const g = path.join(extra, 'global', 'lib', 'node_modules')
    link(path.join(extra, 'global', 'lib'))
    assert.equal(findTypescript(realWt, run, g)?.source, 'global')
    // another worktree of the same repo wins over global
    link(realWt2)
    assert.deepEqual([findTypescript(realWt, run, g)?.source, findTypescript(realWt, run, g)?.from], ['worktree', realWt2])
    // the main checkout wins over other worktrees
    link(fx.root)
    assert.deepEqual([findTypescript(realWt, run, g)?.source, findTypescript(realWt, run, g)?.from], ['main checkout', fx.root])
    // the workspace's own wins over everything
    link(realWt)
    const own = findTypescript(realWt, run, g)
    assert.equal(own?.source, 'workspace')
    assert.ok(own?.path.endsWith('.js'), 'resolved to the real main file')
    assert.ok(typescriptIn(path.join(realWt, 'node_modules')))
  } finally {
    fx.dispose()
    fs.rmSync(extra, { recursive: true, force: true })
  }
})
